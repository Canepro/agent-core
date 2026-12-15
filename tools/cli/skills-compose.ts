import { execFileSync } from "node:child_process";
import { chmodSync, lchownSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AdminClient } from "../../service/admin-client/client.ts";
import { safeAncestors } from "../deploy/safe-ancestors.ts";
import { Problem } from "./output.ts";
import { readSkills } from "../../service/admin-client/skills.ts";

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).trim();

export const composeSetup = "Follow docs/deploying.md step 5 for compose.admin.yml (hybrid mode, TOKEN_AGENT_ADMIN_HOST=0.0.0.0 with TOKEN_AGENT_ADMIN_PUBLIC_BIND=true, host port 127.0.0.1:8091 only). On the Docker host use a remote target at http://127.0.0.1:8091";

// Never use a remote target's reply to pick a local folder. Match the local engine's published admin port and
// read-only bind mount before staging beside it. Restart by container id, even if Compose changes during the prompt.
export function compose(client: AdminClient) {
  if (!docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}").startsWith("unix://")) throw new Problem("BLOCKED", "Use a local Docker context", "docker context use default");
  const id = docker("compose", "ps", "-q", "engine");
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Problem("BLOCKED", "Run this from the Compose project with one running engine", "docker compose ps engine");
  const format = '{{range .Mounts}}{{if and (eq .Destination "/var/lib/agent-core/skills") (eq .Type "bind") (not .RW)}}{{println .Source}}{{end}}{{end}}'
    + '{{range .NetworkSettings.Ports}}{{range .}}{{println (printf "%s:%s" .HostIp .HostPort)}}{{end}}{{end}}';
  const [dir, ...ports] = docker("inspect", "--format", format, id).split("\n");
  const url = new URL(client.origin);
  if (dir === undefined || basename(dir) !== "skills" || realpathSync(dir) !== dir || url.hostname !== "127.0.0.1" || !ports.includes(url.host))
    throw new Problem("BLOCKED", "Choose the local Compose engine's loopback admin port and mounted skills folder", composeSetup);
  return { id, dir };
}

// Another account must not be able to move or replace the parent or any folder above it during the update.
// A root runner also keeps every other account out of the parent, so none can hold a handle inside the tree.
export function checkParent(dir: string) {
  const parent = dirname(dir);
  try {
    const { uid, mode } = lstatSync(parent);
    if (safeAncestors(parent) === parent && uid === process.getuid?.() && (mode & (uid === 0 ? 0o077 : 0o022)) === 0) return;
  } catch { /* Refuse when the parent cannot be checked. */ }
  throw new Problem("BLOCKED", "The folder above skills, or a folder above it, belongs to another user or others can write to it.",
    `Run as the user that owns ${parent}. Remove group and other write access from it and every folder above it, and for a root run make ${parent} mode 0700.`);
}

// Finish descendants first, while the private update lock still encloses the entire tree.
export function preserveAccess(dir: string, staged: string) {
  try {
    const { uid, gid, mode } = lstatSync(dir);
    for (const name of [...readdirSync(staged, { recursive: true, encoding: "utf8" }).reverse(), ""]) {
      const path = join(staged, name), entry = lstatSync(path);
      const wanted = mode & (entry.isDirectory() ? 0o777 : 0o666);
      if (!(entry.isDirectory() || entry.isFile()) || (entry.mode & wanted) !== wanted) throw new Error("unsafe-mode");
      chmodSync(path, wanted);
      if (entry.uid !== uid || entry.gid !== gid) lchownSync(path, uid, gid);
      const applied = lstatSync(path);
      if (applied.uid !== uid || applied.gid !== gid || (applied.mode & 0o777) !== wanted) throw new Error("permissions-unconfirmed");
    }
  } catch {
    throw new Problem("BLOCKED", "Cannot preserve the skills folder owner, group and permissions", "Run as the user that owns the folder above skills, with a umask that keeps the folder's mode (for example umask 022), or narrow the mounted folder first.");
  }
}

export async function restart(client: AdminClient, id: string, commit: string) {
  docker("restart", id);
  const until = Date.now() + 60_000;
  do {
    const now = await readSkills(client).catch(() => undefined);
    if (now?.healthy === true && now.commit === commit) return;
    await delay(1000);
  } while (Date.now() < until);
  throw new Error("restart-unconfirmed");
}
