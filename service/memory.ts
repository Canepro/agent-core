import type { MastraCompositeStore, PruneResult, TableRetentionPolicy } from "@mastra/core/storage";
import { classifyError } from "./failures.ts";
import type { Sql } from "./requests.ts";

// How long the agent remembers a thread (ADR 0036). A memory thread with no
// new message for the retention period is deleted with everything kept for
// it: its messages, run snapshots, ownership, fences and thread state. The
// sweep runs in the service every hour; Mastra's own prune, at twice the
// period, deletes the rows the sweep cannot reach.

const dayMs = 86_400_000;
const hourMs = 3_600_000;

/** The memory thread of a Rocket.Chat thread. */
export const memoryThreadId = (rcThreadId: string): string => `rc-${rcThreadId}`;

/**
 * A run's id starts with its memory thread's id. Mastra keeps a snapshot of
 * every run while it runs and deletes it when the run ends; a run whose
 * process died leaves it behind, and only this prefix ties it to its thread.
 */
export const memoryRunId = (rcThreadId: string, replyId: string): string => `${memoryThreadId(rcThreadId)}/${replyId}`;

/**
 * Mastra's own prune at twice the retention period, the backstop. Messages
 * count from when they were saved, snapshots and thread state from their last
 * change, so it deletes rows the idle sweep cannot reach: messages whose
 * thread is gone, the oldest messages of a thread that never goes idle, and
 * snapshots of runs from before memoryRunId. Thread rows are left to the
 * sweep: Mastra counts them from creation, and only the sweep deletes a
 * thread inside its turn.
 */
export function backstop(retentionDays: number): { memory: Record<"messages" | "runFences", TableRetentionPolicy>; workflows: Record<"workflowSnapshot" | "runOwnership", TableRetentionPolicy>; threadState: Record<"threadState", TableRetentionPolicy> } {
  const maxAge: `${number}d` = `${retentionDays * 2}d`;
  return { memory: { messages: { maxAge }, runFences: { maxAge } }, workflows: { workflowSnapshot: { maxAge }, runOwnership: { maxAge } }, threadState: { threadState: { maxAge } } };
}

/** What a deletion removed, as counts. */
export interface Forgotten { threads: number; messages: number; snapshots: number }

/**
 * The turns of each memory thread. server.ts queues every question behind the
 * turn before it in its thread; the sweep takes a turn of its own to delete
 * a thread, so it never deletes one a question is running in, and a question
 * that arrives meanwhile waits for the deletion and starts a new thread.
 */
export type Turns = Map<string, Promise<void>>;

async function stores(storage: MastraCompositeStore) {
  const memory = await storage.getStore("memory");
  const workflows = await storage.getStore("workflows");
  const threadState = await storage.getStore("threadState");
  if (memory === undefined || workflows === undefined || threadState === undefined) throw new Error("the storage has no memory, workflows or thread state store");
  return { memory, workflows, threadState };
}

function table(schema: string, name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error("the memory schema must be a plain identifier");
  return `"${schema}"."${name}"`;
}

/**
 * Deletes one memory thread and everything kept for it, and returns the
 * counts. With idleBefore, a thread with a message since then is kept, and
 * the result is undefined. Without it, rows kept for the thread id are
 * deleted even when the thread row is already gone. The thread row goes
 * last, in the same transaction as its messages, so a process that dies part
 * way leaves the thread for the next sweep to find and finish. Two deletions
 * of one thread can overlap; each may count the same rows.
 *
 * The sweep calls this inside the thread's turn. Anything else, such as the
 * operator CLI's `memory forget` (ADR 0033), calls it with the service
 * stopped: Mastra saves a running answer by creating its thread again.
 */
