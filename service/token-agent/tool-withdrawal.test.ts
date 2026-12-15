import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { defaultQuestionLimits } from "../limits.ts";
import { acquireOwnership, defaultOwnership } from "../ownership.ts";
import { createPageReadBudget } from "../seats/read-budget.ts";
import { WITHHELD_TOOL_ADVICE } from "../seats/tool-refusals.ts";
import { createSeatRecordClient, SEAT_HEAD_PATH, SEAT_REPORT_PATH, type SeatTransportRequest, type SeatTransportResponse } from "../seats/transport.ts";
import { seal } from "../secrets/types.ts";
import { teamTools } from "../tools/index.ts";
import { createWebSearchCapStore, webSearchTools } from "../tools/web-search.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { scriptedModel, type Step } from "../test/fake-model.ts";
import { memoryLedger } from "../test/ledger.ts";
import { ownDatabase } from "../test/own-database.ts";
import { fakeRocketChat, testRoles, tokenTestTeam, until } from "../test/token-agent.ts";
import { postgresSpend, postgresTokenUsage } from "./accounting.ts";
import { slots } from "./admission.ts";
import { hostAdmissions } from "./admitted-entries.ts";
import { policyUnreadableNotice, type TokenConnectors } from "./connectors.ts";
import { hostHealth, type HostParts, tokenHost } from "./host.ts";
import { parseRegistry, type Registry } from "./model.ts";
import { pageRegistrySource } from "./page-source.ts";
import { hostSnapshot } from "./registry-source.ts";
import { agentSpec, specRefusal } from "./spec.ts";
import { postgresPresenceStore } from "./state.ts";
import { postgresTaintStore } from "./data-guard.ts";

// A connector tool withdrawn from a running token agent (dropped for a changed definition, unapproved, its connector
// removed, or the operator's connector file unreadable) is withheld from its answers while the agent keeps answering,
// the Agents page and /healthz say so by fixed codes, and the data-zone rule still holds for the connectors the agent
// was admitted with. Every boundary is real: the page source and the record client over a fake page, the host over one
// Postgres schema and a fake workspace, the connector runtime over a loopback MCP server, the model scripted, and web
// search over a fake provider. Every id, name and text is synthetic.

const url = ownDatabase("token_withdrawal");
const team = tokenTestTeam(["web_search"]);
const capDir = mkdtempSync(join(tmpdir(), "token-withdrawal-web-"));
const config = loadConfig({
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value", AGENT_CORE_WEB_PROVIDER: "searxng", AGENT_CORE_WEB_ENDPOINT: "http://127.0.0.1:8888",
  AGENT_CORE_WEB_DATA_POLICY: "operator-local", AGENT_CORE_WEB_CAP_FILE: join(capDir, "web-search-cap.json"),
});
const engineId = "engine-synthetic-1";
const bots = ["alpha", "beta", "gamma", "delta"].map((name) => ({ id: `bot-${name}-1`, username: `${name}-bot`, token: `synthetic-${name}-token-0123456789` }));
// Alpha is asked; beta, gamma and delta are page agents the tests read and stop.
const [alpha] = bots as [typeof bots[0], ...typeof bots];
const asker = { id: "user-asker-1", username: "asker-one" };
const scope = "Reads one synthetic record; anyone who can talk to the agent can see it.";
const lookup = connectorToolId("catalog", "lookup"), search = connectorToolId("catalog", "search");
const webHit = "Synthetic web hit";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined); });
afterAll(() => { rmSync(capDir, { recursive: true, force: true }); });

/** One page agent's record, as the Agents page stores it: published, answering with its own scripted model. */
function record(id: string, version: number, tools: string[], extra: Record<string, unknown> = {}) {
  return {
    contractVersion: "1.1.0", id, version, updatedAt: "2026-12-04T00:00:00.000Z", name: `Agent ${id}`, instructions: `You are ${id}; answer briefly.`,
    model: { provider: "openrouter", id: `synthetic/${id}-model` }, tools, skills: { commit: "c".repeat(40), ids: [] }, memory: { retentionDays: 30 },
    limits: { perPersonHour: 50, perPersonDay: 200, dailySpendUsd: 5 }, status: "published", chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-listed"] }, ...extra,
  };
}

interface Report { contractVersion: string; catalogue: { tools: string[]; toolEntries: { id: string; state?: string }[] }; setup?: Record<string, unknown>; seats: Record<string, unknown>[] }

