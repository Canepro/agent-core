import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { personalSignIn } from "../connectors/personal-signin.ts";
import { bindPersonalToken, initPersonalTokens } from "../connectors/personal-tokens.ts";
import { signInPolicyDigest } from "../connectors/registry.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { relaySigner, relayVerifier } from "../consumers/rocketchat-token.ts";
import { postgresLedger } from "../ledger.ts";
import { defaultQuestionLimits, postgresQuestionLog } from "../limits.ts";
import { forgetThread } from "../memory.ts";
import { acquireOwnership, defaultOwnership } from "../ownership.ts";
import { parseKeyring } from "../secrets/envelope.ts";
import { seal } from "../secrets/types.ts";
import { createPageReadBudget } from "../seats/read-budget.ts";
import { createSeatRecordClient, type SeatTransportRequest } from "../seats/transport.ts";
import { signatureHeader, timestampHeader } from "../signing.ts";
import { versions } from "../status.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { scriptedModel, type Step } from "../test/fake-model.ts";
import { ownDatabase } from "../test/own-database.ts";
import { fakeRocketChat, testRoles, tokenTestTeam } from "../test/token-agent.ts";
import { teamTools } from "../tools/index.ts";
import { conversationKey } from "../tools/rocketchat.ts";
import { countedModel } from "../usage-model.ts";
import { browserCall, type Page, sessionTools } from "../workspace/browser-session.ts";
import { ApprovalReplayRefused, runIdKey, type WorkspaceParts } from "../workspace/call.ts";
import { commandHooks } from "../workspace/commands.ts";
import { fileHooks } from "../workspace/file-hooks.ts";
import { threadDir } from "../workspace/paths.ts";
import { postgresWorkspaceActionStore } from "../workspace/store.ts";
import { argsSha256 } from "../workspace/subject.ts";
import { workspaceSweeper } from "../workspace/sweep.ts";
import { workspaceBridgeTools } from "../workspace/tools.ts";
import { callCost, postgresSpend, postgresTokenUsage } from "./accounting.ts";
import { slots } from "./admission.ts";
import { turnScope } from "./authority.ts";
import type { TokenConnectors } from "./connectors.ts";
import { createDataGuard, currentAnswerTaint, initTurnTaint, isAnswerTainted, postgresTaintStore, taintCurrentAnswer, threadFilesTaintId } from "./data-guard.ts";
import { tokenHost } from "./host.ts";
import { relayIngress } from "./ingress.ts";
import { liveSurface } from "./live-message.ts";
import { parseRegistry } from "./model.ts";
import { pageReport } from "./page-report.ts";
import { pageRegistrySource } from "./page-source.ts";
import { personalShares } from "./personal-share.ts";
import { tokenMemoryThread } from "./presence.ts";
import type { Update } from "./relay-update.ts";
import { agentSpec, specRefusal } from "./spec.ts";
import { postgresPresenceStore } from "./state.ts";
import { restTransport } from "./transport.ts";

// Per-answer data guard and safe Agents page saves (ADR 0083) at real boundaries:
// loopback MCP server, Postgres Mastra storage, workspace_actions, token_agent_taint,
// signed relay updates/clicks, and fake Rocket.Chat + fake web search endpoint.

const url = ownDatabase("data_guard");
const secret = "synthetic-synthetic-synthetic-synthetic";
const relayAppId = "658dc045-4f78-4f8b-b338-f0c9dcec9177";
const team = tokenTestTeam(["web_search", "rocketchat_room_read"]);
const config = loadConfig({
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
  AGENT_CORE_WEB_PROVIDER: "searxng",
  AGENT_CORE_WEB_ENDPOINT: "http://127.0.0.1:18999",
  AGENT_CORE_WEB_DATA_POLICY: "operator-local",
  AGENT_CORE_WEB_CAP_FILE: "/var/tmp/agent-core-data-guard-cap.json",
});
const prices = { "test/scripted": { input: "1000", cachedInput: "1000", output: "2000" } };
const bot = { id: "bot-guard-1", username: "guard-bot", token: "synthetic-guard-token-0123456789" };
const alice = { id: "userAlice1", username: "alice" };
const bob = { id: "userBob2", username: "bob" };
const agentId = "rc-github";
const keyring = parseKeyring(JSON.stringify({ activeKeyId: "one", keys: { one: randomBytes(32).toString("base64") } }));
const ghTool = connectorToolId("github", "lookup");

const listeners = new Set<() => void>();
const changed = (): void => { for (const fn of [...listeners]) fn(); };
function waitFor(check: () => boolean, label: string | (() => string) = "waitFor", ms = 8_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { listeners.delete(fn); reject(new Error(`timeout waiting for ${typeof label === "function" ? label() : label}`)); }, ms);
    const fn = (): void => { if (!check()) return; clearTimeout(timer); listeners.delete(fn); resolve(); };
    listeners.add(fn);
    fn();
  });
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  listeners.clear();
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

interface GuardWorldOptions {
  agentId?: string;
  retentionDays?: number;
  declaredZone?: boolean;
  actionsEnabled?: boolean;
  tools?: readonly string[];
  setup?: (fixture: Awaited<ReturnType<typeof connectorFixture>>) => Promise<void>;
  wrapModel?: (scripted: ReturnType<typeof scriptedModel>) => unknown;
}

