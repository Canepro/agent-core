import { workflowDatabases } from "./test/workflow-databases.ts";
import { effectiveSet } from "./capabilities.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { createTool } from "@mastra/core/tools";
import type { WorkflowRunState } from "@mastra/core/workflows";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createAgent } from "./agent.ts";
import { forgetThread, memoryRunId, memoryThreadId, sweepMemory, type Turns } from "./memory.ts";
import { answer, type ApprovalRequest, type MemoryScope } from "./run.ts";
import { createServer } from "./server.ts";
import { signedHeaders } from "./signing.ts";
import { loadSkills, readPin } from "./skills.ts";
import { scriptedModel, type Step } from "./test/fake-model.ts";
import { openQuestionLog } from "./test/question-log.ts";
import { requestLog } from "./test/request-log.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { answerLinkHosts } from "./tools/catalogue.ts";

// The retention sweep at its storage boundary: Mastra's PostgresStore on a
// real, throwaway Postgres that AGENT_CORE_TEST_DATABASE_URL names. Each test
// has its own schema. Without the setting the tests are skipped; the gate on
// the test VPS and in CI sets it. All content is synthetic.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const root = join(import.meta.dirname, "..");
const stores = workflowDatabases(url, "retention");
afterAll(stores.close, 60_000);

async function database() {
  const { storage, schema } = await stores.database();
  const memory = await storage.getStore("memory");
  const workflows = await storage.getStore("workflows");
  const threadState = await storage.getStore("threadState");
  if (memory === undefined || workflows === undefined || threadState === undefined) throw new Error("PostgresStore lacks a store");
  const sql = storage.db;
  const count = async (query: string, values: unknown[] = []): Promise<number> => Number((await sql.one<{ n: string }>(query.replaceAll("$schema", `"${schema}"`), values)).n);
  /** Moves timestamp columns of the matching rows this many days into the past. */
  const age = (table: string, columns: string[], where: string, values: unknown[], days: number) =>
    sql.none(`update "${schema}"."${table}" set ${columns.map((column) => `"${column}" = now() - make_interval(days => $1)`).join(", ")} where ${where}`, [days, ...values]);
  const sweep = (turns: Turns, logs: Record<string, unknown>[]) => sweepMemory({ storage, sql, schema, retentionDays: 30, turns, log: (line) => { logs.push(line); } });
  return { storage, schema, sql, memory, workflows, threadState, count, age, sweep };
}
type Db = Awaited<ReturnType<typeof database>>;

/** A thread of user and assistant messages, saved through Mastra's memory store as the agent saves them. */
async function conversation(db: Db, rcThreadId: string, roomId: string, messages = 4): Promise<string> {
  const threadId = memoryThreadId(rcThreadId);
  const resourceId = `rc-room-${roomId}`;
  await db.memory.saveThread({ thread: { id: threadId, resourceId, title: "Synthetic thread", metadata: { roomId }, createdAt: new Date(), updatedAt: new Date() } });
  await db.memory.saveMessages({
    messages: Array.from({ length: messages }, (_, n) => ({
      id: randomUUID(), threadId, resourceId, role: n % 2 === 0 ? "user" as const : "assistant" as const, type: "v2", createdAt: new Date(Date.now() + n),
      content: { format: 2 as const, parts: [{ type: "text" as const, text: `Synthetic message ${String(n)}` }] },
    })),
  });
  return threadId;
}

/** The snapshot Mastra keeps while an agent run runs, under a run id. */
const snapshot = (runId: string) => ({ runId, status: "running", value: {}, context: {}, activePaths: [], activeStepsPath: {}, serializedStepGraph: [], suspendedPaths: {}, waitingPaths: {}, resumeLabels: {}, timestamp: Date.now() }) as unknown as WorkflowRunState;

const idleThreads = (db: Db, days: number) => db.age("mastra_threads", ["updatedAt", "updatedAtZ"], "id like 'rc-%'", [], days);
const threadRows = (db: Db, threadId: string) => db.count(`select count(*) as n from $schema.mastra_threads where id = $1`, [threadId]);
const messageRows = (db: Db, threadId: string) => db.count(`select count(*) as n from $schema.mastra_messages where thread_id = $1`, [threadId]);
const snapshotRows = (db: Db, threadId: string) => db.count(`select count(*) as n from $schema.mastra_workflow_snapshot where starts_with(run_id, $1)`, [`${threadId}/`]);
const swept = (logs: Record<string, unknown>[]) => logs.find((line) => line["event"] === "memory-swept");

describe.skipIf(url === undefined)("thread ownership on Postgres", () => {
  it("updates a thread for the same resource and preserves its creation time", async () => {
    const { memory } = await database();
    const createdAt = new Date("2026-01-01T12:00:00Z");
    const later = new Date("2026-01-02T12:00:00Z");
    const thread = { id: "existing", resourceId: "room-a", title: "First", createdAt, updatedAt: createdAt };
    await memory.saveThread({ thread });

    const saved = await memory.saveThread({ thread: { ...thread, title: "Second", createdAt: later, updatedAt: later } });
    const expected = { ...thread, title: "Second", updatedAt: later };
    expect(saved).toMatchObject(expected);
    expect(await memory.getThreadById({ threadId: thread.id })).toMatchObject(expected);
  });

  it("refuses a save under another resource and leaves the thread and its messages intact", async () => {
    const db = await database();
    const threadId = await conversation(db, "existing", "original", 2);
    const thread = await db.memory.getThreadById({ threadId });
    if (!thread) throw new Error("missing seeded thread");
    const messages = async () => (await db.memory.listMessages({ threadId })).messages;
    const before = await messages();
    expect(before.map((message) => message.resourceId)).toEqual([thread.resourceId, thread.resourceId]);

    await expect(db.memory.saveThread({ thread: { ...thread, resourceId: "another-room", title: "Changed" } })).rejects.toThrow(/different resource/i);
    expect(await db.memory.getThreadById({ threadId })).toEqual(thread);
    expect(await messages()).toEqual(before);
  });
});