/** The page's engine routes: each agent's head, and every report kept; the page offers 1.10.0. */
function fakePage() {
  const heads = new Map<string, { bytes?: string; version: number }>();
  const reports: Report[] = [];
  const waiting: { match: (report: Report) => boolean; resolve: (report: Report) => void }[] = [];
  const execute = (req: SeatTransportRequest): Promise<SeatTransportResponse> => {
    const target = new URL(req.url);
    if (target.pathname.endsWith(SEAT_REPORT_PATH)) {
      const report = JSON.parse(req.body?.toString("utf8") ?? "{}") as Report;
      reports.push(report);
      for (const one of [...waiting]) if (one.match(report)) { waiting.splice(waiting.indexOf(one), 1); one.resolve(report); }
      return Promise.resolve({ status: 200, body: Buffer.from(JSON.stringify({ success: true, acceptedReportVersions: ["1.10.0"] })) });
    }
    if (!target.pathname.endsWith(SEAT_HEAD_PATH)) return Promise.resolve({ status: 404, body: Buffer.alloc(0) });
    const seatId = target.searchParams.get("seat") ?? "";
    const head = heads.get(seatId) ?? { version: 0 };
    const digest = head.bytes === undefined ? null : createHash("sha256").update(head.bytes).digest("hex");
    return Promise.resolve({ status: 200, body: Buffer.from(JSON.stringify({ contractVersion: "1.1.0", requestId: req.headers["x-request-id"] ?? "", engineId, seatId, seatState: "claimed", kind: "head", headVersion: head.version, version: head.version, digest, ...(head.bytes === undefined ? {} : { bytes: head.bytes }) })) });
  };
  return {
    heads, reports,
    put: (id: string, version: number, tools: string[], extra: Record<string, unknown> = {}) => { heads.set(id, { bytes: JSON.stringify(record(id, version, tools, extra)), version }); },
    /** The first report since the `since`-th that matches: one already received, or the next that arrives. */
    reported: (match: (report: Report) => boolean, since = 0): Promise<Report> => {
      const found = reports.slice(since).find(match);
      return found !== undefined ? Promise.resolve(found) : new Promise((resolve) => { waiting.push({ match, resolve }); });
    },
    client: createSeatRecordClient({ workspaceUrl: "https://page.invalid", boundWorkspaceOrigin: "https://page.invalid", engineId, execute }),
  };
}

/** The operator's connector on a loopback MCP server, with `lookup` and `search` approved and the zone given. */
async function operatorConnector(zone: string[]) {
  const fixture = await connectorFixture("lookup", ["search"]);
  cleanups.push(() => fixture.close());
  expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
  for (const tool of ["lookup", "search"]) expect(await fixture.command("approve", "--name", "catalog", "--tool", tool, "--scope", scope)).toMatchObject({ ok: true });
  expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", ...zone)).toMatchObject({ ok: true });
  return fixture;
}

/**
 * A token host as main.ts wires it, over the page source (`page`) or the operator's file (`file`), with the connector
 * runtime, the shared admitted entries, the live guard and a fake web search provider; each agent's scripted model by id.
 */
