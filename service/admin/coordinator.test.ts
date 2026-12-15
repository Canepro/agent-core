import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { until } from "../test/until.ts";
import { adminCoordinator, type ChangeCaller, ChangeRefused, type Coordinator, type DocumentSpec, type Published, type PublishOutcome } from "./coordinator.ts";
import type { DocumentKind } from "./narrowing.ts";
import { type AdminStore, commitEntry, type ConfigNamespace, postgresAdminStore, readEntry } from "./store.ts";

// The admin-change coordinator's boundary (design section 3, binding rulings 1, 2 and 4), on a real Postgres schema
// with appliers this file controls: overlapping writers, a publish that fails, a restart after a commit that never
// published, a write that both narrows and widens, a relay app raise past the operator's ceiling, and an answer that
// spans a change. Postgres cases run on AGENT_CORE_TEST_DATABASE_URL, each in its own schema. All data is synthetic.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 6 });
const schemas: string[] = [];
afterAll(async () => {
  if (pool === undefined) return;
  for (const schema of schemas) await pool.query(`drop schema if exists "${schema}" cascade`);
  await pool.end();
});

const database = (): pg.Pool => { if (pool === undefined) throw new Error("no database"); return pool; };
const operator: ChangeCaller = { class: 1, by: { kind: "operator-token", id: "root" }, surface: "cli" };
const app: ChangeCaller = { class: 2, by: { kind: "rc-admin", id: "synthetic-admin-1" }, surface: "rc-modal", log: { actorKind: "app", actor: "k-synthetic" } };
const file: ChangeCaller = { class: "file", by: { kind: "bootstrap", id: "engine" }, surface: "bootstrap" };

/** An applier whose next publish this test decides: apply, refuse, throw, or never answer (a process that died). */
function applier() {
  type Mode = "ok" | "refuse" | "throw" | "hang";
  const calls: Published[] = [];
  let fallback: Mode = "ok";
  const once: Mode[] = [];
  let gate: Promise<void> | undefined;
  return {
    calls,
    /** Every publish from now on. */
    set(next: Mode) { fallback = next; },
    /** Only the next publish. */
    once(next: Mode) { once.push(next); },
    /** The next publish waits until the returned release is called. */
    block(): () => void { let release = (): void => undefined; gate = new Promise((done) => { release = done; }); return release; },
    publish: async (snapshot: Published): Promise<PublishOutcome> => {
      calls.push(snapshot);
      if (gate !== undefined) { const wait = gate; gate = undefined; await wait; }
      const mode = once.shift() ?? fallback;
      if (mode === "throw") throw new Error("synthetic-applier-fault");
      if (mode === "hang") return new Promise(() => undefined);
      return mode === "refuse" ? { outcome: "refused", code: "synthetic-refusal" } : { outcome: "applied" };
    },
  };
}
type Applier = ReturnType<typeof applier>;
const doc = (name: string, kind: DocumentKind, namespace: ConfigNamespace, key: string, apply: Applier): DocumentSpec => ({
  name, kind, namespace, key, publish: apply.publish,
  prepare: (payload) => typeof payload === "object" && payload !== null && !Array.isArray(payload) ? { ok: true, payload } : { ok: false, code: "invalid-document", fields: [""] },
});

