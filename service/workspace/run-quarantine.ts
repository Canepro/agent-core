import { readdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { classifyError } from "../failures.ts";
import type { RpcClient } from "../sandbox-runner/rpc-client.ts";
import { holdRoom, inFolder } from "./locks.ts";
import { folderKeyPattern, folderUse, touch } from "./paths.ts";
import { retireRun } from "./run-dirs.ts";
import { sanitizeEntryFloor, sanitizeThread } from "./sanitize.ts";

// A command whose box may still be running pauses its room (`pvc` mode, ADR 0080). The engine cannot prove a box
// stopped when the runner's answer is unverified (no answer, a cut or unsigned one, a deadline, an abort) or says
// `cleanup-unconfirmed`, and the box had claimed its start (run-dirs.ts). Then the room's files stay exactly as the box
// left them, and every file tool, command, pull and sweep in the room is refused (locks.ts), until the runner's
// settle answers that every box of the run is gone. Only then does the engine make the threads safe again, check the
// room's size and retire the run. One timer retries every paused run, after 5 s and then doubling to a minute. On
// SIGTERM the runs in flight are aborted and settled within one 20 s budget; whatever is left waits for the next
// start, whose startup fence finds the claimed run and pauses its room again from its record.

/** One run whose box may still exist. A run found at start knows its room only, not which thread it wrote. */
interface PausedRun { runId: string; dir: string; roomRoot: string; thread: string | undefined; ids: { agentId: string; roomId?: string }; since: number }

type Log = (line: Record<string, unknown>) => void;
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, Math.max(0, ms)).unref(); });

/**
 * The engine's clean-up of a room after a box stopped, under the room's lock: each thread the box could write made
 * safe again (sanitize.ts) and marked used, and the room's size checked once. In `pvc` mode the empty `_room`
 * mount point made for the box goes too.
 */
export async function restoreRoom(limits: { maxBytes: number; maxInodes: number }, roomRoot: string, threads: readonly string[], log: Log, ids: Record<string, unknown>, pvc: boolean): Promise<void> {
  for (const thread of threads) {
    const safe = await sanitizeThread(thread, Math.max(limits.maxInodes * 4, sanitizeEntryFloor));
    if (safe.removed > 0 || !safe.complete) log({ event: "workspace-command-sanitized", ...ids, removed: safe.removed, fixed: safe.fixed, complete: safe.complete });
    if (pvc) await rmdir(join(thread, "_room")).catch(() => undefined);
  }
  const use = await folderUse(roomRoot).catch(() => undefined);
  if (use === undefined || use.bytes > limits.maxBytes || use.inodes > limits.maxInodes) log({ event: "workspace-command-over-quota", ...ids, readable: use !== undefined });
  for (const thread of threads) await touch(thread);
}

/** Every thread folder of a room: the run found at start may have written any of them. */
const threadsOf = async (roomRoot: string): Promise<string[]> => (await readdir(roomRoot).catch(() => [])).filter((name) => folderKeyPattern.test(name)).map((name) => join(roomRoot, name));

export class RunCustody {
  readonly #paused = new Map<string, PausedRun>();
  readonly #inFlight = new Map<string, { abort: AbortController; done: Promise<unknown> }>();
  readonly #client: Pick<RpcClient, "settle">;
  readonly #limits: { maxBytes: number; maxInodes: number };
  readonly #log: Log;
  #timer: NodeJS.Timeout | undefined;
  #delayMs = 5000;
  #closing = false;

  constructor(client: Pick<RpcClient, "settle">, limits: { maxBytes: number; maxInodes: number }, log: Log) {
    this.#client = client;
    this.#limits = limits;
    this.#log = log;
  }

  /** Runs one command's whole exchange (send, fence, result or pause) so SIGTERM can abort it and wait for it. */
  track<T>(runId: string, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    if (this.#closing) abort.abort();
    const done = work(signal === undefined ? abort.signal : AbortSignal.any([signal, abort.signal])).finally(() => { this.#inFlight.delete(runId); });
    this.#inFlight.set(runId, { abort, done });
    return done;
  }

  /** Pauses the run's room until settle answers `stopped`. */
  pause(run: PausedRun): void {
    this.#paused.set(run.runId, run);
    holdRoom(run.roomRoot, run.runId, true);
    this.#schedule();
  }

  /** At start, before anything is served: pauses each room whose run a box had claimed (run-fence.ts engineStartupFence). */
  resume(files: string, claimed: readonly { runId: string; room: string }[]): void {
    for (const { runId, room } of claimed) {
      this.pause({ runId, dir: join(files, "_runs", runId), roomRoot: join(files, room), thread: undefined, ids: { agentId: room.split("/")[0] ?? "" }, since: Date.now() });
    }
  }

  #schedule(): void {
    if (this.#timer !== undefined || this.#closing || this.#paused.size === 0) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.reconcile().catch(() => this.#paused.size).then((left) => {
        this.#delayMs = left === 0 ? 5000 : Math.min(this.#delayMs * 2, 60_000);
        this.#schedule();
      });
    }, this.#delayMs);
    this.#timer.unref();
  }

  /** One pass: asks the runner to settle each paused run, and restores each one it confirms stopped. Returns how many are left. */
  async reconcile(): Promise<number> {
    for (const run of [...this.#paused.values()]) {
      const settled = await this.#client.settle(run.runId).catch(() => undefined);
      if (settled?.state !== "stopped") continue;
      // A run whose clean-up throws stays paused and is tried again; one bad room never stops the timer.
      const restored = await inFolder(run.roomRoot, async () => {
        await restoreRoom(this.#limits, run.roomRoot, run.thread === undefined ? await threadsOf(run.roomRoot) : [run.thread], this.#log, run.ids, true);
        await retireRun(run.dir);
      }).then(() => true, (error: unknown) => {
        this.#log({ event: "workspace-command-reconcile-failed", ...run.ids, ...classifyError(error).log });
        return false;
      });
      if (!restored) continue;
      this.#paused.delete(run.runId);
      holdRoom(run.roomRoot, run.runId, false);
      this.#log({ event: "workspace-command-reconciled", ...run.ids, waitedMs: Date.now() - run.since });
    }
    return this.#paused.size;
  }

  /**
   * SIGTERM: aborts every run in flight, waits for each to end in a result or a pause, and settles the paused ones,
   * all inside one budget. Runs still paused then are left for the next start's fence.
   */
  async shutdown(budgetMs = 20_000): Promise<number> {
    this.#closing = true;
    clearTimeout(this.#timer);
    const until = Date.now() + budgetMs;
    for (const run of this.#inFlight.values()) run.abort.abort();
    await Promise.race([Promise.allSettled([...this.#inFlight.values()].map((run) => run.done)), sleep(budgetMs)]);
    while (this.#paused.size > 0 && Date.now() < until) {
      await Promise.race([this.reconcile().catch(() => this.#paused.size), sleep(until - Date.now())]);
      if (this.#paused.size > 0) await sleep(Math.min(1000, until - Date.now()));
    }
    return this.#paused.size;
  }
}