async function withdrawalHost(fixture: Awaited<ReturnType<typeof operatorConnector>>, source: { page: ReturnType<typeof fakePage> } | { file: Registry }, steps: Record<string, Step[]>) {
  const schema = `withdrawal_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const pool = new pg.Pool({ connectionString: url, max: 8 });
  pool.on("error", () => undefined);
  cleanups.push(() => pool.end());
  await pool.query(`create schema ${schema}`);
  const storage = new PostgresStore({ id: "token-withdrawal-test", pool, schemaName: schema });
  await storage.init();
  const store = postgresPresenceStore(pool, schema);
  await store.init();
  const taint = postgresTaintStore(pool, schema);
  await taint.init();
  const owner = await acquireOwnership({ database: { connectionString: url ?? "" }, team: "token-test", schema, settings: defaultOwnership, log: () => undefined });
  cleanups.push(() => owner.release());
  const rc = fakeRocketChat(bots);
  rc.user(asker.id, asker.username);
  rc.room("chan-listed", "c", [...bots.map((one) => one.id), asker.id]);
  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>) => { logs.push(line); };
  const agents: string[] = [];
  const connectors: TokenConnectors = { runtime: fixture.runtime(agents, log), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
  const settings = { team, config, connectors };
  const admissions = hostAdmissions(connectors.runtime);
  // The web search provider: each request counted, and `onSearch` runs while one is on the wire.
  const web = { calls: 0, onSearch: undefined as (() => void) | undefined };
  const webFetch = (async () => {
    web.calls += 1;
    web.onSearch?.();
    return Response.json({ results: [{ title: webHit, url: "https://example.invalid/hit", content: "Synthetic summary" }] });
  }) as unknown as typeof fetch;
  const models = new Map<string, ReturnType<typeof scriptedModel>>();
  const { roles } = testRoles(rc, { log });
  const bindings = parseRegistry({
    agents: bots.map((bot) => ({
      agent: { agentId: bot.username.replace("-bot", ""), userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 } },
      tokenFile: `/run/secrets/${bot.username}`,
    })),
  });
  const page = "page" in source ? pageRegistrySource({
    bindings, client: source.page.client, engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"], connectors,
    refusal: (entry, admitted) => specRefusal(entry, settings, admitted), admissions, log,
    reads: { ...createPageReadBudget({ readsPerMinute: 100_000, log }), pace: { claimsMs: 3_600_000, sweepMs: 3_600_000 } },
  }) : undefined;
  const parts: HostParts = {
    team, spec: (entry) => agentSpec(entry, settings, admissions.for(entry)), refusal: (entry) => specRefusal(entry, settings, admissions.for(entry)), admissions,
    storage, store, taint, lost: owner.lost, engine: slots(4), host: bindings.host, limits: defaultQuestionLimits, rcUrl: "http://rc.invalid", fetch: rc.fetch, socket: rc.socket,
    relayAppId: undefined, personKey: (id) => `person-${id}`, maxSteps: 6, deadlineMs: 20_000, retryDelaysMs: [], connectors, log, roles,
    partition: async (agentId) => ({ ledger: memoryLedger(), usage: await postgresTokenUsage(pool, schema, 31, agentId) }),
    spend: await postgresSpend(pool, schema, undefined), cost: () => undefined,
    model: (_usage, choice) => {
      const agentId = /^synthetic\/(.+)-model$/.exec(choice?.id ?? "")?.[1] ?? "unknown";
      const scripted = scriptedModel(steps[agentId] ?? [{ text: "Synthetic answer." }]);
      models.set(agentId, scripted);
      return { model: scripted.model as unknown as MastraModelConfig };
    },
    tools: (set, access) => teamTools(set.tools, config, webFetch, access), about: { versions: {}, changelog: undefined, config },
  };
  const host = tokenHost(parts, page === undefined ? (source as { file: Registry }).file : await page.initial(), (entry) => seal(bots.find((bot) => bot.id === entry.agent.userId)?.token ?? ""));
  await host.build();
  await host.start();
  const snapshot = () => hostSnapshot(host.presences, roles, host.toolHealth);
  const watching = new AbortController();
  const watched = page?.watch((next, { via, retire, settled }) => host.reload(next, via, retire, settled), watching.signal);
  cleanups.push(async () => { watching.abort(); await watched; host.stop("signal"); await host.finished(); await storage.close(); });
  if (page !== undefined) await page.report(snapshot);
  const answered = (agentId: string) => logs.filter((line) => line["event"] === "token-agent-answer-posted" && line["agentId"] === agentId).length;
  /** Asks `bot` in the listed room and waits for its next answer. */
  const ask = async (bot: typeof alpha, text: string, options: { tmid?: string } = {}) => {
    const agentId = bot.username.replace("-bot", "");
    const before = answered(agentId);
    const asked = rc.post(asker.id, "chan-listed", `@${bot.username} ${text}`, { mention: [bot.id], ...options });
    await until(() => answered(agentId) > before, `${agentId}'s answer`);
    return asked;
  };
  const health = () => hostHealth(host.presences, roles, [], host.toolHealth, undefined, false);
  const listening = (agentId: string) => host.presences.get(agentId)?.state.listening;
  // Whether the agent answers: a refused agent still listens, but only to say it is off.
  const answering = (agentId: string) => { const state = host.presences.get(agentId)?.state; return state?.listening === true && state.off !== true; };
  const alphaHealth = () => health().body.agents.find((agent) => agent.agentId === "alpha");
  return { host, page, connectors, logs, web, models, rc, ask, health, alphaHealth, listening, answering, snapshot, report: () => { void page?.report(snapshot); } };
}

const seatOf = (report: Report, seatId: string) => report.seats.find((seat) => seat["seatId"] === seatId);
const events = (logs: readonly Record<string, unknown>[], event: string) => logs.filter((line) => line["event"] === event);
/** Every withheld and restored line so far, in order, as [event, tool, reason]. */
const transitions = (logs: readonly Record<string, unknown>[]) => logs.filter((line) => line["event"] === "connector-tool-withheld" || line["event"] === "connector-tool-restored")
  .map((line) => [line["event"], line["tool"], line["reason"]]);