async function installation(names: readonly (readonly [string, DocumentKind, ConfigNamespace, string])[], existing?: string) {
  if (pool === undefined) throw new Error("no database");
  let schema = existing;
  if (schema === undefined) {
    schema = `admin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    schemas.push(schema);
    await pool.query(`create schema "${schema}"`);
  }
  const real: AdminStore = postgresAdminStore(pool, schema);
  await real.init();
  /** While `down`, every fenced write fails as a lost database would. */
  const database = { down: false };
  const store: AdminStore = { ...real, withFence: (work) => database.down ? Promise.reject(new Error("synthetic-database-down")) : real.withFence(work) };
  const appliers = new Map(names.map(([name]) => [name, applier()] as const));
  const log: Record<string, unknown>[] = [];
  const stopped: string[] = [];
  const coordinator: Coordinator = adminCoordinator({
    store, db: pool, log: (line) => { log.push(line); }, onStop: (document, reason) => { stopped.push(`${document}:${reason}`); },
    documents: names.map(([name, kind, namespace, key]) => doc(name, kind, namespace, key, appliers.get(name) ?? applier())),
  });
  await coordinator.start();
  /** The audit rows for one document key, each as `action outcome reason`, in a stable order. */
  const audit = async (key: string): Promise<string[]> => {
    const { rows } = await pool.query<{ action: string; outcome: string; reason_code: string | null }>(`select action, outcome, reason_code from "${schema}".admin_audit_events where target_key = $1`, [key]);
    return rows.map((row) => `${row.action} ${row.outcome} ${row.reason_code ?? "-"}`).sort();
  };
  return { schema, store, database, coordinator, log, stopped, audit, apply: (name: string): Applier => appliers.get(name) ?? applier() };
}
const put = (payload: unknown) => () => payload;

const budgets = ["host.budgets", "host.budgets", "host", "budgets"] as const;
const slotsDoc = ["host.slots", "host.slots", "host", "slots"] as const;
const actions = ["host.connector_actions", "host.connector_actions", "host", "connector_actions"] as const;
const ceilings = ["host.ceilings", "host.ceilings", "host", "ceilings"] as const;

describe.skipIf(pool === undefined)("admin-change coordinator", () => {
  it("never loses an accepted revision when writers overlap, a file reconcile among them, or when the row moved under it", async () => {
    const { schema, coordinator, apply } = await installation([budgets]);
    expect(await coordinator.change({ document: "host.budgets", next: put({ dailyBudgetNanoUsd: 9_000_000_000 }), caller: file, action: "import" })).toMatchObject({ ok: true, revision: 1 });
    const seen: unknown[] = [];
    const release = apply("host.budgets").block();
    // Writer A's publish is still running when writer B (a SIGHUP reconcile) and writer C (stale If-Match) arrive.
    const a = coordinator.change({ document: "host.budgets", next: (cur) => ({ ...(cur as object), dailyBudgetNanoUsd: 5_000_000_000 }), ifRevision: 1, caller: operator, action: "host-budgets-put" });
    const between = coordinator.snapshot("host.budgets");
    const b = coordinator.change({ document: "host.budgets", next: (cur) => { seen.push(cur); return { ...(cur as object), maxAgentDailyBudgetNanoUsd: 1_000_000_000 }; }, caller: file, action: "reconcile" });
    const c = coordinator.change({ document: "host.budgets", next: put({ dailyBudgetNanoUsd: 1 }), ifRevision: 1, caller: operator, action: "host-budgets-put" });
    release();
    expect(await a).toMatchObject({ ok: true, revision: 2 });
    expect(await b).toMatchObject({ ok: true, revision: 3 });
    expect(await c).toMatchObject({ ok: false, status: 409, code: "revision-conflict", revision: 3 });
    expect(await between).toEqual({ revision: 2, payload: { dailyBudgetNanoUsd: 5_000_000_000 } });
    expect(seen).toEqual([{ dailyBudgetNanoUsd: 5_000_000_000 }]);
    // Another writer moves the row behind the coordinator: the compare-and-swap refuses, and that row's payload stays.
    await database().query(`update "${schema}".admin_config_entries set revision = revision + 1, payload_json = '{"dailyBudgetNanoUsd": 7}'::jsonb where namespace = 'host' and entry_key = 'budgets'`);
    expect(await coordinator.change({ document: "host.budgets", next: (cur) => ({ ...(cur as object), dailyBudgetNanoUsd: 2 }), caller: operator, action: "host-budgets-put" })).toMatchObject({ ok: false, code: "revision-conflict", revision: 4 });
    const row = await readEntry(database(), schema, "host", "budgets");
    expect(row).toMatchObject({ revision: 4, payload: { dailyBudgetNanoUsd: 7 } });
    // That row was never checked here, so it is held for the operator rather than built over or published; only its
    // narrowing part (the lower budget, met with the good revision) runs and becomes good (decision 622).
    expect(coordinator.health().held).toEqual([{ document: "host.budgets", revision: 4, reason: "publish-interrupted", stopped: false }]);
    expect(await coordinator.change({ document: "host.budgets", next: (cur) => ({ ...(cur as object), dailyBudgetNanoUsd: 6_000_000_000 }), ifRevision: 4, caller: operator, action: "host-budgets-put" })).toMatchObject({ ok: false, code: "admin-change-held" });
    expect((await readEntry(database(), schema, "host", "budgets@good"))?.payload).toEqual({ revision: 3, payload: { dailyBudgetNanoUsd: 7, maxAgentDailyBudgetNanoUsd: 1_000_000_000 } });
  });

  it("holds only the document whose publish failed, republishes its good revision, refuses widening, and lets a narrowing write through", async () => {
    const { coordinator, apply, audit, stopped } = await installation([actions, slotsDoc]);
    await coordinator.change({ document: "host.connector_actions", next: put({ enabled: false }), caller: file, action: "import" });
    await coordinator.change({ document: "host.slots", next: put({ maxInFlight: 4, maxInFlightPerAgent: 2, maxQueuedPerAgent: 4 }), caller: file, action: "import" });
    const actionsApplier = apply("host.connector_actions");
    const original = actionsApplier.calls.length;
    // The fault hits the new revision only: the republish of the good one is applied.
    actionsApplier.once("throw");
    const turnOn = coordinator.change({ document: "host.connector_actions", next: put({ enabled: true }), ifRevision: 1, caller: operator, action: "host-actions-put" });
    expect(await turnOn).toMatchObject({ ok: false, status: 503, code: "admin-publish-failed", revision: 2 });
    const published = actionsApplier.calls.slice(original).map((call) => call.payload);
    expect(published).toEqual([{ enabled: true }, { enabled: false }]);
    expect(coordinator.current("host.connector_actions")).toEqual({ enabled: false });
    expect(coordinator.health().held).toEqual([{ document: "host.connector_actions", revision: 2, reason: "publish-threw", stopped: false }]);
    // Widening the held document waits for the operator; the other document carries on.
    expect(await coordinator.change({ document: "host.connector_actions", next: put({ enabled: true }), ifRevision: 2, caller: operator, action: "host-actions-put" })).toMatchObject({ ok: false, status: 409, code: "admin-change-held" });
    expect(await coordinator.change({ document: "host.slots", next: put({ maxInFlight: 6, maxInFlightPerAgent: 2, maxQueuedPerAgent: 4 }), ifRevision: 1, caller: operator, action: "host-slots-put" })).toMatchObject({ ok: true, revision: 2 });
    // A narrowing write, from the relay app, is built from the good revision, supersedes the held one and clears the hold.
    const built: unknown[] = [];
    expect(await coordinator.change({ document: "host.connector_actions", next: (cur) => { built.push(cur); return { enabled: false }; }, ifRevision: 2, caller: app, action: "host-actions-put", condition: "ceiling" })).toMatchObject({ ok: true, applied: true, revision: 3, change: "same" });
    expect(built).toEqual([{ enabled: false }]);
    expect(coordinator.health().held).toEqual([]);
    expect(await audit("connector_actions")).toEqual(["hold refused publish-threw", "host-actions-put applied -", "host-actions-put applied -", "import applied -", "superseded applied publish-threw"]);
    // When the good revision cannot be published again either, the document stops and says so.
    actionsApplier.set("refuse");
    expect(await coordinator.change({ document: "host.connector_actions", next: put({ enabled: true }), caller: operator, action: "host-actions-put" })).toMatchObject({ ok: false, code: "admin-publish-failed" });
    expect(coordinator.health().held).toEqual([{ document: "host.connector_actions", revision: 4, reason: "good-republish-failed", stopped: true }]);
    expect(stopped).toEqual(["host.connector_actions:good-republish-failed"]);
  });

  it("puts the good revision back, or stops the document, even when the database fails while recording the hold", async () => {
    const { schema, database: db, coordinator, apply, stopped } = await installation([actions, slotsDoc]);
    await coordinator.change({ document: "host.connector_actions", next: put({ enabled: false }), caller: file, action: "import" });
    await coordinator.change({ document: "host.slots", next: put({ maxInFlight: 4, maxInFlightPerAgent: 2, maxQueuedPerAgent: 4 }), caller: file, action: "import" });
    /** Commits `payload`, then loses the database while its publish fails with `faults`, and brings the database back. */
    const failWhileDown = async (document: string, payload: unknown, faults: ("throw" | "refuse")[]) => {
      const one = apply(document);
      const before = one.calls.length;
      for (const fault of faults) one.once(fault);
      const release = one.block();
      const result = coordinator.change({ document, next: put(payload), caller: operator, action: "put" });
      await until(() => one.calls.length > before, "the publish call");
      db.down = true;
      release();
      const settled = await result;
      db.down = false;
      return { settled, published: one.calls.slice(before).map((call) => call.payload) };
    };
    // The applier throws part way through and the hold cannot be written: the good revision still goes back.
    const actionsRun = await failWhileDown("host.connector_actions", { enabled: true }, ["throw"]);
    expect(actionsRun.settled).toMatchObject({ ok: false, status: 503, code: "admin-publish-failed", revision: 2 });
    expect(actionsRun.published).toEqual([{ enabled: true }, { enabled: false }]);
    expect(coordinator.current("host.connector_actions")).toEqual({ enabled: false });
    expect(await readEntry(database(), schema, "host", "connector_actions@held")).toBeUndefined();
    // When the good revision cannot go back either, the document stops and /healthz says so, with no record written.
    const slotsRun = await failWhileDown("host.slots", { maxInFlight: 6, maxInFlightPerAgent: 2, maxQueuedPerAgent: 4 }, ["throw", "refuse"]);
    expect(slotsRun.settled).toMatchObject({ ok: false, code: "admin-publish-failed" });
    expect(stopped).toEqual(["host.slots:good-republish-failed"]);
    expect(coordinator.health().held).toEqual([
      { document: "host.connector_actions", revision: 2, reason: "publish-threw", stopped: false },
      { document: "host.slots", revision: 2, reason: "good-republish-failed", stopped: true },
    ]);
  });

  it("refuses a retry of a hold whose document another writer moved, and holds the row as it is now", async () => {
    const { schema, store, coordinator, apply } = await installation([actions]);
    await coordinator.change({ document: "host.connector_actions", next: put({ enabled: false }), caller: file, action: "import" });
    apply("host.connector_actions").once("throw");
    await coordinator.change({ document: "host.connector_actions", next: put({ enabled: true }), caller: operator, action: "host-actions-put" });
    expect(coordinator.health().held).toEqual([{ document: "host.connector_actions", revision: 2, reason: "publish-threw", stopped: false }]);
    // Another fenced writer moves the document from revision 2 to 3.
    await store.withFence((tx) => commitEntry(tx, schema, "host", "connector_actions", 2, { enabled: true }, "admin-api", operator.by));
    const before = apply("host.connector_actions").calls.length;
    expect(await coordinator.resolve("host.connector_actions", "retry", 2, operator)).toMatchObject({ ok: false, status: 409, code: "revision-conflict", revision: 3 });
    expect(apply("host.connector_actions").calls.slice(before).map((call) => call.payload)).toEqual([{ enabled: false }]);
    expect(coordinator.current("host.connector_actions")).toEqual({ enabled: false });
    expect(coordinator.health().held).toEqual([{ document: "host.connector_actions", revision: 3, reason: "publish-interrupted", stopped: false }]);
    expect((await readEntry(database(), schema, "host", "connector_actions@held"))?.payload).toEqual({ revision: 3, reason: "publish-interrupted" });
  });

  it("after a crash between commit and publish, restarts with a narrowing change kept and a widening one held", async () => {
    const first = await installation([actions, slotsDoc]);
    await first.coordinator.change({ document: "host.connector_actions", next: put({ enabled: true }), caller: file, action: "import" });
    await first.coordinator.change({ document: "host.slots", next: put({ maxInFlight: 4, maxInFlightPerAgent: 2, maxQueuedPerAgent: 4 }), caller: file, action: "import" });
    // "Actions off" and a slots raise both commit, then the process dies before either publish returns.
    first.apply("host.connector_actions").set("hang");
    first.apply("host.slots").set("hang");
    void first.coordinator.change({ document: "host.connector_actions", next: put({ enabled: false }), ifRevision: 1, caller: operator, action: "host-actions-put" });
    await until(async () => (await readEntry(database(), first.schema, "host", "connector_actions"))?.revision === 2, "the actions commit", 5000);
    const second = await installation([actions, slotsDoc], first.schema);
    expect(second.coordinator.current("host.connector_actions")).toEqual({ enabled: false });
    expect(second.apply("host.connector_actions").calls.map((call) => [call.revision, call.payload])).toEqual([[2, { enabled: false }]]);
    expect((await readEntry(database(), first.schema, "host", "connector_actions@good"))?.payload).toEqual({ revision: 2, payload: { enabled: false } });
    expect(second.coordinator.health().held).toEqual([]);
    second.apply("host.slots").set("hang");
    void second.coordinator.change({ document: "host.slots", next: put({ maxInFlight: 16, maxInFlightPerAgent: 2, maxQueuedPerAgent: 4 }), ifRevision: 1, caller: operator, action: "host-slots-put" });
    await until(async () => (await readEntry(database(), first.schema, "host", "slots"))?.revision === 2, "the slots commit", 5000);
    const third = await installation([actions, slotsDoc], first.schema);
    expect(third.coordinator.current("host.slots")).toEqual({ maxInFlight: 4, maxInFlightPerAgent: 2, maxQueuedPerAgent: 4 });
    expect(third.coordinator.health().held).toEqual([{ document: "host.slots", revision: 2, reason: "publish-interrupted", stopped: false }]);
    expect(third.coordinator.current("host.connector_actions")).toEqual({ enabled: false });
  });

  it("refuses a write that both narrows and widens, and takes its two parts one at a time", async () => {
    const { coordinator } = await installation([["host.peers", "host.peers", "host", "peers"]]);
    const peer = (username: string) => ({ username, userId: `u-${username}`, scope: "synthetic" });
    await coordinator.change({ document: "host.peers", next: put({ peers: [peer("scout.bot"), peer("leak.bot")] }), caller: file, action: "import" });
    expect(await coordinator.change({ document: "host.peers", next: put({ peers: [peer("scout.bot"), peer("new.bot")] }), ifRevision: 1, caller: operator, action: "peers-put" })).toMatchObject({ ok: false, status: 409, code: "mixed-change" });
    expect(await coordinator.change({ document: "host.peers", next: put({ peers: [peer("scout.bot"), peer("new.bot")] }), ifRevision: 1, caller: app, action: "peers-put" })).toMatchObject({ ok: false, code: "mixed-change" });
    expect(coordinator.current("host.peers")).toEqual({ peers: [peer("scout.bot"), peer("leak.bot")] });
    expect(await coordinator.change({ document: "host.peers", next: put({ peers: [peer("scout.bot")] }), ifRevision: 1, caller: app, action: "peers-put" })).toMatchObject({ ok: true, change: "narrows", revision: 2 });
    // A relay app widening must name the allowlist rule that admitted it; one that names none is refused.
    expect(await coordinator.change({ document: "host.peers", next: put({ peers: [peer("scout.bot"), peer("new.bot")] }), ifRevision: 2, caller: app, action: "peers-put" })).toMatchObject({ ok: false, status: 403, code: "operator-token-required" });
    expect(await coordinator.change({ document: "host.peers", next: put({ peers: [peer("scout.bot"), peer("new.bot")] }), ifRevision: 2, caller: app, action: "peers-put", condition: "allowlisted" })).toMatchObject({ ok: true, change: "widens", revision: 3 });
  });

  it("refuses a relay app raise past the operator's ceiling, through any bounded field or unit, checked inside the queue", async () => {
    const { coordinator } = await installation([budgets, slotsDoc, actions, ceilings]);
    const usd = 1_000_000_000;
    await coordinator.change({ document: "host.ceilings", next: put({ dailyBudgetNanoUsd: 10 * usd, slots: 8, connectorActions: "deny" }), caller: file, action: "import" });
    await coordinator.change({ document: "host.budgets", next: put({ dailyBudgetNanoUsd: 5 * usd, maxAgentDailyBudgetNanoUsd: 2 * usd }), caller: file, action: "import" });
    await coordinator.change({ document: "host.slots", next: put({ maxInFlight: 4, maxInFlightPerAgent: 2, maxQueuedPerAgent: 4 }), caller: file, action: "import" });
    await coordinator.change({ document: "host.connector_actions", next: put({ enabled: false }), caller: file, action: "import" });
    const chat = (document: string, payload: unknown) => coordinator.change({ document, next: put(payload), caller: app, action: "host-put", condition: "ceiling" });
    for (const raise of [
      { dailyBudgetNanoUsd: 11 * usd, maxAgentDailyBudgetNanoUsd: 2 * usd },
      { dailyBudgetUsd: "10.000000001", maxAgentDailyBudgetNanoUsd: 2 * usd },
      { dailyBudgetNanoUsd: 5 * usd, maxAgentDailyBudgetUsd: "11" },
      { dailyBudgetNanoUsd: 6 * usd },
      { dailyBudgetNanoUsd: 6 * usd, maxAgentDailyBudgetNanoUsd: 2 * usd, maxAgentDailyBudgetUsd: "2" },
    ]) expect(await chat("host.budgets", raise), JSON.stringify(raise)).toMatchObject({ ok: false, status: 403, code: "ceiling-exceeded" });
    expect(await chat("host.slots", { maxInFlight: 8, maxInFlightPerAgent: 2, maxQueuedPerAgent: 9 })).toMatchObject({ ok: false, code: "ceiling-exceeded" });
    expect(await chat("host.slots", { maxInFlight: 8, maxInFlightPerAgent: 8 })).toMatchObject({ ok: false, code: "ceiling-exceeded" });
    expect(await chat("host.connector_actions", { enabled: true })).toMatchObject({ ok: false, code: "ceiling-exceeded" });
    expect(await chat("host.ceilings", { dailyBudgetNanoUsd: 0, slots: 8, connectorActions: "deny" })).toMatchObject({ ok: false, status: 403, code: "operator-token-required" });
    // The operator lowers the ceiling while a raise to the old one waits in the queue: the raise meets the new ceiling.
    const lower = coordinator.change({ document: "host.ceilings", next: put({ dailyBudgetNanoUsd: 5.5 * usd, slots: 8, connectorActions: "deny" }), caller: operator, action: "ceilings-put" });
    const raise = chat("host.budgets", { dailyBudgetNanoUsd: 8 * usd, maxAgentDailyBudgetNanoUsd: 2 * usd });
    expect(await lower).toMatchObject({ ok: true });
    expect(await raise).toMatchObject({ ok: false, code: "ceiling-exceeded" });
    expect(await chat("host.budgets", { dailyBudgetUsd: "5.5", maxAgentDailyBudgetUsd: "5.5" })).toMatchObject({ ok: true, change: "widens" });
    expect(await chat("host.budgets", { dailyBudgetNanoUsd: 1 * usd, maxAgentDailyBudgetUsd: "5.5" })).toMatchObject({ ok: true, change: "narrows" });
    expect(await chat("host.slots", { maxInFlight: 8, maxInFlightPerAgent: 8, maxQueuedPerAgent: 8 })).toMatchObject({ ok: true });
    // The ceiling governs raises only: a chat write may never make a bounded field unlimited, but a narrowing write
    // goes through even when a field keeps the unlimited value it already had; a raise still needs every field bounded.
    expect(await chat("host.budgets", { dailyBudgetNanoUsd: 1 * usd })).toMatchObject({ ok: false, code: "ceiling-exceeded" });
    await coordinator.change({ document: "host.budgets", next: put({ dailyBudgetNanoUsd: 1 * usd }), caller: file, action: "reconcile" });
    expect(await chat("host.budgets", { dailyBudgetNanoUsd: 0.5 * usd })).toMatchObject({ ok: true, change: "narrows" });
    expect(await chat("host.budgets", { dailyBudgetNanoUsd: 1 * usd })).toMatchObject({ ok: false, code: "ceiling-exceeded" });
    expect(await coordinator.change({ document: "host.connector_actions", next: put({ enabled: true }), caller: operator, action: "host-put" })).toMatchObject({ ok: true });
  });

  it("keeps a running answer's settings through a widening change, and withdraws a tool from it at its next call", async () => {
    const { coordinator } = await installation([["agent_override:a1", "agent_override", "agent_override", "a1"]]);
    await coordinator.change({ document: "agent_override:a1", next: put({ tools: ["docs_search", "web_search"] }), caller: operator, action: "override-put" });
    const answer = coordinator.answer();
    const may = (tool: string): boolean => answer.allows("agent_override:a1", (payload) => Array.isArray((payload as { tools?: unknown }).tools) && ((payload as { tools: string[] }).tools).includes(tool));
    expect([may("docs_search"), may("web_search"), may("jira_search")]).toEqual([true, true, false]);
    expect(await coordinator.change({ document: "agent_override:a1", next: put({ tools: ["docs_search", "web_search", "jira_search"] }), caller: operator, action: "override-put" })).toMatchObject({ ok: true, change: "widens" });
    expect([may("docs_search"), may("web_search"), may("jira_search")]).toEqual([true, true, false]);
    expect(await coordinator.change({ document: "agent_override:a1", next: put({ tools: ["docs_search", "jira_search"] }), caller: operator, action: "override-put" })).toMatchObject({ ok: true, change: "narrows" });
    expect([may("docs_search"), may("web_search"), may("jira_search")]).toEqual([true, false, false]);
    expect(answer.started("agent_override:a1")).toEqual({ tools: ["docs_search", "web_search"] });
    // However many snapshots are published, the answer keeps one restriction, and a check reads it once.
    for (let i = 0; i < 20; i += 1) {
      await coordinator.change({ document: "agent_override:a1", next: put({ tools: ["docs_search", "web_search", "jira_search"] }), caller: operator, action: "override-put" });
      await coordinator.change({ document: "agent_override:a1", next: put({ tools: ["docs_search", "jira_search"] }), caller: operator, action: "override-put" });
    }
    const seen: unknown[] = [];
    expect(answer.allows("agent_override:a1", (payload) => { seen.push(payload); return true; })).toBe(true);
    expect(seen).toEqual([{ tools: ["docs_search"] }]);
    answer.end();
    const next = coordinator.answer();
    expect(next.allows("agent_override:a1", (payload) => (payload as { tools: string[] }).tools.includes("jira_search"))).toBe(true);
    next.end();
  });

  it("logs fixed admin-mutation refusals for stage and unpin failures, returns 503 on storage failure, and rolls back agent unpins on conflict", async () => {
    const a1 = ["agent:a1", "agent", "agent", "a1"] as const;
    const a2 = ["agent:a2", "agent", "agent", "a2"] as const;
    const { schema, coordinator, apply, log, audit } = await installation([a1, a2]);
    const pin = { name: "guide", sha256: "a".repeat(64) };
    const skillSpec = doc("skill:guide", "skill", "skill", "guide", applier());

    // Stage refusal returns 503, logs a safe fixed admin-mutation line, commits nothing, and drops the new spec.
    const stageRefused = await coordinator.change({
      document: "skill:guide", skillSpec, next: put({ name: "guide", sha256: pin.sha256 }), caller: operator, action: "skill-add",
      stage: () => Promise.reject(new ChangeRefused("skill-storage-unavailable", 503)),
    });
    expect(stageRefused).toEqual({ ok: false, status: 503, code: "skill-storage-unavailable" });
    expect(log).toContainEqual({ event: "admin-mutation", document: "skill:guide", outcome: "refused", code: "skill-storage-unavailable", actorKind: "class-1" });
    expect(await readEntry(database(), schema, "skill", "guide")).toBeUndefined();

    // Install skill and pin it on both agents.
    expect(await coordinator.change({ document: "skill:guide", skillSpec, next: put({ name: "guide", sha256: pin.sha256 }), caller: operator, action: "skill-add" })).toMatchObject({ ok: true, revision: 1 });
    expect(await coordinator.change({ document: "agent:a1", next: put({ addedSkills: [pin] }), caller: operator, action: "agent-create" })).toMatchObject({ ok: true, revision: 1 });
    expect(await coordinator.change({ document: "agent:a2", next: put({ addedSkills: [pin] }), caller: operator, action: "agent-create" })).toMatchObject({ ok: true, revision: 1 });

    const unpin = (_id: string, value: unknown): unknown => {
      const payload = value as { addedSkills?: { name: string; sha256: string }[] } | undefined;
      if (!payload?.addedSkills?.some((one) => one.name === "guide")) return undefined;
      return { ...payload, addedSkills: payload.addedSkills.filter((one) => one.name !== "guide") };
    };

    // A held affected agent refuses both dryRun and apply with a logged admin-change-held refusal.
    apply("agent:a2").once("refuse");
    expect(await coordinator.change({ document: "agent:a2", next: put({ addedSkills: [pin, { name: "other", sha256: "b".repeat(64) }] }), ifRevision: 1, caller: operator, action: "agent-set" })).toMatchObject({ ok: false, status: 503, code: "admin-publish-failed" });
    expect(await coordinator.change({ document: "skill:guide", next: put({}), ifRevision: 1, caller: operator, action: "skill-remove", dryRun: true, unpin })).toEqual({ ok: false, status: 409, code: "admin-change-held" });
    expect(await coordinator.change({ document: "skill:guide", next: put({}), ifRevision: 1, caller: operator, action: "skill-remove", unpin })).toEqual({ ok: false, status: 409, code: "admin-change-held" });
    expect(log).toContainEqual({ event: "admin-mutation", document: "skill:guide", outcome: "refused", code: "admin-change-held", actorKind: "class-1" });
    expect(await readEntry(database(), schema, "skill", "guide")).toMatchObject({ revision: 1, payload: { name: "guide", sha256: pin.sha256 } });
    expect(await coordinator.resolve("agent:a2", "keep-good", 2, operator)).toMatchObject({ ok: true, revision: 3 });

    // An external revision conflict on the second agent rolls back the skill removal and the first agent's unpin.
    await database().query(`update "${schema}".admin_config_entries set revision = revision + 1 where namespace = 'agent' and entry_key = 'a2'`);
    expect(await coordinator.change({ document: "skill:guide", next: put({}), ifRevision: 1, caller: operator, action: "skill-remove", unpin })).toEqual({ ok: false, status: 409, code: "revision-conflict" });
    expect(log).toContainEqual({ event: "admin-mutation", document: "skill:guide", outcome: "refused", code: "revision-conflict", actorKind: "class-1" });
    expect(await readEntry(database(), schema, "skill", "guide")).toMatchObject({ revision: 1, payload: { name: "guide", sha256: pin.sha256 } });
    expect(await readEntry(database(), schema, "agent", "a1")).toMatchObject({ revision: 1, payload: { addedSkills: [pin] } });
    expect(await audit("guide")).toEqual(["skill-add applied -"]);
  });
});
