import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { postgresLedger } from "../ledger.ts";
import { ownDatabase, ownPool } from "../test/own-database.ts";
import { createEngineMetrics, releaseEngineMetrics, useEngineMetrics } from "../token-agent/metrics.ts";
import { fileTools } from "./names.ts";
import { admitBrowserKind, matchStanding, type NewStanding, postgresStandingApprovals } from "./standing.ts";
import { isPendingOpen, lapsed, PENDING_CONNECTOR_OUTCOME, postgresWorkspaceActionStore } from "./store.ts";
import { type ApprovalSubject, fileSubject, type Scope, subjectOf } from "./subject.ts";

// The shared approval seam ADR 0072 P1 adds beside ADR 0070's file cards, at its boundaries: a subject's canonical
// arguments and card, the standing rules table (a 0.9.1 table upgraded in place, connector-wide withdrawals by the
// indexed registration id, and matching that honours live choices and the live policy), and an uncarded call's
// pre-allocated action id shared with its access ledger row. Tables are on the Postgres
// AGENT_CORE_TEST_DATABASE_URL names. Every id, name and key is synthetic.

const url = ownDatabase("approval_seam");
const pool = ownPool(url);
const write = "mastra_workspace_write_file";
const asker = { mode: "asker" as const, approverUserIds: [] };

async function schemaOf(): Promise<{ db: pg.Pool; schema: string }> {
  if (pool === undefined) throw new Error("no test database");
  const schema = `seam_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await pool.query(`create schema ${schema}`);
  return { db: pool, schema };
}

/** The standing rules table as release 0.9.1 made it: thirteen columns, no registration id. */
async function release091(db: pg.Pool, schema: string): Promise<void> {
  await db.query(`create table ${schema}.workspace_standing_approvals (
    standing_id text primary key, agent_id text not null, room_id text not null, thread_id text, requester_user_id text not null,
    approver_user_id text not null, kind text not null default 'room-save' constraint workspace_standing_kind_check check (kind in ('room-save', 'computer', 'connector-tool')), subject_key text,
    scope text not null constraint workspace_standing_scope_check check (scope in ('thread', 'room')), expires_at timestamptz,
    created_at timestamptz not null default now(), withdrawn_at timestamptz,
    withdrawn_reason text constraint workspace_standing_withdrawn_reason_check check (withdrawn_reason is null or withdrawn_reason in ('user-withdrawn', 'approver-dropped', 'class-changed', 'tool-changed', 'credential-changed', 'policy-changed')))`);
  await db.query(`create index workspace_standing_active_idx on ${schema}.workspace_standing_approvals (agent_id, room_id, requester_user_id, kind, subject_key) where withdrawn_at is null`);
}

const columns = async (db: pg.Pool, schema: string) => (await db.query<{ column_name: string; ordinal_position: number }>(
  "select column_name, ordinal_position::int as ordinal_position from information_schema.columns where table_schema = $1 and table_name = 'workspace_standing_approvals' order by ordinal_position", [schema])).rows;

/** A connector-shaped subject, as a later slice registers one: its key and registration fixed, its live choices given. */
const connector = (live: Scope[]): ApprovalSubject => ({
  kind: "connector-tool", canonical: () => ({ ok: false, reason: "test-only" }), card: () => { throw new Error("test-only"); },
  scopes: () => new Set(live), standing: (call) => call.subjectKey === undefined ? undefined : { kind: "connector-tool", subjectKey: call.subjectKey, registrationId: "reg-catalog" },
});

const facts = { agentId: "files-agent", actionId: "0b6c1f0e-1111-4222-8333-944455556666", appId: "658dc045-4f78-4f8b-b338-f0c9dcec9177", agentName: "files-bot", named: false, hours: 24, steps: [] };

const browser = subjectOf("browser");
const click = { sessionId: "session-a", action: "click", ref: "@e4", generation: 1, origin: "http://localhost", internet: "none" };
const button = { toolName: "browser_click", targetPath: "", subjectKey: "none" };

it("accepts the eight file tools but refuses a browser click as a file call", () => {
  for (const toolName of fileTools) expect(fileSubject.canonical({ toolName, args: { path: "note.md" } }).ok).toBe(true);
  expect(fileSubject.canonical({ ...button, args: click })).toEqual({ ok: false, reason: "unknown-tool" });
});

it("refuses a browser click without page facts before a pending row can be created", () => {
  expect(browser.canonical({ ...button, args: click })).toEqual({ ok: false, reason: "arguments-refused" });
});

const page = { root: "/workspace", folder: "site", path: "/form||", role: "text\u3164box", name: "||@all" + "a".repeat(80) };
it("shows every typed character in plain text but fences mentions and links in the fallback", () => {
  const text = "a\u202eb\nc ad\u034fmin @all https://example.org";
  const call = { ...button, toolName: "browser_type", args: { ...click, action: "type", text }, browser: page };
  const card = browser.card({ ...facts, ...call, room: false }, browser.scopes(call), new Set());
  expect(card.blocks).toContainEqual({ type: "section", text: { type: "plain_text", text: 'Text to type: "a<U+202E>b<U+000A>c ad<U+034F>min @all https://example.org"', emoji: false } });
  expect(card.msg).not.toMatch(/@all|https:\/\/|example\.org/);
  expect(card.msg).toContain("\n```\na<\u200bU+202E>b<\u200bU+000A>c ad<\u200bU+034F>min @\u200ball https:\u200b//example.\u200borg\n```");
  expect(card.blocks).toContainEqual(expect.objectContaining({ text: { type: "plain_text", emoji: false,
    text: expect.stringContaining('path "/form||", role "text box", name "||@\u200ball') as unknown } }));
  expect(card.msg).toContain("for your questions in this thread");
  expect(card.msg).toContain("for your questions in any thread of this room");
  expect(card.msg).toContain('mention me in this room and say "stop approving browser actions"');
});