export async function forgetThread(storage: MastraCompositeStore, sql: Sql, schema: string, threadId: string, idleBefore?: Date): Promise<Forgotten | undefined> {
  const { memory, workflows } = await stores(storage);
  const threadState = table(schema, "mastra_thread_state");
  const thread = await memory.getThreadById({ threadId });
  if (idleBefore !== undefined && thread === null) return { threads: 0, messages: 0, snapshots: 0 };
  if (idleBefore !== undefined && thread !== null && new Date(thread.updatedAt).getTime() >= idleBefore.getTime()) return undefined;
  const { total: messages } = await memory.listMessages({ threadId, perPage: 1 });
  // Mastra records a run's room, not its thread: the run id says which thread.
  // The table holds only runs in progress and runs whose process died.
  const { runs } = await workflows.listWorkflowRuns({ summary: true });
  const own = runs.filter((run) => run.runId.startsWith(`${threadId}/`));
  for (const run of own) await workflows.deleteWorkflowRunById({ runId: run.runId, workflowName: run.workflowName });
  // Ownership survives snapshot deletion, and memory fences survive deleteThread.
  // A completed run can have neither snapshot nor thread row, so delete by prefix.
  for (const name of ["mastra_workflow_run_owners", "mastra_memory_run_fences"]) {
    await sql.none(`delete from ${table(schema, name)} where starts_with("runId", $1)`, [`${threadId}/`]);
  }
  // Mastra deletes thread state one kind at a time and has no list of kinds.
  await sql.none(`delete from ${threadState} where "threadId" = $1`, [threadId]);
  // Per-answer data-guard memory/run taint rows for this thread (ADR 0083).
  // Working-file taint (`thread-files`) outlives memory and is cleared only when workspaceSweeper deletes the folder.
  // Keep `run` rows while that run still has an open approval row in workspace_actions.
  const ignoreMissing = (error: unknown): void => {
    if ((error as { code?: unknown }).code !== "42P01") throw error;
  };
  await sql.none(
    `delete from ${table(schema, "token_agent_taint")} where scope_kind = 'thread' and scope_id = $1`,
    [threadId],
  ).catch(ignoreMissing);
  await sql.none(
    `delete from ${table(schema, "token_agent_taint")} as t
      where t.scope_kind = 'run' and starts_with(t.scope_id, $1)
        and not exists (
          select 1 from ${table(schema, "workspace_actions")} as a
          where a.agent_id = t.agent_id and a.run_id = t.scope_id
            and (
              (a.decision = 'pending' and (a.outcome is null or a.outcome in ('connector-pending', 'data-guard-pending')))
              or (a.decision = 'approved' and (a.outcome is null or a.outcome = 'executing'))
            )
        )`,
    [`${threadId}/`],
  ).catch(ignoreMissing);
  // Off for this agent; cleared as Memory.deleteThread would.
  await memory.clearObservationalMemory(threadId, thread?.resourceId ?? "");
  await memory.deleteThread({ threadId });
  return { threads: thread === null ? 0 : 1, messages, snapshots: own.length };
}

async function inTurn<T>(turns: Turns, threadId: string, work: () => Promise<T>): Promise<T | undefined> {
  if (turns.has(threadId)) return undefined;
  let done = (): void => undefined;
  const turn = new Promise<void>((resolve) => { done = resolve; });
  turns.set(threadId, turn);
  try {
    return await work();
  } finally {
    done();
    if (turns.get(threadId) === turn) turns.delete(threadId);
  }
}

export interface SweepDeps {
  storage: MastraCompositeStore;
  /** The storage's own Postgres client (PostgresStore.db). */
  sql: Sql;
  schema: string;
  retentionDays: number;
  /** Optional per-thread retention in days (0 sweeps idle unprotected threads immediately; capped at retentionDays). */
  retentionForThread?: ((threadId: string) => number) | undefined;
  turns: Turns;
  log: (line: Record<string, unknown>) => void;
  /**
   * The memory threads a run waits in on an approval card (ADR 0072 P3): kept whatever their age, so a card that is
   * still valid never resumes a run whose snapshot the sweep deleted. Read at sweep start and re-checked inside each
   * 0-day thread's turn so the turns -> card handoff has no gap; a read that fails fails the sweep.
   */
  protectedThreads?: () => Promise<ReadonlySet<string>>;
}

