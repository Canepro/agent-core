import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeLog } from "../log-line.ts";
import type { RunnerConfig } from "./admission.ts";
import { foreignGraceSeconds } from "./browser.ts";
import type { DockerTransport } from "./docker-http.ts";
import { conversationLabel, endsLabel, instanceLabel, sessionOwner } from "./docker-spec.ts";
import { RunnerError } from "./protocol.ts";

// Older render sweepers remove every child of _browser on the command clock. Keep sessions outside their reach.
export async function sessionRoot(root: string, create: boolean): Promise<string | undefined> {
  const path = join(root, "_browser-sessions");
  if (create) await mkdir(path, { mode: 0o700 }).catch(() => undefined);
  const stat = await lstat(path).catch(() => undefined);
  return stat?.isDirectory() === true && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0 && await realpath(path) === path ? path : undefined;
}

export async function removeBox(docker: DockerTransport, id: string): Promise<void> {
  await docker.removeContainer(id, { force: true, v: true });
  if (await docker.inspectContainer(id) !== undefined) throw new RunnerError("cleanup-unconfirmed");
}

type Leases = ReadonlyMap<string, { readonly ends: number; retry: boolean }>;

/**
 * The one keep rule for a session's box on any host: this process's box only while its lease holds it at the same end,
 * another process's only while it still runs, and neither past its end plus the grace.
 */
export function keptSession(labels: Readonly<Record<string, string | undefined>>, stopped: boolean, instance: string, leases: Leases) {
  const cutoff = Date.now() / 1000 - foreignGraceSeconds;
  const own = labels[instanceLabel] === instance;
  const candidate = own ? leases.get(labels[conversationLabel] ?? "") : undefined;
  const ends = Number(labels[endsLabel]);
  const lease = candidate?.ends === ends ? candidate : undefined;
  return { keep: ends > cutoff && (own ? lease !== undefined : !stopped), lease };
}

export async function reapSessions(config: RunnerConfig, docker: DockerTransport, instance: string, leases: Leases) {
  const cutoff = Date.now() / 1000 - foreignGraceSeconds;
  let failed = 0;
  const unconfirmed = () => { writeLog({ event: "sandbox-runner-error", reason: "cleanup-unconfirmed" }); };
  const boxes = await docker.listContainers(sessionOwner + "=" + config.owner).catch(() => undefined);
  for (const box of boxes ?? []) {
    const { keep, lease } = keptSession(box.labels, box.state === "exited" || box.state === "dead", instance, leases);
    if (keep) continue;
    try {
      await removeBox(docker, box.id);
      writeLog({ event: "workspace-browser-session-ended", reason: "reaped" });
    } catch {
      unconfirmed();
      if (!lease?.retry) failed++; // Leases awaiting a retry are counted directly by the doctor.
    }
  }
  const parent = config.workspaceRoot && await sessionRoot(config.workspaceRoot, false);
  if (parent) for (const name of await readdir(parent)) {
    if (/^\d+-[0-9a-f]{32}$/.test(name) && Number(name.split("-")[0]) <= cutoff) await rm(join(parent, name), { recursive: true, force: true }).catch(unconfirmed);
  }
  if (!boxes) throw new RunnerError("cleanup-unconfirmed");
  return failed;
}
