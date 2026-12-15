import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Duplex, Writable } from "node:stream";
import type { DriverOptions } from "./admission.ts";
import { closeAction } from "./browser-protocol.ts";
import { type SessionHost, sessionNetwork, sessionSupport } from "./browser-session.ts";
import { assertHardenedSession, sessionSpec } from "./docker-spec.ts";
import { verifiedLine } from "./fingerprint.ts";
import { assertIsolationAvailable } from "./isolation.ts";
import { BrowserError, RunnerError } from "./protocol.ts";
import { reapSessions, removeBox, sessionRoot } from "./session-reaper.ts";

// A browser session's box on Docker (ADR 0071 section 6.3): one container from sessionSpec, its staged files read-only
// at /stage, attached for stdin and stdout, its runtime proven by the verified line on stderr, and removed confirmed.

function sink(consume: (chunk: Buffer) => void) {
  return new Writable({ write(chunk: Buffer, _, done) { consume(chunk); done(); } });
}

export function dockerSessionHost(options: DriverOptions): SessionHost {
  const { config, docker, browserImage, probe } = options;
  return {
    config,
    supported: () => sessionSupport(config, docker, browserImage) !== undefined,
    onlineIsolation: async (optIn) => {
      const isolation = optIn ? config.isolation : "gvisor";
      if (isolation === "gvisor") await assertIsolationAvailable("gvisor", probe).catch(() => { throw new BrowserError("online-isolation"); });
      return isolation;
    },
    open: ({ sessionId, instance, conversation, ends, isolation, request, slot }, events, closing) => {
      let id: string | undefined, stage: string | undefined, stream: Duplex | undefined;
      let input: ReturnType<ReturnType<typeof Writable.toWeb>["getWriter"]> | undefined;
      const box = {
        network: "online" as "none" | "online",
        write: async (chunk: Buffer) => {
          if (input === undefined) throw new RunnerError("runner-failed");
          await input.write(chunk);
        },
        end: async (graceful: boolean) => {
          if (graceful && stream && id) {
            stream.end(JSON.stringify(closeAction) + "\n");
            await docker.waitContainer(id, AbortSignal.timeout(5000)).catch(() => undefined);
          }
          stream?.destroy();
          if (id) await removeBox(docker, id);
          if (stage) await rm(stage, { recursive: true, force: true });
        },
      };
      const started = (async () => {
        const support = sessionSupport(config, docker, browserImage);
        if (!support) throw new BrowserError("sessions-unsupported");
        const { browser, workspaceRoot, image, attach } = support;
        const root = await sessionRoot(workspaceRoot, true);
        if (!root) throw new RunnerError("runner-failed");
        const path = join(root, String(ends) + "-" + sessionId);
        if ("files" in request) {
          await mkdir(path, { mode: 0o700 });
          stage = path;
          for (const file of request.files) {
            const target = join(path, file.path);
            await mkdir(dirname(target), { recursive: true, mode: 0o700 });
            await writeFile(target, Buffer.from(file.data, "base64"), { mode: 0o600, flag: "wx" });
          }
        }
        const { idle, lifetime, limits } = browser;
        const plan = { image: image.id, imageId: image.id, inheritedEnvKeys: image.inheritedEnvKeys, uid: config.uid, gid: config.gid,
          isolation, owner: config.owner, instance, conversation, stage: path, limits, idle, lifetime, ends, place: slot?.place };
        const spec = sessionSpec(plan);
        assertHardenedSession(spec, plan, browser.onlineIsolation === "container");
        box.network = sessionNetwork(spec);
        if (closing()) return;
        id = await docker.createContainer("agent-core-session-" + sessionId, spec);
        if (closing()) return;
        await slot?.created(id);
        const marker = verifiedLine + "\n";
        let stderr = "";
        stream = await attach(id, sink(events.output), sink((chunk) => {
          if (stderr.length < marker.length) stderr += chunk.toString("utf8", 0, marker.length - stderr.length);
          events.verified(stderr === marker);
        }));
        input = Writable.toWeb(stream).getWriter();
        stream.on("error", events.ended).on("end", events.ended).on("close", events.ended);
        if (!closing()) await docker.startContainer(id);
        if (!closing()) await slot?.admitted(id);
      })();
      return { box, started };
    },
    reap: (instance, leases) => reapSessions(config, docker, instance, leases),
  };
}