const pruned: Record<string, string> = { mastra_messages: "messages", mastra_workflow_snapshot: "snapshots", mastra_thread_state: "threadStates", mastra_workflow_run_owners: "runOwners", mastra_memory_run_fences: "runFences" };
const isProtected = async (deps: SweepDeps, threadId: string): Promise<boolean> => deps.protectedThreads !== undefined && (await deps.protectedThreads()).has(threadId);

/** Deletes expired/abandoned 0-day workflow snapshots, run owners, and memory fences (skipping protected, busy, and >= started rows). */
async function sweepZeroDayRuns(deps: SweepDeps, workflows: Awaited<ReturnType<typeof stores>>["workflows"], retentionForThread: (threadId: string) => number, started: number, kept: Set<string>, stopped: () => boolean): Promise<number> {
  const isZeroDay = (threadId: string): boolean => retentionForThread(threadId) <= 0;
  const pageSize = 100;
  const orphanRuns = new Map<string, { runId: string; workflowName: string }[]>();
  for (let runPage = 0; !stopped(); runPage += 1) {
    const { runs, total } = await workflows.listWorkflowRuns({ summary: true, page: runPage, perPage: pageSize });
    if (runs.length === 0) break;
    for (const run of runs) {
      const slash = run.runId.indexOf("/");
      if (slash <= 0) continue;
      const threadId = run.runId.slice(0, slash);
      if (!isZeroDay(threadId) || kept.has(threadId) || new Date(run.updatedAt).getTime() >= started) continue;
      const list = orphanRuns.get(threadId) ?? [];
      list.push({ runId: run.runId, workflowName: run.workflowName });
      orphanRuns.set(threadId, list);
    }
    if (runs.length < pageSize || (runPage + 1) * pageSize >= total) break;
  }
  let snapshots = 0;
  for (const [threadId, runs] of orphanRuns) {
    if (stopped()) break;
    if (kept.has(threadId)) continue;
    const deleted = await inTurn(deps.turns, threadId, async () => {
      if (await isProtected(deps, threadId)) return undefined;
      let count = 0;
      for (const run of runs) {
        if (stopped()) break;
        await workflows.deleteWorkflowRunById({ runId: run.runId, workflowName: run.workflowName });
        count += 1;
      }
      return count;
    });
    if (deleted === undefined) kept.add(threadId);
    else snapshots += deleted;
  }
  if (stopped()) return snapshots;
  const snapshotsTable = table(deps.schema, "mastra_workflow_snapshot");
  const ownersTable = table(deps.schema, "mastra_workflow_run_owners");
  const fencesTable = table(deps.schema, "mastra_memory_run_fences");
  const candidateThreads = await deps.sql.manyOrNone<{ thread_id: string }>(
    `select distinct split_part(o."runId", '/', 1) as thread_id from ${ownersTable} as o where strpos(o."runId", '/') > 1 and o."updatedAt" < $1 and not exists (select 1 from ${snapshotsTable} as s where s.run_id = o."runId")
     union select distinct split_part(f."runId", '/', 1) as thread_id from ${fencesTable} as f where strpos(f."runId", '/') > 1 and (f."retiredAt" < $1 or (f."retiredAt" is null and f.generation < $1)) and not exists (select 1 from ${snapshotsTable} as s where s.run_id = f."runId")`,
    [started],
  );
  for (const { thread_id: threadId } of candidateThreads) {
    if (stopped()) break;
    if (!isZeroDay(threadId) || kept.has(threadId)) continue;
    const cleaned = await inTurn(deps.turns, threadId, async () => {
      if (await isProtected(deps, threadId)) return undefined;
      await deps.sql.none(`delete from ${ownersTable} as o where starts_with(o."runId", $1) and o."updatedAt" < $2 and not exists (select 1 from ${snapshotsTable} as s where s.run_id = o."runId")`, [`${threadId}/`, started]);
      await deps.sql.none(`delete from ${fencesTable} as f where starts_with(f."runId", $1) and (f."retiredAt" < $2 or (f."retiredAt" is null and f.generation < $2)) and not exists (select 1 from ${snapshotsTable} as s where s.run_id = f."runId") and not exists (select 1 from ${ownersTable} as o where o."runId" = f."runId")`, [`${threadId}/`, started]);
      return true;
    });
    if (cleaned === undefined) kept.add(threadId);
  }
  return snapshots;
}