/** One agent entry of the operator's registry file, answering with its own scripted model. */
const fileEntry = (version: number, tools: string[]) => ({ version, agents: [{
  agent: { agentId: "alpha", userId: alpha.id, username: alpha.username, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 } },
  tokenFile: `/run/secrets/${alpha.username}`, profile: { tools, model: { provider: "openrouter", id: "synthetic/alpha-model" } },
}] });

describe.skipIf(url === undefined)("a connector tool withdrawn from a running token agent", () => {
  it("replays the _meta drift: the agent keeps answering without the changed tool, the page and /healthz say so, and re-approval restores it", async () => {
    const fixture = await operatorConnector(["--memory"]);
    const page = fakePage();
    page.put("alpha", 1, [lookup, search]);
    const h = await withdrawalHost(fixture, { page }, { alpha: [
      { text: "Healthy answer." },
      { toolCalls: [{ name: search, input: { term: "remaining" } }] }, { text: "Answered from search alone." },
      { text: "Restored answer." },
    ] });
    // Healthy: the 1.10.0 report and /healthz.
    const first = await page.reported((report) => report.contractVersion === "1.10.0");
    expect(seatOf(first, "alpha")).toMatchObject({ availability: "available", reason: "ready", toolHealth: "ok", withheld: [] });
    expect(h.health()).toMatchObject({ status: 200, body: { listening: true, status: "ok" } });
    expect(h.alphaHealth()).toMatchObject({ listening: true, tools: "ok", withheld: 0, reasons: [] });
    await h.ask(alpha, "a first synthetic question");
    expect(JSON.stringify(h.models.get("alpha")?.tools[0])).toContain(lookup);

    // The server adds a top-level `_meta` label to the approved `lookup`: the timer's listing drops it.
    fixture.listed.set("lookup", { _meta: { "io.example/label": "synthetic display label" } });
    await h.connectors.runtime.relist();
    expect(events(h.logs, "connector-tool-dropped")).toEqual([{ event: "connector-tool-dropped", connector: "catalog", tool: lookup, reason: "tool-changed" }]);
    // The page sweep reads the same version again, body and all, then without its body: the agent stays up both times.
    expect(await h.page?.request()).toMatchObject({ outcome: "applied" });
    page.heads.set("alpha", { version: 1 });
    expect(await h.page?.request()).toMatchObject({ outcome: "applied" });
    expect(events(h.logs, "page-source-entry-refused")).toEqual([]);
    expect(events(h.logs, "token-agent-stopped")).toEqual([]);
    expect(h.listening("alpha")).toBe(true);

    // It answers with what remains: `search` is offered and called, `lookup` neither, and the model reads only the fixed notice.
    const asked = await h.ask(alpha, "a second synthetic question");
    const model = h.models.get("alpha");
    const offered = JSON.stringify(model?.tools[1]);
    expect([offered.includes(search), offered.includes(lookup)]).toEqual([true, false]);
    expect(fixture.called.map((call) => call.name)).toEqual(["search"]);
    const prompt = JSON.stringify(model?.prompts[1]);
    expect(prompt).toContain("These tools are unavailable right now because the operator must approve them again: catalog: lookup. If answering needs one of them, tell the person it is unavailable right now. Otherwise do not mention it.");
    expect(JSON.stringify(model?.prompts)).not.toMatch(/_meta|io\.example|synthetic display label/);
    expect(h.rc.sentBy("chan-listed", alpha.id).filter((message) => message.tmid === asked._id).at(-1)?.msg).toContain("Answered from search alone.");

    // The page: active and degraded, naming the tool and why, and the admin's choice of it kept.
    let since = page.reports.length;
    h.report();
    const degraded = await page.reported((report) => report.contractVersion === "1.10.0" && seatOf(report, "alpha")?.["toolHealth"] === "degraded", since);
    expect(seatOf(degraded, "alpha")).toMatchObject({
      availability: "available", reason: "ready", toolHealth: "degraded", withheld: [{ tool: lookup, reason: "tool-needs-reapproval" }],
      advice: WITHHELD_TOOL_ADVICE["tool-needs-reapproval"], allowedTools: expect.arrayContaining([lookup, search]) as unknown,
    });
    expect(degraded.catalogue.toolEntries.find((entry) => entry.id === lookup)).toMatchObject({ state: "needs-reapproval" });
    expect(degraded.setup).toMatchObject({ availability: "available" });
    // /healthz: still 200 and listening, degraded by count and fixed reason, with no tool id or connector name.
    const health = h.health();
    expect(health).toMatchObject({ status: 200, body: { listening: true, status: "degraded" } });
    expect(h.alphaHealth()).toEqual({ agentId: "alpha", botUserId: "bot-alpha-1", listening: true, tokenState: "present", tools: "degraded", withheld: 1, reasons: ["tool-needs-reapproval"] });
    expect(JSON.stringify(health)).not.toMatch(/lookup|catalog|connection_/);
    expect(events(h.logs, "connector-tool-withheld")).toEqual([{ event: "connector-tool-withheld", agentId: "alpha", connector: "catalog", tool: lookup, reason: "tool-changed" }]);

    // The operator lists and approves the new definition: the tool is back, logged once, and both views are healthy.
    expect(await fixture.command("refresh", "--name", "catalog")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true });
    expect(h.health()).toMatchObject({ status: 200, body: { status: "ok" } });
    expect(h.alphaHealth()).toMatchObject({ tools: "ok", withheld: 0, reasons: [] });
    expect(events(h.logs, "connector-tool-restored")).toEqual([{ event: "connector-tool-restored", agentId: "alpha", connector: "catalog", tool: lookup, reason: "reapproved" }]);
    await h.ask(alpha, "a third synthetic question");
    expect(JSON.stringify(model?.tools.at(-1))).toContain(lookup);
    expect(JSON.stringify(model?.prompts.at(-1))).not.toContain("These tools are unavailable right now");
    since = page.reports.length;
    h.report();
    const restored = await page.reported((report) => report.contractVersion === "1.10.0" && seatOf(report, "alpha")?.["toolHealth"] === "ok", since);
    expect(seatOf(restored, "alpha")).toMatchObject({ availability: "available", withheld: [] });
    expect(JSON.stringify(h.logs)).not.toMatch(/synthetic display label|synthetic-[a-z]+-token/);
  }, 120_000);

  it("keeps the connectors an agent was admitted with in its zone: an unapproval degrades it, a tightened zone or a removed connector turns it off, and a new version is admitted again", async () => {
    const fixture = await operatorConnector(["--public", "--memory"]);
    const page = fakePage();
    page.put("alpha", 1, [lookup, "web_search"]);
    page.put("beta", 1, ["web_search"]);
    page.put("gamma", 1, [search]);
    page.put("delta", 1, [lookup]);
    const h = await withdrawalHost(fixture, { page }, { alpha: [
      { toolCalls: [{ name: lookup, input: { term: "remember" } }] }, { text: "Noted the synthetic record." },
      { toolCalls: [{ name: "web_search", input: { query: "synthetic allowed query" } }] }, { text: "Searched the web." },
      { toolCalls: [{ name: "web_search", input: { query: "synthetic refused query" } }] }, { text: "Answered without the web." },
    ] });
    const root = await h.ask(alpha, "remember a synthetic record");
    expect(fixture.called.map((call) => call.name)).toEqual(["lookup"]);

    // The operator unapproves `lookup`. Alpha's and delta's running versions stay up, the tool withheld; an unrelated
    // edit to beta applies; delta's new version naming the unapproved tool is refused, since it is admitted again.
    expect(await fixture.command("unapprove", "--name", "catalog", "--tool", "lookup")).toMatchObject({ ok: true });
    page.put("beta", 2, ["web_search"], { instructions: "You are beta, edited beside a withdrawal." });
    page.put("delta", 2, [lookup], { instructions: "You are delta, saved again." });
    expect(await h.page?.request()).toMatchObject({ outcome: "applied", stopped: 0, updated: 4 });
    page.heads.set("alpha", { version: 1 });
    expect(await h.page?.request()).toMatchObject({ outcome: "applied" });
    expect(events(h.logs, "page-source-entry-refused")).toEqual([{ event: "page-source-entry-refused", agentId: "delta", reason: "seat-tool-connector-unapproved" }]);
    expect(["alpha", "beta", "gamma", "delta"].map(h.answering)).toEqual([true, true, true, false]);
    expect(h.health().body.agents.find((agent) => agent.agentId === "alpha")).toMatchObject({ tools: "degraded", withheld: 1, reasons: ["tool-unapproved"] });

    // A fresh untainted thread in the zone still allows public tools; in the tainted thread `root`, the data guard
    // refuses unapproved outbound web_search when no approval cards are available (ADR 0083).
    await h.ask(alpha, "search the web");
    expect(h.web.calls).toBe(1);
    // The operator takes public tools out of the zone. Before the page is read again, the live guard refuses alpha's
    // web search: its memory may hold the connector's data, though no connector tool of it is approved any more.
    expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    await h.ask(alpha, "search the web again", { tmid: root._id });
    expect(h.web.calls).toBe(1);
    // The page read refuses alpha with the zone code and turns it off; gamma, whose zone still holds, stays.
    expect(await h.page?.request()).toMatchObject({ outcome: "applied", stopped: 0 });
    expect(events(h.logs, "page-source-entry-refused")).toContainEqual({ event: "page-source-entry-refused", agentId: "alpha", reason: "connector-zone-mixed" });
    expect(["alpha", "gamma"].map(h.answering)).toEqual([false, true]);

    // The operator removes the connector (which also deletes its empty zone): gamma returns to the unzoned per-answer
    // data guard (ADR 0083) and stays running in degraded mode with lookup withheld.
    expect(await fixture.command("remove", "--name", "catalog")).toMatchObject({ ok: true });
    expect(await h.page?.request()).toMatchObject({ outcome: "applied", stopped: 0 });
    expect(["beta", "gamma"].map(h.answering)).toEqual([true, true]);
  }, 120_000);

  it("refuses built-in data tools live while the connector file cannot be read, leaves them out of new answers, and restores them; a file reload keeps an admitted entry", async () => {
    const fixture = await operatorConnector(["--public", "--memory"]);
    const raw = (version: number, tools: string[]) => ({ version, agents: [{
      agent: { agentId: "alpha", userId: alpha.id, username: alpha.username, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 } },
      tokenFile: `/run/secrets/${alpha.username}`, profile: { tools, model: { provider: "openrouter", id: "synthetic/alpha-model" } },
    }] });
    const h = await withdrawalHost(fixture, { file: parseRegistry(raw(1, [lookup, "web_search"])) }, { alpha: [
      { toolCalls: [{ name: lookup, input: { term: "first" } }] }, { toolCalls: [{ name: "web_search", input: { query: "synthetic during outage" } }] }, { text: "First answer." },
      { text: "Second answer." },
      { toolCalls: [{ name: "web_search", input: { query: "synthetic across a flip" } }] }, { text: "Third answer." },
      { toolCalls: [{ name: "web_search", input: { query: "synthetic after restore" } }] }, { text: "Fourth answer." },
    ] });
    const registryText = readFileSync(fixture.registryFile, "utf8");
    // The answer is already compiled when the file breaks, during its connector call: its web search never leaves.
    fixture.control.onCall = (name) => { if (name === "lookup") writeFileSync(fixture.registryFile, "{"); };
    await h.ask(alpha, "a question during an outage");
    expect([fixture.called.map((call) => call.name), h.web.calls]).toEqual([["lookup"], 0]);
    expect(events(h.logs, "connector-zone-refused")).toEqual([]);
    // A new answer meanwhile is offered no built-in data tool and no connector tool, and is told why by a fixed notice.
    fixture.control.onCall = undefined;
    await h.ask(alpha, "a question while the file is unreadable");
    const model = h.models.get("alpha");
    expect(JSON.stringify(model?.tools[3] ?? {})).not.toMatch(/web_search|connection_/);
    expect(JSON.stringify(model?.prompts[3])).toContain(policyUnreadableNotice);
    expect(h.listening("alpha")).toBe(true);
    expect(h.health()).toMatchObject({ status: 200, body: { status: "degraded", agents: [{ tools: "degraded", withheld: 1, reasons: ["connector-registry-unreadable"] }] } });
    // Readable again, the file breaks while a search is on the wire: the result is never released to the model.
    writeFileSync(fixture.registryFile, registryText);
    h.web.onSearch = () => { writeFileSync(fixture.registryFile, "{"); };
    await h.ask(alpha, "a question across a flip");
    expect(h.web.calls).toBe(1);
    expect(JSON.stringify(model?.prompts.at(-1))).not.toContain(webHit);
    // Restored: web search answers and its result reaches the model.
    h.web.onSearch = undefined;
    writeFileSync(fixture.registryFile, registryText);
    await h.ask(alpha, "a question after the restore");
    expect(h.web.calls).toBe(2);
    expect(JSON.stringify(model?.prompts.at(-1))).toContain(webHit);
    expect(h.health()).toMatchObject({ body: { status: "ok" } });

    // The operator unapproves `lookup`: the same file reloaded applies, the agent degraded; an entry edited to name a
    // connector tool the file never approved is refused whole, and the running agent goes on.
    expect(await fixture.command("unapprove", "--name", "catalog", "--tool", "lookup")).toMatchObject({ ok: true });
    expect(await h.host.reload(raw(2, [lookup, "web_search"]), "request")).toMatchObject({ outcome: "applied", version: 2, updated: 1 });
    expect(h.health().body.agents[0]).toMatchObject({ tools: "degraded", reasons: ["tool-unapproved"] });
    expect(await h.host.reload(raw(3, [lookup, "web_search", connectorToolId("catalog", "unknown")]), "request")).toEqual({ outcome: "refused", version: 3, reason: "spec-refused" });
    expect(h.listening("alpha")).toBe(true);
  }, 120_000);

  it("logs an outage that comes back changed once as a changed tool, never as restored, and restores the tool only when the operator approves it again", async () => {
    const fixture = await operatorConnector(["--memory"]);
    const page = fakePage();
    page.put("alpha", 1, [lookup]);
    const h = await withdrawalHost(fixture, { page }, { alpha: [{ text: "Answered while the source is unavailable." }, { text: "Answered with the source again." }] });
    await page.reported((report) => report.contractVersion === "1.10.0" && seatOf(report, "alpha")?.["toolHealth"] === "ok");
    // The connector stops answering listings: two failures close it, and every look sees it unreachable.
    fixture.control.failListings = true;
    await h.connectors.runtime.relist();
    await h.connectors.runtime.relist();
    expect(events(h.logs, "connector-closed")).toEqual([{ event: "connector-closed", connector: "catalog", reason: "relist-failed" }]);
    for (let look = 0; look < 2; look += 1) expect(h.alphaHealth()).toMatchObject({ listening: true, tools: "degraded", withheld: 1, reasons: ["connector-unreachable"] });
    let since = page.reports.length;
    h.report();
    const outage = await page.reported((report) => report.contractVersion === "1.10.0" && seatOf(report, "alpha")?.["toolHealth"] === "degraded", since);
    expect(seatOf(outage, "alpha")).toMatchObject({ availability: "available", reason: "ready", withheld: [{ tool: lookup, reason: "connector-unreachable" }], advice: WITHHELD_TOOL_ADVICE["connector-unreachable"] });
    expect(transitions(h.logs)).toEqual([["connector-tool-withheld", lookup, "relist-failed"]]);

    // While it is down, the server changes `lookup`; then it answers again. The listing that reopens it drops the tool.
    fixture.listed.set("lookup", { _meta: { "io.example/label": "synthetic label added during an outage" } });
    fixture.control.failListings = false;
    await h.connectors.runtime.relist();
    expect(events(h.logs, "connector-reopened")).toEqual([{ event: "connector-reopened", connector: "catalog", reason: "relist-succeeded" }]);
    expect(events(h.logs, "connector-tool-dropped")).toEqual([{ event: "connector-tool-dropped", connector: "catalog", tool: lookup, reason: "tool-changed" }]);
    // One new withheld line for the changed tool, no restored line, and repeated looks add nothing.
    for (let look = 0; look < 3; look += 1) expect(h.alphaHealth()).toMatchObject({ listening: true, tools: "degraded", withheld: 1, reasons: ["tool-needs-reapproval"] });
    expect(h.health()).toMatchObject({ status: 200, body: { listening: true, status: "degraded" } });
    expect(transitions(h.logs)).toEqual([["connector-tool-withheld", lookup, "relist-failed"], ["connector-tool-withheld", lookup, "tool-changed"]]);
    expect(events(h.logs, "connector-tool-restored")).toEqual([]);
    // The agent still answers, without the changed tool, and the page shows why.
    await h.ask(alpha, "a question after the outage");
    expect(JSON.stringify(h.models.get("alpha")?.tools[0] ?? {})).not.toContain(lookup);
    expect(fixture.called).toEqual([]);
    since = page.reports.length;
    h.report();
    const changed = await page.reported((report) => report.contractVersion === "1.10.0" && JSON.stringify(seatOf(report, "alpha")?.["withheld"] ?? []).includes("tool-needs-reapproval"), since);
    expect(seatOf(changed, "alpha")).toMatchObject({ availability: "available", toolHealth: "degraded", withheld: [{ tool: lookup, reason: "tool-needs-reapproval" }] });
    expect(events(h.logs, "connector-tool-restored")).toEqual([]);

    // Only the operator's approval of the new definition brings it back, logged once.
    expect(await fixture.command("refresh", "--name", "catalog")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true });
    for (let look = 0; look < 2; look += 1) expect(h.alphaHealth()).toMatchObject({ tools: "ok", withheld: 0, reasons: [] });
    expect(transitions(h.logs)).toEqual([["connector-tool-withheld", lookup, "relist-failed"], ["connector-tool-withheld", lookup, "tool-changed"], ["connector-tool-restored", lookup, "reapproved"]]);
    await h.ask(alpha, "a question once it is approved again");
    expect(JSON.stringify(h.models.get("alpha")?.tools.at(-1))).toContain(lookup);
  }, 120_000);

  it("logs each recovery once, in the bucket of the reason the tool was withheld for: start-up verification, an unreadable file and an unsaved drop", async () => {
    const fixture = await operatorConnector(["--memory"]);
    const h = await withdrawalHost(fixture, { file: parseRegistry(fileEntry(1, [lookup, search])) }, {});
    const look = (expected: Record<string, unknown>) => { for (let time = 0; time < 2; time += 1) expect(h.alphaHealth()).toMatchObject(expected); };
    // Start-up verification: until the first listing since start answers, both tools wait unverified.
    let release = (): void => undefined;
    fixture.control.holdListings = new Promise<void>((resolve) => { release = resolve; });
    const stopRelist = h.connectors.runtime.startRelist(60);
    look({ tools: "degraded", withheld: 2, reasons: ["connector-unverified"] });
    release();
    fixture.control.holdListings = undefined;
    await vi.waitFor(() => { expect([h.connectors.runtime.withheldReason(lookup), h.connectors.runtime.withheldReason(search)]).toEqual([undefined, undefined]); });
    look({ tools: "ok", withheld: 0 });
    stopRelist();
    // The connector file cannot be read, then can again.
    const registryText = readFileSync(fixture.registryFile, "utf8");
    writeFileSync(fixture.registryFile, "{");
    look({ tools: "degraded", withheld: 2, reasons: ["connector-registry-unreadable"] });
    writeFileSync(fixture.registryFile, registryText);
    look({ tools: "ok", withheld: 0 });
    // A drop that cannot be saved closes the connector; once it is saved, the unchanged tool comes back and the
    // changed one stays withheld as changed, never restored.
    const drops = `${fixture.registryFile}.drops.json`;
    mkdirSync(drops);
    fixture.listed.set("lookup", { _meta: { "io.example/label": "synthetic label" } });
    await h.connectors.runtime.relist();
    expect(events(h.logs, "connector-drops-save-failed")).toEqual([{ event: "connector-drops-save-failed", reason: "connector-drops-unwritable" }]);
    look({ tools: "degraded", withheld: 2, reasons: ["connector-drops-unavailable"] });
    rmSync(drops, { recursive: true });
    await h.connectors.runtime.relist();
    look({ tools: "degraded", withheld: 1, reasons: ["tool-needs-reapproval"] });
    expect(transitions(h.logs)).toEqual([
      ["connector-tool-withheld", lookup, "pending-verification"], ["connector-tool-withheld", search, "pending-verification"],
      ["connector-tool-restored", lookup, "verified"], ["connector-tool-restored", search, "verified"],
      ["connector-tool-withheld", lookup, "registry-unreadable"], ["connector-tool-withheld", search, "registry-unreadable"],
      ["connector-tool-restored", lookup, "reapproved"], ["connector-tool-restored", search, "reapproved"],
      ["connector-tool-withheld", lookup, "drops-unavailable"], ["connector-tool-withheld", search, "drops-unavailable"],
      ["connector-tool-withheld", lookup, "tool-changed"], ["connector-tool-restored", search, "relist-succeeded"],
    ]);
    // Every line carries only the agent, the connector, the tool and a fixed reason.
    expect(h.logs.filter((line) => line["event"] === "connector-tool-withheld" || line["event"] === "connector-tool-restored").every((line) => JSON.stringify(Object.keys(line).sort()) === JSON.stringify(["agentId", "connector", "event", "reason", "tool"]) && line["agentId"] === "alpha" && line["connector"] === "catalog")).toBe(true);
  }, 120_000);
});