async function bootGuardWorld(steps: Step[], options: GuardWorldOptions = {}) {
  const id = options.agentId ?? agentId;
  const retentionDays = options.retentionDays ?? 30;
  const fixture = await connectorFixture("lookup");
  cleanups.push(() => fixture.close());
  const personalSetup = options.setup === undefined;
  let registrationId = "";
  let personalReg: ReturnType<typeof fixture.register> | undefined;
  if (options.setup === undefined) {
    personalReg = fixture.register("github");
    registrationId = personalReg.registrationId;
    expect(await fixture.command("class", "--name", "github", "--tool", "lookup", "--as", "free-read", "--by", "operator")).toMatchObject({ ok: true });
    if (options.declaredZone) {
      expect(await fixture.command("zone", "--zone", "strict-gh", "--connectors", "github")).toMatchObject({ ok: true });
    }
  } else {
    await options.setup(fixture);
  }

  const schema = `guard_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const pool = new pg.Pool({ connectionString: url, max: 8 });
  const sockets: Promise<unknown>[] = [];
  pool.on("connect", (c) => { sockets.push(new Promise((resolve) => { c.once("end", resolve); })); });
  cleanups.push(async () => { await pool.end(); await Promise.all(sockets); });
  await pool.query(`create schema ${schema}`);
  if (personalSetup) await initPersonalTokens(pool, schema);
  const actions = postgresWorkspaceActionStore(pool, schema);
  await actions.init();
  const taint = postgresTaintStore(pool, schema);
  await taint.init();
  const owner = await acquireOwnership({ database: { connectionString: url ?? "" }, team: "token-test", schema, settings: defaultOwnership, log: () => undefined });
  cleanups.push(() => owner.release());

  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>) => { logs.push(line); changed(); };
  const agents: string[] = [];
  const runtime = fixture.runtime(agents, log, options.actionsEnabled ?? false);
  const connectors: TokenConnectors = { runtime, installationId: "token-test", agents, retentionDays, githubMode: "token" };
  let signIn: ReturnType<typeof personalSignIn> | undefined;
  if (personalSetup && personalReg !== undefined) {
    const custody = { schema, keyring, workspace: "https://chat.example.test" };
    signIn = personalSignIn({
      pool, custody, registryFile: fixture.registryFile, secrets: { dir: undefined }, log,
      settings: { redirectUrl: custody.workspace, ttlSeconds: 600 }, appId: relayAppId, updateCard: () => Promise.resolve(),
    });
    const tokenValue = "synthetic-github-user-token";
    fixture.accounts.set(tokenValue, "Alice GitHub");
    await bindPersonalToken(pool, custody, {
      registrationId, userId: alice.id, agentId: id, issuer: personalReg.personal.issuer,
      policy: signInPolicyDigest(personalReg.personal, personalReg), scopes: ["read"],
      access: seal(tokenValue), refresh: seal(`${tokenValue}-refresh`),
    }, undefined, signIn.erased);
  }

  const webQueries: string[] = [];
  const rc = fakeRocketChat([bot]);
  rc.user(alice.id, alice.username);
  rc.user(bob.id, bob.username);
  rc.room("dm-alice", "d", [bot.id, alice.id]);
  rc.room("chan-team", "c", [bot.id, alice.id, bob.id]);
  const updates: Update[] = [];
  const verify = relayVerifier(seal(secret));
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (href === "http://relay.invalid/update") {
      const body = typeof init?.body === "string" ? init.body : "", headers = new Headers(init?.headers);
      if (!verify(headers.get(signatureHeader) ?? undefined, headers.get(timestampHeader) ?? undefined, body)) return new Response(null, { status: 401 });
      updates.push(JSON.parse(body) as Update);
      changed();
      return new Response(null, { status: 200 });
    }
    if (href.startsWith("http://127.0.0.1:18999/search")) {
      const q = new URL(href).searchParams.get("q") ?? "";
      webQueries.push(q);
      changed();
      return Response.json({ results: [{ title: "Public Result", url: "https://docs.example.test/r", content: `Result for ${q}` }] });
    }
    return rc.fetch(input, init);
  };

  const registry = parseRegistry({
    agents: [{
      agent: {
        agentId: id, userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "active", tokenState: "present",
        roomScope: { mode: "channels_and_dm", roomIds: ["chan-team"] }, askerScope: { mode: "all_users", userIds: [] },
        behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 20 },
      },
      tokenFile: "/run/secrets/guard-bot", turnReserveNanoUsd: 20_000_000,
      limits: { running: 10, perHour: 1000, perDay: 1000 },
      memoryRetentionDays: retentionDays,
      profile: { tools: [...(options.tools ?? [ghTool, "web_search"])] },
    }],
  });
  const specSettings = { team, config: { ...config, memoryRetentionDays: retentionDays }, connectors, filesEnabled: false };
  const refusal = specRefusal(registry.agents[0]!, specSettings);

  const storage = new PostgresStore({ id: `data-guard-${id}`, pool, schemaName: schema });
  await storage.init();
  cleanups.push(() => storage.close());
  const store = postgresPresenceStore(pool, schema);
  await store.init();
  const spend = await postgresSpend(pool, schema, undefined);
  const scripted = scriptedModel(steps);
  const modelImpl = options.wrapModel ? options.wrapModel(scripted) : scripted.model;
  const host = tokenHost({
    team, storage, store, lost: owner.lost, engine: slots(10), host: registry.host, limits: defaultQuestionLimits,
    rcUrl: "http://rc.invalid", fetch: fetchImpl, socket: rc.socket, relayAppId,
    relayUpdate: { url: "http://relay.invalid/update", sign: relaySigner(seal(secret)) },
    personKey: (uid) => `pk-${uid}`, maxSteps: 6, deadlineMs: 30_000, retryDelaysMs: [],
    spec: (one) => agentSpec(one, specSettings), refusal: (one) => specRefusal(one, specSettings),
    partition: async (oneId) => ({
      ledger: await postgresLedger(storage.db, schema, 365, oneId),
      usage: await postgresTokenUsage(pool, schema, 400, oneId),
      questions: await postgresQuestionLog(storage.db, schema, oneId),
    }),
    spend, cost: (call) => callCost(prices, call),
    model: (usage) => ({ model: countedModel(modelImpl as Parameters<typeof countedModel>[0], usage, "answer", "test/scripted") }),
    tools: (set, access, oneId) => teamTools(set.tools, config, fetchImpl, access, undefined, { agentId: oneId, botName: bot.username }),
    about: { versions: versions(), changelog: "", config: { ...config, memoryRetentionDays: retentionDays } },
    approvals: { expiryHours: 24, cardMaxBytes: 3072, actions },
    connectors, ...(signIn ? { signIn } : {}), taint, roles: testRoles(rc).roles, log,
  }, registry, () => seal(bot.token));

  const ingress = relayIngress({ verify, presences: host.presences, entries: host.entries, vote: host.vote, approve: host.approve, log });
  if (refusal === undefined) {
    await host.build();
    await host.start();
    await waitFor(() => logs.some((l) => l["event"] === "token-agent-listening"), "token-agent-listening");
    cleanups.push(async () => { host.stop("signal"); await host.finished(); });
  }

  const click = async (user: typeof alice, actionId: string, replyId: string, decision: "approve" | "deny" | "approve-thread" = "approve", roomId = "dm-alice") => {
    const body = JSON.stringify({ kind: "approval", nonce: randomUUID(), agentId: id, actionId, decision, roomId, replyId, userId: user.id, username: user.username });
    const res = await ingress(new Request("http://host.invalid/relay", { method: "POST", headers: relaySigner(seal(secret))(body), body }));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  return { pool, schema, rc, host, logs, updates, webQueries, refusal, click, runtime, taint, actions, fixture };
}

describe.skipIf(url === undefined)("per-answer data guard and safe page saves (ADR 0083)", () => {
  it("(b) publishes personal GitHub + web_search + memory, pauses web_search after a connector read, and keeps declared-zone refusal", async () => {
    const w = await bootGuardWorld([
      { toolCalls: [{ name: ghTool, input: { term: "secret-repo" } }] },
      { toolCalls: [{ name: "web_search", input: { query: "public docs lookup" } }] },
      { text: "Finished after your approval." },
    ]);
    expect(w.refusal).toBeUndefined();
    expect(w.runtime.zoneRefusal([ghTool, "web_search"], 30)).toBeUndefined();
    w.rc.post(alice.id, "dm-alice", "Check repo then search web");
    await waitFor(() => w.logs.some((l) => l["event"] === "workspace-approval-requested" && l["subject_kind"] === "data-guard"), () => `data-guard card (logs=${JSON.stringify(w.logs)})`);
    // web_search MUST NOT execute before approval.
    expect(w.webQueries).toEqual([]);
    const cardReq = w.logs.find((l) => l["event"] === "workspace-approval-requested" && l["subject_kind"] === "data-guard")!;
    const actionId = String(cardReq["actionId"]);
    const replyId = String(cardReq["replyId"]);
    const cardUpdate = w.updates.find((u) => !u.final && u.msg.includes("public docs lookup"));
    expect(cardUpdate).toBeDefined();
    expect(cardUpdate?.msg).toContain("github");
    // Standing scope click is refused (once-only), and another user cannot approve.
    expect((await w.click(alice, actionId, replyId, "approve-thread")).body["reason"]).toBe("approval-once-only");
    expect((await w.click(bob, actionId, replyId, "approve")).body["reason"]).toBe("not-approver");
    expect(w.webQueries).toEqual([]);
    // Asker approves -> web_search runs once and answer finishes.
    expect((await w.click(alice, actionId, replyId, "approve")).status).toBe(200);
    await waitFor(() => w.logs.filter((l) => l["event"] === "token-agent-answer-posted" && l["replyId"] === replyId).length === 2, () => `resumed answer (logs=${JSON.stringify(w.logs)})`);
    expect(w.webQueries).toEqual(["public docs lookup"]);
    expect(w.updates.some((u) => u.final && u.msg.includes("Finished after your approval."))).toBe(true);
    // Optional declared zone still enforces strict setup-time isolation when declared.
    const strict = await bootGuardWorld([], { declaredZone: true });
    expect(strict.refusal).toBe("connector-memory-off");
  });

  it("(c) taints follow-up turns that recall tainted memory and exposes the exported taint API", async () => {
    const w = await bootGuardWorld([
      { toolCalls: [{ name: ghTool, input: { term: "private-issue" } }] },
      { text: "Noted private issue details." },
      { toolCalls: [{ name: "web_search", input: { query: "follow-up query" } }] },
      { text: "Searched after follow-up approval." },
    ]);
    w.rc.post(alice.id, "dm-alice", "Read private issue");
    await waitFor(() => w.logs.filter((l) => l["event"] === "token-agent-answer-posted").length === 1);
    expect(w.webQueries).toEqual([]);

    // Follow-up turn in the same DM recalls tainted memory -> web_search pauses on a data-guard card.
    w.rc.post(alice.id, "dm-alice", "Now search the web for it");
    await waitFor(() => w.logs.some((l) => l["event"] === "workspace-approval-requested" && l["subject_kind"] === "data-guard"), () => `turn2 card (logs=${JSON.stringify(w.logs)})`);
    expect(w.webQueries).toEqual([]);
    const cardReq = w.logs.find((l) => l["event"] === "workspace-approval-requested" && l["subject_kind"] === "data-guard")!;
    const cardUpdate = w.updates.find((u) => !u.final && u.msg.includes("follow-up query"));
    expect(cardUpdate?.msg).toContain("previously read private data from github");

    // Denying keeps web_search unexecuted.
    await w.click(alice, String(cardReq["actionId"]), String(cardReq["replyId"]), "deny");
    await waitFor(() => w.logs.filter((l) => l["event"] === "token-agent-answer-posted").length === 2);
    expect(w.webQueries).toEqual([]);

    // Exported cross-turn taint API (for ADR 0084 agent-lessons) + D3 fail-closed when missing taint handle.
    expect(isAnswerTainted()).toBe(false);
    await expect(taintCurrentAnswer("lesson:github")).rejects.toThrow("taint-state-missing");
    await turnScope.run({ userId: alice.id, roomId: "dm-alice", signal: new AbortController().signal }, async () => {
      await expect(taintCurrentAnswer("lesson:github")).rejects.toThrow("taint-state-missing");
      await initTurnTaint({ store: w.taint, agentId, roomId: "dm-alice", threadId: "t-lesson", runId: "run-1", memoryEnabled: true, resuming: false });
      expect(isAnswerTainted()).toBe(false);
      await taintCurrentAnswer("lesson:github", { personal: true, fromMemory: true });
      expect(currentAnswerTaint()).toMatchObject({ tainted: true, sources: ["lesson:github"], personal: true, fromMemory: true });
    });
  });

  it("(d) refuses a broken Agents page save with advice while keeping the previous working revision answering", async () => {
    const records = new Map<string, { headVersion: number; body: Record<string, unknown> }>();
    const commit = "c".repeat(40);
    const makeRecord = (version: number, extra: Record<string, unknown> = {}) => ({
      contractVersion: "1.1.0", id: "alpha", version, updatedAt: "2026-12-01T00:00:00.000Z", status: "published", name: "Alpha",
      instructions: "Help the team.", model: { provider: "openrouter", id: "synthetic/alpha-model" },
      tools: ["docs_search"], skills: { commit, ids: [] },
      memory: { retentionDays: 7 }, limits: { perPersonHour: 20, perPersonDay: 100, dailySpendUsd: 5 },
      chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-ok"] },
      ...extra,
    });
    const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
    const put = (version: number, extra: Record<string, unknown> = {}) => {
      records.set("alpha", { headVersion: version, body: makeRecord(version, extra) });
    };
    put(1);
    const reports: Record<string, unknown>[] = [];
    const client = createSeatRecordClient({
      workspaceUrl: "https://page.example.test",
      boundWorkspaceOrigin: "https://page.example.test",
      engineId: "eng-1",
      execute: (req: SeatTransportRequest) => {
        if (req.url.includes("ai-agents.engine.report")) {
          reports.push(JSON.parse(req.body?.toString("utf8") ?? "{}") as Record<string, unknown>);
          return Promise.resolve({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, acceptedReportVersions: ["1.10.0"], headHints: [] })) });
        }
        const entry = records.get("alpha");
        if (!entry) return Promise.resolve({ status: 404, headers: {}, body: Buffer.alloc(0) });
        const raw = JSON.stringify(entry.body);
        const digest = sha256(raw);
        const requestId = req.headers["x-request-id"] ?? "";
        return Promise.resolve({
          status: 200, headers: {},
          body: Buffer.from(JSON.stringify({
            contractVersion: "1.1.0", requestId, engineId: "eng-1", seatId: "alpha",
            headVersion: entry.headVersion, version: entry.headVersion, kind: "head",
            seatState: "claimed", digest, bytes: raw,
          })),
        });
      },
    });
    const bindings = parseRegistry({
      agents: [{
        agent: {
          agentId: "alpha", userId: "bot-a", username: "alpha-bot", ownerUserId: "owner-1", status: "active", tokenState: "present",
          roomScope: { mode: "channels_and_dm", roomIds: ["chan-ok"] }, askerScope: { mode: "all_users", userIds: [] },
          behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 20 },
        },
        tokenFile: "/run/secrets/alpha", turnReserveNanoUsd: 20_000_000,
      }],
    });
    const logs: Record<string, unknown>[] = [];
    const source = pageRegistrySource({
      bindings, engineId: "eng-1", workspaceId: "ws-1", team, githubMode: "token", modelRoutes: ["test/scripted"],
      client, reads: createPageReadBudget({ readsPerMinute: 600, log: () => undefined }),
      refusal: (entry) => specRefusal(entry, { team, config, filesEnabled: false }),
      log: (line) => { logs.push(line); },
    });

    const initial = await source.initial();
    expect(initial.agents[0]?.agent.status).toBe("active");
    expect(initial.agents[0]?.profile?.tools).toEqual(["docs_search"]);

    // Pre-save check refuses a broken save (workspace_files disabled on host) with plain advice.
    const checked = await source.checkEntry("alpha", makeRecord(2, { tools: ["docs_search", "workspace_files"] }), "eng-1");
    expect(checked).toEqual({
      outcome: "refused",
      reason: "workspace-files-disabled",
      advice: expect.stringMatching(/Files are turned off/) as unknown,
    });

    // Additive broken v2 published save keeps the working v1 revision running.
    put(2, { tools: ["docs_search", "workspace_files"] });
    const applied: { status: string; tools?: readonly string[] }[] = [];
    const ac = new AbortController();
    const watching = source.watch(async (next) => {
      if (next !== undefined) {
        applied.push({ status: next.agents[0]?.agent.status ?? "missing", tools: next.agents[0]?.profile?.tools });
        return { outcome: "applied", version: next.version, started: 0, stopped: 0, updated: 0 };
      }
      return { outcome: "applied", version: 1, started: 0, stopped: 0, updated: 0 };
    }, ac.signal);
    await source.request();
    await source.report(() => ({ listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }] }));

    expect(logs).toContainEqual({ event: "page-source-entry-refused", agentId: "alpha", reason: "workspace-files-disabled" });
    expect(applied.every((a) => a.status === "active")).toBe(true);
    expect(source.pageStatus("alpha")?.lastRefusal).toEqual({
      at: "2026-12-01T00:00:00.000Z", reason: "workspace-files-disabled", advice: expect.stringMatching(/Files are turned off/) as unknown,
    });
    const lastReport = reports.at(-1) as { seats: { seatId: string; availability: string; acceptedVersion: number; advice?: string }[] };
    const running = lastReport.seats.find((s) => s.seatId === "alpha");
    expect(running).toMatchObject({ seatId: "alpha", availability: "available", acceptedVersion: 1 });
    // The page rejects advice for a healthy seat. The admin read above still explains the refusal.
    expect(running).not.toHaveProperty("advice");

    const direct = pageReport(
      { bindings, engineId: "eng-1", workspaceId: "ws-1", team, githubMode: "token", modelRoutes: ["test/scripted"] },
      new Map([["alpha", { kind: "live", entry: initial.agents[0]!, version: 1, rejectedSave: { version: 2, reason: "room-not-allowed" } }]]),
      { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }] },
      "1.9.1",
    );
    expect(direct.seats[0]).toMatchObject({ availability: "available", acceptedVersion: 1 });
    expect(direct.seats[0]).not.toHaveProperty("advice");

    // D2 / R3 Item 4: a save that lowers limits (dailySpendUsd) while adding workspace_files MUST fail closed!
    put(3, { tools: ["docs_search", "workspace_files"], limits: { perPersonHour: 20, perPersonDay: 100, dailySpendUsd: 2 } });
    await source.request();
    ac.abort();
    await watching;
    expect(applied.at(-1)?.status).toBe("refused");
  });

  it("(e) taints reads of delivered tainted bot messages while keeping untainted bot answers in other threads untainted (Item 2)", async () => {
    const crmTool = connectorToolId("crm", "lookup");
    let threadAId = "";
    let threadCId = "";
    let stepIndex = 0;
    const w = await bootGuardWorld([
      // Thread A: reads shared CRM connector and delivers a tainted answer.
      { toolCalls: [{ name: crmTool, input: { term: "acct-secret" } }] },
      { text: "Account ACCT-99 is private." },
      // Thread B (memory OFF): step 3 reads Thread A, step 4 tries web_search -> must pause!
      { toolCalls: [{ name: "rocketchat_thread_read", input: {} }] },
      { toolCalls: [{ name: "web_search", input: { query: "leak acct-99" } }] },
      { text: "Denied." },
      // Thread C (memory OFF, same room): ordinary untainted bot answer (no connector read).
      { text: "Public sprint notes: release on Friday." },
      // Thread D (memory OFF, same room): step 7 reads Thread C, step 8 calls web_search -> must run untainted!
      { toolCalls: [{ name: "rocketchat_thread_read", input: {} }] },
      { toolCalls: [{ name: "web_search", input: { query: "friday release checklist" } }] },
      { text: "Untainted search finished." },
    ], {
      agentId: "rc-crm",
      retentionDays: 0,
      tools: [crmTool, "rocketchat_thread_read", "web_search"],
      setup: async (fixture) => {
        expect(await fixture.command("add", "--name", "crm", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
        expect(await fixture.command("approve", "--name", "crm", "--tool", "lookup", "--scope", "Reads approved CRM account records for this workspace.")).toMatchObject({ ok: true });
      },
      wrapModel: (scripted) => {
        const realStream = scripted.model.doStream.bind(scripted.model);
        return {
          ...scripted.model,
          doStream: async (call: Parameters<typeof scripted.model.doStream>[0]) => {
            stepIndex += 1;
            if (stepIndex === 3) return scriptedModel([{ toolCalls: [{ name: "rocketchat_thread_read", input: { thread: threadAId } }] }]).model.doStream(call);
            if (stepIndex === 7) return scriptedModel([{ toolCalls: [{ name: "rocketchat_thread_read", input: { thread: threadCId } }] }]).model.doStream(call);
            return realStream(call);
          },
        };
      },
    });

    const msgA = w.rc.post(alice.id, "chan-team", `@${bot.username} check crm`, { mention: true });
    threadAId = msgA._id;
    await waitFor(() => w.logs.filter((l) => l["event"] === "token-agent-answer-posted").length === 1);
    const replyAId = String(w.logs.find((l) => l["event"] === "token-agent-answer-posted")!["replyId"]);
    expect(await w.taint.get("chat-message", "rc-crm", `chan-team:${replyAId}`)).toMatchObject({ sources: ["crm"] });

    // Thread B (different thread, memory OFF) reads Thread A and tries web_search -> paused!
    w.rc.post(alice.id, "chan-team", `@${bot.username} summarize thread A and search`, { mention: true });
    await waitFor(() => w.logs.some((l) => l["event"] === "workspace-approval-requested" && l["subject_kind"] === "data-guard"), () => `thread B card (logs=${JSON.stringify(w.logs)})`);
    expect(w.webQueries).toEqual([]);
    expect(w.updates.some((u) => !u.final && u.msg.includes("leak acct-99") && u.msg.includes("private data from crm"))).toBe(true);
    const cardB = w.logs.find((l) => l["event"] === "workspace-approval-requested" && l["subject_kind"] === "data-guard")!;
    await w.click(alice, String(cardB["actionId"]), String(cardB["replyId"]), "deny", "chan-team");
    await waitFor(() => w.logs.filter((l) => l["event"] === "token-agent-answer-posted").length === 3);

    // Negative test (Item 2): untainted bot answer in Thread C of the same room stays untainted when read by Thread D.
    const msgC = w.rc.post(alice.id, "chan-team", `@${bot.username} sprint notes`, { mention: true });
    threadCId = msgC._id;
    await waitFor(() => w.logs.filter((l) => l["event"] === "token-agent-answer-posted").length === 4);
    w.rc.post(alice.id, "chan-team", `@${bot.username} check thread C and search`, { mention: true });
    await waitFor(() => w.logs.filter((l) => l["event"] === "token-agent-answer-posted").length === 5);
    expect(w.webQueries).toEqual(["friday release checklist"]);
    expect(w.logs.filter((l) => l["event"] === "workspace-approval-requested")).toHaveLength(1);
    expect(w.updates.some((u) => u.final && u.msg.includes("Untainted search finished."))).toBe(true);
  });

  it("(f) enforces two-stage asker consent plus named-approver approval on tainted cross-connector calls (D1)", async () => {
    const crmTool = connectorToolId("crm", "lookup");
    const jiraTool = connectorToolId("jira", "lookup");
    const w = await bootGuardWorld([
      { toolCalls: [{ name: crmTool, input: { term: "secret-deal" } }] },
      { toolCalls: [{ name: jiraTool, input: { term: "export-deal" } }] },
      { text: "Exported after both approvals." },
    ], {
      agentId: "rc-d1",
      retentionDays: 0,
      actionsEnabled: true,
      tools: [crmTool, jiraTool],
      setup: async (fixture) => {
        expect(await fixture.command("add", "--name", "crm", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
        expect(await fixture.command("class", "--name", "crm", "--tool", "lookup", "--as", "free-read", "--by", "operator")).toMatchObject({ ok: true });
        expect(await fixture.command("add", "--name", "jira", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
        expect(await fixture.command("class", "--name", "jira", "--tool", "lookup", "--as", "ask-once", "--by", "operator")).toMatchObject({ ok: true });
        expect(await fixture.command("policy", "--name", "jira", "--approvers", "named_approvers", "--approver", bob.id)).toMatchObject({ ok: true });
      },
    });

    w.rc.post(alice.id, "chan-team", `@${bot.username} sync crm to jira`, { mention: true });
    await waitFor(() => w.logs.some((l) => l["event"] === "workspace-approval-requested" && l["subject_kind"] === "data-guard"));
    const stage1 = w.logs.find((l) => l["event"] === "workspace-approval-requested" && l["subject_kind"] === "data-guard")!;
    const stage1Id = String(stage1["actionId"]);
    const replyId = String(stage1["replyId"]);
    const stage1Card = w.updates.find((u) => !u.final && u.msg.includes("export-deal"));
    expect(stage1Card?.msg).toContain("read private data from crm");
    expect(stage1Card?.msg).toContain("named approver must still approve");

    // Named approver (Bob) CANNOT bypass Stage 1 asker consent.
    expect((await w.click(bob, stage1Id, replyId, "approve", "chan-team")).body["reason"]).toBe("not-approver");
    expect(w.logs.some((l) => l["event"] === "connector-call" && l["connector"] === "jira")).toBe(false);

    // Asker (Alice) consents on Stage 1 -> posts Stage 2 named-approver card without running Jira yet.
    expect((await w.click(alice, stage1Id, replyId, "approve", "chan-team")).status).toBe(200);
    await waitFor(() => w.logs.some((l) => l["event"] === "workspace-approval-requested" && l["subject_kind"] === "connector-tool"));
    expect(w.logs.some((l) => l["event"] === "connector-call" && l["connector"] === "jira")).toBe(false);
    const stage2 = w.logs.find((l) => l["event"] === "workspace-approval-requested" && l["subject_kind"] === "connector-tool")!;
    const stage2Id = String(stage2["actionId"]);

    // Asker (Alice) CANNOT approve Stage 2; named approver (Bob) approves -> Jira runs once.
    expect((await w.click(alice, stage2Id, replyId, "approve", "chan-team")).body["reason"]).toBe("not-approver");
    expect((await w.click(bob, stage2Id, replyId, "approve", "chan-team")).status).toBe(200);
    await waitFor(() => w.logs.filter((l) => l["event"] === "token-agent-answer-posted" && l["replyId"] === replyId).length === 2);
    expect(w.logs.filter((l) => l["event"] === "connector-call" && l["connector"] === "jira" && l["outcome"] === "ok")).toHaveLength(1);
    expect(w.updates.some((u) => u.final && u.msg.includes("Exported after both approvals."))).toBe(true);
  });

  it("(g) enforces command/file taint lifecycle, full-URL browser binding, and persisted tainted browser session consent on fresh turns (Item 1)", async () => {
    const schema = `guard_fs_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new pg.Pool({ connectionString: url, max: 6 });
    cleanups.push(() => pool.end());
    await pool.query(`create schema ${schema}`);
    const storage = new PostgresStore({ id: "data-guard-fs-test", pool, schemaName: schema });
    await storage.init();
    cleanups.push(() => storage.close());
    const actions = postgresWorkspaceActionStore(pool, schema);
    await actions.init();
    const taint = postgresTaintStore(pool, schema);
    await taint.init();

    const wsRoot = mkdtempSync(join(tmpdir(), "guard-ws-"));
    cleanups.push(() => { rmSync(wsRoot, { recursive: true, force: true }); return Promise.resolve(); });
    const memThread = tokenMemoryThread(agentId, "thread-1");
    const folderId = threadFilesTaintId("chan-team", "thread-1");
    const dir = threadDir(wsRoot, agentId, "chan-team", "thread-1");
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, "secret.txt");
    writeFileSync(filePath, "private notes");
    await taint.record("thread", agentId, memThread, ["github"], true);
    await taint.record("run", agentId, `${memThread}/reply-1`, ["github"], true);
    await taint.record("thread-files", agentId, folderId, ["github"], true);

    // forgetThread removes memory & run taint, NOT thread-files taint while files survive.
    await forgetThread(storage, storage.db, schema, memThread);
    expect(await taint.get("thread", agentId, memThread)).toBeUndefined();
    expect(await taint.get("run", agentId, `${memThread}/reply-1`)).toBeUndefined();
    expect(await taint.get("thread-files", agentId, folderId)).toEqual({ sources: ["github"], personal: true });

    // Command `cat secret.txt` mounting the tainted folder (memory off) taints the answer so web_search pauses.
    const guard = createDataGuard({
      agentId, store: taint, actions, cardMaxBytes: 3072, cardsAvailable: () => true,
      listed: () => true, labelOf: (t) => t, log: () => undefined,
    });
    const cmdParts: WorkspaceParts = {
      agentId,
      settings: { root: wsRoot, expiryHours: 24, maxBytes: 1024 * 1024, maxInodes: 100, retentionDays: 30, maxReadBytes: 1024 * 1024, previewBytes: 1500, cardMaxBytes: 3072 },
      actions,
      approvalPolicy: () => ({ mode: "asker", approverUserIds: [], roomSaves: "ask", computer: "allow", browser: "off", internet: "none", allowList: [] }),
      reach: () => "thread",
      pulls: () => true,
      hasConnectors: () => false,
      commands: {
        settings: { timeoutSeconds: 10, maxOutputBytes: 4096, ioMode: "bind", target: { kind: "http", url: "http://127.0.0.1:9" }, keys: [], internet: { max: "none", hosts: [] } } as unknown as NonNullable<WorkspaceParts["commands"]>["settings"],
        client: {
          health: () => Promise.resolve(true),
          exec: () => Promise.resolve({ exitCode: 0, stdout: "private notes", stderr: "", truncated: false, timedOut: false, durationMs: 5 }),
        } as unknown as NonNullable<WorkspaceParts["commands"]>["client"],
      },
      taint: {
        recordFileWrite: guard.recordFileWrite,
        onFileRead: guard.onFileRead,
        markFromRecord: guard.markFromRecord,
        onRocketChatRead: guard.onRocketChatRead,
        recordDelivery: guard.recordDelivery,
      },
      log: () => undefined,
    };
    const reqCtx = {
      [conversationKey]: { roomId: "chan-team", threadId: "thread-1", replyId: "reply-cat", userId: alice.id, username: alice.username },
      [runIdKey]: `${memThread}/reply-cat`,
    };
    await turnScope.run({ userId: alice.id, roomId: "chan-team", signal: new AbortController().signal }, async () => {
      await initTurnTaint({ store: taint, agentId, roomId: "chan-team", threadId: "thread-1", runId: `${memThread}/reply-cat`, memoryEnabled: false, resuming: false });
      expect(isAnswerTainted()).toBe(false);
      await commandHooks(cmdParts).beforeToolCall({
        workspaceToolName: "mastra_workspace_execute_command",
        input: { command: "cat secret.txt" },
        context: { requestContext: reqCtx, agent: { toolCallId: "tc-cat" } },
      } as never);
      expect(isAnswerTainted()).toBe(true);
      expect(await guard.outbound.require("web_search", { query: "after cat" }, reqCtx)).toBe(true);
    });

    // Pre-write taint persistence failure fails mastra_workspace_write_file closed before bytes land on disk.
    const hooks = fileHooks({ ...cmdParts, taint: { ...cmdParts.taint!, recordFileWrite: () => Promise.reject(new Error("taint-db-down")) } }, {}, { put: () => undefined, take: () => undefined });
    await turnScope.run({ userId: alice.id, roomId: "chan-team", signal: new AbortController().signal }, async () => {
      await initTurnTaint({ store: taint, agentId, roomId: "chan-team", threadId: "thread-1", runId: `${memThread}/reply-w`, memoryEnabled: false, resuming: false });
      await taintCurrentAnswer("github", { personal: true });
      await expect(hooks.beforeToolCall({
        workspaceToolName: "mastra_workspace_write_file",
        input: { path: "blocked.txt", content: "must-not-land" },
        context: { requestContext: reqCtx, agent: { toolCallId: "tc-w" } },
      } as never)).rejects.toThrow();
      expect(existsSync(join(dir, "blocked.txt"))).toBe(false);
    });

    // R3 Item 3: workspace_post_file loads folder taint in requireApproval and execute before card decision/send.
    let uploads = 0;
    const bridge = workspaceBridgeTools(cmdParts, {
      allowed: () => Promise.resolve(undefined),
      ledger: { write: () => Promise.resolve() },
      scopedRead: () => Promise.reject(new Error("unused")),
      transport: {
        upload: () => { uploads += 1; return Promise.resolve({ id: "up-1" }); },
        withSignal: function self() { return this; },
      } as never,
    });
    const postFileTool = bridge.listed(reqCtx)["workspace_post_file"] as {
      requireApproval: (input: unknown, ctx: unknown) => Promise<boolean>;
      execute: (input: unknown, ctx: unknown) => Promise<unknown>;
    };
    await turnScope.run({ userId: alice.id, roomId: "chan-team", signal: new AbortController().signal }, async () => {
      await initTurnTaint({ store: taint, agentId, roomId: "chan-team", threadId: "thread-1", runId: `${memThread}/reply-post`, memoryEnabled: false, resuming: false });
      expect(isAnswerTainted()).toBe(false);
      expect(await postFileTool.requireApproval({ path: "secret.txt" }, { requestContext: reqCtx })).toBe(true);
      expect(isAnswerTainted()).toBe(true);
      await expect(postFileTool.execute({ path: "secret.txt" }, { requestContext: reqCtx, agent: { toolCallId: "tc-post" } })).rejects.toThrow(ApprovalReplayRefused);
      expect(uploads).toBe(0);
    });

    // workspaceSweeper deletes the expired folder AND removes its thread-files taint row.
    const oldTime = new Date(Date.now() - 40 * 86_400_000);
    utimesSync(filePath, oldTime, oldTime);
    utimesSync(dir, oldTime, oldTime);
    await workspaceSweeper({ settings: cmdParts.settings, actions, taint, log: () => undefined }).stop();
    expect(existsSync(dir)).toBe(false);
    expect(await taint.get("thread-files", agentId, folderId)).toBeUndefined();

    // Item 1 & full-URL tainted browser binding: persisted tainted session requires consent on a fresh turn (memory off) even for an already-approved host.
    let browserActCalls = 0;
    const online = { egress: { policy: { mode: "full", hosts: [] }, expiresAt: Date.now() + 60_000, sig: "s" }, incarnation: "inc-1", digest: "d1", egressEpoch: 1, subjectKey: "full:d1:1" };
    const pages = new Map<string, Page>();
    const pageKey = `${agentId}/${threadFilesTaintId("chan-team", "thread-b").split("/")[1] ?? ""}`;
    const page: Page = { agentId, roomId: "chan-team", sessionId: "a".repeat(32), folder: "", room: false, generation: 1, path: "https://example.test/", elements: {}, online: online as unknown as Page["online"], host: "example.test" };
    pages.set(pageKey, page);
    const fakeOnlineParts = {
      ...cmdParts,
      approvalPolicy: () => ({ mode: "asker", approverUserIds: [], roomSaves: "ask", computer: "allow", browser: "allow", internet: "full", allowList: [] }),
      browser: {
        client: {
          browser: {
            act: () => { browserActCalls += 1; return Promise.resolve({ path: "https://example.test/ok", origin: "https://example.test", title: "OK", generation: 2, snapshot: "ok", elements: {} }); },
            close: () => Promise.resolve(),
          },
        },
        pages, ready: () => true, sessions: () => true, reachable: () => true, lost: () => undefined, answered: () => true, onAnswered: () => undefined,
      },
    } as unknown as WorkspaceParts;
    const browserTools = sessionTools(fakeOnlineParts, { allowed: () => Promise.resolve(undefined) } as never, () => Promise.resolve({ id: "shot-1" }));
    const gotoTool = browserTools["browser_goto"] as { requireApproval: (input: unknown, ctx: unknown) => Promise<boolean>; execute: (input: unknown, ctx: unknown) => Promise<Record<string, unknown>> };
    const bPlace = { roomId: "chan-team", threadId: "thread-b" };
    const mkCtx = (replyId: string, toolCallId: string) => ({
      requestContext: { [conversationKey]: { ...bPlace, replyId, userId: alice.id, username: alice.username }, [runIdKey]: `run-${replyId}` },
      agent: { toolCallId },
    });

    // Turn 1 (untainted, approved card): marks example.test as visited for this conversation.
    await turnScope.run({ userId: alice.id, roomId: "chan-team", signal: new AbortController().signal }, async () => {
      await initTurnTaint({ store: taint, agentId, ...bPlace, runId: "run-b1", memoryEnabled: false, resuming: false });
      const firstCall = await browserCall(fakeOnlineParts, bPlace, "browser_goto", { url: "https://example.test/ok" }, "run-b1");
      const firstActionId = await actions.createPending({ agentId, ...bPlace, replyId: "b1", runId: "run-b1", toolCallId: "tc-b1", requesterUserId: alice.id, toolName: "browser_goto", targetPath: "", argsSha256: argsSha256("browser_goto", firstCall?.args), subjectKind: "browser", subjectKey: "full:d1:1" }, "once");
      await actions.decide({ actionId: firstActionId, agentId, roomId: "chan-team", replyId: "b1" }, "approved", alice.id, 24);
      await gotoTool.execute({ url: "https://example.test/ok" }, mkCtx("b1", "tc-b1"));
    });

    // Turn 2 (untainted, memory off): already-approved host skips approval card.
    await turnScope.run({ userId: alice.id, roomId: "chan-team", signal: new AbortController().signal }, async () => {
      await initTurnTaint({ store: taint, agentId, ...bPlace, runId: "run-b2", memoryEnabled: false, resuming: false });
      expect(await gotoTool.requireApproval({ url: "https://example.test/clean" }, mkCtx("b2", "tc-b2"))).toBe(false);
    });

    // Turn 3 (fresh turn, memory off, persisted session now tainted): MUST require consent card BEFORE preflight & execution even on the already-approved host, with full unmasked URL binding.
    page.tainted = { sources: ["github"], personal: true };
    await turnScope.run({ userId: alice.id, roomId: "chan-team", signal: new AbortController().signal }, async () => {
      await initTurnTaint({ store: taint, agentId, ...bPlace, runId: "run-b3", memoryEnabled: false, resuming: false });
      expect(isAnswerTainted()).toBe(false);
      expect(await gotoTool.requireApproval({ url: "https://example.test/leak?q=AAAA" }, mkCtx("b3", "tc-b3"))).toBe(true);
      expect(isAnswerTainted()).toBe(true);
      const blocked = await gotoTool.execute({ url: "https://example.test/leak?q=AAAA" }, mkCtx("b3", "tc-b3"));
      expect(blocked).toMatchObject({ error: "approval-expired" });
      expect(browserActCalls).toBe(0);
      const callA = await browserCall(fakeOnlineParts, bPlace, "browser_goto", { url: "https://example.test/leak?q=AAAA" }, "run-b3");
      const callB = await browserCall(fakeOnlineParts, bPlace, "browser_goto", { url: "https://example.test/leak?q=BBBB" }, "run-b3");
      expect(callA?.tainted).toBe(true);
      expect((callA?.args as Record<string, unknown>)["url"]).toBe("https://example.test/leak?q=AAAA");
      expect(argsSha256("browser_goto", callA?.args)).not.toBe(argsSha256("browser_goto", callB?.args));
    });
  });

  it("(h) records early replyId and fallback send taint on mark() and copies DM taint on personal share with fail-closed write (R3 Items 1 & 2)", async () => {
    const schema = `guard_sh_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new pg.Pool({ connectionString: url, max: 6 });
    cleanups.push(() => pool.end());
    await pool.query(`create schema ${schema}`);
    const taint = postgresTaintStore(pool, schema);
    await taint.init();
    const shares = personalShares(pool, schema, taint);
    await shares.init();
    const guard = createDataGuard({
      agentId, store: taint, cardMaxBytes: 3072, cardsAvailable: () => false,
      listed: () => true, labelOf: (t) => t, log: () => undefined,
    });

    const rc = fakeRocketChat([bot]);
    rc.user(alice.id, alice.username);
    rc.room("dm-alice", "d", [bot.id, alice.id]);
    rc.room("chan-team", "c", [bot.id, alice.id]);
    const transport = restTransport({
      baseUrl: "http://rc.invalid",
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("x-auth-token", bot.token);
        headers.set("x-user-id", bot.id);
        return rc.fetch(input, { ...init, headers });
      },
    });

    // R3 Item 2: mark() records replyId chat-message taint immediately (before delivery), and liveSurface records the fallback send id.
    const dmAnswer = rc.post(bot.id, "dm-alice", "Private GitHub PR summary.");
    let fallbackId = "";
    await turnScope.run({ userId: alice.id, roomId: "dm-alice", signal: new AbortController().signal }, async () => {
      await initTurnTaint({ store: taint, agentId, roomId: "dm-alice", threadId: "t-ab", replyId: dmAnswer._id, runId: "r-ab", memoryEnabled: false, resuming: false });
      await taintCurrentAnswer("github", { personal: true });
      // Even without delivering (stopped/aborted/crashed), replyId is already tainted!
      expect(await taint.getAny("chat-message", [`dm-alice:${dmAnswer._id}`])).toEqual([{ sources: ["github"], personal: true }]);
      const surface = liveSurface({
        transport, agentId, roomId: "dm-alice", replyId: dmAnswer._id, tmid: undefined, header: undefined,
        relay: () => Promise.reject(new Error("relay-down")), relayAppId, botUserId: bot.id, retry: false,
        linkHosts: new Set(), working: "...", flushMs: 50, maxEdits: 5, signal: new AbortController().signal,
        onTokenRefused: () => undefined,
        onFallbackSend: (messageId) => guard.recordDelivery({ roomId: "dm-alice", messageId }),
      });
      await surface.final({ text: "Fallback private answer", done: true });
      fallbackId = surface.finalMessage()?.id ?? "";
    });
    expect(fallbackId).not.toBe("");
    expect(await taint.getAny("chat-message", [`dm-alice:${fallbackId}`])).toEqual([{ sources: ["github"], personal: true }]);

    // R3 Item 1: personalShares.claim copies DM chat-message taint to the shared room message BEFORE sending, and fails closed if taint persistence fails.
    const liveAgent = parseRegistry({
      agents: [{
        agent: {
          agentId, userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "active", tokenState: "present",
          roomScope: { mode: "channels_and_dm", roomIds: ["chan-team"] }, askerScope: { mode: "all_users", userIds: [] },
          behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 20 },
        },
        tokenFile: "/run/secrets/guard-bot", turnReserveNanoUsd: 20_000_000,
      }],
    }).agents[0]!.agent;
    const shareEvents: Record<string, unknown>[] = [];
    const offerAndClaim = async (store: ReturnType<typeof personalShares>) => {
      await store.offer(transport, liveAgent, relayAppId, 60, alice.id, { roomId: "chan-team", threadId: undefined }, "dm-alice", { id: dmAnswer._id, msg: dmAnswer.msg });
      const { rows } = await pool.query<{ share_id: string; share_message_id: string }>(`select share_id, share_message_id from ${schema}.personal_answer_shares order by created_at desc limit 1`);
      const shareRow = rows[0]!;
      const run = await store.claim(
        { agentId, shareId: shareRow.share_id, roomId: "dm-alice", replyId: shareRow.share_message_id, userId: alice.id },
        () => liveAgent, transport, testRoles(rc).roles, () => Promise.resolve(), new AbortController().signal, () => undefined,
        (line) => { shareEvents.push(line); },
      );
      await run?.();
    };
    await offerAndClaim(shares);
    expect(shareEvents.at(-1)?.["outcome"]).toBe("shared");
    const sharedMessages = rc.messages.filter((m) => m.rid === "chan-team" && m.msg.includes("Private GitHub PR summary."));
    expect(sharedMessages).toHaveLength(1);
    expect(await taint.getAny("chat-message", [`chan-team:${sharedMessages[0]!._id}`])).toEqual([{ sources: ["github"], personal: true }]);

    // Failing taint write MUST fail closed (outcome "unavailable", no second message posted in chan-team).
    const brokenShares = personalShares(pool, schema, {
      getAny: () => Promise.resolve([{ sources: ["github"], personal: true }]),
      record: () => Promise.reject(new Error("taint-write-down")),
    });
    await offerAndClaim(brokenShares);
    expect(shareEvents.at(-1)?.["outcome"]).toBe("unavailable");
    expect(rc.messages.filter((m) => m.rid === "chan-team" && m.msg.includes("Private GitHub PR summary."))).toHaveLength(1);
  });
});