/**
 * Deletes every thread idle for the retention period, oldest first, then
 * runs the backstop. It logs counts and its duration, never an id or text.
 */
export async function sweepMemory(deps: SweepDeps, stopped: () => boolean = () => false): Promise<void> {
  const started = Date.now();
  const hostCutoff = new Date(started - deps.retentionDays * dayMs);
  const cutoffFor = (threadId: string): Date => {
    const raw = deps.retentionForThread?.(threadId) ?? deps.retentionDays;
    const days = raw <= 0 ? 0 : Math.min(raw, deps.retentionDays);
    // 0-day retention deletes any idle, unprotected thread whose last update was at or before sweep start.
    return days === 0 ? new Date(started + 1) : new Date(started - days * dayMs);
  };
  const { memory, workflows, threadState } = await stores(deps.storage);
  const total: Forgotten = { threads: 0, messages: 0, snapshots: 0 };
  // Threads a question is running in, that turned active since the list was read, or that wait on a card.
  const waiting = await deps.protectedThreads?.() ?? new Set<string>();
  const kept = new Set<string>(waiting);
  const pageSize = 100;
  let page = 0;
  while (!stopped()) {
    const { threads, hasMore } = await memory.listThreads({ orderBy: { field: "updatedAt", direction: "ASC" }, page, perPage: pageSize });
    if (threads.length === 0) break;
    let deletedAny = false;
    for (const thread of threads) {
      if (stopped()) break;
      if (kept.has(thread.id)) continue;
      const cutoff = cutoffFor(thread.id);
      if (new Date(thread.updatedAt).getTime() >= cutoff.getTime()) continue;
      const gone = await inTurn(deps.turns, thread.id, async () => {
        if (cutoff.getTime() > started && await isProtected(deps, thread.id)) return undefined;
        return forgetThread(deps.storage, deps.sql, deps.schema, thread.id, cutoff);
      });
      if (gone === undefined) kept.add(thread.id);
      else {
        if (gone.threads > 0) deletedAny = true;
        for (const key of ["threads", "messages", "snapshots"] as const) total[key] += gone[key];
      }
    }
    if (!deletedAny) {
      const last = threads.at(-1);
      if (!hasMore) break;
      if (deps.retentionForThread === undefined && last !== undefined && new Date(last.updatedAt).getTime() >= hostCutoff.getTime()) break;
      page += 1;
    }
  }
  if (deps.retentionForThread !== undefined && !stopped()) {
    total.snapshots += await sweepZeroDayRuns(deps, workflows, deps.retentionForThread, started, kept, stopped);
  }
  deps.log({ event: "memory-swept", retentionDays: deps.retentionDays, ...total, kept: kept.size, durationMs: Date.now() - started });
  if (stopped()) return;
  // Each domain's own prune, which throws on failure; the store-wide prune would skip a failed domain quietly.
  const backstopStarted = Date.now();
  const policies = backstop(deps.retentionDays);
  const results: PruneResult[] = [...await memory.prune(policies.memory), ...await workflows.prune(policies.workflows), ...await threadState.prune(policies.threadState)];
  const counts: Record<string, number> = {};
  for (const result of results) {
    const key = pruned[result.table];
    if (key !== undefined && result.deleted > 0) counts[key] = (counts[key] ?? 0) + result.deleted;
  }
  if (Object.keys(counts).length > 0) deps.log({ event: "memory-pruned", ...counts, durationMs: Date.now() - backstopStarted });
}

/** Sweeps now and every hour; a sweep still running when the next is due is not doubled. */
export function memorySweeper(deps: SweepDeps): { stop(): Promise<void> } {
  let stopped = false;
  let running: Promise<void> | undefined;
  const tick = (): void => {
    if (stopped || running !== undefined) return;
    running = sweepMemory(deps, () => stopped)
      .catch((error: unknown) => { deps.log({ event: "memory-sweep-failed", ...classifyError(error).log }); })
      .finally(() => { running = undefined; });
  };
  const timer = setInterval(tick, hourMs);
  timer.unref();
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