/** Runs memory-child.ts in its own process until it prints ready and until() holds, then kills it with SIGKILL. */
async function killedChild(args: string[], ready: string, until: () => Promise<boolean>): Promise<void> {
  const child = spawn(process.execPath, ["service/test/memory-child.ts", ...args], { cwd: root, env: { PATH: process.env["PATH"] ?? "", AGENT_CORE_TEST_DATABASE_URL: url ?? "" }, stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise<void>((resolve) => { child.once("exit", () => { resolve(); }); });
  await new Promise<void>((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); if (output.includes(ready)) resolve(); });
    child.once("exit", (code) => { reject(new Error(`the child exited with ${String(code)} before ${ready}`)); });
  });
  const deadline = Date.now() + 20_000;
  while (!(await until())) {
    if (Date.now() > deadline) { child.kill("SIGKILL"); throw new Error("the child never reached the state to kill it in"); }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  child.kill("SIGKILL");
  await exited;
}

/** The service in-process on this Postgres, with the turns it shares with the sweep and a model each test can hold, and can make answer or fail. */
async function service(db: Db, turns: Turns, script: { answer?: string; fails?: Error } = {}) {
  const replies: Record<string, unknown>[] = [];
  let answered = (): void => undefined;
  const done = new Promise<void>((resolve) => { answered = resolve; });
  const fetchImpl = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const reply = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
    replies.push(reply);
    if (reply["done"] === true || reply["error"] !== undefined) answered();
    return Promise.resolve(new Response("{}"));
  };
  const scripted = scriptedModel([{ text: script.answer ?? "Synthetic answer." }]);
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let asked = false;
  let called = (): void => undefined;
  const modelCalled = new Promise<void>((resolve) => { called = resolve; });
  const model = { ...scripted.model, doStream: async (options: { prompt: unknown }) => { asked = true; called(); await held; if (script.fails !== undefined) throw script.fails; return scripted.model.doStream(options); } };
  const skillsDir = join(import.meta.dirname, "test", "skills");
  const { workspace } = await loadSkills(skillsDir, readPin(skillsDir).skills);
  const agent = createAgent({ team: loadTeam(teamsDir, "default-seat"), model: model as unknown as MastraModelConfig, storage: db.storage, workspace, tools: {}, maxSteps: 3, today: () => "2026-11-05" });
  const logs: Record<string, unknown>[] = [];
  const app = createServer({ agentId: "support", capabilities: effectiveSet({ ...loadTeam(teamsDir, "default-seat"), tools: [], skills: readPin(skillsDir), dependencies: [] }), agent, appUrl: "http://app.invalid/api/apps/public/app-id", secret: "synthetic-shared-value", fetch: fetchImpl, maxSteps: 3, deadlineMs: 20_000, log: (line) => { logs.push(line); }, health: {}, flushMs: 0, requests: requestLog(), questions: openQuestionLog(), turns, linkHosts: answerLinkHosts([], {}) });
  const ask = (rcThreadId: string, roomId: string) => {
    const body = JSON.stringify({ replyId: randomUUID(), roomId, threadId: rcThreadId, question: "Synthetic follow-up?", user: { id: "u1", username: "jade" } });
    return app.request("/v1/rocketchat/ask", { method: "POST", body, headers: signedHeaders("synthetic-shared-value", body) });
  };
  return { ask, replies, done, release, modelCalled, modelAsked: () => asked, prompts: scripted.prompts, logs };
}