it("splits a visit card paragraph longer than UiKit's 3000 characters into whole sections and loses nothing", () => {
  const internet = "full:digest:1", query = "/w".repeat(500) + "=\u2026", root = "/w";
  const call = { toolName: "browser_open", targetPath: "", subjectKey: internet, args: { action: "visit", host: "docs.example.com", url: "https://docs.example.com/", query, queryLength: 1002, internet },
    browser: { root, folder: "", path: "", role: "", name: "docs.example.com" } };
  const texts = browser.card({ ...facts, ...call, room: false }, browser.scopes(call), new Set()).blocks.flatMap(block => block["type"] === "section" ? [(block["text"] as { text: string }).text] : []);
  const keys = texts.slice(2, -2);
  expect([keys.length, texts.every(text => text.length <= 3000 && !text.startsWith("\u200B"))]).toEqual([3, true]);
  expect(keys.join("")).toMatch(/^Query keys: "(<\u200Bworkspace>){500}=\u2026", values hidden\. Query length: 1002 characters\.$/);
});

it("binds one browser choice to its value or label and refuses hidden or ambiguous choices before a card", () => {
  const select = (fields: object) => ({ ...button, toolName: "browser_select", browser: page, args: { ...click, action: "select", ref: "@f1e2", ...fields } });
  const value = select({ value: "Blue" }), label = select({ label: "Blue" });
  const a = browser.canonical(value), b = browser.canonical(label);
  expect(a.ok && b.ok && a.argsSha256 !== b.argsSha256).toBe(true);
  const card = (call: typeof value) => browser.card({ ...facts, ...call, room: false }, browser.scopes(call), new Set());
  expect(card(value).msg).toContain(`path \`"/form||"\`, role \`"text box"\`, name \`"||@\u200ball${"a".repeat(71)}..."\``);
  expect(card(value).msg).toContain("Option value:\n```\nBlue\n```");
  expect(card(select({ label: "Blue\n@all" })).msg).toContain("Option label:\n```\nBlue<\u200bU+000A>@\u200ball\n```");
  for (const fields of [{}, { options: ["Blue"] }, { value: "Blue", label: "Blue" }, { value: "" }, { label: "x".repeat(201) }, { value: "Blue", ref: "@f1" }])
    expect(browser.canonical(select(fields)).ok).toBe(false);
  expect(browser.canonical(select({ label: "/workspace/file" }))).toEqual({ ok: false, reason: "typed-text-refused" });
  expect(() => card(select({}))).toThrow("browser-card-unprepared");
});

