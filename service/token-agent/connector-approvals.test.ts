import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { relaySigner, relayVerifier } from "../consumers/rocketchat-token.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { postgresLedger } from "../ledger.ts";
import { defaultQuestionLimits, postgresQuestionLog } from "../limits.ts";
import { acquireOwnership, defaultOwnership } from "../ownership.ts";
import { seal } from "../secrets/types.ts";
import { signatureHeader, signedHeaders, timestampHeader } from "../signing.ts";
import { versions } from "../status.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { scriptedModel, type Step } from "../test/fake-model.ts";
import { ownDatabase } from "../test/own-database.ts";
import { fakeRocketChat, testRoles, tokenTestTeam } from "../test/token-agent.ts";
import { teamTools } from "../tools/index.ts";
import { countedModel } from "../usage-model.ts";
import type { ConnectorRuntime } from "../connectors/runtime.ts";
import { postgresWorkspaceActionStore, type WorkspaceActionStore } from "../workspace/store.ts";
import { approvalSweeper } from "../workspace/sweep.ts";
import { callCost, postgresSpend, postgresTokenUsage } from "./accounting.ts";
import { slots } from "./admission.ts";
import type { TokenConnectors } from "./connectors.ts";
import { tokenHost } from "./host.ts";
import { relayIngress } from "./ingress.ts";
import { createEngineMetrics, releaseEngineMetrics, useEngineMetrics } from "./metrics.ts";
import { parseRegistry } from "./model.ts";
import type { Update } from "./relay-update.ts";
import { agentSpec, specRefusal } from "./spec.ts";
import { postgresPresenceStore } from "./state.ts";
import { postgresTaintStore } from "./data-guard.ts";

// Connector tools that may act (ADR 0072 P3) at their real boundaries, with no workspace root at all: a loopback MCP
// server stands in for the connector, Mastra's requireApproval, beforeApproval and suspended runs and snapshots live
// in Postgres, cards go out through a signed stand-in for the relay app's POST /update, and clicks come back through
// the signed /relay door. TOKEN_AGENT_CONNECTOR_ACTIONS is the runtime's `actions`. Every id, name and value is synthetic.

const url = ownDatabase("connector_cards");
const secret = "synthetic-synthetic-synthetic-synthetic";
const relayAppId = "658dc045-4f78-4f8b-b338-f0c9dcec9177";
const team = tokenTestTeam();
const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });
const prices = { "test/scripted": { input: "1000", cachedInput: "1000", output: "2000" } };
const bot = { id: "bot-acts-1", username: "acts-bot", token: "synthetic-acts-token-0123456789" };
// Rocket.Chat user ids are letters and digits, as a named approver must be.
const asker = { id: "userAsker1", username: "asker-one" }, other = { id: "userOther2", username: "other-two" }, auditor = { id: "userAuditor3", username: "auditor-three" };
const agentId = "acts-agent";
const lookup = connectorToolId("catalog", "lookup"), note = connectorToolId("catalog", "note"), update = connectorToolId("catalog", "update"), remove = connectorToolId("catalog", "remove");
const every = [lookup, note, update, remove];

/** A workspace_actions row as Postgres returns it. */
interface Row { action_id: string; reply_id: string; run_id: string; tool_call_id: string; args_sha256: string; tool_name: string; subject_kind: string; subject_key: string | null; offered_scopes: string; decision: string; outcome: string | null; standing_approval_id: string | null }

const listeners = new Set<() => void>();
const changed = (): void => { for (const listener of [...listeners]) listener(); };
function waitFor(check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const listen = (): void => { if (!check()) return; listeners.delete(listen); resolve(); };
    listeners.add(listen);
    listen();
  });
}
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  listeners.clear();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

/**
 * One schema and one connector `catalog` with four tools: `lookup` (read-only, classed free-read), `note` (read-only,
 * default ask), `update` (not read-only, classed routine) and `remove` (destructive, default ask-once). `actions` is
 * TOKEN_AGENT_CONNECTOR_ACTIONS; the host has no workspace root.
 */