describe.skipIf(url === undefined)("memory retention on Postgres", () => {
  it("deletes a thread idle for the retention period with its messages, its dead run's snapshots and its thread state, and keeps a thread with a message since", async () => {
    const db = await database();
    const idle = memoryThreadId("idle-1");
    // A service process answered one question in the thread, then died during the next: Mastra left that run's snapshots.
    await killedChild(["run", db.schema, "idle-1", "room-1"], "running", async () => await snapshotRows(db, idle) > 0);
    await db.threadState.setState({ threadId: idle, type: "workspace-reads", value: {} });
    const active = await conversation(db, "active-1", "room-1");
    const messages = await messageRows(db, idle);
    const snapshots = await snapshotRows(db, idle);
    expect(messages).toBeGreaterThan(0);
    expect(snapshots).toBeGreaterThan(0);
    await db.age("mastra_threads", ["updatedAt", "updatedAtZ"], "id = $2", [idle], 31);
    await db.age("mastra_threads", ["updatedAt", "updatedAtZ"], "id = $2", [active], 29);

    const logs: Record<string, unknown>[] = [];
    await db.sweep(new Map(), logs);

    expect([await threadRows(db, idle), await messageRows(db, idle), await snapshotRows(db, idle)]).toEqual([0, 0, 0]);
    // The dead run left an agentic-loop row and its nested executionWorkflow row; neither survives under any id.
    expect(await db.count(`select count(*) as n from $schema.mastra_workflow_snapshot`)).toBe(0);
    expect(await db.threadState.getState({ threadId: idle, type: "workspace-reads" })).toBeUndefined();
    expect([await threadRows(db, active), await messageRows(db, active)]).toEqual([1, 4]);
    // Counts and the duration only: no thread, room or run id.
    expect(swept(logs)).toEqual({ event: "memory-swept", retentionDays: 30, threads: 1, messages, snapshots, kept: 0, durationMs: expect.any(Number) as unknown });
    expect(JSON.stringify(logs)).not.toMatch(/idle-1|room-1|reply/);
  });

  it("keeps an idle thread whose run waits on an approval card, whatever its age, and deletes it once no card waits (ADR 0072 P3)", async () => {
    const db = await database();
    const waiting = await conversation(db, "waiting-1", "room-1");
    const idle = await conversation(db, "idle-2", "room-1");
    for (const thread of [waiting, idle]) await db.age("mastra_threads", ["updatedAt", "updatedAtZ"], "id = $2", [thread], 31);
    const logs: Record<string, unknown>[] = [];
    const sweep = (held: string[]) => sweepMemory({ storage: db.storage, sql: db.sql, schema: db.schema, retentionDays: 30, turns: new Map(), log: (line) => { logs.push(line); },
      protectedThreads: () => Promise.resolve(new Set(held)) });
    await sweep([waiting]);
    expect([await threadRows(db, waiting), await messageRows(db, waiting), await threadRows(db, idle)]).toEqual([1, 4, 0]);
    expect(swept(logs)).toMatchObject({ threads: 1, kept: 1 });
    await sweep([]);
    expect(await threadRows(db, waiting)).toBe(0);
  });

  it("keeps an idle thread while a question runs in it, and the question adds to its memory", async () => {
    const db = await database();
    const turns: Turns = new Map();
    const svc = await service(db, turns);
    const threadId = await conversation(db, "busy-1", "room-1");
    await idleThreads(db, 31);
    expect((await svc.ask("busy-1", "room-1")).status).toBe(202);
    await svc.modelCalled;

    const logs: Record<string, unknown>[] = [];
    await db.sweep(turns, logs);
    expect(swept(logs)).toMatchObject({ threads: 0, kept: 1 });
    svc.release();
    await svc.done;

    expect(svc.replies.at(-1)).toMatchObject({ done: true });
    expect(await messageRows(db, threadId)).toBe(6);
  });

  it("holds a question that arrives while the sweep deletes its thread, then answers it in a new thread without the old messages", async () => {
    const db = await database();
    const turns: Turns = new Map();
    const svc = await service(db, turns);
    const threadId = await conversation(db, "deleting-1", "room-1");
    await idleThreads(db, 31);
    // Another connection holds the thread row, so the sweep's delete waits mid-way, inside the thread's turn.
    let unlock = (): void => undefined;
    const unlocked = new Promise<void>((resolve) => { unlock = resolve; });
    let locked = (): void => undefined;
    const lockHeld = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.sql.tx(async (t) => { await t.none(`select 1 from "${db.schema}".mastra_threads where id = $1 for update`, [threadId]); locked(); await unlocked; });
    await lockHeld;
    const logs: Record<string, unknown>[] = [];
    const sweeping = db.sweep(turns, logs);
    while (!turns.has(threadId)) await new Promise((resolve) => setTimeout(resolve, 5));

    expect((await svc.ask("deleting-1", "room-1")).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(svc.modelAsked()).toBe(false);
    unlock();
    await holder;
    await sweeping;
    svc.release();
    await svc.done;

    expect(swept(logs)).toMatchObject({ threads: 1, messages: 4, kept: 0 });
    expect(svc.replies.at(-1)).toMatchObject({ done: true });
    expect(svc.logs.filter((line) => line["event"] === "failed")).toEqual([]);
    expect(await messageRows(db, threadId)).toBe(2);
    expect(JSON.stringify(svc.prompts)).not.toContain("Synthetic message 0");
  });

  it("prunes, at twice the retention period, messages whose thread is gone, a never-idle thread's oldest messages and run snapshots that name no thread, and keeps every thread row", async () => {
    const db = await database();
    // A conversation started 61 days ago and still going: its row and newer messages stay.
    const going = await conversation(db, "going-1", "room-1");
    await db.age("mastra_threads", ["createdAt", "createdAtZ"], "id = $2", [going], 61);
    const goingIds = (await db.sql.manyOrNone<{ id: string }>(`select id from "${db.schema}".mastra_messages where thread_id = $1 order by "createdAt"`, [going])).map((row) => row.id);
    await db.age("mastra_messages", ["createdAt", "createdAtZ"], "id = any($2)", [goingIds.slice(0, 2)], 61);
    const orphaned = await conversation(db, "orphaned-1", "room-1");
    await db.sql.none(`delete from "${db.schema}".mastra_threads where id = $1`, [orphaned]);
    const ids = (await db.sql.manyOrNone<{ id: string }>(`select id from "${db.schema}".mastra_messages where thread_id = $1 order by "createdAt"`, [orphaned])).map((row) => row.id);
    await db.age("mastra_messages", ["createdAt", "createdAtZ"], "id = any($2)", [ids.slice(0, 2)], 61);
    await db.age("mastra_messages", ["createdAt", "createdAtZ"], "id = any($2)", [ids.slice(2)], 59);
    // Snapshots from runs started before run ids named their thread.
    const [older, newer] = [randomUUID(), randomUUID()];
    for (const runId of [older, newer]) await db.workflows.persistWorkflowSnapshot({ workflowName: "agentic-loop", runId, resourceId: "rc-room-room-1", snapshot: snapshot(runId) });
    await db.age("mastra_workflow_snapshot", ["updatedAt", "updatedAtZ"], "run_id = $2", [older], 61);
    await db.age("mastra_workflow_snapshot", ["updatedAt", "updatedAtZ"], "run_id = $2", [newer], 59);

    const logs: Record<string, unknown>[] = [];
    await db.sweep(new Map(), logs);

    expect(logs.find((line) => line["event"] === "memory-pruned")).toEqual({ event: "memory-pruned", messages: 4, snapshots: 1, durationMs: expect.any(Number) as unknown });
    expect([await threadRows(db, going), await messageRows(db, going)]).toEqual([1, 2]);
    expect(await db.count(`select count(*) as n from $schema.mastra_messages where id = any($1)`, [ids.slice(2)])).toBe(2);
    expect(await messageRows(db, orphaned)).toBe(2);
    expect(await db.count(`select count(*) as n from $schema.mastra_workflow_snapshot where run_id = $1`, [newer])).toBe(1);
  });

  it("forgets run owners and memory fences even without snapshots or a thread row, and respects the thread prefix", async () => {
    const db = await database();
    const threadId = memoryThreadId("owner-1");
    const runIds = [memoryRunId("owner-1", "reply-r1"), memoryRunId("owner-10", "reply-r1")];
    for (const runId of runIds) {
      const claim = await db.workflows.claimRunOwnership({ runId, ownerId: "synthetic-owner", leaseMs: 1000 });
      if (!claim.acquired) throw new Error("ownership was not acquired");
      const fence = { runId, ownerId: claim.record.ownerId, generation: claim.record.generation };
      await db.memory.raiseRunFence(fence);
      await db.memory.retireRunFence(fence);
      await db.workflows.releaseRunOwnership(fence);
    }

    await forgetThread(db.storage, db.sql, db.schema, threadId);

    expect(await db.workflows.getRunOwnership({ runId: runIds[0] ?? "" })).toBeNull();
    expect(await db.workflows.getRunOwnership({ runId: runIds[1] ?? "" })).not.toBeNull();
    expect(await db.count(`select count(*) as n from $schema.mastra_memory_run_fences where "runId" = $1`, [runIds[0]])).toBe(0);
    expect(await db.count(`select count(*) as n from $schema.mastra_memory_run_fences where "runId" = $1`, [runIds[1]])).toBe(1);
  });

  it("backstops old run owners and retired memory fences by activity, keeping recent owners and unretired fences", async () => {
    const db = await database();
    const ids = ["legacy-old", "legacy-recent", "legacy-live"];
    for (const runId of ids) {
      const claim = await db.workflows.claimRunOwnership({ runId, ownerId: "synthetic-owner", leaseMs: 1000 });
      if (!claim.acquired) throw new Error("ownership was not acquired");
      const fence = { runId, ownerId: claim.record.ownerId, generation: claim.record.generation };
      await db.memory.raiseRunFence(fence);
      if (runId !== "legacy-live") await db.memory.retireRunFence(fence);
      await db.workflows.releaseRunOwnership(fence);
    }
    await db.sql.none(`update "${db.schema}".mastra_workflow_run_owners set "updatedAt" = (extract(epoch from now() - interval '61 days') * 1000)::bigint where "runId" = 'legacy-old'`);
    await db.sql.none(`update "${db.schema}".mastra_memory_run_fences set "retiredAt" = (extract(epoch from now() - interval '61 days') * 1000)::bigint where "runId" = 'legacy-old'`);
    const logs: Record<string, unknown>[] = [];

    await db.sweep(new Map(), logs);

    expect(await db.workflows.getRunOwnership({ runId: "legacy-old" })).toBeNull();
    expect(await db.workflows.getRunOwnership({ runId: "legacy-recent" })).not.toBeNull();
    expect(await db.count(`select count(*) as n from $schema.mastra_memory_run_fences where "runId" = 'legacy-old'`)).toBe(0);
    expect(await db.count(`select count(*) as n from $schema.mastra_memory_run_fences`)).toBe(2);
    expect(logs.find((line) => line["event"] === "memory-pruned")).toEqual({ event: "memory-pruned", runOwners: 1, runFences: 1, durationMs: expect.any(Number) as unknown });
    expect(JSON.stringify(logs)).not.toContain("legacy");
  });

  it("fails the sweep, rather than skipping it, when a backstop prune fails", async () => {
    const db = await database();
    await db.sql.none(`alter table "${db.schema}".mastra_workflow_snapshot rename to mastra_workflow_snapshot_moved`);
    await expect(db.sweep(new Map(), [])).rejects.toThrow();
  });

  it("forgets a thread's messages, snapshots and thread state when its thread row is already gone", async () => {
    const db = await database();
    const threadId = await conversation(db, "rowless-1", "room-1");
    const runId = memoryRunId("rowless-1", "reply1");
    await db.workflows.persistWorkflowSnapshot({ workflowName: "agentic-loop", runId, resourceId: "rc-room-room-1", snapshot: snapshot(runId) });
    await db.threadState.setState({ threadId, type: "workspace-reads", value: {} });
    await db.sql.none(`delete from "${db.schema}".mastra_threads where id = $1`, [threadId]);

    expect(await forgetThread(db.storage, db.sql, db.schema, threadId)).toEqual({ threads: 0, messages: 4, snapshots: 1 });
    expect([await messageRows(db, threadId), await snapshotRows(db, threadId)]).toEqual([0, 0]);
    expect(await db.threadState.getState({ threadId, type: "workspace-reads" })).toBeUndefined();
  });

  it("leaves no idle thread and keeps the active one when two sweeps, as from two processes, run at the same time", async () => {
    const db = await database();
    const idle: string[] = [];
    for (let n = 0; n < 40; n += 1) {
      idle.push(await conversation(db, `pair-${String(n)}`, "room-1"));
      const runId = memoryRunId(`pair-${String(n)}`, "reply1");
      await db.workflows.persistWorkflowSnapshot({ workflowName: "agentic-loop", runId, resourceId: "rc-room-room-1", snapshot: snapshot(runId) });
    }
    await idleThreads(db, 31);
    const active = await conversation(db, "active-2", "room-1");

    const first: Record<string, unknown>[] = [];
    const second: Record<string, unknown>[] = [];
    await Promise.all([db.sweep(new Map(), first), db.sweep(new Map(), second)]);

    expect(await db.count(`select count(*) as n from $schema.mastra_threads`)).toBe(1);
    expect(await db.count(`select count(*) as n from $schema.mastra_messages where thread_id <> $1`, [active])).toBe(0);
    expect(await db.count(`select count(*) as n from $schema.mastra_workflow_snapshot`)).toBe(0);
    expect(await messageRows(db, active)).toBe(4);
    expect([...first, ...second].filter((line) => line["event"] === "memory-sweep-failed")).toEqual([]);
  });

  it("finishes, in the next sweep, the deletion of a sweep whose process was killed part way", async () => {
    const db = await database();
    const threads: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      threads.push(await conversation(db, `crash-${String(n)}`, "room-1"));
      const runId = memoryRunId(`crash-${String(n)}`, "reply1");
      await db.workflows.persistWorkflowSnapshot({ workflowName: "agentic-loop", runId, resourceId: "rc-room-room-1", snapshot: snapshot(runId) });
    }
    await idleThreads(db, 31);
    // crash-0 is the oldest, so the sweep starts with it.
    await db.age("mastra_threads", ["updatedAt", "updatedAtZ"], "id = $2", [threads[0]], 32);
    const active = await conversation(db, "active-3", "room-1");
    // Another connection holds crash-0's snapshot row, so the sweep stops mid-deletion on it.
    let unlock = (): void => undefined;
    const unlocked = new Promise<void>((resolve) => { unlock = resolve; });
    let locked = (): void => undefined;
    const lockHeld = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.sql.tx(async (t) => { await t.none(`select 1 from "${db.schema}".mastra_workflow_snapshot where starts_with(run_id, $1) for update`, [`${threads[0] ?? ""}/`]); locked(); await unlocked; });
    await lockHeld;
    // Only this test's schema: another file's session can wait on this lock too, as an index build waits for every
    // older transaction in the database, and ending it would fail that file (#280).
    const waiting = `select pid from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database() and query like '%mastra_workflow_snapshot%' and strpos(query, '${db.schema}') > 0`;

    await killedChild(["sweep", db.schema], "sweeping", async () => (await db.sql.manyOrNone(waiting)).length > 0);
    // Postgres ends the dead process's session once it notices; a backend waiting on a lock does not read its socket, so end it now.
    await db.sql.none(`select pg_terminate_backend(pid) from (${waiting}) as dead`);
    unlock();
    await holder;

    const logs: Record<string, unknown>[] = [];
    await db.sweep(new Map(), logs);
    expect(await db.count(`select count(*) as n from $schema.mastra_threads`)).toBe(1);
    expect(await db.count(`select count(*) as n from $schema.mastra_messages where thread_id <> $1`, [active])).toBe(0);
    expect(await db.count(`select count(*) as n from $schema.mastra_workflow_snapshot`)).toBe(0);
    expect(await messageRows(db, active)).toBe(4);
  });

  it("applies per-thread retentionForThread (sweeping 1-day and 0-day idle threads while keeping 30-day threads, turns, and protectedThreads)", async () => {
    const db = await database();
    const saveTokenThread = async (threadId: string, ageDays?: number): Promise<string> => {
      const resourceId = "rc-room-room-1";
      await db.memory.saveThread({ thread: { id: threadId, resourceId, title: "Synthetic thread", metadata: { roomId: "room-1" }, createdAt: new Date(), updatedAt: new Date() } });
      await db.memory.saveMessages({
        messages: [{
          id: randomUUID(), threadId, resourceId, role: "user" as const, type: "v2", createdAt: new Date(),
          content: { format: 2 as const, parts: [{ type: "text" as const, text: "Synthetic message" }] },
        }],
      });
      if (ageDays !== undefined) await db.age("mastra_threads", ["updatedAt", "updatedAtZ"], "id = $2", [threadId], ageDays);
      return threadId;
    };

    const oneDayIdle = await saveTokenThread("token-short-rc-t1", 2);
    const thirtyDayKept = await saveTokenThread("token-long-rc-t2", 2);
    const zeroDayIdle = await saveTokenThread("token-zero-rc-t3");
    const zeroDayBusy = await saveTokenThread("token-zero-rc-t4");
    const zeroDayProtected = await saveTokenThread("token-zero-rc-t5");

    const turns: Turns = new Map([[zeroDayBusy, Promise.resolve()]]);
    const logs: Record<string, unknown>[] = [];
    const retentionForThread = (id: string): number => {
      if (id.startsWith("token-short-rc-")) return 1;
      if (id.startsWith("token-zero-rc-")) return 0;
      return 30;
    };
    await sweepMemory({
      storage: db.storage,
      sql: db.sql,
      schema: db.schema,
      retentionDays: 30,
      retentionForThread,
      turns,
      log: (line) => { logs.push(line); },
      protectedThreads: () => Promise.resolve(new Set([zeroDayProtected])),
    });

    expect([
      await threadRows(db, oneDayIdle),
      await threadRows(db, zeroDayIdle),
      await threadRows(db, thirtyDayKept),
      await threadRows(db, zeroDayBusy),
      await threadRows(db, zeroDayProtected),
    ]).toEqual([0, 0, 1, 1, 1]);
    expect(swept(logs)).toMatchObject({ event: "memory-swept", retentionDays: 30, threads: 2, kept: 2 });
  });

  it("sweeps unprotected 0-day orphan workflow snapshots across pages, plus run owners and memory fences, while keeping protectedThreads, busy turns, post-start runs, and non-0-day runs", async () => {
    const db = await database();
    const seedOwnerAndFence = async (runId: string, retire: boolean) => {
      const claim = await db.workflows.claimRunOwnership({ runId, ownerId: "synthetic-owner", leaseMs: 1000 });
      if (!claim.acquired) throw new Error("ownership was not acquired");
      const fence = { runId, ownerId: claim.record.ownerId, generation: claim.record.generation };
      await db.memory.raiseRunFence(fence);
      if (retire) {
        await db.memory.retireRunFence(fence);
        await db.workflows.releaseRunOwnership(fence);
      }
    };
    const ownerRows = (runId: string) => db.count(`select count(*) as n from $schema.mastra_workflow_run_owners where "runId" = $1`, [runId]);
    const fenceRows = (runId: string) => db.count(`select count(*) as n from $schema.mastra_memory_run_fences where "runId" = $1`, [runId]);

    // 102 unprotected 0-day orphan snapshots spanning 2 pages (pageSize = 100) with no thread rows.
    const pagedRunIds = Array.from({ length: 102 }, (_, n) => `token-zero-rc-orphan/rep-${String(n)}`);
    await Promise.all(pagedRunIds.map((runId) => db.workflows.persistWorkflowSnapshot({ workflowName: "agentic-loop", runId, resourceId: "rc-room-r1", snapshot: snapshot(runId) })));
    await seedOwnerAndFence(pagedRunIds[0]!, true);

    // Crashed 0-day run (snapshot + unreleased owner + unretired fence) and completed 0-day run (leftover owner + retired fence, no snapshot).
    const crashedRun = "token-zero-rc-crashed/rep-1";
    await db.workflows.persistWorkflowSnapshot({ workflowName: "agentic-loop", runId: crashedRun, resourceId: "rc-room-r1", snapshot: snapshot(crashedRun) });
    await seedOwnerAndFence(crashedRun, false);
    const doneRun = "token-zero-rc-done/rep-1";
    await seedOwnerAndFence(doneRun, true);

    // Protected pending-card 0-day run, busy-turn 0-day run, non-0-day run, and post-sweep-start 0-day run: all must stay untouched.
    const protectedRun = "token-zero-rc-protected/rep-1";
    const busyRun = "token-zero-rc-busy/rep-1";
    const longRun = "token-long-rc-kept/rep-1";
    const freshRun = "token-zero-rc-fresh/rep-1";
    for (const runId of [protectedRun, busyRun, longRun, freshRun]) {
      await db.workflows.persistWorkflowSnapshot({ workflowName: "agentic-loop", runId, resourceId: "rc-room-r1", snapshot: snapshot(runId) });
      await seedOwnerAndFence(runId, runId === longRun);
    }

    // Move pre-sweep rows 10 seconds into the past and freshRun 60 seconds into the future so < started is deterministic.
    await db.sql.none(`update "${db.schema}".mastra_workflow_snapshot set "updatedAt" = now() - interval '10 seconds', "updatedAtZ" = now() - interval '10 seconds' where run_id <> $1`, [freshRun]);
    await db.sql.none(`update "${db.schema}".mastra_workflow_run_owners set "updatedAt" = (extract(epoch from now() - interval '10 seconds') * 1000)::bigint where "runId" <> $1`, [freshRun]);
    await db.sql.none(`update "${db.schema}".mastra_memory_run_fences set generation = (extract(epoch from now() - interval '10 seconds') * 1000)::bigint, "retiredAt" = case when "retiredAt" is null then null else (extract(epoch from now() - interval '10 seconds') * 1000)::bigint end where "runId" <> $1`, [freshRun]);
    await db.sql.none(`update "${db.schema}".mastra_workflow_snapshot set "updatedAt" = now() + interval '60 seconds', "updatedAtZ" = now() + interval '60 seconds' where run_id = $1`, [freshRun]);
    await db.sql.none(`update "${db.schema}".mastra_workflow_run_owners set "updatedAt" = (extract(epoch from now() + interval '60 seconds') * 1000)::bigint where "runId" = $1`, [freshRun]);
    await db.sql.none(`update "${db.schema}".mastra_memory_run_fences set generation = (extract(epoch from now() + interval '60 seconds') * 1000)::bigint where "runId" = $1`, [freshRun]);

    const turns: Turns = new Map([["token-zero-rc-busy", Promise.resolve()]]);
    const logs: Record<string, unknown>[] = [];
    const retentionForThread = (id: string): number => (id.startsWith("token-zero-rc-") ? 0 : 30);
    await sweepMemory({
      storage: db.storage,
      sql: db.sql,
      schema: db.schema,
      retentionDays: 30,
      retentionForThread,
      turns,
      log: (line) => { logs.push(line); },
      protectedThreads: () => Promise.resolve(new Set(["token-zero-rc-protected"])),
    });

    expect([
      await snapshotRows(db, "token-zero-rc-orphan"),
      await ownerRows(pagedRunIds[0]!),
      await fenceRows(pagedRunIds[0]!),
      await snapshotRows(db, "token-zero-rc-crashed"),
      await ownerRows(crashedRun),
      await fenceRows(crashedRun),
      await ownerRows(doneRun),
      await fenceRows(doneRun),
    ]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);

    for (const [threadId, runId] of [["token-zero-rc-protected", protectedRun], ["token-zero-rc-busy", busyRun], ["token-long-rc-kept", longRun], ["token-zero-rc-fresh", freshRun]] as const) {
      expect([await snapshotRows(db, threadId), await ownerRows(runId), await fenceRows(runId)]).toEqual([1, 1, 1]);
    }
    expect(swept(logs)).toEqual({
      event: "memory-swept",
      retentionDays: 30,
      threads: 0,
      messages: 0,
      snapshots: 103,
      kept: 2,
      durationMs: expect.any(Number) as unknown,
    });
    expect(logs.map((line) => line["event"])).toEqual(["memory-swept"]);
  });

  it("re-checks protectedThreads inside inTurn for 0-day threads, orphan snapshots, run owners, and memory fences when a card appears after sweep start", async () => {
    const db = await database();
    const seedOwnerAndFence = async (runId: string, retire: boolean) => {
      const claim = await db.workflows.claimRunOwnership({ runId, ownerId: "synthetic-owner", leaseMs: 1000 });
      if (!claim.acquired) throw new Error("ownership was not acquired");
      const fence = { runId, ownerId: claim.record.ownerId, generation: claim.record.generation };
      await db.memory.raiseRunFence(fence);
      if (retire) {
        await db.memory.retireRunFence(fence);
        await db.workflows.releaseRunOwnership(fence);
      }
    };
    const ownerRows = (runId: string) => db.count(`select count(*) as n from $schema.mastra_workflow_run_owners where "runId" = $1`, [runId]);
    const fenceRows = (runId: string) => db.count(`select count(*) as n from $schema.mastra_memory_run_fences where "runId" = $1`, [runId]);

    const handoffThread = "token-zero-rc-toctou-thread";
    const resourceId = "rc-room-r1";
    await db.memory.saveThread({ thread: { id: handoffThread, resourceId, title: "Synthetic handoff thread", metadata: { roomId: "r1" }, createdAt: new Date(), updatedAt: new Date() } });
    await db.memory.saveMessages({
      messages: [{
        id: randomUUID(), threadId: handoffThread, resourceId, role: "user" as const, type: "v2", createdAt: new Date(),
        content: { format: 2 as const, parts: [{ type: "text" as const, text: "Synthetic handoff message" }] },
      }],
    });
    await db.sql.none(`update "${db.schema}".mastra_threads set "updatedAt" = now() - interval '10 seconds', "updatedAtZ" = now() - interval '10 seconds' where id = $1`, [handoffThread]);

    const handoffOrphanThread = "token-zero-rc-toctou-orphan";
    const handoffOrphanRun = `${handoffOrphanThread}/rep-1`;
    await db.workflows.persistWorkflowSnapshot({ workflowName: "agentic-loop", runId: handoffOrphanRun, resourceId, snapshot: snapshot(handoffOrphanRun) });
    await seedOwnerAndFence(handoffOrphanRun, false);

    const handoffFenceThread = "token-zero-rc-toctou-fence";
    const handoffFenceRun = `${handoffFenceThread}/rep-1`;
    await seedOwnerAndFence(handoffFenceRun, true);

    await db.sql.none(`update "${db.schema}".mastra_workflow_snapshot set "updatedAt" = now() - interval '10 seconds', "updatedAtZ" = now() - interval '10 seconds'`);
    await db.sql.none(`update "${db.schema}".mastra_workflow_run_owners set "updatedAt" = (extract(epoch from now() - interval '10 seconds') * 1000)::bigint`);
    await db.sql.none(`update "${db.schema}".mastra_memory_run_fences set generation = (extract(epoch from now() - interval '10 seconds') * 1000)::bigint, "retiredAt" = case when "retiredAt" is null then null else (extract(epoch from now() - interval '10 seconds') * 1000)::bigint end`);

    let protectedCalls = 0;
    const logs: Record<string, unknown>[] = [];
    await sweepMemory({
      storage: db.storage,
      sql: db.sql,
      schema: db.schema,
      retentionDays: 30,
      retentionForThread: (id) => (id.startsWith("token-zero-rc-") ? 0 : 30),
      turns: new Map(),
      log: (line) => { logs.push(line); },
      protectedThreads: () => {
        protectedCalls += 1;
        return Promise.resolve(protectedCalls === 1 ? new Set<string>() : new Set([handoffThread, handoffOrphanThread, handoffFenceThread]));
      },
    });

    expect(protectedCalls).toBe(4);
    expect([
      await threadRows(db, handoffThread),
      await messageRows(db, handoffThread),
      await snapshotRows(db, handoffOrphanThread),
      await ownerRows(handoffOrphanRun),
      await fenceRows(handoffOrphanRun),
      await ownerRows(handoffFenceRun),
      await fenceRows(handoffFenceRun),
    ]).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(swept(logs)).toMatchObject({ event: "memory-swept", retentionDays: 30, threads: 0, messages: 0, snapshots: 0, kept: 3 });
  });

  it("suspends and approves a 0-day no-Memory agent across a fresh PostgresStore client and fresh Agent with zero memory threads and zero remaining workflow runs", async () => {
    const db = await database();
    const team = loadTeam(teamsDir, "default-seat");
    const executed: string[] = [];
    const cardedTool = createTool({
      id: "synthetic_pg_action",
      description: "Synthetic Postgres carded action.",
      inputSchema: z.object({ item: z.string() }),
      requireApproval: true,
      execute: (input) => {
        executed.push(input.item);
        return Promise.resolve({ ok: true, item: input.item });
      },
    });
    const replies: Record<string, unknown>[] = [];
    const fetchImpl = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      replies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
      return Promise.resolve(new Response("{}"));
    };
    const makeAgent = (storage: Db["storage"], steps: Step[]) => createAgent({
      team,
      model: scriptedModel(steps).model as unknown as MastraModelConfig,
      storage,
      tools: { synthetic_pg_action: cardedTool },
      maxSteps: 4,
      memoryEnabled: false,
      today: () => "2026-12-08",
    });
    const baseDeps = {
      appUrl: "http://app.invalid",
      secret: "synthetic-shared-value",
      fetch: fetchImpl,
      maxSteps: 4,
      deadlineMs: 20_000,
      flushMs: 0,
      retryDelaysMs: [],
      linkHosts: new Set<string>(),
      log: () => undefined,
    };
    const scope: MemoryScope = { thread: "token-zero-rc-pg-approve", resource: "rc-room-r1", runId: "token-zero-rc-pg-approve/rep-1" };
    const question = { replyId: "rep-1", roomId: "r1", threadId: "pg-approve", question: "Run pg-alpha.", user: { id: "u-1", username: "jade" } };

    const pausedCalls: { requests: readonly ApprovalRequest[]; memory: MemoryScope }[] = [];
    expect(await answer({
      ...baseDeps,
      agent: makeAgent(db.storage, [{ toolCalls: [{ name: "synthetic_pg_action", input: { item: "pg-alpha" } }] }]),
      memoryScope: scope,
      approvals: { paused: (requests, memory) => { pausedCalls.push({ requests, memory }); return Promise.resolve(); } },
    }, question)).toBeUndefined();
    expect(pausedCalls).toHaveLength(1);
    expect(executed).toEqual([]);
    expect(await snapshotRows(db, scope.thread)).toBeGreaterThan(0);
    expect(await db.count(`select count(*) as n from $schema.mastra_threads`)).toBe(0);

    // Open a completely fresh PostgresStore client on the same schema and a fresh Agent instance.
    const fresh = await stores.database(db.schema);
    expect(await answer({
      ...baseDeps,
      agent: makeAgent(fresh.storage, [{ text: "Approved pg-alpha across Postgres clients." }]),
      memoryScope: scope,
      approvals: {
        paused: () => Promise.resolve(),
        resume: { toolCallId: pausedCalls[0]!.requests[0]!.toolCallId, approved: true },
      },
    }, question)).toBeUndefined();

    expect(executed).toEqual(["pg-alpha"]);
    expect(replies.at(-1)).toMatchObject({ done: true, text: expect.stringContaining("Approved pg-alpha across Postgres clients.") as unknown });
    expect(await db.count(`select count(*) as n from $schema.mastra_threads`)).toBe(0);
    expect(await db.count(`select count(*) as n from $schema.mastra_messages`)).toBe(0);
    expect(await db.count(`select count(*) as n from $schema.mastra_workflow_snapshot`)).toBe(0);
    const freshWorkflows = await fresh.storage.getStore("workflows");
    expect((await freshWorkflows!.listWorkflowRuns({ summary: true })).runs).toEqual([]);
  });

  it("suspends and declines a 0-day no-Memory agent across a fresh PostgresStore client with zero executions, zero memory threads, and zero remaining workflow runs", async () => {
    const db = await database();
    const team = loadTeam(teamsDir, "default-seat");
    const executed: string[] = [];
    const cardedTool = createTool({
      id: "synthetic_pg_decline",
      description: "Synthetic Postgres carded action for decline.",
      inputSchema: z.object({ item: z.string() }),
      requireApproval: true,
      execute: (input) => {
        executed.push(input.item);
        return Promise.resolve({ ok: true, item: input.item });
      },
    });
    const replies: Record<string, unknown>[] = [];
    const fetchImpl = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      replies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
      return Promise.resolve(new Response("{}"));
    };
    const makeAgent = (storage: Db["storage"], steps: Step[]) => createAgent({
      team,
      model: scriptedModel(steps).model as unknown as MastraModelConfig,
      storage,
      tools: { synthetic_pg_decline: cardedTool },
      maxSteps: 4,
      memoryEnabled: false,
      today: () => "2026-12-08",
    });
    const baseDeps = {
      appUrl: "http://app.invalid",
      secret: "synthetic-shared-value",
      fetch: fetchImpl,
      maxSteps: 4,
      deadlineMs: 20_000,
      flushMs: 0,
      retryDelaysMs: [],
      linkHosts: new Set<string>(),
      log: () => undefined,
    };
    const scope: MemoryScope = { thread: "token-zero-rc-pg-decline", resource: "rc-room-r1", runId: "token-zero-rc-pg-decline/rep-1" };
    const question = { replyId: "rep-1", roomId: "r1", threadId: "pg-decline", question: "Run pg-beta.", user: { id: "u-1", username: "jade" } };

    const pausedCalls: { requests: readonly ApprovalRequest[]; memory: MemoryScope }[] = [];
    expect(await answer({
      ...baseDeps,
      agent: makeAgent(db.storage, [{ toolCalls: [{ name: "synthetic_pg_decline", input: { item: "pg-beta" } }] }]),
      memoryScope: scope,
      approvals: { paused: (requests, memory) => { pausedCalls.push({ requests, memory }); return Promise.resolve(); } },
    }, question)).toBeUndefined();
    expect(pausedCalls).toHaveLength(1);
    expect(executed).toEqual([]);

    const fresh = await stores.database(db.schema);
    expect(await answer({
      ...baseDeps,
      agent: makeAgent(fresh.storage, [{ text: "Declined pg-beta on Postgres." }]),
      memoryScope: scope,
      approvals: {
        paused: () => Promise.resolve(),
        resume: { toolCallId: pausedCalls[0]!.requests[0]!.toolCallId, approved: false },
      },
    }, question)).toBeUndefined();

    expect(executed).toEqual([]);
    expect(replies.at(-1)).toMatchObject({ done: true, text: expect.stringContaining("Declined pg-beta on Postgres.") as unknown });
    expect(await db.count(`select count(*) as n from $schema.mastra_threads`)).toBe(0);
    expect(await db.count(`select count(*) as n from $schema.mastra_messages`)).toBe(0);
    expect(await db.count(`select count(*) as n from $schema.mastra_workflow_snapshot`)).toBe(0);
    const freshWorkflows = await fresh.storage.getStore("workflows");
    expect((await freshWorkflows!.listWorkflowRuns({ summary: true })).runs).toEqual([]);
  });
});

