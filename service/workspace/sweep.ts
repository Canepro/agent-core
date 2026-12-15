import { agentIdPattern } from "../agent-id.ts";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { classifyError } from "../failures.ts";
import type { WorkspaceSettings } from "./config.ts";
import { inFolder, inUse, isQuarantined } from "./locks.ts";
import { folderKeyPattern as key, folderUse, roomKey, threadKey } from "./paths.ts";
import { runForeign } from "./run-dirs.ts";
import type { TaintStore } from "../token-agent/data-guard.ts";
import type { WorkspaceActionStore } from "./store.ts";

// The hourly workspace sweep (ADR 0070): approval cards past their expiry are
// marked expired, and a thread's folder (`<root>/<agentId>/<roomKey>/<threadKey>`)
// nothing has touched for the retention period is removed. Each removal holds
// the room's lock and first checks again, under it, that no turn has the
// folder open (host.ts marks it from the turn's start to its end), that it
// waits on no card, and that it is still old; a run also touches the folder
// when it opens it and after each file call. A room's `_room` folder is never
// swept: its files stay until someone deletes them, with approval. A room paused by a command whose box may still run
// (run-quarantine.ts) is skipped whole. In `pvc` mode a run's tombstone (`_runs/<runId>` holding only `claim/`, its
// ticket gone) goes 24 hours after its `claim/started` was made: a box that came later still stops at its claim, as
// one that comes after removal would at its missing ticket (run-dirs.ts).

const folders = async (dir: string): Promise<string[]> => (await readdir(dir, { withFileTypes: true })).filter((one) => one.isDirectory()).map((one) => one.name);

/**
 * Removes run tombstones of this user's whose start claim is over a day old: a run holding only `claim/`, with its
 * `started` and no `ticket`, every entry the engine's own (run-dirs.ts runForeign). Anything else under `_runs` stays.
 */
async function sweepTombstones(runs: string): Promise<number> {
  let removed = 0;
  for (const name of (await readdir(runs).catch(() => [])).filter((one) => key.test(one))) {
    const dir = join(runs, name);
    // A link at `claim` is a box's claim (row 27): never followed, never swept.
    if (await runForeign(dir).catch(() => true) || (await lstat(join(dir, "claim")).catch(() => undefined))?.isDirectory() !== true) continue;
    const [entries, claim, started] = await Promise.all([readdir(dir).catch(() => []), readdir(join(dir, "claim")).catch(() => []), lstat(join(dir, "claim", "started")).catch(() => undefined)]);
    if (entries.join("/") !== "claim" || claim.join("/") !== "started" || started?.isFile() !== true || started.mtimeMs > Date.now() - 86_400_000) continue;
    if (await rm(dir, { recursive: true, force: true }).then(() => true, () => false)) removed += 1;
  }
  return removed;
}

export function workspaceSweeper(options: { settings: WorkspaceSettings; actions: WorkspaceActionStore; taint?: Pick<TaintStore, "deleteScope"> | undefined; log: (line: Record<string, unknown>) => void }) {
  const { settings, actions, taint, log } = options;
  const sweep = async (): Promise<void> => {
    const started = Date.now();
    try {
      const expiredApprovals = await actions.sweepExpired(settings.expiryHours);
      const waiting = new Set((await actions.pendingThreads(settings.expiryHours)).map((one) => join(one.agentId, roomKey(one.roomId), threadKey(one.roomId, one.threadId))));
      const oldest = Date.now() - settings.retentionDays * 86_400_000;
      let removedWorkspaces = 0;
      // Agent ids never start with `_`: `_runs` and the trees a recovery kept beside it are not agents.
      for (const agent of (await folders(settings.root)).filter((name) => agentIdPattern.test(name))) {
        for (const room of (await folders(join(settings.root, agent))).filter((name) => key.test(name))) {
          const roomRoot = join(settings.root, agent, room);
          if (isQuarantined(roomRoot)) continue;
          // Only 32-hex thread folders: `_room` never matches.
          for (const thread of (await folders(roomRoot)).filter((name) => key.test(name) && !waiting.has(join(agent, room, name)))) {
            const dir = join(roomRoot, thread);
            // A folder it cannot read whole is never taken for old.
            const recent = async () => ((await folderUse(dir).catch(() => undefined))?.newestMs ?? Infinity) >= oldest;
            if (await recent()) continue;
            const removed = await inFolder(roomRoot, async () => {
              if (inUse(dir) || isQuarantined(roomRoot) || await recent()) return false;
              await rm(dir, { recursive: true, force: true });
              await taint?.deleteScope("thread-files", agent, `${room}/${thread}`);
              return true;
            });
            if (removed) removedWorkspaces += 1;
          }
        }
      }
      const removedTombstones = await sweepTombstones(join(settings.root, "_runs"));
      log({ event: "workspace-swept", expiredApprovals, removedWorkspaces, removedTombstones, retentionDays: settings.retentionDays, durationMs: Date.now() - started });
    } catch (error) {
      log({ event: "workspace-sweep-failed", ...classifyError(error).log });
    }
  };
  let running = sweep();
  const timer = setInterval(() => { running = running.then(sweep); }, 3_600_000);
  timer.unref();
  return {
    /** Stops the timer and waits for a sweep in progress. */
    async stop(): Promise<void> { clearInterval(timer); await running; },
  };
}

/**
 * The hourly card sweep without a workspace root (ADR 0072 P3): connector cards need none, so with connector actions on
 * and Files off, cards past TOKEN_AGENT_APPROVAL_EXPIRY_HOURS are marked expired here, now and every hour. With a
 * workspace root, the workspace sweep above does this on the same table. Logs counts only.
 */
export function approvalSweeper(options: { actions: Pick<WorkspaceActionStore, "sweepExpired">; expiryHours: number; log: (line: Record<string, unknown>) => void; everyMs?: number }) {
  const { actions, expiryHours, log } = options;
  const sweep = async (): Promise<void> => {
    const started = Date.now();
    try {
      const expiredApprovals = await actions.sweepExpired(expiryHours);
      log({ event: "workspace-approvals-swept", expiredApprovals, durationMs: Date.now() - started });
    } catch (error) {
      log({ event: "workspace-approvals-sweep-failed", ...classifyError(error).log });
    }
  };
  let running = sweep();
  const timer = setInterval(() => { running = running.then(sweep); }, options.everyMs ?? 3_600_000);
  timer.unref();
  return {
    /** Stops the timer and waits for a sweep in progress. */
    async stop(): Promise<void> { clearInterval(timer); await running; },
  };
}