async function world(options: { actions?: boolean; tools?: string[]; cardMaxBytes?: number; failWithdrawals?: number } = {}) {
  const fixture = await connectorFixture("lookup", ["note", "update", "remove"]);
  cleanups.push(() => fixture.close());
  fixture.listed.set("update", { annotations: { readOnlyHint: false } });
  fixture.listed.set("remove", { annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: { type: "object", properties: { term: { type: "string", maxLength: 1000 } }, required: ["term"] } });
  const { command } = fixture;
  expect(await command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
  expect(await command("class", "--name", "catalog", "--tool", "lookup", "--as", "free-read", "--by", "operator-one")).toMatchObject({ ok: true });
  expect(await command("class", "--name", "catalog", "--tool", "update", "--as", "routine", "--by", "operator-one")).toMatchObject({ ok: true });
  expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>): void => { logs.push(line); changed(); };
  const agents: string[] = [];
  const runtime = fixture.runtime(agents, log, options.actions ?? true);
  const connectorsOf = (one: ConnectorRuntime): TokenConnectors => ({ runtime: one, installationId: "token-test", agents, retentionDays: 30, githubMode: "token" });
  /** The registry as the host reads it, listing `tools` (a reload passes a higher `version`). */
  const rawRegistry = (tools: string[], version?: number) => ({ ...(version === undefined ? {} : { version }), agents: [{
    agent: { agentId, userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 20 } },
    tokenFile: "/run/secrets/acts-bot", turnReserveNanoUsd: 20_000_000, limits: { running: 10, perHour: 1000, perDay: 1000 }, profile: { tools },
  }] });
  const registry = parseRegistry(rawRegistry(options.tools ?? every));
  const schema = `acts_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const pool = new pg.Pool({ connectionString: url, max: 8 });
  const sockets: Promise<unknown>[] = [];
  pool.on("connect", (client) => { sockets.push(new Promise((resolve) => { client.once("end", resolve); })); });
  cleanups.push(async () => { await pool.end(); await Promise.all(sockets); });
  await pool.query(`create schema ${schema}`);
  const actions = postgresWorkspaceActionStore(pool, schema);
  await actions.init();
  // A Postgres that refuses the first `failWithdrawals` standing-rule withdrawals of any kind, as a failed write would.
  const withdrawFailures = { left: options.failWithdrawals ?? 0 };
  const failing = <R>(write: () => Promise<R>): Promise<R> => {
    if (withdrawFailures.left > 0) { withdrawFailures.left -= 1; return Promise.reject(new Error("synthetic-withdraw-failure")); }
    return write();
  };
  const approvalStore: WorkspaceActionStore = withdrawFailures.left === 0 ? actions : {
    ...actions,
    withdrawConnectorStanding: (...args: Parameters<WorkspaceActionStore["withdrawConnectorStanding"]>) => failing(() => actions.withdrawConnectorStanding(...args)),
    withdrawStandingBySubject: (...args: Parameters<WorkspaceActionStore["withdrawStandingBySubject"]>) => failing(() => actions.withdrawStandingBySubject(...args)),
    withdrawStandingById: (...args: Parameters<WorkspaceActionStore["withdrawStandingById"]>) => failing(() => actions.withdrawStandingById(...args)),
    withdrawAgentStanding: (...args: Parameters<WorkspaceActionStore["withdrawAgentStanding"]>) => failing(() => actions.withdrawAgentStanding(...args)),
  };
  const owner = await acquireOwnership({ database: { connectionString: url ?? "" }, team: "token-test", schema, settings: defaultOwnership, log: () => undefined });
  cleanups.push(() => owner.release());
  const rc = fakeRocketChat([bot]);
  rc.user(asker.id, asker.username);
  rc.user(other.id, other.username);
  rc.user(auditor.id, auditor.username, { roles: ["user", "auditor"] });
  rc.room("chan-listed", "c", [bot.id, asker.id, other.id, auditor.id]);
  const updates: Update[] = [];
  const verify = relayVerifier(seal(secret));
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (typeof input !== "string" || input !== "http://relay.invalid/update") return rc.fetch(input, init);
    const body = typeof init?.body === "string" ? init.body : "", headers = new Headers(init?.headers);
    if (!verify(headers.get(signatureHeader) ?? undefined, headers.get(timestampHeader) ?? undefined, body)) return new Response(null, { status: 401 });
    updates.push(JSON.parse(body) as Update);
    changed();
    return new Response(null, { status: 200 });
  };
  const roles = testRoles(rc).roles;
  /** One host over the schema; `fresh` is a new runtime over the same file, as a restarted engine reads it. */
  const boot = async (steps: Step[], fresh?: ConnectorRuntime) => {
    const connectors = connectorsOf(fresh ?? runtime);
    const storage = new PostgresStore({ id: "connector-cards-test", pool, schemaName: schema });
    await storage.init();
    const store = postgresPresenceStore(pool, schema);
    await store.init();
    const taint = postgresTaintStore(pool, schema);
    await taint.init();
    const scripted = scriptedModel(steps);
    const host = tokenHost({
      team, spec: (entry) => agentSpec(entry, { team, config, connectors, filesEnabled: false }), refusal: (entry) => specRefusal(entry, { team, config, connectors, filesEnabled: false }), storage, store, taint, lost: owner.lost, connectors,
      engine: slots(registry.host.maxInFlight), host: registry.host, limits: defaultQuestionLimits, rcUrl: "http://rc.invalid", fetch: fetchImpl, socket: rc.socket,
      relayAppId, relayUpdate: { url: "http://relay.invalid/update", sign: relaySigner(seal(secret)) }, personKey: (id) => `person-${id}`, maxSteps: 6, deadlineMs: 60_000, retryDelaysMs: [],
      partition: async (id) => ({ ledger: await postgresLedger(storage.db, schema, 365, id), usage: await postgresTokenUsage(pool, schema, 31, id), questions: await postgresQuestionLog(storage.db, schema, id) }),
      spend: await postgresSpend(pool, schema, undefined), cost: (call) => callCost(prices, call),
      model: (usage) => ({ model: countedModel(scripted.model as unknown as Parameters<typeof countedModel>[0], usage, "answer", "test/scripted") }),
      tools: (set, access) => teamTools(set.tools, config, fetch, access), log, turns: new Map(), roles, about: { versions: versions(), changelog: "", config },
      // No `files`: TOKEN_AGENT_WORKSPACE_ROOT is unset. Connector cards still run (ADR 0072 P3).
      ...(options.actions === false ? {} : { approvals: { expiryHours: 24, cardMaxBytes: options.cardMaxBytes ?? 3072, actions: approvalStore, withdrawRetryMs: 50 } }),
    }, registry, () => seal(bot.token));
    await host.build();
    await host.recoverInterrupted();
    await host.start();
    const door = relayIngress({ verify, presences: host.presences, entries: host.entries, vote: host.vote, approve: host.approve, log });
    const click = async (person: { id: string; username: string }, decision: "approve" | "approve-thread" | "approve-room" | "deny", card: { actionId: string; replyId: string }) => {
      const body = JSON.stringify({ kind: "approval", nonce: randomUUID(), agentId, actionId: card.actionId, decision, roomId: "chan-listed", replyId: card.replyId, userId: person.id, username: person.username });
      return (await door(new Request("http://host.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }))).json() as Promise<unknown>;
    };
    const stop = async (): Promise<void> => { host.stop("signal"); await host.finished(); };
    cleanups.push(stop);
    return { host, click, prompts: scripted.prompts, stop };
  };
  const ask = (text: string, tmid?: string) => {
    const message = rc.post(asker.id, "chan-listed", `@acts-bot ${text}`, { mention: true, ...(tmid === undefined ? {} : { tmid }) });
    return { threadId: tmid ?? message._id, messageId: message._id };
  };
  const rows = async (): Promise<Row[]> => (await pool.query<Row>(`select * from ${schema}.workspace_actions order by created_at`)).rows;
  const standing = async () => (await pool.query<{ standing_id: string; scope: string; kind: string; registration_id: string | null; withdrawn_reason: string | null; approver_user_id: string }>(`select * from ${schema}.workspace_standing_approvals order by created_at`)).rows;
  const ledger = async () => (await pool.query<{ tool: string; outcome: string; action_id: string | null; record_type: string }>(`select tool, outcome, action_id, record_type from ${schema}.agent_core_access_ledger where record_type = 'connection-tool' order by at`)).rows;
  const snapshots = async (runId: string): Promise<number> => Number((await pool.query<{ n: string }>(`select count(*) as n from ${schema}.mastra_workflow_snapshot where starts_with(run_id, $1)`, [runId])).rows[0]?.n);
  const cardOf = (update: Update) => update.blocks.some((block) => block["blockId"] === "token-agent-approval-card");
  const cards = () => new Set(updates.filter(cardOf).map((one) => one.messageId)).size;
  /** Waits until `count` answers have shown a card, then gives the newest pending one with its buttons and text. */
  const cardAt = async (count: number) => {
    await waitFor(() => cards() >= count && logs.filter((line) => line["event"] === "workspace-approval-requested").length >= count);
    const row = (await rows()).filter((one) => one.decision === "pending").at(-1);
    const shown = updates.filter((one) => one.messageId === row?.reply_id && cardOf(one)).at(-1);
    const buttons = (shown?.blocks ?? []).flatMap((block) => block["type"] === "actions" ? block["elements"] : []) as { text: { text: string } }[];
    return { actionId: String(row?.action_id), replyId: String(row?.reply_id), runId: String(row?.run_id), row, buttons: buttons.map((one) => one.text.text), msg: shown?.msg ?? "" };
  };
  /** Waits for `count` posted answers: a turn that pauses on a card posts one, and so does the turn that resumes it. */
  const answered = (count: number) => waitFor(() => logs.filter((line) => line["event"] === "token-agent-answer-posted").length >= count);
  /** What the newest model call was given back by one tool. */
  const resultOf = (prompts: unknown[], tool: string): unknown => (prompts.at(-1) as { role: string; content: unknown }[])
    .flatMap((message) => message.role === "tool" && Array.isArray(message.content) ? message.content as { toolName: string; output?: { value?: unknown } }[] : [])
    .filter((part) => part.toolName === tool).at(-1)?.output?.value;
  /** A new runtime over the same operator file, as a restarted engine builds it. */
  const restarted = (): ConnectorRuntime => fixture.runtime(agents, log, options.actions ?? true);
  return { fixture, runtime, restarted, rawRegistry, withdrawFailures, command, schema, pool, actions, updates, logs, boot, ask, rows, standing, ledger, snapshots, cards, cardAt, answered, resultOf };
}

const call = (name: string, term: string): Step => ({ toolCalls: [{ name, input: { term } }] });
const calls = (fixture: { called: { name: string; arguments: unknown }[] }) => fixture.called.map((one) => [one.name, (one.arguments as { term?: unknown }).term]);

describe("TOKEN_AGENT_CONNECTOR_ACTIONS off (the default)", () => {
  it("keeps P2's read-only rule: only a free-read the server calls read-only opens, every other class stays withheld and is a read in the catalogue", async () => {
    const fixture = await connectorFixture("lookup", ["note", "update"]);
    cleanups.push(() => fixture.close());
    fixture.listed.set("update", { annotations: { readOnlyHint: false } });
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("class", "--name", "catalog", "--tool", "lookup", "--as", "free-read", "--by", "operator-one")).toMatchObject({ ok: true });
    // A relaxed free-read on a tool the server does not call read-only still waits for connector actions.
    expect(await fixture.command("policy", "--name", "catalog", "--free-read-on-non-read-only", "on")).toMatchObject({ ok: true });
    expect(await fixture.command("class", "--name", "catalog", "--tool", "update", "--as", "free-read", "--by", "operator-one")).toMatchObject({ ok: true });
    const runtime = fixture.runtime([agentId]);
    expect(runtime.actions).toBe(false);
    // An unclassed read-only tool stays unapproved; a tool that would act behind a card stays on its agents, withheld.
    expect([lookup, note, update].map((id) => runtime.admissible(id))).toEqual([true, false, true]);
    expect([note, update].map((id) => runtime.withheldReason(id))).toEqual(["tool-unapproved", "connector-actions-disabled"]);
    expect([runtime.connectorOf(update), runtime.labelOf(update), runtime.acting(update)]).toEqual(["catalog", "catalog: update", undefined]);
    expect(runtime.entries().map((one) => [one.id, one.effect])).toEqual([[lookup, "read"]]);
    // And with it on, the same file opens all three, the relaxed free read as a change.
    const acting = fixture.runtime([agentId], () => undefined, true);
    expect([lookup, note, update].map((id) => [acting.admissible(id), acting.acting(id)?.class, acting.acting(id)?.mayAct])).toEqual([[true, "free-read", false], [true, "ask", true], [true, "free-read", true]]);
    expect(acting.entries().map((one) => [one.id, one.effect])).toEqual([[lookup, "read"], [note, "change"], [update, "read"]]);
  });

  it.skipIf(url === undefined)("runs a free read as before with no approval gate: no card, no workspace_actions row and no action id on the ledger", async () => {
    const w = await world({ actions: false, tools: [lookup] });
    const agent = await w.boot([call(lookup, "alpha"), { text: "Read alpha." }]);
    w.ask("read alpha");
    await w.answered(1);
    expect(calls(w.fixture)).toEqual([["lookup", "alpha"]]);
    expect(w.resultOf(agent.prompts, lookup)).toEqual({ source: "connection:catalog/lookup", untrusted: true, content: "synthetic record from lookup" });
    expect([w.cards(), (await w.rows()).length]).toEqual([0, 0]);
    expect(await w.ledger()).toEqual([{ tool: lookup, outcome: "ok", action_id: null, record_type: "connection-tool" }]);
  });
});

describe.skipIf(url === undefined)("an agent that lists acting tools while TOKEN_AGENT_CONNECTOR_ACTIONS is off", () => {
  it("keeps answering with its free read, logs each acting tool withheld once at start-up and at a reload, and keeps their connector in its zone", async () => {
    const w = await world({ actions: false, tools: [lookup, update, remove] });
    const agent = await w.boot([call(lookup, "alpha"), { text: "Read alpha." }]);
    const withheld = () => w.logs.filter((line) => line["event"] === "connector-tool-withheld").map((line) => [line["agentId"], line["connector"], line["tool"], line["reason"]]);
    // Before any question: one line per acting tool, and none for the free read.
    expect(withheld()).toEqual([[agentId, "catalog", update, "actions-disabled"], [agentId, "catalog", remove, "actions-disabled"]]);
    expect([update, remove].map((id) => [w.runtime.admissible(id), w.runtime.withheldReason(id), w.runtime.acting(id)])).toEqual([[true, "connector-actions-disabled", undefined], [true, "connector-actions-disabled", undefined]]);
    // Their connector still counts in the data zone: a tool outside zone-one cannot join it.
    expect(w.runtime.zoneRefusal([update, "github_search_code"], 30)).toBe("connector-zone-mixed");
    expect(w.runtime.entries(true).map((one) => one.id)).toEqual([lookup]);
    w.ask("read alpha");
    await w.answered(1);
    expect(calls(w.fixture)).toEqual([["lookup", "alpha"]]);
    expect(w.resultOf(agent.prompts, lookup)).toEqual({ source: "connection:catalog/lookup", untrusted: true, content: "synthetic record from lookup" });
    expect([w.cards(), (await w.rows()).length]).toEqual([0, 0]);
    // Answering logs nothing again; a reload that drops and lists them again logs each once more, and none comes back.
    expect(withheld()).toHaveLength(2);
    expect(await agent.host.reload(w.rawRegistry([lookup], 2), "request")).toMatchObject({ outcome: "applied" });
    expect(await agent.host.reload(w.rawRegistry([lookup, update, remove], 3), "request")).toMatchObject({ outcome: "applied" });
    expect(withheld().slice(2)).toEqual([[agentId, "catalog", update, "actions-disabled"], [agentId, "catalog", remove, "actions-disabled"]]);
    expect(w.logs.filter((line) => line["event"] === "connector-tool-restored")).toEqual([]);
  });
});

describe.skipIf(url === undefined)("connector tools that may act, with no workspace root", () => {
  it("runs a free read through the gate without a card, its row and ledger receipt carrying one pre-allocated action id", async () => {
    const w = await world();
    const agent = await w.boot([call(lookup, "alpha"), { text: "Read alpha." }]);
    w.ask("read alpha");
    await w.answered(1);
    expect(calls(w.fixture)).toEqual([["lookup", "alpha"]]);
    expect(w.cards()).toBe(0);
    const [row] = await w.rows();
    expect(row).toMatchObject({ tool_name: lookup, subject_kind: "connector-tool", decision: "not-needed", outcome: "ok" });
    expect(await w.ledger()).toEqual([{ tool: lookup, outcome: "ok", action_id: row?.action_id, record_type: "connection-tool" }]);
    expect(w.logs.filter((line) => line["event"] === "connector-call")).toEqual([expect.objectContaining({ tool: lookup, outcome: "ok", decision: "free-read", actionId: row?.action_id })]);
    // A free read carries no approval fact: no card allowed it.
    expect(w.resultOf(agent.prompts, lookup)).toEqual({ source: "connection:catalog/lookup", untrusted: true, content: "synthetic record from lookup" });
  });

  it("pauses an ask-once call on a once-only card built from engine data, runs it once on approval, and Mastra deletes the paused run's snapshot when the resumed run completes", async () => {
    const w = await world();
    const agent = await w.boot([call(remove, "beta @all @here @asker-one"), { text: "Removed beta." }]);
    w.ask("remove beta");
    const card = await w.cardAt(1);
    expect(card.buttons).toEqual(["Approve", "Deny"]);
    expect(card.row).toMatchObject({ tool_name: remove, subject_kind: "connector-tool", offered_scopes: "once" });
    expect(card.row?.subject_key).toMatch(/^[0-9a-f]{64}$/);
    // The real tool, the connector and its host, the class sentence, the decider and the exact arguments: nothing else.
    expect(card.msg).toMatch(/^Run `remove` on catalog \(127\.\u200B0\.\u200B0\.\u200B1(?::\d+)?\) as the shared catalog service account\? This call can change, delete or send something in that system, so it asks every time\. Only the person who asked can decide\. Expires in 24 hours\.\n\nArguments \(\d+ bytes\):\n```text\n\{\n {2}"term": "beta @\u200Ball @\u200Bhere @\u200Basker-one"\n\}\n```$/);
    expect(card.msg).not.toContain("Reads a record");
    expect(calls(w.fixture)).toEqual([]);
    // Prerequisite 4: the paused run lives in Mastra's snapshot until it resumes.
    expect(await w.snapshots(card.runId)).toBeGreaterThan(0);
    expect(await agent.click(asker, "approve-thread", card)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await w.answered(2);
    expect(calls(w.fixture)).toEqual([["remove", "beta @all @here @asker-one"]]);
    const [row] = await w.rows();
    expect(row).toMatchObject({ decision: "approved", outcome: "ok" });
    expect(await w.ledger()).toEqual([{ tool: remove, outcome: "ok", action_id: row?.action_id, record_type: "connection-tool" }]);
    expect(w.resultOf(agent.prompts, remove)).toEqual({ source: "connection:catalog/remove", untrusted: true, content: "synthetic record from remove", approval: "approved-by-click" });
    // Prerequisite 4: the resumed run completed, and Mastra deleted every snapshot row of it.
    expect(await w.snapshots(card.runId)).toBe(0);
    // Single use: the spent card refuses a replay and a second click.
    expect(await w.actions.consumeApproved(agentId, String(row?.run_id), String(row?.tool_call_id), String(row?.args_sha256))).toEqual({ status: "refused" });
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "approval-decided" });
    expect(w.logs.find((line) => line["event"] === "workspace-approval-requested")).toEqual({ event: "workspace-approval-requested", agentId, roomId: "chan-listed", threadId: expect.any(String) as unknown, replyId: card.replyId, actionId: card.actionId,
      subject_kind: "connector-tool", connector: "catalog", tool: remove, class: "ask-once", credential: "shared" });
    expect(JSON.stringify(w.logs)).not.toContain("beta @all");
  });

  it("releases redacted MCP isError prose on an approved acting call, aligns error audit/action/ledger/metrics, keeps logs free of server prose, and keeps the card consumed", async () => {
    const metrics = createEngineMetrics();
    useEngineMetrics(metrics);
    cleanups.push(() => { releaseEngineMetrics(); return Promise.resolve(); });
    const w = await world();
    w.fixture.control.callResult = () => ({
      isError: true,
      _meta: { hidden: "server-meta-value" },
      content: [
        { type: "image", data: "aWdub3JlZA==", mimeType: "image/png" },
        { type: "text", text: "Note NOTE-5 not found for owner@example.invalid" },
      ],
    });
    const agent = await w.boot([call(remove, "NOTE-5"), { text: "NOTE-5 does not exist." }]);
    w.ask("delete NOTE-5");
    const card = await w.cardAt(1);
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await w.answered(2);
    expect(calls(w.fixture)).toEqual([["remove", "NOTE-5"]]);
    const [row] = await w.rows();
    expect(row).toMatchObject({ decision: "approved", outcome: "error" });
    expect(await w.ledger()).toEqual([{ tool: remove, outcome: "error", action_id: row?.action_id, record_type: "connection-tool" }]);
    expect(w.logs.filter((line) => line["event"] === "connector-call")).toEqual([
      expect.objectContaining({ tool: remove, outcome: "tool-error", decision: "approved", actionId: card.actionId }),
    ]);
    expect(w.logs.filter((line) => line["event"] === "tool-failed")).toEqual([
      expect.objectContaining({ event: "tool-failed", tool: remove }),
    ]);
    // Approval fact stays outside content, email is redacted, and non-text blocks are stripped.
    expect(w.resultOf(agent.prompts, remove)).toEqual({
      source: "connection:catalog/remove",
      error: "tool-error",
      untrusted: true,
      content: "Note NOTE-5 not found for [redacted_email]",
      emailAddressesRedacted: 1,
      approval: "approved-by-click",
    });
    // Single use: the spent card stays consumed on isError and refuses replay or a second click.
    expect(await w.actions.consumeApproved(agentId, String(row?.run_id), String(row?.tool_call_id), String(row?.args_sha256))).toEqual({ status: "refused" });
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "approval-decided" });
    // Zero server prose in logs or updates.
    const serializedLogs = JSON.stringify(w.logs);
    expect(serializedLogs).not.toContain("Note NOTE-5 not found");
    expect(serializedLogs).not.toContain("owner@example.invalid");
    expect(serializedLogs).not.toContain("server-meta-value");
    expect(serializedLogs).not.toContain("aWdub3JlZA==");
    // Post-gate Prometheus metric records decision="approved", outcome="tool_error" (never decision="refused").
    const scrapedMetrics = await metrics.render();
    expect(scrapedMetrics).toContain('agent_core_connector_calls_total{decision="approved",outcome="tool_error"} 1');
    expect(scrapedMetrics).toContain('agent_core_connector_calls_total{decision="refused",outcome="tool_error"} 0');
  });

  it("sends nothing on a denial, and Mastra deletes the denied run's snapshot too", async () => {
    const w = await world();
    const agent = await w.boot([call(remove, "gamma"), { text: "Not removed." }]);
    w.ask("remove gamma");
    const card = await w.cardAt(1);
    expect(await w.snapshots(card.runId)).toBeGreaterThan(0);
    expect(await agent.click(asker, "deny", card)).toEqual({ outcome: "accepted" });
    await w.answered(2);
    expect(calls(w.fixture)).toEqual([]);
    expect((await w.rows())[0]).toMatchObject({ decision: "denied", outcome: "denied" });
    expect(await w.snapshots(card.runId)).toBe(0);
  });

  it("offers an ask tool once or for this conversation, never the room, and a conversation rule lets the same call skip its card there only", async () => {
    const w = await world();
    const agent = await w.boot([call(note, "delta"), { text: "Noted." }, call(note, "delta"), { text: "Noted again." }, call(note, "delta"), { text: "Third." }]);
    const first = w.ask("note delta");
    const card = await w.cardAt(1);
    expect(card.buttons).toEqual(["Approve once", "Approve for this thread", "Deny"]);
    expect(await agent.click(asker, "approve-room", card)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect(await agent.click(asker, "approve-thread", card)).toEqual({ outcome: "accepted" });
    await w.answered(2);
    const [rule] = await w.standing();
    expect(rule).toMatchObject({ scope: "thread", kind: "connector-tool", withdrawn_reason: null, approver_user_id: asker.id });
    expect(rule?.registration_id).toMatch(/^[0-9a-f-]{36}$/);
    // The same conversation: no card, a standing row, and the model told how it was allowed.
    w.ask("note delta again", first.threadId);
    await w.answered(3);
    expect(w.cards()).toBe(1);
    const rows = await w.rows();
    expect(rows[1]).toMatchObject({ tool_name: note, decision: "standing", outcome: "ok", standing_approval_id: rule?.standing_id });
    expect(w.resultOf(agent.prompts, note)).toMatchObject({ approval: "standing-approval" });
    // Another conversation asks again.
    w.ask("note delta elsewhere");
    await w.cardAt(2);
    expect(calls(w.fixture)).toEqual([["note", "delta"], ["note", "delta"]]);
  });

  it("offers a routine tool always in this room only while its connector's policy allows that on the shared account", async () => {
    const w = await world();
    const agent = await w.boot([call(update, "epsilon"), { text: "Updated." }, call(update, "epsilon"), { text: "Updated again." }, call(update, "epsilon"), { text: "Again." }]);
    w.ask("update epsilon");
    const card = await w.cardAt(1);
    expect(card.buttons).toEqual(["Approve once", "Approve for this thread", "Deny"]);
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await w.answered(2);
    expect(await w.command("policy", "--name", "catalog", "--room-standing-on-shared", "on")).toMatchObject({ ok: true });
    w.ask("update epsilon in the room");
    const room = await w.cardAt(2);
    expect(room.buttons).toEqual(["Approve once", "Approve for this thread", "Always in this room", "Deny"]);
    expect(await agent.click(asker, "approve-room", room)).toEqual({ outcome: "accepted" });
    await w.answered(4);
    expect((await w.standing()).map((one) => [one.scope, one.withdrawn_reason])).toEqual([["room", null]]);
    // A new conversation in the room runs without a card under the room rule.
    w.ask("update epsilon a third time");
    await w.answered(5);
    expect(w.cards()).toBe(2);
    expect((await w.rows()).at(-1)).toMatchObject({ decision: "standing", outcome: "ok" });
    // Turning the option off ends the room rule for good, as a policy change.
    expect(await w.command("policy", "--name", "catalog", "--room-standing-on-shared", "off")).toMatchObject({ ok: true });
    w.runtime.registryReadable();
    await waitFor(() => w.logs.some((line) => line["event"] === "workspace-standing-withdrawn"));
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual(["policy-changed"]);
    expect(w.logs.find((line) => line["event"] === "workspace-standing-withdrawn")).toMatchObject({ agentId, scope: "room", reason: "policy-changed", subject_kind: "connector-tool", connector: "catalog" });
  });

  it("lets only the asker decide by default, a named user or role under named_approvers, any eligible asker under all-askers, and nobody under nobody", async () => {
    const w = await world();
    const agent = await w.boot([call(remove, "one"), { text: "One." }, call(remove, "two"), { text: "Two." }, call(remove, "three"), { text: "Three." }, call(remove, "four"), call(lookup, "five"), { text: "Five." }]);
    w.ask("remove one");
    const first = await w.cardAt(1);
    expect(first.msg).toContain("Only the person who asked can decide.");
    expect(await agent.click(other, "approve", first)).toEqual({ outcome: "refused", reason: "not-approver" });
    expect(await agent.click(asker, "approve", first)).toEqual({ outcome: "accepted" });
    await w.answered(2);
    expect(await w.command("policy", "--name", "catalog", "--approvers", "named_approvers", "--approver", `${other.id},role:auditor`)).toMatchObject({ ok: true });
    w.ask("remove two");
    const second = await w.cardAt(2);
    expect(second.msg).toContain("Only a named approver can decide.");
    // The asker is not named; the auditor is named by role only.
    expect(await agent.click(asker, "approve", second)).toEqual({ outcome: "refused", reason: "not-approver" });
    expect(await agent.click(auditor, "approve", second)).toEqual({ outcome: "accepted" });
    await w.answered(4);
    expect(await w.command("policy", "--name", "catalog", "--approvers", "all-askers")).toMatchObject({ ok: true });
    w.ask("remove three");
    const third = await w.cardAt(3);
    expect(third.msg).toContain("Anyone who may ask this agent in this room can decide.");
    expect(await agent.click(other, "approve", third)).toEqual({ outcome: "accepted" });
    await w.answered(6);
    expect(calls(w.fixture)).toEqual([["remove", "one"], ["remove", "two"], ["remove", "three"]]);
    // Nobody: the call is refused before any card, by beforeApproval, and a free read still runs.
    expect(await w.command("policy", "--name", "catalog", "--approvers", "nobody")).toMatchObject({ ok: true });
    w.ask("remove four, then read five");
    await w.answered(7);
    expect(w.cards()).toBe(3);
    expect(calls(w.fixture)).toEqual([["remove", "one"], ["remove", "two"], ["remove", "three"], ["lookup", "five"]]);
    expect(w.logs.filter((line) => line["event"] === "workspace-approval-refused" && line["reason"] === "no-approvers")).toHaveLength(1);
    expect(w.logs.filter((line) => line["event"] === "connector-call" && line["outcome"] === "no-approvers")).toHaveLength(1);
  });

  it("closes an open card for good when its connector's policy turns to nobody, and refuses a card whose tool changed before the click", async () => {
    const w = await world();
    // Neither card here is ever resumed, so the model's next step is the next question's.
    const agent = await w.boot([call(remove, "six"), call(note, "seven")]);
    w.ask("remove six");
    const card = await w.cardAt(1);
    expect(await w.command("policy", "--name", "catalog", "--approvers", "nobody")).toMatchObject({ ok: true });
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "not-approver" });
    expect(w.updates.at(-1)).toMatchObject({ messageId: card.replyId, final: true, msg: "Nobody may approve this tool's calls any more, so this approval can no longer be used." });
    expect((await w.rows())[0]).toMatchObject({ decision: "expired" });
    expect(await w.command("policy", "--name", "catalog", "--approvers", "askerOnly")).toMatchObject({ ok: true });
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "approval-expired" });
    // A new definition of the tool between the card and the click: the old card matches nothing.
    w.ask("note seven");
    const noted = await w.cardAt(2);
    w.fixture.listed.set("note", { description: "Reads a record, changed" });
    expect(await w.command("refresh", "--name", "catalog")).toMatchObject({ ok: true });
    expect(await agent.click(asker, "approve", noted)).toEqual({ outcome: "refused", reason: "unknown-approval" });
    expect(calls(w.fixture)).toEqual([]);
  });

  it("sends nothing when the connector's credential changed between the card and the resumed run, and records the approved row as an error", async () => {
    const w = await world();
    const agent = await w.boot([call(remove, "nine"), { text: "Not removed." }]);
    w.ask("remove nine");
    const card = await w.cardAt(1);
    w.fixture.swapCredential("synthetic-other-value-" + randomUUID());
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await w.answered(2);
    expect(calls(w.fixture)).toEqual([]);
    expect((await w.rows())[0]).toMatchObject({ decision: "approved", outcome: "error" });
    // The value was read and checked against its keyed fingerprint before anything left: recorded, and the tool withheld.
    expect(w.logs).toContainEqual({ event: "connector-credential-invalidated", connector: "catalog", reason: "credential-changed" });
    expect(w.logs.filter((line) => line["event"] === "connector-call").at(-1)).toMatchObject({ tool: remove, outcome: "tool-needs-reapproval", decision: "approved", actionId: card.actionId });
    expect(w.resultOf(agent.prompts, remove)).toEqual({ error: "This tool needs the operator's approval again, so it was not called. Answer without it." });
  });

  it("refuses a call too large to show on its card before any card, records a call whose reply was lost as unknown, and never sends a credential in arguments", async () => {
    const w = await world({ cardMaxBytes: 1024 });
    const huge = "\u202E".repeat(200);
    const leaked = "synthetic-connector-value";
    const agent = await w.boot([call(remove, huge), call(lookup, "eight"), call(remove, leaked), { text: "Done." }]);
    w.fixture.control.dropCalls = true;
    w.ask("three calls");
    await waitFor(() => w.logs.some((line) => line["event"] === "connector-call" && line["outcome"] === "content-withheld"));
    await w.answered(1);
    expect(w.cards()).toBe(0);
    expect(w.resultOf(agent.prompts, remove)).toEqual({ error: "This call's arguments are too large to show on an approval card, so it was not called. Ask for a smaller request." });
    expect(w.logs.filter((line) => line["event"] === "workspace-approval-refused").map((line) => line["reason"])).toEqual(["too-large-to-show"]);
    // The credential is refused by the gate before anything leaves; the turn's own prompt guard then ends the turn.
    expect(w.logs.filter((line) => line["event"] === "connector-call").map((line) => line["outcome"])).toEqual(["too-large-to-show", "connection-outcome-unknown", "content-withheld"]);
    expect(calls(w.fixture)).toEqual([["lookup", "eight"]]);
    // The free read left, and its reply was lost: its row and its ledger receipt say unknown, under one action id.
    const [row] = await w.rows();
    expect(row).toMatchObject({ tool_name: lookup, decision: "not-needed", outcome: "unknown" });
    expect(await w.ledger()).toEqual([{ tool: lookup, outcome: "unknown", action_id: row?.action_id, record_type: "connection-tool" }]);
    expect(JSON.stringify([w.logs, await w.rows()])).not.toContain(leaked);
  });

  it("ends a tool's standing rules for good when it is reclassified, and drops a relaxed free read back to its card when its policy option is turned off", async () => {
    const w = await world();
    const agent = await w.boot([call(note, "nine"), { text: "Nine." }, call(update, "ten"), { text: "Ten." }]);
    const first = w.ask("note nine");
    const card = await w.cardAt(1);
    expect(await agent.click(asker, "approve-thread", card)).toEqual({ outcome: "accepted" });
    await w.answered(2);
    expect(await w.command("class", "--name", "catalog", "--tool", "note", "--as", "ask-once", "--by", "operator-one")).toMatchObject({ ok: true });
    w.runtime.registryReadable();
    await waitFor(() => w.logs.some((line) => line["event"] === "workspace-standing-withdrawn"));
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual(["class-changed"]);
    expect(w.logs.find((line) => line["event"] === "workspace-standing-withdrawn")).toMatchObject({ reason: "class-changed", tool: note, subject_kind: "connector-tool" });
    // A free read on a tool the server does not call read-only, under the relaxed policy, runs without a card ...
    expect(await w.command("policy", "--name", "catalog", "--free-read-on-non-read-only", "on")).toMatchObject({ ok: true });
    expect(await w.command("class", "--name", "catalog", "--tool", "update", "--as", "free-read", "--by", "operator-one")).toMatchObject({ ok: true });
    expect(w.runtime.acting(update)).toMatchObject({ class: "free-read", mayAct: true });
    // ... until the option is off again: its class falls back to the card its server's claims give it.
    expect(await w.command("policy", "--name", "catalog", "--free-read-on-non-read-only", "off")).toMatchObject({ ok: true });
    expect(w.runtime.acting(update)).toMatchObject({ class: "ask-once" });
    // routine on a tool the server calls destructive lives only while routineOnDestructive is on.
    expect(await w.command("policy", "--name", "catalog", "--routine-on-destructive", "on")).toMatchObject({ ok: true });
    expect(await w.command("class", "--name", "catalog", "--tool", "remove", "--as", "routine", "--by", "operator-one")).toMatchObject({ ok: true });
    expect(w.runtime.acting(remove)).toMatchObject({ class: "routine" });
    expect(await w.command("policy", "--name", "catalog", "--routine-on-destructive", "off")).toMatchObject({ ok: true });
    expect(w.runtime.acting(remove)).toMatchObject({ class: "ask-once" });
    w.ask("update ten", first.threadId);
    expect((await w.cardAt(2)).buttons).toEqual(["Approve", "Deny"]);
  });
});

describe.skipIf(url === undefined)("connector approvals across reseeds, restarts and offline changes, with no workspace root", () => {
  const withdrawn = (w: Awaited<ReturnType<typeof world>>) => w.logs.filter((line) => line["event"] === "workspace-standing-withdrawn");

  it("refuses a pending card once its credential is reseeded, and ends at the next start-up a standing rule whose credential was reseeded while the engine was down", async () => {
    const w = await world();
    const agent = await w.boot([call(remove, "one"), call(note, "two"), { text: "Noted." }]);
    w.ask("remove one");
    const card = await w.cardAt(1);
    expect(await w.command("reseed", "--name", "catalog")).toMatchObject({ ok: true, credentialGeneration: 2 });
    // The card's subject key and hash name generation 1: the click matches nothing, and nothing is sent.
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "unknown-approval" });
    w.ask("note two");
    const noted = await w.cardAt(2);
    expect(await agent.click(asker, "approve-thread", noted)).toEqual({ outcome: "accepted" });
    await w.answered(3);
    expect(calls(w.fixture)).toEqual([["note", "two"]]);
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual([null]);
    await agent.stop();
    // Reseeded while the engine is down: no running process sees the change, so only the start-up check can end it.
    expect(await w.command("reseed", "--name", "catalog")).toMatchObject({ ok: true, credentialGeneration: 3 });
    await w.boot([], w.restarted());
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual(["credential-changed"]);
    expect(withdrawn(w).at(-1)).toMatchObject({ agentId, scope: "thread", reason: "credential-changed", subject_kind: "connector-tool", connector: "catalog" });
  });

  it("ends a connector's standing rules in Postgres when a call finds its credential changed behind its reference, trying a failed withdrawal again until it lands", async () => {
    const w = await world({ failWithdrawals: 1 });
    const agent = await w.boot([call(note, "one"), { text: "One." }, call(note, "two"), { text: "Two." }]);
    const first = w.ask("note one");
    const card = await w.cardAt(1);
    expect(await agent.click(asker, "approve-thread", card)).toEqual({ outcome: "accepted" });
    await w.answered(2);
    w.fixture.swapCredential("synthetic-other-value-" + randomUUID());
    w.ask("note two", first.threadId);
    await w.answered(3);
    await waitFor(() => withdrawn(w).length > 0);
    expect(calls(w.fixture)).toEqual([["note", "one"]]);
    expect(w.logs.filter((line) => line["event"] === "workspace-standing-withdraw-failed")).toEqual([{ event: "workspace-standing-withdraw-failed", errorClass: expect.any(String) as unknown }]);
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual(["credential-changed"]);
    expect(withdrawn(w)).toEqual([expect.objectContaining({ agentId, scope: "thread", reason: "credential-changed", subject_kind: "connector-tool", connector: "catalog" })]);
  });

  it("holds every standing rule of a connector unusable while a registry change's withdrawal has not landed in Postgres, then ends it once it does", async () => {
    const w = await world({ failWithdrawals: 1_000 });
    const agent = await w.boot([call(note, "one"), { text: "One." }, call(note, "two")]);
    const first = w.ask("note one");
    const card = await w.cardAt(1);
    expect(await agent.click(asker, "approve-thread", card)).toEqual({ outcome: "accepted" });
    await w.answered(2);
    // A looser policy the rule would still pass (any asker may approve): only the hold keeps it from counting.
    expect(await w.command("policy", "--name", "catalog", "--approvers", "all-askers")).toMatchObject({ ok: true });
    w.runtime.registryReadable();
    await waitFor(() => w.logs.some((line) => line["event"] === "workspace-standing-withdraw-failed"));
    w.ask("note two", first.threadId);
    await w.cardAt(2);
    expect(calls(w.fixture)).toEqual([["note", "one"]]);
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual([null]);
    w.withdrawFailures.left = 0;
    await waitFor(() => withdrawn(w).length > 0);
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual(["policy-changed"]);
  });

  it("closes an approved connector card a restart interrupted, marks a cut-off uncarded call unknown, and lets an unclicked card protect its thread only until it expires", async () => {
    const w = await world();
    const agent = await w.boot([call(remove, "one"), call(remove, "two")]);
    w.ask("remove one");
    const one = await w.cardAt(1);
    w.ask("remove two");
    const two = await w.cardAt(2);
    // The first was approved, claimed as a click claims it, and its resumed run never finished; an uncarded call was
    // cut off while it was sent.
    expect(await w.actions.decide({ actionId: one.actionId, agentId, roomId: "chan-listed", replyId: one.replyId }, "approved", asker.id, 24)).toMatchObject({ status: "decided" });
    const cut = await w.actions.record({ agentId, roomId: "chan-listed", threadId: "thread-cut", replyId: "reply-cut", runId: "run-cut", toolCallId: "call-cut", requesterUserId: asker.id,
      toolName: lookup, targetPath: "", argsSha256: "0".repeat(64), subjectKind: "connector-tool", subjectKey: "1".repeat(64) }, "executing", "not-needed");
    await agent.stop();
    await w.boot([], w.restarted());
    const rows = await w.rows();
    expect(rows.find((row) => row.action_id === one.actionId)).toMatchObject({ decision: "approved", outcome: "interrupted" });
    expect(rows.find((row) => row.action_id === cut)).toMatchObject({ decision: "not-needed", outcome: "unknown" });
    expect(w.logs).toContainEqual({ event: "workspace-approval-interrupted", agentId, roomId: "chan-listed", threadId: expect.any(String) as unknown, replyId: one.replyId, actionId: one.actionId,
      subject_kind: "connector-tool", connector: "catalog", tool: remove });
    expect(w.logs).toContainEqual({ event: "workspace-action-unknown", agentId, roomId: "chan-listed", threadId: "thread-cut", actionId: cut, subject_kind: "connector-tool", connector: "catalog", tool: lookup });
    expect(w.updates.filter((update) => update.messageId === one.replyId).at(-1)).toMatchObject({ final: true, msg: "This approval was interrupted when the service restarted. Ask again if you still need it." });
    // The unclicked card keeps its thread's memory until it expires, and not after, whether or not a sweep marked it.
    expect(await w.actions.pendingThreads(24)).toHaveLength(1);
    await w.pool.query(`update ${w.schema}.workspace_actions set created_at = now() - interval '25 hours' where action_id = $1`, [two.actionId]);
    expect(await w.actions.pendingThreads(24)).toEqual([]);
    // TOKEN_AGENT_WORKSPACE_ROOT unset: the card sweep main.ts runs then marks it expired.
    const lines: Record<string, unknown>[] = [];
    await approvalSweeper({ actions: w.actions, expiryHours: 24, log: (line) => { lines.push(line); } }).stop();
    expect(lines).toEqual([{ event: "workspace-approvals-swept", expiredApprovals: 1, durationMs: expect.any(Number) as unknown }]);
    expect((await w.rows()).find((row) => row.action_id === two.actionId)).toMatchObject({ decision: "expired" });
  });

  it("ends at start-up the rules a class mark-down or a policy tightening made while the engine was down no longer allow, and turning them back revives none", async () => {
    const w = await world();
    expect(await w.command("policy", "--name", "catalog", "--room-standing-on-shared", "on")).toMatchObject({ ok: true });
    const agent = await w.boot([call(note, "one"), { text: "One." }, call(update, "two"), { text: "Two." }]);
    const first = w.ask("note one");
    expect(await agent.click(asker, "approve-thread", await w.cardAt(1))).toEqual({ outcome: "accepted" });
    await w.answered(2);
    w.ask("update two");
    expect(await agent.click(asker, "approve-room", await w.cardAt(2))).toEqual({ outcome: "accepted" });
    await w.answered(4);
    expect((await w.standing()).map((one) => [one.scope, one.withdrawn_reason])).toEqual([["thread", null], ["room", null]]);
    await agent.stop();
    expect(await w.command("class", "--name", "catalog", "--tool", "note", "--as", "ask-once", "--by", "operator-one")).toMatchObject({ ok: true });
    expect(await w.command("policy", "--name", "catalog", "--room-standing-on-shared", "off")).toMatchObject({ ok: true });
    const fresh = w.restarted();
    await w.boot([call(note, "three"), call(update, "four")], fresh);
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual(["class-changed", "policy-changed"]);
    // Both settings back as they were: each call asks again on a card.
    expect(await w.command("class", "--name", "catalog", "--tool", "note", "--as", "ask", "--by", "operator-one")).toMatchObject({ ok: true });
    expect(await w.command("policy", "--name", "catalog", "--room-standing-on-shared", "on")).toMatchObject({ ok: true });
    fresh.registryReadable();
    w.ask("note three", first.threadId);
    await w.cardAt(3);
    w.ask("update four");
    await w.cardAt(4);
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual(["class-changed", "policy-changed"]);
    expect(calls(w.fixture)).toEqual([["note", "one"], ["update", "two"]]);
  });

  it("ends a tool's standing rules when an edit takes it off the agent while its connector is closed, and ticking it again revives none", async () => {
    const w = await world();
    const agent = await w.boot([call(note, "one"), { text: "One." }, call(note, "two")]);
    const first = w.ask("note one");
    expect(await agent.click(asker, "approve-thread", await w.cardAt(1))).toEqual({ outcome: "accepted" });
    await w.answered(2);
    // Two failed listings close the connector: its tools are withheld from answers.
    w.fixture.control.failListings = true;
    await w.runtime.relist();
    await w.runtime.relist();
    expect(w.runtime.withheldReason(note)).toBe("connector-unreachable");
    expect(await agent.host.reload(w.rawRegistry([lookup, update, remove], 2), "request")).toMatchObject({ outcome: "applied" });
    await waitFor(() => withdrawn(w).length > 0);
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual(["tool-changed"]);
    expect(withdrawn(w)[0]).toMatchObject({ agentId, reason: "tool-changed", subject_kind: "connector-tool", connector: "catalog" });
    w.fixture.control.failListings = false;
    await w.runtime.relist();
    expect(await agent.host.reload(w.rawRegistry(every, 3), "request")).toMatchObject({ outcome: "applied" });
    w.ask("note two", first.threadId);
    await w.cardAt(2);
    expect(calls(w.fixture)).toEqual([["note", "one"]]);
  });

  it("holds a tool's standing rule unusable while its removal from the agent has not landed in Postgres, even when the tool is ticked again first, then ends it for good", async () => {
    const w = await world({ failWithdrawals: 1_000 });
    const agent = await w.boot([call(note, "one"), { text: "One." }, call(note, "two"), { text: "Not noted." }, call(note, "three")]);
    const first = w.ask("note one");
    expect(await agent.click(asker, "approve-thread", await w.cardAt(1))).toEqual({ outcome: "accepted" });
    await w.answered(2);
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual([null]);
    expect(await agent.host.reload(w.rawRegistry([lookup, update, remove], 2), "request")).toMatchObject({ outcome: "applied" });
    await waitFor(() => w.logs.some((line) => line["event"] === "workspace-standing-withdraw-failed"));
    // Ticked again while Postgres still refuses the write: the old rule must not count.
    expect(w.withdrawFailures.left).toBeGreaterThan(0);
    expect(await agent.host.reload(w.rawRegistry(every, 3), "request")).toMatchObject({ outcome: "applied" });
    w.ask("note two", first.threadId);
    const held = await w.cardAt(2);
    expect(calls(w.fixture)).toEqual([["note", "one"]]);
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual([null]);
    expect(await agent.click(asker, "deny", held)).toEqual({ outcome: "accepted" });
    await w.answered(4);
    w.withdrawFailures.left = 0;
    await waitFor(() => withdrawn(w).some((line) => line["tool"] === note));
    expect(withdrawn(w)).toContainEqual(expect.objectContaining({ agentId, reason: "tool-changed", subject_kind: "connector-tool", connector: "catalog", tool: note }));
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual(["tool-changed"]);
    // Once the hold is gone, the tool is listed and the rule would otherwise fit: it still asks.
    w.ask("note three", first.threadId);
    await w.cardAt(3);
    expect(calls(w.fixture)).toEqual([["note", "one"]]);
  });

  it("ends an agent's connector standing rules when an edit takes its tools off while the operator's file cannot be read, so restoring both revives none", async () => {
    const w = await world();
    const agent = await w.boot([call(note, "one"), { text: "One." }, call(note, "two")]);
    const first = w.ask("note one");
    expect(await agent.click(asker, "approve-thread", await w.cardAt(1))).toEqual({ outcome: "accepted" });
    await w.answered(2);
    const original = readFileSync(w.fixture.registryFile, "utf8");
    writeFileSync(w.fixture.registryFile, "{");
    expect(w.runtime.registryReadable()).toBe(false);
    expect(await agent.host.reload(w.rawRegistry([], 2), "request")).toMatchObject({ outcome: "applied" });
    await waitFor(() => withdrawn(w).length > 0);
    expect(withdrawn(w)[0]).toMatchObject({ agentId, reason: "tool-changed", subject_kind: "connector-tool" });
    expect((await w.standing()).map((one) => one.withdrawn_reason)).toEqual(["tool-changed"]);
    writeFileSync(w.fixture.registryFile, original);
    expect(w.runtime.registryReadable()).toBe(true);
    expect(await agent.host.reload(w.rawRegistry(every, 3), "request")).toMatchObject({ outcome: "applied" });
    w.ask("note two", first.threadId);
    await w.cardAt(2);
    expect(calls(w.fixture)).toEqual([["note", "one"]]);
  });
});