describe("web search's own grant check", () => {
  it("asks the call's grant again just before the query leaves, and a refusal neither sends nor counts an attempt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-withdrawal-cap-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const settings = config.web;
    if (settings === undefined || settings.provider === "none") throw new Error("no web settings");
    let sent = 0;
    const fetchHit = (() => { sent += 1; return Promise.resolve(Response.json({ results: [{ title: webHit, url: "https://example.invalid/hit", content: "Synthetic summary" }] })); }) as unknown as typeof fetch;
    let refuse = true;
    const tools = webSearchTools(fetchHit, { settings: { ...settings, dailyCap: 1 }, capStore: createWebSearchCapStore(join(dir, "cap.json")), checkGrant: () => { if (refuse) throw new Error("connector-registry-unreadable"); } });
    const run = (query: string) => (tools.web_search as unknown as { execute(input: unknown, context: unknown): Promise<Record<string, unknown>> }).execute({ query }, {});
    await expect(run("synthetic refused query")).rejects.toThrow("connector-registry-unreadable");
    expect(sent).toBe(0);
    // The day's one attempt was not spent by the refusal.
    refuse = false;
    expect(await run("synthetic allowed query")).toMatchObject({ results: [expect.objectContaining({ title: webHit })] });
    expect(sent).toBe(1);
  });
});