describe("a subject's canonical arguments and card", () => {
  it("hashes a file call exactly as ADR 0070 rows were hashed, defaults filled and keys sorted", () => {
    const canonical = fileSubject.canonical({ toolName: write, args: { path: "_room/a.md", content: "Synthetic.", encoding: undefined }, targetPath: "_room/a.md" });
    const expected = createHash("sha256").update(JSON.stringify([write, { content: "Synthetic.", overwrite: true, path: "_room/a.md" }])).digest("hex");
    expect(canonical).toEqual({ ok: true, args: { content: "Synthetic.", overwrite: true, path: "_room/a.md" }, argsSha256: expected });
  });

  it("draws a room save's card from engine data only, with the choices it is given", () => {
    const card = fileSubject.card({ toolName: write, args: { path: "_room/a.md", content: "Synthetic." }, targetPath: "_room/a.md", room: true, ...facts }, fileSubject.scopes({ toolName: write, targetPath: "_room/a.md" }), new Set());
    expect(card.msg).toBe([
      "Save `a.md` (10 bytes) to this room's files? files-bot will be able to read it in every thread of this room. Only the person who asked can decide. Expires in 24 hours.",
      "",
      "Approve once: Only this save.",
      "Approve for this thread: Lets me save new files and folders to this room's files for your questions in this thread without asking again, for 24 hours. Changing a file that is already there still asks.",
      "Always in this room: Lets me save new files and folders to this room's files for your questions in any thread of this room without asking again, until you mention me in this room and say \"stop saving without asking\". Changing a file that is already there still asks.",
    ].join("\n"));
    const buttons = card.blocks.flatMap((block) => block["type"] === "actions" ? block["elements"] : []) as { text: { text: string }; value: string }[];
    expect(buttons.map((button) => [button.text.text, button.value])).toEqual([
      ["Approve once", `approve:files-agent:${facts.actionId}`], ["Approve for this thread", `approve-thread:files-agent:${facts.actionId}`],
      ["Always in this room", `approve-room:files-agent:${facts.actionId}`], ["Deny", `deny:files-agent:${facts.actionId}`],
    ]);
  });

  it("names a thread's own subfolder called _room as the thread's files, as the path classifier placed it", () => {
    const remove = "mastra_workspace_delete";
    const card = fileSubject.card({ toolName: remove, args: { path: "_room/notes.md" }, targetPath: "_room/notes.md", room: false, ...facts }, fileSubject.scopes({ toolName: remove, targetPath: "_room/notes.md" }), new Set());
    expect(card.msg).toBe("Delete `_room/notes.md` from this thread's files? Only the person who asked can decide. Expires in 24 hours.");
  });

  it("offers a delete once only and no standing rule, and refuses a kind no subject is registered for", () => {
    const remove = { toolName: "mastra_workspace_delete", targetPath: "_room/a.md" };
    expect([[...fileSubject.scopes(remove)], fileSubject.standing(remove), fileSubject.standing({ toolName: write, targetPath: "_room/a.md" })]).toEqual([["once"], undefined, { kind: "room-save" }]);
    const unknown = subjectOf("connector-tool");
    expect([[...unknown.scopes({ toolName: "lookup", targetPath: "" })], unknown.standing({ toolName: "lookup", targetPath: "", subjectKey: "k" }), unknown.canonical({ toolName: "lookup", args: {} })])
      .toEqual([["once"], undefined, { ok: false, reason: "unknown-subject" }]);
    expect(() => unknown.card({ toolName: "lookup", args: {}, agentId: "a", room: false, actionId: randomUUID(), appId: "x", agentName: "a", named: false, hours: 1, steps: [] }, new Set(["once"]), new Set())).toThrow("unknown-approval-subject");
  });
});