// ADR 0035: since Mastra 1.80 a failed model call leaves an error part in the
// thread's memory with the provider's message, response body and reason. A
// provider can echo the prompt there, as OpenRouter's moderation error does
// with the flagged input.
describe.skipIf(url === undefined)("a failed model call in a thread's memory on Postgres", () => {
  const flagged = "Cobalt Harbor's admin jade.doe@cobalt-harbor.example says push stopped";
  /** The error the AI SDK throws for OpenRouter's moderation refusal, with a synthetic flagged input. */
  const moderation = () => Object.assign(new Error(`Flagged input: ${flagged}`), {
    name: "AI_APICallError", statusCode: 403, isRetryable: false,
    responseBody: JSON.stringify({ error: { code: 403, message: "Flagged input", metadata: { reasons: ["synthetic"], flagged_input: flagged } } }),
    responseHeaders: { "x-request-id": "req-synthetic" }, requestBodyValues: { model: "openai/gpt-6-luna" },
  });
  const stored = async (db: Db, threadId: string) => (await db.sql.manyOrNone<{ role: string; content: string }>(`select role, content from "${db.schema}".mastra_messages where thread_id = $1 order by "createdAt"`, [threadId]));

  it("keeps the failure's class and status, and none of the provider's text", async () => {
    const db = await database();
    const svc = await service(db, new Map(), { fails: moderation() });
    svc.release();
    expect((await svc.ask("failed-1", "room-1")).status).toBe(202);
    await svc.done;
    expect(svc.replies.at(-1)).toMatchObject({ error: "I failed: provider error (HTTP 403). That's on the model's side; ask again in a minute." });
    // Mastra saves the turn after the stream ends, a moment after the reply.
    const threadId = memoryThreadId("failed-1");
    const until = Date.now() + 5000;
    while ((await stored(db, threadId)).length < 2 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));

    const rows = await stored(db, threadId);
    expect(rows.map((row) => row.role)).toEqual(["user", "assistant"]);
    const parts = rows.flatMap((row) => (JSON.parse(row.content) as { parts: { type: string }[] }).parts);
    expect(parts.filter((part) => part.type === "error")).toEqual([{ type: "error", error: { name: "AI_APICallError", message: "The provider's error text is not kept.", statusCode: 403 }, createdAt: expect.any(Number) as unknown }]);
    expect(JSON.stringify(rows)).not.toMatch(/cobalt|flagged|req-synthetic|gpt-6/i);
  });

  it("does not let a follow-up cite what a stored provider error said", async () => {
    const db = await database();
    // A turn saved by Mastra 1.81 before bareProviderErrors: the provider's body names a link no tool returned.
    const threadId = await conversation(db, "cited-1", "room-1", 1);
    const link = "https://github.com/RocketChat/Rocket.Chat/issues/31337";
    const said = `Invalid content near ${link} in the prompt`;
    const error = { name: "AI_APICallError", message: said, statusCode: 400, responseBody: JSON.stringify({ error: { message: said } }), reason: said };
    await db.memory.saveMessages({ messages: [{ id: randomUUID(), threadId, resourceId: "rc-room-room-1", role: "assistant", type: "v2", createdAt: new Date(), content: { format: 2, parts: [{ type: "error", error }] } }] });
    const svc = await service(db, new Map(), { answer: `See ${link} for the cause.` });
    svc.release();
    expect((await svc.ask("cited-1", "room-1")).status).toBe(202);
    await svc.done;

    expect(svc.replies.at(-1)).toMatchObject({ done: true, text: expect.stringContaining(`${link}\` _(unverified)_`) as unknown });
  });
});