describe.skipIf(pool === undefined)("standing rules and action ids on Postgres", () => {
  it.each([{ generation: 2 }, { sessionId: "session-b" }])("expires an approved browser card when its page or session changes %j", async (change) => {
    const { db, schema } = await schemaOf();
    const actions = postgresWorkspaceActionStore(db, schema);
    await actions.init();
    const digest = (args: typeof click) => {
      const result = browser.canonical({ ...button, args, browser: page });
      if (!result.ok) throw new Error(result.reason);
      return result.argsSha256;
    };
    const call = { ...button, agentId: "a", roomId: "r", threadId: "t", requesterUserId: "u", replyId: "reply", runId: "run", toolCallId: "call", subjectKind: browser.kind, argsSha256: digest(click) };
    const actionId = await actions.createPending(call, "once-thread-room");
    const key = { ...call, actionId };
    expect(await actions.decide(key, "approved", "u", 1)).toMatchObject({ status: "decided" });
    expect(await actions.consumeApproved("a", "run", "call", digest({ ...click, ...change }))).toEqual({ status: "refused" });
    expect((await actions.find(key, 1))?.outcome).toBe("approval-expired");
  });

  it("retries interrupted browser validation while ordinary writes can still lock the table", async () => {
    const { db, schema } = await schemaOf();
    const table = `${schema}.workspace_actions`, name = "workspace_actions_subject_kind_check";
    const check = "check (subject_kind in ('file', 'command', 'browser', 'connector-tool'))";
    await postgresWorkspaceActionStore(db, schema).init();
    await db.query(`alter table ${table} drop constraint ${name}, add constraint ${name} ${check} not valid`);
    const validated = async () => (await db.query<{ convalidated: boolean }>("select convalidated from pg_constraint where conrelid = $1::regclass and conname = $2", [table, name])).rows;
    const writer = await db.connect(), migration = new pg.Client({ connectionString: url, statement_timeout: 200 });
    await migration.connect();
    try {
      await writer.query("begin");
      await writer.query(`lock table ${table} in row exclusive mode`);
      await writer.query("savepoint concurrent_validation");
      await writer.query(`lock table ${table} in share update exclusive mode`);
      await admitBrowserKind(migration, table, name, check);
      expect(await validated()).toEqual([{ convalidated: false }]);
      await writer.query("rollback to concurrent_validation");
      await admitBrowserKind(migration, table, name, check);
      expect(await validated()).toEqual([{ convalidated: true }]);
    } finally {
      await writer.query("rollback");
      writer.release();
      await migration.end();
    }
  });

  it("upgrades a 0.9.1 standing table in place with registration_id as its 14th column and its partial index, and fails closed on a held lock", async () => {
    const { db, schema } = await schemaOf();
    await release091(db, schema);
    await db.query(`insert into ${schema}.workspace_standing_approvals (standing_id, agent_id, room_id, requester_user_id, approver_user_id, scope) values ('old-rule', 'files-agent', 'room-1', 'user-1', 'user-1', 'room')`);
    const standing = postgresStandingApprovals(db, schema);
    await standing.initStanding();
    expect((await columns(db, schema)).slice(-1)).toEqual([{ column_name: "registration_id", ordinal_position: 14 }]);
    const index = await db.query<{ indexdef: string }>("select indexdef from pg_indexes where schemaname = $1 and indexname = 'workspace_standing_registration_idx'", [schema]);
    expect(index.rows[0]?.indexdef).toMatch(/\(agent_id, registration_id\) WHERE \(withdrawn_at IS NULL\)$/);
    expect(await standing.activeStanding({ agentId: "files-agent", roomId: "room-1", threadId: "t", requesterUserId: "user-1", policy: asker, kind: "room-save" })).toBe("old-rule");

    const old = await schemaOf();
    await release091(old.db, old.schema);
    const reader = new pg.Client({ connectionString: url });
    await reader.connect();
    try {
      await reader.query("begin");
      await reader.query(`lock table ${schema}.workspace_standing_approvals, ${old.schema}.workspace_standing_approvals in access share mode`);
      // Upgraded: a restart changes nothing and waits for no reader. Not yet: the change gives up with the lock code.
      const restarted = Date.now();
      await standing.initStanding();
      expect(Date.now() - restarted).toBeLessThan(2000);
      await expect(postgresStandingApprovals(old.db, old.schema).initStanding()).rejects.toMatchObject({ code: "55P03" });
      expect(await columns(old.db, old.schema)).toHaveLength(13);
    } finally {
      await reader.query("rollback");
      await reader.end();
    }
  });

  it("ends a connector's rules by registration host-wide, per agent and per person, and by subject, never touching room saves", async () => {
    const { db, schema } = await schemaOf();
    const standing = postgresStandingApprovals(db, schema);
    await standing.initStanding();
    const rule = (agentId: string, requesterUserId: string, extra: Partial<NewStanding>) =>
      standing.createStanding({ agentId, roomId: "room-1", threadId: "t-1", requesterUserId, approverUserId: requesterUserId, scope: "room", kind: "connector-tool", ...extra }, 24);
    const mine = await rule("agent-a", "user-1", { subjectKey: "key-a1", registrationId: "reg-1" });
    const otherAgent = await rule("agent-b", "user-1", { subjectKey: "key-b1", registrationId: "reg-1" });
    const otherPerson = await rule("agent-a", "user-2", { subjectKey: "key-a2", registrationId: "reg-1" });
    const otherConnector = await rule("agent-a", "user-1", { subjectKey: "key-r2", registrationId: "reg-2" });
    const roomSave = await rule("agent-a", "user-1", { kind: "room-save" });
    const ids = (ended: { standingId: string }[]) => ended.map((one) => one.standingId);

    // A person's room-files withdrawal and Files unticked end room saves only.
    expect(ids(await standing.withdrawStanding("agent-a", "room-1", "user-1"))).toEqual([roomSave]);
    expect(await standing.withdrawAgentStanding("agent-a", "tool-changed")).toEqual([]);
    // One person's own sign-in revoked, then one agent's, then the host's, each by registration id alone.
    expect(ids(await standing.withdrawConnectorStanding({ agentId: "agent-a", registrationId: "reg-1", requesterUserId: "user-2" }, "credential-changed"))).toEqual([otherPerson]);
    expect(ids(await standing.withdrawConnectorStanding({ agentId: "agent-a", registrationId: "reg-1" }, "class-changed"))).toEqual([mine]);
    expect(ids(await standing.withdrawConnectorStanding({ registrationId: "reg-1" }, "credential-changed"))).toEqual([otherAgent]);
    expect(ids(await standing.withdrawStandingBySubject({ kind: "connector-tool", subjectKey: "key-r2" }, "tool-changed"))).toEqual([otherConnector]);
    const reasons = await db.query<{ standing_id: string; withdrawn_reason: string }>(`select standing_id, withdrawn_reason from ${schema}.workspace_standing_approvals`);
    expect(Object.fromEntries(reasons.rows.map((one) => [one.standing_id, one.withdrawn_reason]))).toEqual({
      [roomSave]: "user-withdrawn", [otherPerson]: "credential-changed", [mine]: "class-changed", [otherAgent]: "credential-changed", [otherConnector]: "tool-changed",
    });
  });

  it("matches a rule only for the same subject key, within the subject's live choices, while the policy still names its approver", async () => {
    const { db, schema } = await schemaOf();
    const standing = postgresStandingApprovals(db, schema);
    await standing.initStanding();
    // One person's personal sign-in and the shared credential make different subject keys for the same tool.
    const id = await standing.createStanding({ agentId: "agent-a", roomId: "room-1", threadId: "t-1", requesterUserId: "user-1", approverUserId: "user-1", scope: "room", kind: "connector-tool", subjectKey: "key-personal", registrationId: "reg-1" }, 24);
    const where = { agentId: "agent-a", roomId: "room-1", threadId: "t-2", requesterUserId: "user-1", policy: asker };
    const call = (subjectKey: string) => ({ toolName: "lookup", targetPath: "", subjectKey });
    expect(await matchStanding(standing, connector(["once", "thread", "room"]), call("key-personal"), where)).toBe(id);
    expect(await matchStanding(standing, connector(["once", "thread", "room"]), call("key-shared"), where)).toBeUndefined();
    // The tool's live choices no longer allow a room rule, or allow only once.
    expect(await matchStanding(standing, connector(["once", "thread"]), call("key-personal"), where)).toBeUndefined();
    expect(await matchStanding(standing, connector(["once"]), call("key-personal"), where)).toBeUndefined();
    // The policy no longer names the person who approved it.
    expect(await matchStanding(standing, connector(["once", "thread", "room"]), call("key-personal"), { ...where, policy: { mode: "named_approvers", approverUserIds: ["user-9"] } })).toBeUndefined();
    expect(await standing.activeStanding({ ...where, kind: "connector-tool", subjectKey: "key-personal", allowedScopes: [] })).toBeUndefined();
  });

  it("records an uncarded call under the action id chosen before it went out, the same id as its ledger row, and refuses one that is not a UUID", async () => {
    const { db, schema } = await schemaOf();
    const actions = postgresWorkspaceActionStore(db, schema);
    await actions.init();
    const sql = { none: (query: string, values?: unknown[]) => db.query(query, values), manyOrNone: async <T>(query: string, values?: unknown[]) => (await db.query(query, values)).rows as T[], one: async <T>(query: string, values?: unknown[]) => (await db.query(query, values)).rows[0] as T };
    const ledger = await postgresLedger(sql, schema, 365, "agent-a");
    const actionId = randomUUID();
    const call = { agentId: "agent-a", roomId: "room-1", threadId: "t-1", replyId: "r-1", runId: "run-1", toolCallId: "call-1", requesterUserId: "user-1", toolName: "lookup", targetPath: "", argsSha256: "0".repeat(64), subjectKind: "connector-tool" as const, subjectKey: "key-a" };
    await ledger.write([{ at: new Date(), callId: randomUUID(), tool: "lookup", system: "connection", identity: "catalog", recordType: null, recordId: null, outcome: "unknown", status: null, excluded: 0, userId: "user-1", username: "asker.one", via: "asker", roomId: "room-1", threadId: "t-1", runId: "run-1", actionId }]);
    expect(await actions.record({ ...call, actionId }, "unknown", "standing")).toBe(actionId);
    const joined = await db.query(`select a.outcome from ${schema}.workspace_actions a join ${schema}.agent_core_access_ledger l on l.action_id = a.action_id where l.outcome = 'unknown'`);
    expect(joined.rows).toEqual([{ outcome: "unknown" }]);
    await expect(actions.record({ ...call, toolCallId: "call-2", actionId: "not-a-uuid" }, "unknown")).rejects.toThrow("workspace-action-id-invalid");
    // One spelling per id: an upper-case UUID would be a second text key for the same id, and the card's buttons refuse it.
    await expect(actions.record({ ...call, toolCallId: "call-3", actionId: randomUUID().toUpperCase() }, "unknown")).rejects.toThrow("workspace-action-id-invalid");
    expect((await db.query(`select 1 from ${schema}.workspace_actions`)).rowCount).toBe(1);
  });

  it("writes a pending connector card with its own outcome, which this release reads as open and 0.10.1's guards read as decided", async () => {
    const { db, schema } = await schemaOf();
    const actions = postgresWorkspaceActionStore(db, schema);
    await actions.init();
    const base = { agentId: "agent-a", roomId: "room-1", threadId: "t-1", replyId: "r-1", requesterUserId: "user-1", targetPath: "", argsSha256: "0".repeat(64) };
    const card = (toolCallId: string, subjectKind: "connector-tool" | "file" = "connector-tool") =>
      actions.createPending({ ...base, runId: `run-${toolCallId}`, toolCallId, toolName: subjectKind === "file" ? write : "remove", subjectKind, ...(subjectKind === "file" ? {} : { subjectKey: "key-a" }) }, "once");
    const outcome = async (actionId: string) => (await db.query<{ decision: string; outcome: string | null }>(`select decision, outcome from ${schema}.workspace_actions where action_id = $1`, [actionId])).rows[0];
    const key = (actionId: string) => ({ actionId, agentId: "agent-a", roomId: "room-1", replyId: "r-1" });
    const [approve, deny, aged, swept, replayed, file] = [await card("c-1"), await card("c-2"), await card("c-3"), await card("c-4"), await card("c-5"), await card("c-6", "file")];
    expect([await outcome(approve), await outcome(file)]).toEqual([{ decision: "pending", outcome: PENDING_CONNECTOR_OUTCOME }, { decision: "pending", outcome: null }]);
    const row = await actions.find(key(approve), 24);
    expect(row === undefined ? undefined : [isPendingOpen(row), lapsed(row)]).toEqual([true, false]);
    // Only a connector card's own outcome reads as open: the same text on a file card, or any other outcome, does not.
    expect([isPendingOpen({ subjectKind: "file", decision: "pending", outcome: PENDING_CONNECTOR_OUTCOME }), isPendingOpen({ subjectKind: "connector-tool", decision: "pending", outcome: "replay-refused" })]).toEqual([false, false]);

    // 0.10.1 opened a card only while its outcome was empty, in memory (approval.ts) and in its guarded UPDATE (store.ts).
    expect(row !== undefined && (row.decision !== "pending" || row.outcome !== undefined)).toBe(true);
    const old = await db.query(`update ${schema}.workspace_actions set decision = 'approved' where action_id = $1 and needs_approval and decision = 'pending' and outcome is null returning action_id`, [approve]);
    expect(old.rowCount).toBe(0);

    // This release: approved clears the outcome so the run consumes it once; denied says so.
    expect(await actions.decide(key(approve), "approved", "user-1", 24)).toMatchObject({ status: "decided", row: { decision: "approved", outcome: undefined } });
    expect(await actions.consumeApproved("agent-a", "run-c-1", "c-1", "0".repeat(64))).toMatchObject({ status: "approved", actionId: approve });
    expect(await actions.decide(key(deny), "denied", "user-1", 24)).toMatchObject({ status: "decided", row: { decision: "denied", outcome: "denied" } });
    // Past expiry: a click closes it, and the hourly sweep closes the rest, each as 'expired'.
    await db.query(`update ${schema}.workspace_actions set created_at = now() - interval '25 hours' where action_id = any($1)`, [[aged, swept]]);
    expect(await actions.decide(key(aged), "approved", "user-1", 24)).toMatchObject({ status: "expired" });
    expect(await actions.sweepExpired(24)).toBe(1);
    expect([await outcome(aged), await outcome(swept)]).toEqual([{ decision: "expired", outcome: "expired" }, { decision: "expired", outcome: "expired" }]);
    // A replay of a still pending card refuses it for good, and no click reopens it.
    expect(await actions.consumeApproved("agent-a", "run-c-5", "c-5", "0".repeat(64))).toEqual({ status: "refused" });
    expect(await outcome(replayed)).toEqual({ decision: "pending", outcome: "replay-refused" });
    expect(await actions.decide(key(replayed), "approved", "user-1", 24)).toEqual({ status: "already-decided", decision: "pending" });
    await actions.expire(replayed);
    expect(await outcome(replayed)).toEqual({ decision: "expired", outcome: "replay-refused" });
  });

  it("does not count a cancelled card as expired when the sweep closes it, and a replay decrements pending once", async () => {
    const metrics = createEngineMetrics();
    useEngineMetrics(metrics);
    try {
      const { db, schema } = await schemaOf();
      const actions = postgresWorkspaceActionStore(db, schema);
      await actions.init();
      const base = { agentId: "agent-a", roomId: "room-1", threadId: "t-1", replyId: "r-1", requesterUserId: "user-1", toolName: write, targetPath: "note.md", argsSha256: "0".repeat(64), subjectKind: "file" as const };
      const cancelled = await actions.createPending({ ...base, runId: "run-cancel", toolCallId: "call-cancel" }, "once");
      await actions.createPending({ ...base, runId: "run-replay", toolCallId: "call-replay" }, "once");
      expect(await actions.cancelPendingById(cancelled)).toBe(true);
      let body = await metrics.render();
      expect(body).toContain('agent_core_approval_decisions_total{subject_kind="file",decision="cancelled"} 1');
      expect(body).toContain('agent_core_approvals_pending{subject_kind="file"} 1');
      await db.query(`update ${schema}.workspace_actions set created_at = now() - interval '2 hours' where action_id = $1`, [cancelled]);
      expect(await actions.sweepExpired(1)).toBe(1);
      body = await metrics.render();
      expect(body).toContain('agent_core_approval_decisions_total{subject_kind="file",decision="expired"} 0');
      expect(body).toContain('agent_core_approvals_pending{subject_kind="file"} 1');
      expect(await actions.consumeApproved("agent-a", "run-replay", "call-replay", "f".repeat(64))).toEqual({ status: "refused" });
      body = await metrics.render();
      expect(body).toContain('agent_core_approvals_pending{subject_kind="file"} 0');
      expect(await actions.consumeApproved("agent-a", "run-replay", "call-replay", "f".repeat(64))).toEqual({ status: "refused" });
      body = await metrics.render();
      expect(body).toContain('agent_core_approvals_pending{subject_kind="file"} 0');
      expect(body).toContain('agent_core_approval_decisions_total{subject_kind="file",decision="expired"} 0');
    } finally { releaseEngineMetrics(); }
  });
});
