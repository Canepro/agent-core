import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { relayVerifier } from "../consumers/rocketchat-token.ts";
import { loadConfig } from "../config.ts";
import { contractVersion } from "../contract/version.ts";
import { parseModelRoutes, readRouteKey, type RouteCatalogue } from "../model-catalogue.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { personalSignIn } from "../connectors/personal-signin.ts";
import { connectorSubjectKey } from "../workspace/connector-subject.ts";
import { bindPersonalToken, initPersonalTokens, personalTokenHeld } from "../connectors/personal-tokens.ts";
import { signInPolicyDigest } from "../connectors/registry.ts";
import { parseKeyring } from "../secrets/envelope.ts";
import { defaultQuestionLimits, postgresQuestionLog } from "../limits.ts";
import { defaultLessonsSettings, postgresLessonsStore } from "../lessons.ts";
import { acquireOwnership, defaultOwnership } from "../ownership.ts";
import { seal } from "../secrets/types.ts";
import { postgresStandingApprovals } from "../workspace/standing.ts";
import { signedHeaders } from "../signing.ts";
import { versions } from "../status.ts";
import { loadTeam, type Team } from "../team.ts";
import { workspaceBrowserTool, workspaceCommandsTool, workspaceFilesTool } from "../tools/catalogue.ts";
import { adminCoordinator } from "../admin/coordinator.ts";
import { documentStops, fileCaller, ROUTES_DOCUMENT } from "../admin/engine-documents.ts";
import { skillsResponse } from "../admin/skills-view.ts";
import { postgresAdminStore } from "../admin/store.ts";
import { type AdminReservation, withAdminOwners } from "../admin/owners.ts";
import { teamTools } from "../tools/index.ts";
import { scriptedModel, type Step } from "../test/fake-model.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { loadSkills } from "../skills.ts";
import { skillsSource } from "../test/skills-source.ts";
import { memoryLedger } from "../test/ledger.ts";
import { ownDatabase } from "../test/own-database.ts";
import { fakeRocketChat, testRoles, tokenTestTeam, until } from "../test/token-agent.ts";
import { type CallGate, gatedModel } from "../model-route.ts";
import { countedModel } from "../usage-model.ts";
import { statusEmoji } from "../persona.ts";
import { postgresVoteLog } from "../votes.ts";
import { callCost, postgresSpend, postgresTokenUsage, type RouteCalls, type SpendBook } from "./accounting.ts";
import { startEngineTables } from "./engine-tables.ts";
import { slots } from "./admission.ts";
import { hostAdmissions } from "./admitted-entries.ts";
import { hostHealth, type HostParts, tokenHost } from "./host.ts";
import { type Presence } from "./presence.ts";
import { relayIngress, reloadIngress } from "./ingress.ts";
import { type KeyCeiling, keyCeiling, keyCeilingSpend, type KeyReadResult } from "./key-ceiling.ts";
import { type HostEntry, parseRegistry, type Registry } from "./model.ts";
import { modelRouteSet, routeChangeReaches, type ModelRouteSet } from "./model-routes.ts";
import { agentOffer } from "./page-report.ts";
import { type AdminJoin, fileRegistrySource, joinAdminAgents, type RegistryChange, type RegistrySource } from "./registry-source.ts";
import type { Retirement } from "./retire.ts";
import type { TokenConnectors } from "./connectors.ts";
import { agentSpec, specRefusal, tokenAgentTools } from "./spec.ts";
import { postgresPresenceStore, type PresenceStore } from "./state.ts";
import { postgresTaintStore } from "./data-guard.ts";

// Several token agents in one host process over one Postgres schema and one
// fake workspace: each keeps its own memory, usage rows and limits, one
// revoked token stops only its agent, the relay's door, the queues and the
// day's spend refuse by fixed codes, and a reload applies a new registry
// whole or not at all. All ids, teams and text are synthetic.

const url = ownDatabase("token_host");
const relayAppId = "658dc045-4f78-4f8b-b338-f0c9dcec9177";
const secret = "synthetic-synthetic-synthetic-synthetic";
const team = tokenTestTeam();
const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });
// 10 input and 5 output tokens a call (test/fake-model.ts) at these prices: 0.02 USD, 20,000,000 nano-USD.
const prices = { "test/scripted": { input: "1000", cachedInput: "1000", output: "2000" } };
const alpha = { id: "bot-alpha-1", username: "alpha-bot", token: "synthetic-alpha-token-0123456789" };
const beta = { id: "bot-beta-2", username: "beta-bot", token: "synthetic-beta-token-0123456789" };
const gamma = { id: "bot-gamma-3", username: "gamma-bot", token: "synthetic-gamma-token-0123456789" };
const people = [{ id: "user-asker-1", username: "asker-one" }, { id: "user-other-2", username: "other-two" }, { id: "user-third-3", username: "third-three" }] as const;
const [asker, other, third] = people;

interface AgentSpec { bot: typeof alpha; agentId: string; extra?: Record<string, unknown>; agent?: Record<string, unknown> }
/** The registry's JSON, as an operator writes it. */
function raw(agents: AgentSpec[], host: Record<string, unknown> = {}, version?: number) {
  return {
    ...(version === undefined ? {} : { version }),
    agents: agents.map(({ bot, agentId, extra, agent }) => ({
      agent: { agentId, userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 }, ...agent },
      tokenFile: `/run/secrets/${bot.username}`, turnReserveNanoUsd: 20_000_000, ...extra,
    })),
    host,
  };
}
const registry = (agents: AgentSpec[], host: Record<string, unknown> = {}): Registry => parseRegistry(raw(agents, host));

const cleanups: (() => Promise<unknown>)[] = [];
const poolErrors: unknown[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  expect(poolErrors.splice(0)).toEqual([]);
});

/**
 * A pool whose end waits for every client's socket to close, since pool.end() settles first and the forced drop in
 * own-database.ts's afterAll would then end a closing client with 57P01. That code, once the pool is ending, is the
 * only error it lets pass; any other pool or client error is kept for afterEach to fail on.
 */
function testPool(): { pool: pg.Pool; end: () => Promise<void> } {
  const pool = new pg.Pool({ connectionString: url, max: 8 });
  const closed: Promise<unknown>[] = [];
  const keep = (error: Error) => { if (!(pool.ending && "code" in error && error.code === "57P01")) poolErrors.push(error); };
  pool.on("error", keep);
  pool.on("connect", (client) => {
    client.on("error", keep);
    closed.push(new Promise((resolve) => { client.once("end", resolve); }));
  });
  return { pool, end: async () => { if (!pool.ending) await pool.end(); await Promise.all(closed); } };
}

/** A host of these agents in its own schema, as main.ts builds it, with one scripted model per agent (or a held one). */
async function host(reg: Registry, options: { lessons?: boolean; personal?: { minutes: number; rooms?: string[] | undefined; open?: string; down?: boolean; noApp?: boolean; read?: (() => Promise<void>) | undefined }; restart?: { schema: string; rc: ReturnType<typeof fakeRocketChat> }; skills?: Awaited<ReturnType<typeof loadSkills>>; steps?: Step[][]; holdMs?: number; release?: Promise<unknown>; holdFirst?: { entered: () => void; release: Promise<void> }; wrapStore?: (store: PresenceStore) => PresenceStore; deadlineMs?: number; failUsage?: boolean; connectors?: TokenConnectors; admissions?: HostParts["admissions"]; names?: Readonly<Record<string, string>>; key?: KeyCeiling; notBot?: string; routeRefusal?: HostParts["routeRefusal"]; routes?: (book: SpendBook & RouteCalls) => ModelRouteSet; files?: HostParts["files"]; relayUpdate?: HostParts["relayUpdate"]; relayNotify?: HostParts["relayNotify"]; settingsHeld?: HostParts["settingsHeld"]; signIn?: (pool: pg.Pool, schema: string) => Promise<NonNullable<HostParts["signIn"]>>; team?: Team; gate?: CallGate; logout?: boolean; failPartitionOnce?: string } = {}) {
  // Another host team, with its tools built as main.ts builds them (spec.ts tokenAgentTools) when given.
  const hostTeam = options.team ?? team;
  const schema = options.restart?.schema ?? `host_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const { pool, end } = testPool();
  cleanups.push(end);
  if (!options.restart) await pool.query(`create schema ${schema}`);
  const storage = new PostgresStore({ id: "token-host-test", pool, schemaName: schema });
  await storage.init();
  const baseStore = postgresPresenceStore(pool, schema);
  await baseStore.init();
  const taint = postgresTaintStore(pool, schema);
  await taint.init();
  const lessonsStore = options.lessons === true ? postgresLessonsStore(pool, schema) : undefined;
  await lessonsStore?.init();
  const store = options.wrapStore === undefined ? baseStore : options.wrapStore(baseStore);
  const spend = await postgresSpend(pool, schema, reg.host.dailyBudgetNanoUsd);
  const owner = await acquireOwnership({ database: { connectionString: url ?? "" }, team: "token-test", schema, settings: defaultOwnership, log: () => undefined });
  cleanups.push(() => owner.release());
  const rc = options.restart?.rc ?? fakeRocketChat([alpha, beta, gamma], { logout: options.logout === true });
  // `failPartitionOnce`: that agent's first partition read rejects, as a database blip while its tables are made would.
  const partitionFailed = new Set<string>();
  // An agent user without the bot role: a person's own account given to an agent.
  const plain = options.notBot === undefined ? undefined : rc.users.get(options.notBot);
  if (plain !== undefined) plain.roles = ["user"];
  for (const person of people) rc.user(person.id, person.username);
  rc.room("chan-listed", "c", [alpha.id, beta.id, ...people.map((person) => person.id)]);
  const logs: Record<string, unknown>[] = [];
  const { roles } = testRoles(rc, { log: (line) => { logs.push(line); } });
  let calls = 0;
  // One model per agent built, in build order; a reload's new agent gets the next one.
  const models = Array.from({ length: Math.max(reg.agents.length * 2, options.steps?.length ?? 0) }, (_, index) => {
    const scripted = scriptedModel(options.steps?.[index] ?? [{ text: "Synthetic answer." }, { text: "Synthetic answer." }]);
    if (options.holdMs === undefined && options.release === undefined) {
      return {
        ...scripted.model,
        doStream: (call: Parameters<typeof scripted.model.doStream>[0]) => {
          calls += 1;
          if (options.holdFirst !== undefined && calls === 1) {
            options.holdFirst.entered();
            return options.holdFirst.release.then(() => scripted.model.doStream(call));
          }
          return scripted.model.doStream(call);
        },
        prompts: scripted.prompts, tools: scripted.tools, sent: scripted.calls,
      };
    }
    const { holdMs, release } = options;
    return { ...scripted.model, prompts: scripted.prompts, tools: scripted.tools, doStream: (call: { abortSignal?: AbortSignal }) => new Promise<never>((_resolve, reject) => {
      calls += 1;
      call.abortSignal?.addEventListener("abort", () => { reject(new Error("aborted")); });
      if (holdMs !== undefined) setTimeout(() => { reject(new Error("held")); }, holdMs);
      void release?.then(() => { reject(new Error("held")); });
    }) };
  });
  let next = 0;
  const turns = new Map<string, Promise<void>>();
  // With model routes, every hold, charge, model and refusal goes through them, as main.ts wires them.
  const set = options.routes?.(spend);
  if (set !== undefined) cleanups.push(() => { set.stop(); return Promise.resolve(); });
  await set?.start();
  const routed: Partial<HostParts> = set === undefined ? {} : {
    spend: set.spend, routeOf: set.capOf, routeOfCall: (call) => set.capOfModel(call.model), cost: (call) => set.cost(call),
    model: (usage, choice) => set.modelParts(usage, choice), routeRefusal: (entry) => set.refusal(entry.profile?.model),
    refusal: (entry) => specRefusal(entry, { team: hostTeam, config, connectors: options.connectors, routes: set }),
  };
  const specSettings = { team: hostTeam, config, connectors: options.connectors, filesEnabled: options.files !== undefined };
  const signIn = await options.signIn?.(pool, schema);
  const personal = options.personal;
  const offered = personal && signIn && vi.spyOn(signIn, "offer");
  const tables = personal && await startEngineTables(pool, schema);
  const chat: typeof rc.fetch = async (input, init) => {
    if (!personal) return rc.fetch(input, init);
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    const body = typeof init?.body === "string" ? init.body : "{}";
    if (path === "/api/v1/im.create") {
      const ok = init?.method === "POST" && (JSON.parse(body) as { username: string }).username === asker.username && personal.open;
      return Response.json(ok ? { room: { _id: personal.open }, success: true } : { success: false }, { status: ok ? 200 : 403 });
    }
    if (path === "/api/v1/chat.getMessage") await personal.read?.();
    init?.signal?.throwIfAborted();
    if (personal.down && path === "/api/v1/users.info") return Response.json({}, { status: 503 });
    if (path === "/update") {
      const edit = JSON.parse(body) as { messageId: string; roomId: string; msg: string; blocks: unknown[] };
      const message = rc.messages.find(m => m._id === edit.messageId && m.rid === edit.roomId);
      if (!message) return Response.json({}, { status: 400 });
      message.msg = edit.msg;
      message.blocks = edit.blocks;
      return Response.json({});
    }
    return rc.fetch(input, init);
  };
  const parts: HostParts = {
    workspace: options.skills?.workspace, skillOptions: options.skills?.options,
    ...(tables && { shares: tables.shares, shareMinutes: personal.minutes, roomCeiling: () => personal.rooms, approvals: { actions: tables.actions, expiryHours: 24, cardMaxBytes: 3072 } }),
    team: hostTeam, spec: (entry) => agentSpec(entry, specSettings, options.admissions?.for(entry)), refusal: (entry) => specRefusal(entry, specSettings, options.admissions?.for(entry)), storage, connectors: options.connectors, admissions: options.admissions, store, taint, lost: owner.lost, engine: slots(reg.host.maxInFlight), host: reg.host, limits: defaultQuestionLimits,
    rcUrl: "http://rc.invalid", fetch: chat, socket: rc.socket, relayAppId: personal?.noApp ? undefined : relayAppId, relayNotify: options.relayNotify, ...(options.relayUpdate === undefined ? {} : { relayUpdate: options.relayUpdate }), personKey: (id) => `person-${id}`,
    maxSteps: 5, deadlineMs: options.deadlineMs ?? 20_000, names: options.names, retryDelaysMs: [],
    partition: async (agentId) => {
      if (agentId === options.failPartitionOnce && !partitionFailed.has(agentId)) { partitionFailed.add(agentId); throw new Error("synthetic partition failure"); }
      const usage = await postgresTokenUsage(pool, schema, 31, agentId);
      return { ledger: memoryLedger(), usage: options.failUsage === true ? { ...usage, write: () => Promise.reject(new Error("usage write refused")) } : usage, questions: await postgresQuestionLog(storage.db, schema, agentId), votes: await postgresVoteLog(storage.db, schema, () => 30, agentId) };
    },
    spend: options.key === undefined ? spend : keyCeilingSpend(spend, options.key, (line) => { logs.push(line); }), cost: (call) => callCost(prices, call),
    // With a gate, each provider request passes it first, as a route's per-call cap does (model-route.ts gatedModel).
    model: (usage) => {
      const one = models[next++] as unknown as Parameters<typeof countedModel>[0];
      return { model: countedModel(options.gate === undefined ? one : gatedModel(one, options.gate), usage, "answer", "test/scripted") };
    },
    tools: options.team === undefined ? (set, access) => teamTools(set.tools, config, fetch, access) : tokenAgentTools(hostTeam, config, fetch),
    log: (line) => { logs.push(line); }, turns, roles, routeRefusal: options.routeRefusal, settingsHeld: options.settingsHeld, ...(options.files === undefined ? {} : { files: options.files }), ...(signIn === undefined ? {} : { signIn }), ...(lessonsStore === undefined ? {} : { lessons: { store: lessonsStore, settings: defaultLessonsSettings } }), ...routed,
    about: { versions: versions(), changelog: readFileSync(join(import.meta.dirname, "..", "..", "CHANGELOG.md"), "utf8"), config },
  };
  const tokenHostOf = tokenHost(parts, reg, (entry) => seal([alpha, gamma].find((bot) => bot.id === entry.agent.userId)?.token ?? beta.token));
  cleanups.push(() => storage.close());
  cleanups.push(async () => { tokenHostOf.stop("signal"); await tokenHostOf.finished(); });
  await tokenHostOf.build();
  await tokenHostOf.start();
  const presences = tokenHostOf.presences;
  const answered = (agentId: string) => logs.filter((line) => line["event"] === "token-agent-answer-posted" && line["agentId"] === agentId);
  const slash = (agentId: string, person: { id: string; username: string }, text: string) => presences.get(agentId)?.slash({ nonce: randomUUID(), roomId: "chan-listed", userId: person.id, username: person.username, text });
  const flush = async () => { await Promise.all(tokenHostOf.built().map((agent) => agent.usage.flush())); };
  return { rc, offered, shares: tables?.shares, lessons: lessonsStore, host: tokenHostOf, presences, logs, models, owner, spend, pool, schema, store: baseStore, turns, roles, answered, slash, flush, calls: () => calls, routes: set };
}

/** The facts about_me gave the model, from the tool result in the prompt of its next call. */
function told(prompt: unknown): Record<string, unknown> {
  const parts = (prompt as { role: string; content: { toolName?: string; output?: { value?: unknown } }[] }[]).filter((message) => message.role === "tool").flatMap((message) => message.content);
  const value = parts.find((part) => part.toolName === "about_me")?.output?.value;
  return (typeof value === "string" ? JSON.parse(value) : value) as Record<string, unknown>;
}

/** One streamed chat completion of one million input tokens, a dollar on a route priced at one dollar a million. */
function streamAnswer(response: ServerResponse): void {
  const chunks = [{ delta: { role: "assistant", content: "A synthetic answer." }, finish_reason: null }, { delta: {}, finish_reason: "stop" }].map((choice) => ({
    id: "route-1", object: "chat.completion.chunk", created: 0, model: "held-model", choices: [{ index: 0, ...choice }],
    ...(choice.finish_reason === null ? {} : { usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 } }),
  }));
  response.writeHead(200, { "content-type": "text/event-stream" }).end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
}

/** One streamed chat completion that calls the thread read tool, so the answer needs a second step. */
function streamToolCall(response: ServerResponse): void {
  const chunks = [
    { delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "rocketchat_thread_read", arguments: "{}" } }] }, finish_reason: null },
    { delta: {}, finish_reason: "tool_calls" },
  ].map((choice) => ({
    id: "route-1", object: "chat.completion.chunk", created: 0, model: "held-model", choices: [{ index: 0, ...choice }],
    ...(choice.finish_reason === null ? {} : { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
  }));
  response.writeHead(200, { "content-type": "text/event-stream" }).end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
}

/** A loopback provider: the key each request carried; its first answer, `firstAnswer`, waits for `first` when given. */
async function standIn(first?: Promise<void>, firstAnswer: (response: ServerResponse) => void = streamAnswer) {
  const keys: string[] = [];
  const server = createServer((request, response) => {
    keys.push(request.headers.authorization ?? "");
    request.resume();
    const nth = keys.length;
    void (nth === 1 && first !== undefined ? first : Promise.resolve()).then(() => { (nth === 1 ? firstAnswer : streamAnswer)(response); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no stand-in port");
  return { url: `http://127.0.0.1:${String(address.port)}/v1`, keys, asked: () => keys.length };
}

/**
 * Alpha alone, with one answer at a time, on a priced (or `unmetered`) route whose provider holds its first answer
 * (`firstAnswer`) until released, beside a spare route on another provider; counting each model its agent is built
 * with. Keys and prices are synthetic.
 */
async function heldRoutes(firstAnswer?: (response: ServerResponse) => void, routeClass: "priced" | "unmetered" = "priced") {
  let release = (): void => undefined;
  const held = await standIn(new Promise<void>((resolve) => { release = resolve; }), firstAnswer);
  const other = await standIn();
  const dir = mkdtempSync(join(tmpdir(), "host-held-routes-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
  // Written beside the file, then renamed over it, as kubelet swaps a projected Secret.
  const write = (name: string, value: string): string => {
    const path = join(dir, name);
    writeFileSync(`${path}.next`, value, { mode: 0o600 });
    chmodSync(`${path}.next`, 0o600);
    renameSync(`${path}.next`, path);
    return path;
  };
  const keyFile = write("model_key", "synthetic-host-route-value-0001");
  const spareKey = write("spare_key", "synthetic-host-spare-value-0001");
  const route = { id: "openai/held-model", provider: "openai", modelId: "held-model", url: held.url, apiKeyFile: keyFile, dataPolicy: { class: "provider-attested" }, ...(routeClass === "priced" ? { class: "priced", prices: { input: "1", cachedInput: "1", output: "1" }, dailyCapUsd: "5" } : { class: "unmetered", dailyCallCap: 100 }) };
  const spare = { id: "openai/spare-model", provider: "openai", modelId: "spare-model", url: other.url, apiKeyFile: spareKey, dataPolicy: { class: "provider-attested" }, class: "unmetered", dailyCallCap: 100 };
  const document = (version: number, routes: Record<string, unknown>[]): RouteCatalogue => parseModelRoutes({ version, routes }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
  let builds = 0;
  const start = () => host(registry([{ bot: alpha, agentId: "alpha-agent", extra: { profile: { model: { provider: "openai", id: "held-model" } } } }], { maxInFlightPerAgent: 1 }), {
    routes: (book) => {
      const catalogue = document(1, [route, spare]);
      const set = modelRouteSet({ hostCredentials: [],
        team: "token-test", usage: { prices: {}, warningPercent: "80", retentionDays: 400 }, catalogue,
        keys: new Map(catalogue.routes.flatMap((one) => one.keyFile === undefined ? [] : [[one.id, readRouteKey(one.keyFile)]])),
        hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch, book: () => book, log: () => undefined, changed: () => undefined,
      });
      return { ...set, modelParts: (usage, choice) => { builds += 1; return set.modelParts(usage, choice); } };
    },
  });
  // Every spend row's reservation now: the agent's day and each route's day.
  const reserved = async (h: { pool: pg.Pool; schema: string }) => (await h.pool.query<{ reserved: string }>(`select reserved_nano::text as reserved from ${h.schema}.token_agent_spend`)).rows;
  return {
    host: start, held, other, route, spare, document, release: () => { release(); }, builds: () => builds,
    rotate: (value: string) => { write("model_key", value); }, reserved,
  };
}

describe("a host's registry", () => {
  it("normalises one agent and refuses a repeated id, user or alias before anything connects", () => {
    const a = { bot: alpha, agentId: "alpha-agent" }, b = { bot: beta, agentId: "beta-agent" };
    const parsed = registry([{ ...a, extra: { dailyBudgetUsd: "0.30", limits: { running: 1, perHour: 2, perDay: 3 } } }, b], { dailyBudgetUsd: 1 });
    expect(parsed.agents.map((entry) => [entry.slashAlias, entry.dailyBudgetNanoUsd, entry.limits?.perHour])).toEqual([["alpha-agent", 300_000_000, 2], ["beta-agent", 1_000_000_000, undefined]]);
    expect(parsed.host).toEqual({ maxInFlight: 4, maxInFlightPerAgent: 2, maxQueuedPerAgent: 4, dailyBudgetNanoUsd: 1_000_000_000, maxAgentDailyBudgetNanoUsd: 1_000_000_000 });
    expect(parsed.version).toBe(1);
    // An agent id fits the engine's agent column: 41 characters at most (service/agent-id.ts).
    expect(registry([{ ...a, agentId: `a${"b".repeat(40)}` }]).agents[0]?.agent.agentId).toHaveLength(41);
    expect(() => registry([{ ...a, agentId: `a${"b".repeat(41)}` }])).toThrow("token-agent-registry-invalid: agents.0.agent.agentId");
    expect(() => registry([a, { ...b, agentId: "alpha-agent" }])).toThrow("token-agent-registry-duplicate: agentId");
    expect(() => registry([a, { ...b, bot: alpha }])).toThrow("token-agent-registry-duplicate: userId");
    expect(() => registry([{ ...a, extra: { slashAlias: "same" } }, { ...b, extra: { slashAlias: "same" } }])).toThrow("token-agent-registry-duplicate: slashAlias");
    expect(() => registry([{ ...a, extra: { dailyBudgetUsd: "1", dailyBudgetNanoUsd: 5 } }])).toThrow("token-agent-registry-invalid");
  });

  it("refuses a start whose retiring binding names another team before any token is read or ended", async () => {
    const live = registry([{ bot: alpha, agentId: "alpha-agent" }]);
    const other = registry([{ bot: beta, agentId: "beta-agent", agent: { behaviour: { team: "qa", flushMs: 250, maxEditsPerTurn: 3 } } }]).agents;
    const logouts: string[] = [];
    const fetch = (input: string | URL | Request): Promise<Response> => { logouts.push(input instanceof Request ? input.url : input.toString()); return Promise.resolve(Response.json({ status: "success" })); };
    let reads = 0;
    // Only what the start reads before an agent is built: the team, the workspace and the log.
    const parts = { team, fetch, rcUrl: "http://rc.invalid", store: {}, log: () => undefined, refusal: () => undefined } as unknown as HostParts;
    const built = tokenHost(parts, { ...live, retiring: other }, (entry) => { reads += 1; return seal(entry.agent.userId); });
    await expect(built.build()).rejects.toThrow("token-agent-team-mismatch");
    expect([reads, logouts.length]).toEqual([0, 0]);
  });
});

describe.skipIf(url === undefined)("many agents in one host and one schema", () => {
  async function personalRoom(minutes = 60, toolCall = false, missing?: "app" | "update", requireApproval = false) {
    const fixture = await connectorFixture();
    cleanups.push(fixture.close);
    const registration = fixture.register("catalog");
    const { personal, registrationId } = registration;
    expect(await fixture.command("class", "--name", "catalog", "--tool", "lookup", "--as", requireApproval ? "ask" : "free-read", "--by", "operator")).toMatchObject({ ok: true });
    const agentId = "alpha-agent", room = "chan-listed", dm = "dm-alpha", tool = connectorToolId("catalog", "lookup");
    const entry = { bot: alpha, agentId, extra: { profile: { tools: [tool] } } };
    const config = { minutes, rooms: undefined as string[] | undefined, open: dm, down: false, noApp: missing === "app", read: undefined as (() => Promise<void>) | undefined };
    const agents: string[] = [];
    const sign = (body: string) => signedHeaders(secret, body);
    const script: Step[] = toolCall ? [{ toolCalls: [{ name: tool, input: { term: "record" } }] }] : [];
    const keyring = parseKeyring(JSON.stringify({ activeKeyId: "key", keys: { key: randomBytes(32).toString("base64") } }));
    const bind = (pool: pg.Pool, schema: string, userId: string, access: string, from = agentId) =>
      bindPersonalToken(pool, { schema, workspace: "http://rc.invalid", keyring }, { agentId: from, registrationId, userId,
        issuer: personal.issuer, policy: signInPolicyDigest(personal, registration), scopes: ["read"], access: seal(access) });
    const runtime = fixture.runtime(agents, undefined, requireApproval);
    const h = await host(registry([entry]), {
      personal: config, steps: [script], relayUpdate: missing === "update" ? undefined : { url: "http://rc.invalid/update", sign }, relayNotify: { url: "http://rc.invalid/notify", sign },
      connectors: { runtime, installationId: "token-test", agents, retentionDays: 0, githubMode: "token" },
      signIn: async (pool, schema) => {
        await initPersonalTokens(pool, schema);
        const custody = { schema, workspace: "http://rc.invalid", keyring };
        fixture.accounts.set("synthetic-personal-one", "First account");
        await bind(pool, schema, asker.id, "synthetic-personal-one");
        return personalSignIn({ pool, custody, registryFile: fixture.registryFile, secrets: { dir: undefined }, log: () => undefined, appId: relayAppId,
          settings: { redirectUrl: "https://chat.example.test/callback", ttlSeconds: 600 }, updateCard: () => Promise.resolve() });
      },
    });
    h.rc.room(dm, "d", [alpha.id, asker.id]);
    h.rc.room("wrong", "d", [alpha.id, other.id]);
    h.rc.room("group", "d", [alpha.id, asker.id, other.id]);
    const door = relayIngress({ verify: relayVerifier(seal(secret)), presences: h.presences, entries: h.host.entries, vote: h.host.vote, log: line => { h.logs.push(line); } });
    const click = async (fields: Record<string, unknown>) => {
      const body = JSON.stringify({ nonce: randomUUID(), agentId, userId: asker.id, roomId: dm, kind: "personal-share", ...fields });
      return (await door(new Request("http://host.invalid/relay", { method: "POST", headers: sign(body), body }))).json() as Promise<{ outcome: string }>;
    };
    const botPosts = (rid: string) => h.rc.messages.filter(m => m.rid === rid && m.u._id === alpha.id);
    const notices = () => h.rc.calls.filter(c => c.path === "/notify").map(c => c.body);
    const ask = (person: string = asker.id, tmid?: string) => {
      script.push({ text: "Answer for @all @here @someone." });
      return h.rc.post(person, room, "@alpha-bot lookup", { mention: true, ...(tmid && { tmid }) });
    };
    const answered = () => h.answered(agentId).length;
    const settled = () => until(() => h.presences.get(agentId)?.state.working === 0, "agent idle");
    const connect = (userId: string, from?: string) => bind(h.pool, h.schema, userId, "synthetic-replacement-access", from);
    return { ...h, entry, agentId, room, dm, config, fixture, runtime, click, botPosts, notices, ask, answered, settled, tool, registrationId, connect, script };
  }

  async function directCommand(t: Awaited<ReturnType<typeof personalRoom>>, text: string, userId: string = asker.id, room = t.dm) {
    const before = t.botPosts(room).length;
    t.rc.post(userId, room, text);
    await until(() => t.botPosts(room).length > before, "private command answer");
    await t.settled();
    return t.botPosts(room)[before]!;
  }

  it("S4 answers support questions starting with disconnect without revoking a personal sign-in", async () => {
    const t = await personalRoom(0);
    for (const text of ["disconnect issues after an upgrade", "disconnect issues", "disconnect catalog " + other.id]) {
      t.script.push({ text: "Check the connection status." });
      await directCommand(t, text);
      await until(() => t.botPosts(t.dm).some(m => m.msg.includes("Check the connection status.")), "support answer");
    }
    expect(t.calls()).toBe(3);
    expect((await directCommand(t, "my connections")).msg).toContain("disconnect catalog");
  });

  it("S4 tells the asker when it cannot check a disconnect request", async () => {
    const t = await personalRoom(0);
    writeFileSync(t.fixture.registryFile, "{");
    expect((await directCommand(t, "disconnect catalog")).msg).toContain("I could not confirm your connections");
    expect(t.calls()).toBe(0);
  });

  it("S4 lists and disconnects only the asker's own connections with this agent, before any model call", async () => {
    const t = await personalRoom(0);
    await t.connect(other.id, "another-agent");
    const hidden = await directCommand(t, "my connections", other.id, "wrong");
    expect(hidden.msg).toContain("no personal connections");
    expect(hidden.blocks).toBeUndefined();
    expect((await directCommand(t, "disconnect catalog", other.id, "wrong")).msg).toContain("No matching");
    t.rc.post(asker.id, t.room, "@alpha-bot disconnect catalog", { mention: true });
    await until(() => t.notices().length > 0, "private room notice");
    expect(t.notices()).toMatchObject([{ reason: "ask-in-dm", userId: asker.id }]);
    expect(t.botPosts(t.room)).toHaveLength(0);
    expect((await directCommand(t, "my connections")).msg).toContain("disconnect catalog");
    t.rc.setActive(asker.id, false);
    const posts = t.botPosts(t.dm).length;
    t.rc.post(asker.id, t.dm, "disconnect catalog");
    await until(() => t.logs.some(line => line["event"] === "personal-connections-failed" || line["reason"] === "asker-inactive"), "inactive asker refused");
    expect(t.botPosts(t.dm)).toHaveLength(posts);
    t.rc.setActive(asker.id, true);
    expect((await directCommand(t, "disconnect catalog")).msg).toContain("Disconnected catalog for all agents");
    expect((await directCommand(t, "my connections")).msg).toContain("no personal connections");
    expect((await t.pool.query(`select user_id from ${t.schema}.connector_personal_tokens where revoked_at is null`)).rows).toEqual([{ user_id: other.id }]);
    expect(t.calls()).toBe(0);
    expect(t.fixture.frames).toHaveLength(0);
  });

  it("S4 binds the signed Disconnect click to the live asker, DM, agent, card and original sign-in", async () => {
    const t = await personalRoom(60, false, undefined, true);
    await t.connect(other.id);
    const list = async () => {
      const card = await directCommand(t, "my connections");
      expect(card.blocks).toMatchObject([{ type: "section" }, { type: "actions", elements: [{
        actionId: "token-agent-personal-disconnect", value: `${t.agentId}:${t.registrationId}`,
      }] }]);
      return { kind: "personal-disconnect", registrationId: t.registrationId, replyId: card._id };
    };
    const first = await list();
    await t.connect(asker.id);
    expect((await t.click(first)).outcome).toBe("refused");
    const previous = await list();
    const card = await list();
    expect((await t.click(previous)).outcome).toBe("refused");
    for (const wrong of [{ roomId: t.room }, { roomId: "group" }, { roomId: "wrong", userId: other.id }, { replyId: "other-card" }, { registrationId: randomUUID() }]) {
      expect((await t.click({ ...card, ...wrong })).outcome).toBe("refused");
    }
    t.rc.setActive(asker.id, false);
    expect((await t.click(card)).outcome).toBe("refused");
    t.rc.setActive(asker.id, true);
    const members = t.rc.rooms.get(t.room)!.members;
    members.delete(asker.id);
    expect((await t.click(card)).outcome).toBe("refused");
    members.add(asker.id);
    expect(await t.host.reload(raw([{ ...t.entry, agent: { askerScope: { mode: "all_except_selected", userIds: [asker.id] } } }], {}, 2), "request")).toMatchObject({ outcome: "applied" });
    expect((await t.click(card)).outcome).toBe("refused");
    expect(await t.host.reload(raw([t.entry], {}, 3), "request")).toMatchObject({ outcome: "applied" });
    const rules = postgresStandingApprovals(t.pool, t.schema);
    // Use a real thread grant for each sign-in so the reload's reconciliation keeps both until disconnect.
    const tool = t.runtime.acting(t.tool)!;
    for (const person of [asker, other]) {
      const tokenId = await personalTokenHeld(t.pool, t.schema, { agentId: t.agentId, userId: person.id, registrationId: t.registrationId });
      expect(tokenId).toBeDefined();
      await rules.createStanding({ agentId: t.agentId, roomId: t.dm, threadId: "thread", subjectKey: connectorSubjectKey(tool, tokenId),
        requesterUserId: person.id, approverUserId: person.id, kind: "connector-tool", registrationId: t.registrationId, scope: "thread" }, 24);
    }
    const clicks = await Promise.all([t.click(card), t.click(card)]);
    expect(clicks.map(c => c.outcome).sort()).toEqual(["accepted", "refused"]);
    expect((await t.pool.query(`select user_id, revoked_reason, access_ct_b64 is null as erased from ${t.schema}.connector_personal_tokens
      where revoked_reason is distinct from 'rebound' order by user_id`)).rows).toEqual([
      { user_id: asker.id, revoked_reason: "user-disconnect", erased: true }, { user_id: other.id, revoked_reason: null, erased: false },
    ]);
    expect((await t.pool.query(`select requester_user_id, withdrawn_reason from ${t.schema}.workspace_standing_approvals order by requester_user_id`)).rows)
      .toEqual([{ requester_user_id: asker.id, withdrawn_reason: "credential-changed" }, { requester_user_id: other.id, withdrawn_reason: null }]);
    expect(JSON.stringify([t.rc.messages, t.logs])).not.toContain("synthetic-replacement-access");
    expect(t.calls()).toBe(0);
  });

  it("B1 moves only the connected asker to their DM before the placeholder, with no personal frames for a room answer", async () => {
    const t = await personalRoom(0, true);
    const question = t.ask();
    await until(() => t.answered() === 1, "first answer");
    expect(t.botPosts(t.room)).toHaveLength(0);
    expect(t.botPosts(t.dm).map(m => [m.tmid, m.msg])).toEqual([[undefined, expect.stringContaining("Answer for")]]);
    expect(t.notices()).toMatchObject([{ reason: "answered-in-dm", roomId: t.room, userId: asker.id }]);
    expect(t.fixture.frames.some(f => f.method === "tools/call" && f.bearer === "synthetic-personal-one")).toBe(true);
    const before = t.fixture.frames.length;
    t.ask(other.id);
    await until(() => t.answered() === 2, "room answer");
    expect(t.botPosts(t.room)[0]?.msg).toContain("Answer for");
    expect(t.fixture.frames).toHaveLength(before);
    expect(t.botPosts(t.dm)).toHaveLength(1);
    const replyId = t.botPosts(t.dm)[0]?._id ?? "";
    expect(await t.store.replyOf(t.agentId, replyId)).toMatchObject({ roomId: t.dm, askedId: question._id });
    expect(await t.click({ kind: "retry", replyId, username: asker.username })).toMatchObject({ outcome: "accepted" });
    await until(() => t.answered() === 3, "private retry");
    expect(t.botPosts(t.room)).toHaveLength(1);
    expect(t.botPosts(t.dm)).toHaveLength(2);
    expect((await t.pool.query(`select 1 from ${t.schema}.personal_answer_shares`)).rowCount).toBe(0);
    const beforeAsk = t.notices().length;
    t.ask();
    await until(() => t.answered() === 4, "second room question");
    expect(t.notices().slice(beforeAsk)).toMatchObject([{ reason: "answered-in-dm", userId: asker.id }]);
  });

  it.each(["", "wrong"])("B1 refuses group DMs and calls no model when im.create fails or returns another person's DM (%s)", async open => {
    const t = await personalRoom();
    t.config.open = open;
    t.rc.post(asker.id, "group", "question");
    await until(() => t.logs.some(l => l["reason"] === "room-dm-members"), "group refusal");
    t.ask();
    await until(() => t.notices().length > 0 || t.answered() > 0, "decision");
    expect(t.notices()).toMatchObject([{ reason: "ask-in-dm", userId: asker.id }]);
    expect(t.calls()).toBe(0);
    expect(t.rc.messages.some(m => m.u._id === alpha.id)).toBe(false);
  });

  async function shareOffer(t: Awaited<ReturnType<typeof personalRoom>>, tmid?: string) {
    const before = t.answered(), posts = t.botPosts(t.dm).length;
    t.ask(asker.id, tmid);
    await until(() => t.answered() > before, "DM delivery");
    expect(t.botPosts(t.dm).length).toBeGreaterThan(posts);
    await until(() => t.botPosts(t.dm).length === posts + 2, "Share button");
    const [answer, button] = t.botPosts(t.dm).slice(-2);
    if (!answer || !button) throw new Error("missing-card");
    expect(JSON.stringify(button.blocks)).toContain("Share in this room");
    const shareId = /"value":"alpha-agent:([a-f0-9-]+)"/.exec(JSON.stringify(button.blocks))?.[1];
    const target = { replyId: button._id, shareId };
    return { answer, button, target, shareId, click: () => t.click(target) };
  }

  it.each(["app", "update"] as const)("B1 omits Share without the relay %s setting", async missing => {
    const t = await personalRoom(60, false, missing);
    t.ask();
    await until(() => !!t.offered?.mock.calls.length, "post-answer checks");
    expect(t.botPosts(t.dm).map(m => m.msg)).toEqual([expect.stringContaining("Answer for")]);
    expect((await t.pool.query(`select 1 from ${t.schema}.personal_answer_shares`)).rowCount).toBe(0);
  });

  it("B1 answers in the room without personal tools when the connected-account read fails", async () => {
    const t = await personalRoom();
    await t.pool.query(`alter table ${t.schema}.connector_personal_tokens rename to unavailable`);
    t.ask();
    await until(() => t.answered() > 0 || t.logs.some(l => l["event"] === "token-agent-turn-failed"), "room decision");
    expect(t.botPosts(t.room)[0]?.msg).toContain("Answer for");
    const [model] = t.models;
    if (!model || !("tools" in model)) throw new Error("missing-scripted-model");
    expect(JSON.stringify(model.tools)).not.toContain(t.tool);
    expect(t.notices()).toEqual([]);
    expect(t.logs).toContainEqual({ event: "personal-redirect-skipped", agentId: t.agentId, reason: "connected" });
  });

  it("B2 records a changed answer without logging its text or offering Share", async () => {
    const t = await personalRoom();
    t.config.read = () => {
      const answer = t.botPosts(t.dm)[0];
      if (answer) answer.msg = "Changed after delivery";
      return Promise.resolve();
    };
    t.ask();
    await until(() => !!t.offered?.mock.calls.length, "post-answer checks");
    expect(t.botPosts(t.dm)).toHaveLength(1);
    expect(t.logs).toContainEqual({ event: "personal-share-skipped", agentId: t.agentId, reason: "answer-mismatch" });
  });

  it("B2 refuses a click when the host stops between admission and claim, leaving the button unspent", async () => {
    const t = await personalRoom();
    const o = await shareOffer(t);
    if (!t.shares) throw new Error("missing-shares");
    const claim = t.shares.claim;
    vi.spyOn(t.shares, "claim").mockImplementationOnce((...args) => {
      t.host.stop("signal");
      return claim(...args);
    });
    expect.soft(await o.click()).toEqual({ outcome: "refused", reason: "unavailable" });
    const row = await t.pool.query(`select used_at from ${t.schema}.personal_answer_shares where share_id=$1`, [o.shareId]);
    expect(row.rows).toEqual([{ used_at: null }]);
    expect(t.botPosts(t.room)).toHaveLength(0);
  });

  it.each(["running", "stopping"])("B2 accepts before a slow answer read and finishes the card while %s", async state => {
    const t = await personalRoom();
    const o = await shareOffer(t);
    let release = (): void => undefined;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let reading = false, accepted = false;
    t.config.read = () => { reading = true; return hold; };
    const click = o.click().then(response => { accepted = response.outcome === "accepted"; });
    try {
      await until(() => reading, "held answer read");
      expect(accepted).toBe(true);
      expect(t.presences.get(t.agentId)?.state.working).toBeGreaterThan(0);
      expect(t.botPosts(t.room)).toHaveLength(0);
      if (state === "stopping") t.host.stop("signal");
    } finally { release(); await click; }
    await t.settled();
    expect(t.botPosts(t.room)).toHaveLength(state === "stopping" ? 0 : 1);
    expect(o.button.msg).toBe(state === "stopping" ? "Sharing is unavailable." : "Shared in the room.");
    expect(o.button.blocks).toEqual([]);
  });

  it.each(["mute", "read-only", "room limit"])("B2 refuses a Share after a %s change while the asker is still a member", async reason => {
    const t = await personalRoom();
    const o = await shareOffer(t);
    const room = t.rc.rooms.get(t.room);
    if (!room) throw new Error("missing-room");
    if (reason === "room limit") t.config.rooms = ["another-room"];
    else if (reason === "mute") room.muted = [asker.username];
    else room.ro = true;
    await o.click();
    await t.settled();
    expect(t.botPosts(t.room)).toHaveLength(0);
    expect(o.button.msg).toBe("Sharing is unavailable.");
  });

  it("B2 shares only the unchanged answer once in the original thread or room and rechecks live access on every click", async () => {
    const t = await personalRoom();
    const table = `${t.schema}.personal_answer_shares`;
    const root = t.rc.post(other.id, t.room, "original", { live: false });
    for (const thread of [root._id, undefined]) {
      const o = await shareOffer(t, thread);
      for (const wrong of [{ userId: other.id }, { agentId: "different" }, { replyId: root._id }, { roomId: "group" }]) {
        expect((await t.click({ ...o.target, ...wrong })).outcome).toBe("refused");
      }
      const count = t.botPosts(t.room).length;
      const start = t.logs.length;
      await Promise.all([o.click(), o.click()]);
      await t.settled();
      expect(t.botPosts(t.room)).toHaveLength(count + 1);
      const posted = t.botPosts(t.room).at(-1);
      expect(posted?.tmid).toBe(thread);
      expect(posted?.blocks).toBeUndefined();
      expect(posted?.msg).toBe("Shared by @\u200basker-one from a private answer.\n" + o.answer.msg.replaceAll("@", "@\u200b"));
      expect(o.button.blocks).toEqual([]);
      const clicks = t.logs.slice(start).filter(l => l["event"] === "personal-share");
      expect(clicks).toHaveLength(2);
      for (const outcome of ["shared", "used"]) expect(clicks).toContainEqual({ event: "personal-share", agentId: t.agentId, outcome });
    }
    const members = t.rc.rooms.get(t.room)?.members, user = t.rc.users.get(asker.id);
    if (!members || !user) throw new Error("missing-room");
    for (const reason of ["edited", "author", "expired", "left", "inactive", "removed", "down", "dm", "excluded", "scope"]) {
      const o = await shareOffer(t);
      if (reason === "edited") o.answer.msg = "Replacement";
      if (reason === "author") o.answer.u._id = other.id;
      if (reason === "expired") await t.pool.query(`update ${table} set expires_at=now() where share_id=$1`, [o.shareId]);
      if (reason === "left") members.delete(asker.id);
      if (reason === "inactive") user.active = false;
      if (reason === "removed") members.delete(alpha.id);
      if (reason === "down") t.config.down = true;
      if (reason === "dm") await t.pool.query(`update ${table} set room_id='group' where share_id=$1`, [o.shareId]);
      const change = async (agent: Record<string, unknown>, version: number) => {
        expect(await t.host.reload(raw([{ ...t.entry, agent }], {}, version), "request")).toMatchObject({ outcome: "applied" });
      };
      if (reason === "excluded") await change({ askerScope: { mode: "all_except_selected", userIds: [asker.id] } }, 2);
      if (reason === "scope") await change({ roomScope: { mode: "channels_and_dm", roomIds: ["elsewhere"] } }, 4);
      await o.click();
      await t.settled();
      expect(o.button.blocks, reason).toEqual([]);
      expect(o.button.msg, reason).toMatch(reason === "expired" ? /expired/ : reason === "left" ? /no longer/ :
        reason === "edited" || reason === "author" ? /changed/ : /unavailable/);
      members.add(asker.id);
      members.add(alpha.id);
      user.active = true;
      t.config.down = false;
      if (reason === "excluded") await change({}, 3);
      await o.click();
      await t.settled();
      expect(t.botPosts(t.room), reason).toHaveLength(2);
      expect(t.botPosts("group")).toHaveLength(0);
    }
  });

  it("A4 offers only a listed sign-in after the DM answer and keeps card links and connected blocks out of prompts", async () => {
    const fixture = await connectorFixture();
    cleanups.push(fixture.close);
    const { registryFile } = fixture;
    const first = fixture.register("catalog");
    fixture.register("archive");
    expect(await fixture.command("class", "--name", "catalog", "--tool", "lookup", "--as", "free-read", "--by", "operator")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 0, githubMode: "token" };
    const keyring = parseKeyring(JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(32).toString("base64") } }));
    // Reading the card in a thread is possible only after the agent has left the personal zone.
    const script: Step[] = [{ text: "First answer." }], second: Step[] = [];
    const h = await host(registry([{ bot: alpha, agentId: "alpha-agent", extra: { profile: { tools: [connectorToolId("catalog", "lookup")] } } }]), {
      steps: [script, second], connectors,
      signIn: async (pool, schema) => {
        await initPersonalTokens(pool, schema);
        return personalSignIn({ pool, custody: { schema, keyring, workspace: "http://rc.invalid" }, registryFile, secrets: { dir: undefined }, log: () => undefined, appId: relayAppId,
          settings: { redirectUrl: "https://chat.example.test/api/apps/public/relay/oauth-callback", ttlSeconds: 600 }, updateCard: () => Promise.resolve() });
      },
    });
    h.rc.room("dm-alpha", "d", [alpha.id, asker.id]);
    h.rc.post(asker.id, "dm-alpha", "the first question");
    await until(() => h.answered("alpha-agent").length === 1, "the first answer");
    const isCard = (message: { rid: string; blocks?: unknown[] }) => message.rid === "dm-alpha" && JSON.stringify(message.blocks ?? []).includes("/authorize?");
    await until(() => h.rc.messages.some(isCard), "the sign-in card");
    const card = h.rc.messages.findIndex(isCard);
    const link = /"url":"([^"]+)"/.exec(JSON.stringify(h.rc.messages[card]?.blocks))?.[1] ?? "";
    const state = new URL(link).searchParams.get("state") ?? "";
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The card follows the answer, and its words name no address.
    expect(h.rc.messages.findIndex((message) => message.rid === "dm-alpha" && message.msg.includes("First answer."))).toBeLessThan(card);
    expect(h.rc.messages.filter(isCard)).toHaveLength(1);
    expect(h.rc.messages[card]?.msg).toContain("catalog");
    expect(h.rc.messages[card]?.msg).not.toContain(first.personal.issuer);
    await bindPersonalToken(h.pool, { schema: h.schema, keyring, workspace: "http://rc.invalid" }, {
      agentId: "alpha-agent", userId: asker.id, registrationId: first.registrationId, issuer: first.personal.issuer,
      policy: signInPolicyDigest(first.personal, first), scopes: ["read"], access: seal("synthetic-holder-access") });
    const message = h.rc.messages[card];
    if (!message) throw new Error("missing-card");
    message.blocks = [{ type: "section", text: { type: "plain_text", text: "Connected as hidden-account@example.test" } }];
    message.msg = "Connected to catalog.";
    expect(await h.host.reload(raw([{ bot: alpha, agentId: "alpha-agent", extra: { profile: { tools: ["rocketchat_thread_read"] } } }], {}, 2), "request")).toMatchObject({ outcome: "applied" });
    second.push({ toolCalls: [{ name: "rocketchat_thread_read", input: { thread: message._id } }] }, { text: "Second answer." });
    script.push(...second);
    h.rc.post(asker.id, "dm-alpha", "the second question");
    await until(() => h.answered("alpha-agent").length === 2, "the second answer");
    const prompts = JSON.stringify(h.models.map(m => m.prompts));
    // The tool's result came back to the model with the card's words, and nothing behind its button.
    expect(prompts).toContain("the second question");
    expect(prompts).toContain("Connected to catalog.");
    expect(h.rc.messages.filter(isCard)).toHaveLength(0);
    for (const leak of [state, first.personal.issuer, "code_challenge", "hidden-account"]) expect(prompts).not.toContain(leak);
  });

  /**
   * An agent on the shipped Default seat template (attachment read and images allowed by its ceiling), on this model,
   * asked in its thread about a synthetic screenshot posted in the room: every prompt its model got.
   */
  async function screenshotAsked(model: { provider: string; id: string }) {
    const seat = loadTeam(join(import.meta.dirname, "..", "..", "teams"), "default-seat");
    const png = await sharp({ create: { width: 64, height: 32, channels: 3, background: "#204060" } }).png().toBuffer();
    const script: Step[] = [];
    const h = await host(registry([{ bot: alpha, agentId: "alpha-agent", agent: { behaviour: { team: "default-seat", flushMs: 250, maxEditsPerTurn: 3 } },
      extra: { profile: { tools: ["rocketchat_thread_read", "rocketchat_attachment_read"], model } } }]), { team: seat, steps: [script] });
    const root = h.rc.post(asker.id, "chan-listed", "the screen I see", { live: false, file: { name: "screen.png", type: "image/png", bytes: png } });
    script.push({ toolCalls: [{ name: "rocketchat_attachment_read", input: { messageId: root._id, fileId: root.files?.[0]?._id } }, { name: "about_me", input: {} }] }, { text: "Synthetic answer." });
    h.rc.post(asker.id, "chan-listed", "@alpha-bot what does it show?", { tmid: root._id, mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 1, "the answer");
    const prompts = h.models[0]?.prompts ?? [];
    const images = prompts.flatMap((prompt) => (prompt as { content: unknown }[]).flatMap((message) => Array.isArray(message.content) ? message.content as { type: string; mediaType?: string }[] : []))
      .filter((part) => part.type === "file" && part.mediaType?.startsWith("image/") === true);
    const toolResults = JSON.stringify(prompts.map((prompt) => (prompt as { role: string }[]).filter((message) => message.role === "tool")));
    return { images, toolResults, calls: prompts.length, about: told(prompts[1]) };
  }

  it("lets an Agents page agent whose model takes images read a screenshot posted in its thread", async () => {
    // Claude Haiku takes images (models.dev data in @mastra/core): its model gets the screenshot as an image part.
    const asked = await screenshotAsked({ provider: "openrouter", id: "anthropic/claude-haiku-5-5" });
    expect(asked.images).toHaveLength(1);
    expect(asked.toolResults).not.toContain("cannot read images");
    expect(asked.about["images"]).toBe(true);
  });

  it("tells the asker plainly when an Agents page agent's model cannot read images, and sends that model no image", async () => {
    // gpt-oss-120b takes text only: the tool refuses the screenshot before any pixel is read, saying why.
    const asked = await screenshotAsked({ provider: "openrouter", id: "openai/gpt-oss-120b" });
    expect(asked.calls).toBe(2);
    expect(asked.images).toEqual([]);
    expect(asked.toolResults).toContain("This agent's model cannot read images");
    // Its about_me says it reads no images, so the agent never claims it can.
    expect(asked.about["images"]).toBe(false);
  });

  it("keeps each agent's memory and usage apart in one thread, routes the relay by agent id, and a revoked token stops only its agent", async () => {
    const h = await host(registry([{ bot: alpha, agentId: "alpha-agent" }, { bot: beta, agentId: "beta-agent" }]), {
      steps: [[{ text: "Alpha's own answer." }, { text: "Alpha again." }], [{ text: "Beta's own answer." }, { text: "Beta remembers." }, { text: "Beta after the revocation." }]],
    });
    // One message to both bots: each answers it, and the shared question log counts it once for each.
    const root = h.rc.post(asker.id, "chan-listed", "@alpha-bot @beta-bot one question for both", { mention: [alpha.id, beta.id] });
    await until(() => h.answered("alpha-agent").length === 1 && h.answered("beta-agent").length === 1, "both answers");
    const { rows } = await h.pool.query<{ reply_id: string }>(`select reply_id from ${h.schema}.agent_core_questions order by reply_id`);
    expect(rows.map((row) => row.reply_id)).toEqual([`alpha-agent:${root._id}`, `beta-agent:${root._id}`]);
    // A follow-up in the same thread to beta alone: beta's model sees its own earlier turn, never alpha's.
    h.rc.post(asker.id, "chan-listed", "@beta-bot and a follow-up", { tmid: root._id, mention: [beta.id] });
    await until(() => h.answered("beta-agent").length === 2, "beta's follow-up");
    const prompt = JSON.stringify(h.models[1]?.prompts.at(-1));
    expect(prompt).toContain("Beta's own answer.");
    expect(prompt).not.toContain("Alpha's own answer.");
    await h.flush();
    const usage = await h.pool.query(`select agent_id, calls::int from ${h.schema}.token_agent_usage order by agent_id`);
    expect(usage.rows).toEqual([{ agent_id: "alpha-agent", calls: 1 }, { agent_id: "beta-agent", calls: 2 }]);
    // Another REST bot (type "user", the bot role) mentioning alpha is refused: two bots never trigger each other.
    h.rc.post(beta.id, "chan-listed", "@alpha-bot from a bot", { mention: [alpha.id] });
    await until(() => h.logs.some((line) => line["reason"] === "asker-not-person" && line["agentId"] === "alpha-agent"), "the bot refusal");
    // The relay's door routes a signed event by its agent id, and refuses one this host does not run.
    const door = relayIngress({ verify: relayVerifier(seal(secret)), presences: h.presences, entries: h.host.entries, vote: h.host.vote, log: (line) => { h.logs.push(line); } });
    const signed = (event: Record<string, unknown>) => {
      const body = JSON.stringify({ nonce: randomUUID(), roomId: "chan-listed", userId: other.id, username: other.username, ...event });
      return door(new Request("http://host.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }));
    };
    const send = (agentId: string) => signed({ kind: "slash", agentId, text: "slash to beta" });
    expect(await (await send("beta-agent")).json()).toEqual({ outcome: "accepted" });
    await until(() => h.answered("beta-agent").length === 3, "beta's slash answer");
    // A thumbs click on beta's answer is recorded in the shared vote table under beta, by the person's key only;
    // the same answer named for alpha, or in another room, is refused.
    const replyId = String(h.answered("beta-agent").at(-1)?.["replyId"]);
    // The answer says what the click did, so the relay can tell the voter: first vote, the same again, then changed.
    expect(await (await signed({ kind: "vote", agentId: "beta-agent", replyId, vote: "down" })).json()).toEqual({ outcome: "accepted", recorded: "new" });
    expect(await (await signed({ kind: "vote", agentId: "beta-agent", replyId, vote: "down" })).json()).toEqual({ outcome: "accepted", recorded: "same" });
    expect(await (await signed({ kind: "vote", agentId: "beta-agent", replyId, vote: "up" })).json()).toEqual({ outcome: "accepted", recorded: "changed" });
    expect(await (await signed({ kind: "vote", agentId: "alpha-agent", replyId, vote: "up" })).json()).toEqual({ outcome: "refused", reason: "unknown-answer" });
    expect(await (await signed({ kind: "vote", agentId: "beta-agent", replyId, vote: "up", roomId: "chan-other" })).json()).toEqual({ outcome: "refused", reason: "unknown-answer" });
    const votes = await h.pool.query(`select agent_id, reply_id, room_id, vote, user_key from ${h.schema}.agent_core_votes`);
    expect(votes.rows).toEqual([{ agent_id: "beta-agent", reply_id: replyId, room_id: "chan-listed", vote: "up", user_key: `person-${other.id}` }]);
    const voted = (vote: string) => ({ event: "voted", agentId: "beta-agent", replyId, roomId: "chan-listed", threadId: expect.any(String) as unknown, vote });
    expect(h.logs.filter((line) => line["event"] === "voted")).toEqual([voted("down"), voted("down"), voted("up")]);
    const unknown = await send("gamma-agent");
    expect([unknown.status, await unknown.json()]).toEqual([400, { outcome: "refused", reason: "unknown-agent" }]);
    // Alpha's token is revoked: alpha alone stops with needs-token; beta keeps serving and the host keeps its lock.
    // /healthz names a bot only while its agent listens, so stopped alpha shows none.
    h.rc.deactivate(alpha.id);
    await h.presences.get("alpha-agent")?.finished;
    const healthy = { tools: "ok", withheld: 0, reasons: [] };
    expect(hostHealth(h.presences, h.roles, [], h.host.toolHealth, undefined, false)).toEqual({ status: 200, body: { listening: true, status: "ok", connectorActions: false, agents: [{ agentId: "alpha-agent", listening: false, tokenState: "needs-token", ...healthy }, { agentId: "beta-agent", botUserId: beta.id, listening: true, tokenState: "present", ...healthy }], roleSource: "relay", roleLookup: { state: "ok" } } });
    // A host with no agent files says so per agent once asked; left unasked, /healthz has no files field.
    expect(hostHealth(h.presences, h.roles, [], h.host.toolHealth, h.host.filesReach, false).body.agents.map((agent) => agent.files)).toEqual(["none", "none"]);
    h.rc.post(other.id, "chan-listed", "@beta-bot still there?", { mention: [beta.id] });
    await until(() => h.answered("beta-agent").length === 4, "beta after alpha stopped");
    let waiting = false;
    const contender = acquireOwnership({ database: { connectionString: url ?? "" }, team: "token-test", schema: h.schema, settings: { ...defaultOwnership, checkSeconds: 1 }, log: () => undefined, onWaiting: () => { waiting = true; } });
    await until(() => waiting, "a second host to wait for the lock");
    await h.owner.release();
    await (await contender).release();
  });

  it("starts no agent whose user lacks the bot role, never takes a sibling agent's user as a person, and checks every vote's asker", async () => {
    const h = await host(registry([{ bot: alpha, agentId: "alpha-agent" }, { bot: beta, agentId: "beta-agent", agent: { askerScope: { mode: "all_except_selected", userIds: [third.id] } } }]), { notBot: alpha.id });
    expect(h.logs).toContainEqual({ event: "token-agent-not-started", agentId: "alpha-agent", reason: "agent-not-bot" });
    expect(h.presences.get("alpha-agent")?.state).toMatchObject({ listening: false, stopped: true });
    // Whoever holds alpha's token asks beta as alpha's user: refused as no person, though that user lacks the bot role.
    expect(await h.slash("beta-agent", alpha, "a sibling's question")).toEqual({ outcome: "refused", reason: "asker-not-person" });
    expect(await h.slash("beta-agent", asker, "a person's question")).toEqual({ outcome: "accepted" });
    await until(() => h.answered("beta-agent").length === 1, "beta's answer");
    // A thumbs vote runs the same room and asker checks: an excluded person and the sibling's user are refused.
    const vote = (userId: string) => h.host.vote({ agentId: "beta-agent", roomId: "chan-listed", replyId: String(h.answered("beta-agent")[0]?.["replyId"]), vote: "up", userId });
    expect([await vote(third.id), await vote(alpha.id), await vote(other.id)]).toEqual([
      { outcome: "refused", reason: "asker-not-allowed" }, { outcome: "refused", reason: "asker-not-person" }, { outcome: "accepted", recorded: "new" },
    ]);
    const votes = await h.pool.query(`select user_key from ${h.schema}.agent_core_votes`);
    expect(votes.rows).toEqual([{ user_key: `person-${other.id}` }]);
  });

  it("resolves a slash command's typed name against the agents it runs now, and refuses an unknown, shared or turned-off one without a model call", async () => {
    // alpha answers to its id, its username and its page name; beta to its alias and username. Beta's page name is
    // alpha's username as a slug, so "alpha-bot" names two agents.
    const a = { bot: alpha, agentId: "alpha-agent", extra: { profile: { name: "QA Scout" } }, agent: { askerScope: { mode: "all_except_selected", userIds: [third.id] } } };
    const b = { bot: beta, agentId: "beta-agent", extra: { slashAlias: "buddy", profile: { name: "Alpha Bot" } } };
    const h = await host(registry([a, b]));
    h.rc.room("chan-other", "c", [alpha.id, beta.id, ...people.map((person) => person.id)]);
    const door = relayIngress({ verify: relayVerifier(seal(secret)), presences: h.presences, entries: h.host.entries, vote: h.host.vote, log: (line) => { h.logs.push(line); } });
    const ask = async (name: string, person: { id: string; username: string } = asker, roomId = "chan-listed") => {
      const body = JSON.stringify({ nonce: randomUUID(), kind: "slash", agentId: name, roomId, userId: person.id, username: person.username, text: "which agent is this?" });
      const response = await door(new Request("http://host.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }));
      return [response.status, await response.json()] as const;
    };
    const accepted = [200, { outcome: "accepted" }] as const;
    for (const [name, agentId, count] of [["alpha-agent", "alpha-agent", 1], ["qa-scout", "alpha-agent", 2], ["buddy", "beta-agent", 1], ["beta-bot", "beta-agent", 2]] as const) {
      expect([name, await ask(name)]).toEqual([name, accepted]);
      await until(() => h.answered(agentId).length === count, `the answer to ${name}`);
    }
    const calls = h.calls();
    // The room and asker fences run after the name is resolved, as for a mention.
    expect(await ask("qa-scout", third)).toEqual([200, { outcome: "refused", reason: "asker-not-allowed" }]);
    // A room refusal carries where to ask instead, under the page name now, and names the bot for the relay (notify.ts).
    expect(await ask("buddy", asker, "chan-other")).toEqual([200, { outcome: "refused", reason: expect.stringMatching(/^room-/) as unknown, hint: { agentName: "Alpha Bot", roomIds: ["chan-listed"], dmAllowed: true }, botUserId: beta.id }]);
    // Two matches refuse both, naming neither; no match is unknown. Neither logs what was typed.
    expect(await ask("alpha-bot")).toEqual([400, { outcome: "refused", reason: "ambiguous-agent" }]);
    expect(await ask("nobody")).toEqual([400, { outcome: "refused", reason: "unknown-agent" }]);
    const refusals = h.logs.filter((line) => line["event"] === "token-agent-ingress-refused");
    expect(refusals).toEqual([{ event: "token-agent-ingress-refused", reason: "ambiguous-agent" }, { event: "token-agent-ingress-refused", reason: "unknown-agent" }]);
    // Alpha turned off and beta removed: alpha's name gets the unavailable notice, beta's is no longer known.
    expect(await h.host.reload(raw([{ ...a, agent: { ...a.agent, status: "disabled" } }], {}, 2), "request")).toMatchObject({ outcome: "applied", stopped: 2 });
    expect(await ask("qa-scout")).toEqual([503, { outcome: "unavailable", reason: "disabled" }]);
    expect(await ask("buddy")).toEqual([400, { outcome: "refused", reason: "unknown-agent" }]);
    expect(h.calls()).toBe(calls);
  });

  it.each([
    { wait: "thread", limits: {}, refusal: "user_busy" },
    { wait: "agent slot", limits: { maxInFlightPerAgent: 1, maxQueuedPerAgent: 1 }, refusal: "busy" },
    { wait: "host slot", limits: { maxInFlight: 1, maxQueuedPerAgent: 0 }, refusal: "busy" },
  ])("requests private feedback during a live $wait wait and on $refusal, even when the relay rejects notices", async ({ wait, limits, refusal }) => {
    const agentId = "alpha-agent", roomId = "chan-listed", userId = asker.id;
    let release = (): void => undefined;
    // The fake workspace records the request but returns 401 for /notify. The packaged app test exercises delivery.
    const h = await host(registry([{ bot: alpha, agentId }], limits), {
      relayNotify: { url: "http://rc.invalid/notify", sign: (body) => signedHeaders(secret, body) },
      steps: [[{ text: "First answer." }, { text: "Second answer." }]],
      holdFirst: { entered: () => undefined, release: new Promise<void>((resolve) => { release = resolve; }) },
    });
    const notices = () => h.rc.calls.filter((call) => call.path === "/notify").map((call) => call.body);
    const root = h.rc.post(userId, roomId, "@alpha-bot first", { mention: true });
    const thread = wait === "thread" ? { tmid: root._id } : {};
    try {
      await until(() => h.calls() === 1, "first model call");
      expect(notices()).toEqual([]);
      h.rc.post(userId, roomId, "@alpha-bot second", { ...thread, mention: true });
      await until(() => h.presences.get(agentId)?.state.running === 2, "second turn admitted");
      const refusals = () => h.logs.filter((line) => line["event"] === "token-agent-refused" && line["via"] === "live" && line["reason"] === refusal);
      for (const count of [1, 2]) {
        const refused = h.rc.post(userId, roomId, "@alpha-bot over limit", { ...thread, mention: true });
        await until(() => refusals().length === count, "live refusal");
        expect(await h.store.claimed(agentId, refused._id)).toBe(false);
      }
      const target = { nonce: expect.any(String) as unknown, agentId, botUserId: alpha.id, roomId, userId, ...(wait === "thread" ? { threadId: root._id } : {}) };
      expect(notices()).toEqual([{ ...target, reason: "queued" }, { ...target, reason: refusal }]);
      expect(h.rc.sentBy(roomId)).toHaveLength(1);
      expect(h.calls()).toBe(1);
    } finally { release(); }
    await until(() => h.answered(agentId).length === 2, "both accepted answers");
    expect(h.rc.sentBy(roomId).map((message) => message.msg)).toEqual([expect.stringContaining("First answer."), expect.stringContaining("Second answer.")]);
    expect([h.calls(), notices().length]).toEqual([2, 2]);
  });

  it.each([
    { perHour: 1, perDay: 2, reason: "hourly_limit" },
    { perHour: 2, perDay: 1, reason: "daily_limit" },
    { perHour: 0, perDay: 2, reason: "questions-disabled" },
  ])("requests private feedback for a live $reason refusal without claiming or answering it", async ({ perHour, perDay, reason }) => {
    const agentId = "alpha-agent", roomId = "chan-listed", userId = asker.id;
    const h = await host(registry([{ bot: alpha, agentId, extra: { limits: { running: 2, perHour, perDay } } }]), {
      relayNotify: { url: "http://rc.invalid/notify", sign: (body) => signedHeaders(secret, body) },
    });
    if (perHour !== 0) {
      h.rc.post(userId, roomId, "@alpha-bot first", { mention: true });
      await until(() => h.answered(agentId).length === 1, "first answer");
    }
    const before = [h.calls(), h.rc.sentBy(roomId).length];
    const over = h.rc.post(userId, roomId, "@alpha-bot next", { mention: true });
    await until(() => h.logs.some((line) => line["event"] === "token-agent-refused" && line["reason"] === reason), "live refusal");
    expect(h.rc.calls.filter((call) => call.path === "/notify").map((call) => call.body)).toEqual([
      { nonce: expect.any(String) as unknown, agentId, botUserId: alpha.id, roomId, userId, reason },
    ]);
    expect(await h.store.claimed(agentId, over._id)).toBe(false);
    expect([h.calls(), h.rc.sentBy(roomId).length]).toEqual(before);
  });

  it("refuses at once over the per-person, hourly, per-agent and queue limits, and a queued turn's deadline counts its wait", async () => {
    const h = await host(registry([
      { bot: alpha, agentId: "alpha-agent", extra: { limits: { running: 1, perHour: 10, perDay: 10 } } },
      { bot: beta, agentId: "beta-agent", extra: { limits: { running: 3, perHour: 1, perDay: 5 } } },
    ], { maxInFlightPerAgent: 1, maxQueuedPerAgent: 1 }), { holdMs: 1500 });
    // alpha: one runs, one waits, the person's second is user_busy, and a third person's is busy.
    expect(await h.slash("alpha-agent", asker, "first")).toEqual({ outcome: "accepted" });
    expect(await h.slash("alpha-agent", asker, "second")).toEqual({ outcome: "refused", reason: "user_busy" });
    expect(await h.slash("alpha-agent", other, "waits")).toEqual({ outcome: "accepted" });
    expect(await h.slash("alpha-agent", third, "over")).toEqual({ outcome: "refused", reason: "busy" });
    // beta: a person's second question in the hour is refused; another person is still served.
    expect(await h.slash("beta-agent", asker, "one")).toEqual({ outcome: "accepted" });
    expect(await h.slash("beta-agent", asker, "two")).toEqual({ outcome: "refused", reason: "hourly_limit" });
    expect(await h.slash("beta-agent", other, "three")).toEqual({ outcome: "accepted" });
    // A refused event is never claimed: only the accepted ones are taken, so nothing more is posted for the rest.
    const claimed = await h.pool.query(`select agent_id, count(*)::int as n from ${h.schema}.token_agent_events group by agent_id order by agent_id`);
    expect(claimed.rows).toEqual([{ agent_id: "alpha-agent", n: 2 }, { agent_id: "beta-agent", n: 2 }]);

    // The first turn's model call holds until the test lets it go.
    let release = (): void => undefined;
    const q = await host(registry([{ bot: alpha, agentId: "alpha-agent" }]), { release: new Promise<void>((resolve) => { release = resolve; }), deadlineMs: 5_000 });
    const root = q.rc.post(asker.id, "chan-listed", "@alpha-bot slow one", { mention: [alpha.id] });
    // The memory sweep skips a thread an answer runs in: the host shares its turns by the agent's own Mastra thread id.
    const thread = `token-alpha-agent-rc-${root._id}`;
    await until(() => q.turns.has(thread), "the running turn in the sweep's map");
    await until(() => q.calls() === 1, "the first turn's model call");
    const first = q.turns.get(thread);
    q.rc.post(other.id, "chan-listed", "@alpha-bot queued behind it", { tmid: root._id, mention: [alpha.id] });
    // Accepted: the queued turn takes the thread's place in the map, its deadline counting from then.
    await until(() => q.turns.get(thread) !== first, "the queued turn accepted");
    // Its whole deadline passes on the clock while it waits, and only then does the first turn end.
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 5_000);
    cleanups.push(() => { clock.mockRestore(); return Promise.resolve(); });
    release();
    await until(() => q.logs.filter((line) => line["event"] === "failed").length === 2, "both turns to end");
    // The queued turn's deadline ran out while it waited: it fails as a queue timeout and never calls the model.
    expect(q.logs.filter((line) => line["event"] === "failed").map((line) => line["category"]).at(-1)).toBe("queue timeout");
    expect(q.calls()).toBe(1);
  });

  // Per-agent run limits (Decision 1191): a host-wide limit, or a record value that is not clamped to the host's, fails here.
  it("runs each agent on its own time limit within the host's: a shorter one times out where the ceiling answers, and one above it runs at it", async () => {
    // The host's deadline is 6 s; each first answer takes the provider 3 s.
    const h = await host(registry([
      { bot: alpha, agentId: "alpha-agent", extra: { runLimits: { deadlineSeconds: 2 } } },
      { bot: beta, agentId: "beta-agent", extra: { runLimits: { deadlineSeconds: 600 } } },
    ]), { deadlineMs: 6000, steps: [[{ text: "Synthetic slow answer.", delayMs: 3000 }], [{ text: "Synthetic slow answer.", delayMs: 3000 }, { text: "Never sent.", delayMs: 30_000 }]] });
    const last = (bot: typeof alpha) => h.rc.sentBy("chan-listed", bot.id).at(-1)?.msg ?? "";
    h.rc.post(asker.id, "chan-listed", "@alpha-bot a long question", { mention: [alpha.id] });
    h.rc.post(asker.id, "chan-listed", "@beta-bot a long question", { mention: [beta.id] });
    await until(() => h.answered("alpha-agent").length === 1 && h.answered("beta-agent").length === 1, "both answers", 8000);
    expect(last(alpha)).toContain("This question needs more time than the 2 seconds I'm allowed.");
    expect(last(beta)).toContain("Synthetic slow answer.");
    // Asked for 600 s, beta runs at the host's 6: a slower answer stops there, and its line names the ceiling.
    const asked = Date.now();
    h.rc.post(asker.id, "chan-listed", "@beta-bot a longer question", { mention: [beta.id] });
    await until(() => h.answered("beta-agent").length === 2, "the second answer", 10_000);
    expect(Date.now() - asked).toBeLessThan(9000);
    expect(last(beta)).toContain("more time than the 6 seconds I'm allowed");
  });

  it("posts what a stopped run found as one Unfinished answer from a call with no tools; off, or refused by the call cap, the plain line alone", async () => {
    const stopped = [{ toolCalls: [{ name: "about_me", input: {} }] }, { text: "Never sent.", delayMs: 30_000 }, { text: "Synthetic finding so far." }, { text: "A second wrap-up." }];
    const h = await host(registry([
      { bot: alpha, agentId: "alpha-agent", extra: { runLimits: { deadlineSeconds: 5, maxSteps: 50 } } },
      { bot: beta, agentId: "beta-agent", extra: { runLimits: { deadlineSeconds: 2, partialOnTimeout: false } } },
    ]), { deadlineMs: 6000, steps: [stopped, stopped] });
    const [alphaModel, betaModel] = h.models as unknown as { sent(): number; tools: unknown[] }[];
    h.rc.post(asker.id, "chan-listed", "@alpha-bot a deep question", { mention: [alpha.id] });
    h.rc.post(asker.id, "chan-listed", "@beta-bot a deep question", { mention: [beta.id] });
    await until(() => h.answered("alpha-agent").length === 1 && h.answered("beta-agent").length === 1, "both answers", 8000);
    const plain = (seconds: number) => `This question needs more time than the ${String(seconds)} seconds I'm allowed. An administrator can raise my time limit, or you can ask a narrower question.`;
    const [alphaAnswer, betaAnswer] = [alpha, beta].map((bot) => h.rc.sentBy("chan-listed", bot.id).at(-1)?.msg ?? "");
    expect(alphaAnswer).toContain("Unfinished: Synthetic finding so far.");
    expect(alphaAnswer).toContain(plain(5));
    // One wrap-up call, with no tools where the run's own calls had them; never a second.
    expect(alphaModel?.sent()).toBe(3);
    expect(alphaModel?.tools[0]).not.toEqual([]);
    expect(alphaModel?.tools[2] ?? []).toEqual([]);
    expect(h.logs.filter((line) => line["event"] === "failed" && line["agentId"] === "alpha-agent").map((line) => line["wrapUp"])).toEqual(["posted"]);
    // Asked for 50 steps on a host that allows 5, alpha runs with 5, and about_me says why in plain words.
    const limits = told(h.models[0]?.prompts[1])["runLimits"] as Record<string, unknown>;
    expect([limits["secondsPerQuestion"], limits["stepsPerQuestion"]]).toEqual([5, 5]);
    expect(limits["note"]).toContain("50 steps per question, more than this server allows");
    // Turned off: the plain line alone, and no wrap-up call.
    expect(betaAnswer).toContain(plain(2));
    expect(betaAnswer).not.toContain("Unfinished");
    expect(betaModel?.sent()).toBe(2);

    // The step limit stops a run on its own one step; the call cap refuses the wrap-up, so nothing more is sent.
    let passes = 0;
    const g = await host(registry([{ bot: alpha, agentId: "alpha-agent", extra: { runLimits: { maxSteps: 1 } } }]), {
      steps: [stopped], gate: () => Promise.resolve(++passes === 1 ? { end: () => Promise.resolve() } : undefined),
    });
    g.rc.post(asker.id, "chan-listed", "@alpha-bot a wide question", { mention: [alpha.id] });
    await until(() => g.answered("alpha-agent").length === 1, "the answer", 8000);
    const capped = g.rc.sentBy("chan-listed", alpha.id).at(-1)?.msg ?? "";
    expect(capped).toContain("This question needs more steps than the 1 I'm allowed.");
    expect(capped).not.toContain("Unfinished");
    expect([passes, (g.models[0] as unknown as { sent(): number }).sent()]).toEqual([2, 1]);
    expect(g.logs.filter((line) => line["event"] === "failed").map((line) => [line["category"], line["wrapUp"]])).toEqual([["step limit", "failed"]]);
  });

  it("holds the day's spend before any model call: over budget, one notice and no call, and the cap survives a restart", async () => {
    const reg = registry([{ bot: alpha, agentId: "alpha-agent", extra: { dailyBudgetNanoUsd: 30_000_000 } }], { dailyBudgetNanoUsd: 35_000_000 });
    const h = await host(reg);
    h.rc.post(asker.id, "chan-listed", "@alpha-bot within budget", { mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 1, "the first answer");
    expect(h.calls()).toBe(1);
    // 20,000,000 spent, and the next answer's 20,000,000 hold would pass the agent's 30,000,000.
    const over = h.rc.post(asker.id, "chan-listed", "@alpha-bot over budget", { mention: [alpha.id] });
    await until(() => h.rc.sentBy("chan-listed", alpha.id).some((message) => message.tmid === over._id), "the spend notice");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.rc.sentBy("chan-listed", alpha.id).filter((message) => message.tmid === over._id).map((message) => message.msg)).toEqual([expect.stringContaining("usage limit for today")]);
    expect(h.calls()).toBe(1);
    await h.flush();
    const spent = await h.pool.query(`select agent_id, spent_nano::bigint::text as spent from ${h.schema}.token_agent_spend order by agent_id collate "C"`);
    expect(spent.rows).toEqual([{ agent_id: "_host", spent: "20000000" }, { agent_id: "alpha-agent", spent: "20000000" }]);
    // The host's own budget holds across agents: 15,000,000 is left of its 35,000,000.
    expect(await h.spend.reserve("another-agent", undefined, 20_000_000)).toBeUndefined();
    // A new process over the same schema still refuses, by the durable rows, before any call.
    const again = await postgresSpend(h.pool, h.schema, reg.host.dailyBudgetNanoUsd);
    expect(await again.reserve("alpha-agent", 30_000_000, 20_000_000)).toBeUndefined();
    expect(await h.slash("alpha-agent", other, "a slash over budget")).toEqual({ outcome: "refused", reason: "spend-limit" });
    expect(h.calls()).toBe(1);
  });

  // Regression: a paused key told people they had hit the day's usage limit, or answered the relay with 200.
  it("holds no answer while the OpenRouter key does not qualify, says it is unavailable, and answers again after a good read", async () => {
    // The key's reads, in order: a failed one, then a daily limit under the host's day budget.
    const reads: KeyReadResult[] = [{ kind: "failed", outcome: "transport" }, { kind: "ok", read: { limit: "0.5", limitReset: "daily", limitRemaining: "0.5", usage: "0" } }];
    const key = keyCeiling({ hostCeilingNano: 1_000_000_000n, read: () => Promise.resolve(reads.shift() ?? { kind: "failed", outcome: "transport" }), log: () => undefined });
    await key.refresh();
    const h = await host(registry([{ bot: alpha, agentId: "alpha-agent" }], { dailyBudgetNanoUsd: 1_000_000_000 }), { key });
    // A slash while the key is paused gets 503 and unavailable from the relay's door, never the day's spend limit.
    const door = relayIngress({ verify: relayVerifier(seal(secret)), presences: h.presences, entries: h.host.entries, vote: h.host.vote, log: () => undefined });
    const body = JSON.stringify({ nonce: randomUUID(), kind: "slash", agentId: "alpha-agent", roomId: "chan-listed", userId: other.id, username: other.username, text: "while the key is paused" });
    const paused = await door(new Request("http://host.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }));
    expect([paused.status, await paused.json()]).toEqual([503, { outcome: "unavailable", reason: "spend-unavailable" }]);
    // A mention gets the one unavailable notice in its thread, not the usage-limit one.
    const asked = h.rc.post(asker.id, "chan-listed", "@alpha-bot while the key is paused", { mention: [alpha.id] });
    await until(() => h.logs.some((line) => line["event"] === "token-agent-refused" && line["via"] === "live"), "the live refusal");
    expect(h.rc.sentBy("chan-listed", alpha.id).filter((message) => message.tmid === asked._id).map((message) => message.msg)).toEqual([expect.stringContaining("unavailable right now")]);
    expect(h.logs).toContainEqual({ event: "token-agent-refused", agentId: "alpha-agent", via: "live", reason: "spend-unavailable", roomId: "chan-listed" });
    expect(h.logs).toContainEqual({ event: "token-agent-key-refused", agentId: "alpha-agent", reason: "read-failed" });
    expect(h.calls()).toBe(0);
    await key.refresh();
    expect(await h.slash("alpha-agent", asker, "after a good read")).toEqual({ outcome: "accepted" });
    await until(() => h.answered("alpha-agent").length === 1, "the answer");
    expect(h.calls()).toBe(1);
  });

  // Decision 612: a routes document whose good revision cannot be published again stops every agent's new questions.
  it("refuses new questions while the routes document is stopped, lets the operator's resolve lift it, and calls no model meanwhile", async () => {
    const stops = documentStops();
    const h = await host(registry([{ bot: alpha, agentId: "alpha-agent" }]), { settingsHeld: stops.refusing });
    const admin = `admin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await h.pool.query(`create schema ${admin}`);
    cleanups.push(() => h.pool.query(`drop schema if exists ${admin} cascade`));
    const store = postgresAdminStore(h.pool, admin);
    await store.init();
    let applier: "apply" | "refuse" = "apply";
    const coordinator = adminCoordinator({
      store, db: h.pool, log: () => undefined, onStop: stops.onStop, onResume: stops.onResume,
      documents: [{ name: ROUTES_DOCUMENT, kind: "routes", namespace: "route", key: "document", prepare: (payload) => ({ ok: true, payload }),
        publish: () => Promise.resolve(applier === "apply" ? { outcome: "applied" } : { outcome: "refused", code: "synthetic-refusal" }) }],
    });
    await coordinator.start();
    await coordinator.change({ document: ROUTES_DOCUMENT, next: () => ({ version: 1, routes: [] }), caller: fileCaller, action: "routes-reconcile-start" });
    // Neither the new routes nor the good ones can be published: the document stops.
    applier = "refuse";
    expect(await coordinator.change({ document: ROUTES_DOCUMENT, next: () => ({ version: 2, routes: [{ id: "synthetic/added-route" }] }), caller: fileCaller, action: "routes-reload-signal" })).toMatchObject({ ok: false, code: "admin-publish-failed" });
    expect(coordinator.health().held).toEqual([{ document: ROUTES_DOCUMENT, revision: 2, reason: "good-republish-failed", stopped: true }]);
    expect(await h.slash("alpha-agent", asker, "while the routes are stopped")).toEqual({ outcome: "unavailable", reason: "settings-held" });
    const asked = h.rc.post(other.id, "chan-listed", "@alpha-bot while the routes are stopped", { mention: [alpha.id] });
    await until(() => h.logs.some((line) => line["event"] === "token-agent-refused" && line["via"] === "live"), "the live refusal");
    expect(h.rc.sentBy("chan-listed", alpha.id).filter((message) => message.tmid === asked._id).map((message) => message.msg)).toEqual([expect.stringContaining("paused while an administrator fixes a settings change")]);
    expect(h.logs).toContainEqual({ event: "token-agent-refused", agentId: "alpha-agent", via: "live", reason: "settings-held", roomId: "chan-listed" });
    expect(h.calls()).toBe(0);
    // The operator resolves it: the good routes publish again and the agent answers.
    applier = "apply";
    expect(await coordinator.resolve(ROUTES_DOCUMENT, "keep-good", 2, { class: 1, by: { kind: "operator-token", id: "root" }, surface: "cli" })).toMatchObject({ ok: true, applied: true });
    expect(await h.slash("alpha-agent", asker, "after the operator resolved it")).toEqual({ outcome: "accepted" });
    await until(() => h.answered("alpha-agent").length === 1, "the answer");
  });

  it("keeps a failed usage write's whole hold as spent, so the day's cap fails closed", async () => {
    const h = await host(registry([{ bot: alpha, agentId: "alpha-agent", extra: { dailyBudgetNanoUsd: 1_000_000_000, turnReserveNanoUsd: 50_000_000 } }]), { failUsage: true });
    h.rc.post(asker.id, "chan-listed", "@alpha-bot one question", { mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 1, "the answer");
    const row = async () => (await h.pool.query<{ spent: string; reserved: string }>(`select spent_nano::text as spent, reserved_nano::text as reserved from ${h.schema}.token_agent_spend where agent_id = 'alpha-agent'`)).rows[0];
    for (let wait = 0; wait < 100 && (await row())?.reserved !== "0"; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
    // The call's own 20,000,000 was charged, and the 50,000,000 hold stays spent rather than given back.
    expect(await row()).toEqual({ spent: "70000000", reserved: "0" });
  });

  it("reloads the registry whole or not at all: scope and budget apply live, and a disabled or removed agent stops alone", async () => {
    const a = { bot: alpha, agentId: "alpha-agent" }, b = { bot: beta, agentId: "beta-agent" };
    const h = await host(registry([a, b]), { steps: [[{ text: "Alpha one." }, { text: "Alpha two." }], [{ text: "Beta one." }, { text: "Beta two." }], [{ text: "Alpha back." }]] });
    const reload = (value: unknown) => h.host.reload(value, "request");
    // A new scope and budget apply from the next check: the excluded asker is refused, the tiny budget has no room.
    expect(await reload(raw([{ ...a, agent: { askerScope: { mode: "all_except_selected", userIds: [asker.id] } } }, { ...b, extra: { dailyBudgetNanoUsd: 1 } }], {}, 2))).toEqual({ outcome: "applied", version: 2, started: 0, stopped: 0, updated: 2 });
    expect(await h.slash("alpha-agent", asker, "excluded now")).toEqual({ outcome: "refused", reason: "asker-not-allowed" });
    expect(await h.slash("beta-agent", other, "no budget now")).toEqual({ outcome: "refused", reason: "spend-limit" });
    // Refused whole, nothing changed: an older version, a changed bot user, the host's own settings, a bad file.
    expect(await reload(raw([a, b], {}, 1))).toEqual({ outcome: "refused", version: 1, reason: "version-regressed" });
    expect(await reload(raw([{ ...a, agent: { username: "renamed-bot" } }, b], {}, 3))).toMatchObject({ reason: "identity-changed" });
    expect(await reload(raw([a, b], { maxInFlight: 9 }, 3))).toMatchObject({ reason: "host-settings-changed" });
    expect(await reload({ agents: "not a list" })).toEqual({ outcome: "refused", reason: "invalid" });
    expect(await h.slash("alpha-agent", asker, "still excluded")).toEqual({ outcome: "refused", reason: "asker-not-allowed" });
    // Disabling alpha stops and drains alpha alone; beta, back on no budget, keeps answering.
    expect(await reload(raw([{ ...a, agent: { status: "disabled" } }, b], {}, 3))).toMatchObject({ outcome: "applied", stopped: 1, updated: 1 });
    expect(h.presences.get("alpha-agent")?.state.stopped).toBe(true);
    expect(await h.slash("alpha-agent", asker, "disabled")).toEqual({ outcome: "unavailable", reason: "disabled" });
    expect(await h.slash("beta-agent", other, "beta still here")).toEqual({ outcome: "accepted" });
    await until(() => h.answered("beta-agent").length === 1, "beta's answer");
    // Removed, the relay's door no longer knows it; listed and active again, it starts afresh and answers.
    expect(await reload(raw([b], {}, 4))).toMatchObject({ outcome: "applied", stopped: 0 });
    expect(h.presences.has("alpha-agent")).toBe(false);
    expect(await reload(raw([a, b], {}, 5))).toMatchObject({ outcome: "applied", started: 1 });
    expect(await h.slash("alpha-agent", asker, "back again")).toEqual({ outcome: "accepted" });
    await until(() => h.answered("alpha-agent").length === 1, "alpha's answer after the reload");
    expect(h.logs.filter((line) => line["event"] === "token-agent-reload").map((line) => [line["outcome"], line["reason"] ?? line["version"]])).toEqual([
      ["applied", 2], ["refused", "version-regressed"], ["refused", "identity-changed"], ["refused", "host-settings-changed"], ["refused", "invalid"], ["applied", 3], ["applied", 4], ["applied", 5],
    ]);
    // POST /reload: signed with the relay secret, once per nonce; it asks for the file again and names nothing itself.
    let asked = 0;
    const door = reloadIngress({ verify: relayVerifier(seal(secret)), reload: () => { asked += 1; return reload(raw([a, b], {}, 5)); }, log: () => undefined });
    const post = (body: string, key = secret) => door(new Request("http://host.invalid/reload", { method: "POST", headers: signedHeaders(key, body), body }));
    const body = JSON.stringify({ kind: "reload", nonce: randomUUID() });
    expect((await post(body, "a-forged-secret-value-0123456789")).status).toBe(401);
    expect((await post(JSON.stringify({ kind: "reload", nonce: randomUUID(), registry: {} }))).status).toBe(400);
    const applied = await post(body);
    expect([applied.status, await applied.json()]).toEqual([200, { outcome: "applied", version: 5, started: 0, stopped: 0, updated: 2 }]);
    expect((await post(body)).status).toBe(409);
    expect(asked).toBe(1);
  });

  it("keeps an agent stopped alone while its model route cannot serve it, and starts it once the route is back, never refusing the registry", async () => {
    const a = { bot: alpha, agentId: "alpha-agent" }, b = { bot: beta, agentId: "beta-agent" };
    // The route each agent's model names, as model-routes.ts judges it now: beta's route starts without its key.
    const down = new Set(["beta-agent"]);
    const h = await host(registry([a, b]), { routeRefusal: (entry) => down.has(entry.agent.agentId) ? "model-route-key-unavailable" : undefined });
    expect([h.presences.get("alpha-agent")?.state.listening, h.presences.get("beta-agent")?.state.listening]).toEqual([true, false]);
    expect(await h.slash("beta-agent", other, "anyone there?")).toEqual({ outcome: "unavailable", reason: "disabled" });
    // Its key file is fixed: the same registry applied again starts beta alone, and alpha is only updated.
    down.clear();
    expect(await h.host.reapply(() => false)).toEqual({ outcome: "applied", version: 1, started: 1, stopped: 0, updated: 1 });
    await until(() => h.presences.get("beta-agent")?.state.listening === true, "beta listening");
    // Alpha's route is turned off: alpha stops and drains alone while beta answers.
    down.add("alpha-agent");
    expect(await h.host.reapply(() => false)).toMatchObject({ outcome: "applied", stopped: 1, updated: 1 });
    expect(h.presences.get("alpha-agent")?.state.stopped).toBe(true);
    expect(await h.slash("beta-agent", other, "beta answers")).toEqual({ outcome: "accepted" });
    await until(() => h.answered("beta-agent").length === 1, "beta's answer");
    expect(h.logs.filter((line) => line["event"] === "token-agent-reload").map((line) => line["via"])).toEqual(["routes", "routes"]);
  });

  it("starts no agent once it began to stop: a route change or a reload after the stop is refused, and nothing starts", async () => {
    const a = { bot: alpha, agentId: "alpha-agent" }, b = { bot: beta, agentId: "beta-agent" };
    const down = new Set(["beta-agent"]);
    const h = await host(registry([a, b]), { routeRefusal: (entry) => down.has(entry.agent.agentId) ? "model-route-key-unavailable" : undefined });
    h.host.stop("signal");
    // Beta's route comes back after the stop began: the host stays stopped, and so does beta.
    down.clear();
    expect(await h.host.reapply(() => true)).toEqual({ outcome: "refused", version: 1, reason: "stopping" });
    expect(await h.host.reload(raw([a, b], {}, 2), "request")).toEqual({ outcome: "refused", version: 2, reason: "stopping" });
    expect([...h.presences.values()].map((presence) => presence.state.listening)).toEqual([false, false]);
    expect(h.presences.get("beta-agent")?.state.stopped).toBe(true);
  });

  // Regression: a priced route with its own address streamed no usage, so each call cost 0 and its cap never filled. A
  // call with an unknown cost is charged its turn's hold (20,000,000 nano-USD here) on every row, each call alone, and
  // a reload that sets a new hold (`reserve`) while the call is at the provider leaves that estimate as it was. The day
  // cap leaves `room` after the turn: less than the next turn's hold, which after a reload is the new one, so a reload
  // that never reached the agent's next turns would let the old, smaller hold through.
  const unreported: { name: string; calls: { tool: boolean; usage?: Record<string, number> }[]; reserve?: number; room?: number }[] = [
    { name: "two calls with no usage chunk in one turn", calls: [{ tool: true }, { tool: false }] },
    { name: "a call that reports no input tokens", calls: [{ tool: false, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }] },
    { name: "a reload raises the hold while the call waits at the provider", calls: [{ tool: false }], reserve: 25_000_000, room: 22_000_000 },
  ];
  for (const { name, calls, reserve, room = 10_000_000 } of unreported) it(`charges each priced call of unknown cost a turn's hold, so the route's cap refuses the next answer: ${name}`, async () => {
    // OpenAI-compatible streams, in order: a step that calls the thread read tool, or one that answers. With a reload,
    // the first answers only once the reload has applied.
    let reloaded = (): void => undefined;
    const applied = new Promise<void>((resolve) => { reloaded = resolve; });
    let asked = 0;
    const server = createServer((request, response) => {
      request.resume();
      const nth = asked++;
      const call = calls[nth] ?? { tool: false };
      const delta = call.tool
        ? { role: "assistant", tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "rocketchat_thread_read", arguments: "{}" } }] }
        : { role: "assistant", content: "A synthetic answer." };
      const chunks = [{ delta, finish_reason: null }, { delta: {}, finish_reason: call.tool ? "tool_calls" : "stop" }].map((choice) => ({
        id: "route-1", object: "chat.completion.chunk", created: 0, model: "held-model", choices: [{ index: 0, ...choice }],
        ...(choice.finish_reason === null || call.usage === undefined ? {} : { usage: call.usage }),
      }));
      const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
      void (nth === 0 && reserve !== undefined ? applied : Promise.resolve()).then(() => { response.writeHead(200, { "content-type": "text/event-stream" }).end(body); });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no stand-in port");
    const dir = mkdtempSync(join(tmpdir(), "host-unreported-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const keyFile = join(dir, "model_key");
    writeFileSync(keyFile, "synthetic-host-route-value-0001", { mode: 0o600 });
    chmodSync(keyFile, 0o600);
    const spent = calls.length * 20_000_000;
    const route = { id: "openai/held-model", provider: "openai", modelId: "held-model", url: `http://127.0.0.1:${String(address.port)}/v1`, apiKeyFile: keyFile, dataPolicy: { class: "provider-attested" }, class: "priced", prices: { input: "1", cachedInput: "1", output: "1" }, dailyCapUsd: String((spent + room) / 1e9) };
    const catalogue = parseModelRoutes({ version: 1, routes: [route] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const agent = { bot: alpha, agentId: "alpha-agent", extra: { profile: { model: { provider: "openai", id: "held-model" } } } };
    const h = await host(registry([agent]), {
      routes: (book) => modelRouteSet({ hostCredentials: [],
        team: "token-test", usage: { prices: {}, warningPercent: "80", retentionDays: 400 }, catalogue, keys: new Map([[route.id, readRouteKey(keyFile)]]),
        hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch, book: () => book, log: () => undefined, changed: () => undefined,
      }),
    });
    h.rc.post(asker.id, "chan-listed", "@alpha-bot first question", { mention: [alpha.id] });
    if (reserve !== undefined) {
      await until(() => asked === 1, "the call at the provider");
      expect(await h.host.reload(raw([{ ...agent, extra: { ...agent.extra, turnReserveNanoUsd: reserve } }], {}, 2), "request")).toMatchObject({ outcome: "applied", updated: 1 });
      reloaded();
    }
    await until(() => h.answered("alpha-agent").length === 1, "the first answer");
    const rows = async () => (await h.pool.query<{ agent_id: string; spent: string; reserved: string }>(`select agent_id, spent_nano::text as spent, reserved_nano::text as reserved from ${h.schema}.token_agent_spend order by agent_id collate "C"`)).rows;
    for (let wait = 0; wait < 100 && (await rows()).some((row) => row.reserved !== "0"); wait++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toBe(calls.length);
    expect(await rows()).toEqual(["_host", "_route:openai/held-model", "alpha-agent"].map((agent_id) => ({ agent_id, spent: String(spent), reserved: "0" })));
    const usage = await h.pool.query<{ calls: string; unreported: string }>(`select calls::text as calls, unreported_calls::text as unreported from ${h.schema}.token_agent_usage where agent_id = 'alpha-agent'`);
    expect(usage.rows).toEqual([{ calls: String(calls.length), unreported: String(calls.length) }]);
    // The next answer's hold would pass the route's cap: one notice, and no request reaches the provider.
    const over = h.rc.post(other.id, "chan-listed", "@alpha-bot second question", { mention: [alpha.id] });
    await until(() => h.rc.sentBy("chan-listed", alpha.id).some((message) => message.tmid === over._id), "the spend notice");
    expect(h.rc.sentBy("chan-listed", alpha.id).filter((message) => message.tmid === over._id).map((message) => message.msg)).toEqual([expect.stringContaining("usage limit for today")]);
    expect(asked).toBe(calls.length);
  });

  // Review B-SOL-09: a turn's hold was taken under the route its agent ran on at admission, while the turn ran on the
  // agent built after a reload. A queued turn now holds under the model it runs on, or is refused before any call.
  it("never sends a queued turn to a route a reload made priced without a paid hold: refused before any call, answered once the cap has room", async () => {
    // Two loopback providers: the free one holds its first answer until released; the paid one only counts.
    const answer = (response: ServerResponse) => {
      const chunks = [{ delta: { role: "assistant", content: "A synthetic answer." }, finish_reason: null }, { delta: {}, finish_reason: "stop" }].map((choice) => ({
        id: "route-1", object: "chat.completion.chunk", created: 0, model: "held-model", choices: [{ index: 0, ...choice }],
        ...(choice.finish_reason === null ? {} : { usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 } }),
      }));
      response.writeHead(200, { "content-type": "text/event-stream" }).end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
    };
    const stand = async (respond: (response: ServerResponse) => void) => {
      let asked = 0;
      const server = createServer((request, response) => { asked += 1; request.resume(); respond(response); });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no stand-in port");
      return { url: `http://127.0.0.1:${String(address.port)}/v1`, asked: () => asked };
    };
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    const free = await stand((response) => { const wait = first ? held : Promise.resolve(); first = false; void wait.then(() => { answer(response); }); });
    const paid = await stand(answer);
    const dir = mkdtempSync(join(tmpdir(), "host-routes-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const keyFile = join(dir, "model_key");
    writeFileSync(keyFile, "synthetic-host-route-value-0001", { mode: 0o600 });
    chmodSync(keyFile, 0o600);
    // One route id throughout: unmetered on the free provider, then priced on the paid one, its day cap first too small
    // for a turn's 20,000,000 nano-USD hold, then with room.
    const base = { id: "openai/held-model", provider: "openai", modelId: "held-model", apiKeyFile: keyFile, dataPolicy: { class: "provider-attested" } };
    const prices = { input: "1", cachedInput: "1", output: "1" };
    const document = (version: number, route: Record<string, unknown>): RouteCatalogue => parseModelRoutes({ version, routes: [{ ...base, ...route }] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const catalogue = document(1, { url: free.url, class: "unmetered", dailyCallCap: 100 });
    const h = await host(registry([{ bot: alpha, agentId: "alpha-agent", extra: { profile: { model: { provider: "openai", id: "held-model" } } } }]), {
      routes: (book) => modelRouteSet({ hostCredentials: [],
        team: "token-test", usage: { prices: {}, warningPercent: "80", retentionDays: 400 }, catalogue, keys: new Map([[base.id, readRouteKey(keyFile)]]),
        hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch, book: () => book, log: () => undefined, changed: () => undefined,
      }),
    });
    const { routes } = h;
    if (routes === undefined) throw new Error("no route set");
    // The first question runs on the free provider and holds there; the second, in the same thread, is admitted under
    // the free route's hold and waits behind it.
    const root = h.rc.post(asker.id, "chan-listed", "@alpha-bot first question", { mention: [alpha.id] });
    const thread = `token-alpha-agent-rc-${root._id}`;
    await until(() => free.asked() === 1, "the first turn's provider request");
    const running = h.turns.get(thread);
    h.rc.post(other.id, "chan-listed", "@alpha-bot queued behind it", { tmid: root._id, mention: [alpha.id] });
    await until(() => h.turns.get(thread) !== running, "the queued turn accepted");
    // The same route id reloaded as priced on the paid provider, with no room for a turn, and applied to the agent.
    expect(await routes.reload(document(2, { url: paid.url, class: "priced", prices, dailyCapUsd: "0.01" }))).toEqual({ outcome: "applied", version: 2, affected: new Set([base.id]) });
    expect(await h.host.reapply(() => true)).toMatchObject({ outcome: "applied", updated: 1 });
    release();
    // The queued turn ends either way: refused, or sent to the paid provider.
    const refusedNow = () => h.logs.some((line) => line["event"] === "token-agent-refused" && line["reason"] === "spend-limit");
    await until(() => h.answered("alpha-agent").length >= 1 && (refusedNow() || paid.asked() > 0), "the queued turn's end");
    // The queued turn holds under the paid route it would run on, finds no room and sends nothing; its one notice is in
    // the thread.
    expect([free.asked(), paid.asked()]).toEqual([1, 0]);
    expect(h.logs).toContainEqual({ event: "token-agent-refused", agentId: "alpha-agent", via: "live", reason: "spend-limit", roomId: "chan-listed" });
    expect(h.rc.sentBy("chan-listed", alpha.id).filter((message) => message.tmid === root._id).map((message) => message.msg)).toContainEqual(expect.stringContaining("usage limit for today"));
    const routeRow = async () => (await h.pool.query<{ spent: string; reserved: string }>(`select spent_nano::text as spent, reserved_nano::text as reserved from ${h.schema}.token_agent_spend where agent_id = $1`, [`_route:${base.id}`])).rows;
    expect(await routeRow()).toEqual([]);
    // With room on the paid route, a new question holds there first and is answered by the paid provider.
    expect(await routes.reload(document(3, { url: paid.url, class: "priced", prices, dailyCapUsd: "5" }))).toMatchObject({ outcome: "applied", version: 3 });
    await h.host.reapply(() => true);
    h.rc.post(asker.id, "chan-listed", "@alpha-bot with room now", { mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 2, "the paid answer");
    await h.flush();
    expect(paid.asked()).toBeGreaterThan(0);
    for (let wait = 0; wait < 100 && (await routeRow())[0]?.reserved !== "0"; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
    // Each paid request's one million input tokens cost one US dollar there, and the hold was given back.
    expect(await routeRow()).toEqual([{ spent: String(paid.asked() * 1_000_000_000), reserved: "0" }]);
  });

  // Review BS-OPUS-01: a queued turn kept its hold, and so its generation, when a reload deleted or replaced its route,
  // so it could still be sent to the route the operator removed. The published routes now decide at the slot.
  for (const when of ["before the agent is rebuilt", "after the agent is rebuilt"] as const) {
    it(`sends no queued turn to a route a reload deleted ${when}: each is refused as unavailable and gives its hold back`, async () => {
      const r = await heldRoutes();
      const h = await r.host();
      const { routes } = h;
      if (routes === undefined) throw new Error("no route set");
      // One turn on the route, held at its provider, fills the agent's one slot; two more wait for it.
      h.rc.post(asker.id, "chan-listed", "@alpha-bot first question", { mention: [alpha.id] });
      await until(() => r.held.asked() === 1, "the first turn's provider request");
      h.rc.post(other.id, "chan-listed", "@alpha-bot queued one", { mention: [alpha.id] });
      h.rc.post(third.id, "chan-listed", "@alpha-bot queued two", { mention: [alpha.id] });
      await until(() => h.turns.size === 3, "both queued turns accepted");
      // The route is deleted from the document; the spare route stays.
      const outcome = await routes.reload(r.document(2, [r.spare]));
      expect(outcome).toEqual({ outcome: "applied", version: 2, affected: new Set([r.route.id]) });
      if (outcome.outcome !== "applied") throw new Error("not applied");
      const reaches = routeChangeReaches(routes.routeIdOf, outcome.affected);
      const [entry] = h.host.entries();
      if (entry === undefined) throw new Error("no entry");
      // main.ts rebuilds an agent whose route resolves no more, as well as one on a changed route.
      expect([reaches(entry), routeChangeReaches(routes.routeIdOf, new Set())(entry)]).toEqual([true, true]);
      if (when === "after the agent is rebuilt") h.host.rebuild(reaches);
      r.release();
      const refusals = () => h.logs.filter((line) => line["event"] === "token-agent-refused" && line["reason"] === "spend-unavailable");
      await until(() => refusals().length === 2 && h.answered("alpha-agent").length === 1, "both queued turns refused and the first answered");
      // Only the turn already sent reached a provider; the queued ones reached neither the deleted route nor the spare.
      expect([r.held.asked(), r.other.asked()]).toEqual([1, 0]);
      expect(refusals()).toEqual([1, 2].map(() => ({ event: "token-agent-refused", agentId: "alpha-agent", via: "live", reason: "spend-unavailable", roomId: "chan-listed" })));
      const notice = `${statusEmoji.refusal} ${team.persona.lines.spendUnavailable}`;
      expect(h.rc.sentBy("chan-listed", alpha.id).filter((message) => message.msg === notice)).toHaveLength(2);
      // Every hold is given back: nothing stays reserved on the agent's or the route's day.
      await h.flush();
      for (let wait = 0; wait < 100 && !(await r.reserved(h)).every((row) => row.reserved === "0"); wait++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await r.reserved(h)).filter((row) => row.reserved !== "0")).toEqual([]);
    });
  }

  it("moves a queued turn to the route a reload replaced before the agent is rebuilt, holding under the new route's cap", async () => {
    const r = await heldRoutes();
    const h = await r.host();
    const { routes } = h;
    if (routes === undefined) throw new Error("no route set");
    h.rc.post(asker.id, "chan-listed", "@alpha-bot first question", { mention: [alpha.id] });
    await until(() => r.held.asked() === 1, "the first turn's provider request");
    h.rc.post(other.id, "chan-listed", "@alpha-bot queued behind it", { mention: [alpha.id] });
    await until(() => h.turns.size === 2, "the queued turn accepted");
    // The same route id now sends to the other provider, and nothing has applied the reload to the agent yet.
    expect(await routes.reload(r.document(2, [{ ...r.route, url: r.other.url }, r.spare]))).toEqual({ outcome: "applied", version: 2, affected: new Set([r.route.id]) });
    r.release();
    await until(() => h.answered("alpha-agent").length === 2, "both answers");
    // The queued turn renewed its hold under the new route's cap and ran on a model built for it: one more build.
    expect([r.held.asked(), r.other.asked(), r.builds()]).toEqual([1, 1, 2]);
    expect(h.logs.filter((line) => line["event"] === "token-agent-refused")).toEqual([]);
  });

  it("keeps a queued turn's hold and model when a reload leaves its route as it was, with a rotated key read in place", async () => {
    const r = await heldRoutes();
    const h = await r.host();
    const { routes } = h;
    if (routes === undefined) throw new Error("no route set");
    h.rc.post(asker.id, "chan-listed", "@alpha-bot first question", { mention: [alpha.id] });
    await until(() => r.held.asked() === 1, "the first turn's provider request");
    h.rc.post(other.id, "chan-listed", "@alpha-bot queued behind it", { mention: [alpha.id] });
    await until(() => h.turns.size === 2, "the queued turn accepted");
    // The key file is replaced and the same document reloaded: the route is unchanged, so nothing is rebuilt.
    r.rotate("synthetic-host-route-value-0002");
    expect(await routes.reload(r.document(2, [r.route, r.spare]))).toEqual({ outcome: "applied", version: 2, affected: new Set() });
    r.release();
    await until(() => h.answered("alpha-agent").length === 2, "both answers");
    expect([r.held.asked(), r.other.asked(), r.builds()]).toEqual([2, 0, 1]);
    expect(r.held.keys).toEqual(["Bearer synthetic-host-route-value-0001", "Bearer synthetic-host-route-value-0002"]);
  });

  // Review BS-OPUS-R-01: an answer already running kept sending its later steps to a route a reload had deleted,
  // disabled or replaced. Each provider request now checks first that its route is still the one published.
  for (const change of ["deleted", "disabled", "replaced"] as const) {
    it(`sends no later step of a running answer to a route a reload ${change}: the answer fails as refused and gives its hold back`, async () => {
      const r = await heldRoutes(streamToolCall);
      const h = await r.host();
      const { routes } = h;
      if (routes === undefined) throw new Error("no route set");
      // The answer's first step is held at its provider; it calls a tool, so a second step would follow it.
      h.rc.post(asker.id, "chan-listed", "@alpha-bot first question", { mention: [alpha.id] });
      await until(() => r.held.asked() === 1, "the first step's provider request");
      const next = { deleted: [r.spare], disabled: [{ ...r.route, enabled: false }, r.spare], replaced: [{ ...r.route, url: r.other.url }, r.spare] }[change];
      expect(await routes.reload(r.document(2, next))).toEqual({ outcome: "applied", version: 2, affected: new Set([r.route.id]) });
      r.release();
      await until(() => h.answered("alpha-agent").length === 1, "the answer's end");
      // The first step reached the route before the reload; no later request reached it or any other provider.
      expect([r.held.asked(), r.other.asked()]).toEqual([1, 0]);
      expect(h.logs.filter((line) => line["event"] === "failed")).toEqual([expect.objectContaining({ agentId: "alpha-agent", category: "spend limit" })]);
      expect(h.rc.sentBy("chan-listed", alpha.id).map((message) => message.msg)).toContainEqual(expect.stringContaining(team.persona.lines.spendLimit));
      await h.flush();
      for (let wait = 0; wait < 100 && !(await r.reserved(h)).every((row) => row.reserved === "0"); wait++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await r.reserved(h)).filter((row) => row.reserved !== "0")).toEqual([]);
    });
  }

  // Review B-SOL-16: on an unmetered route the gate checked the route before its call waited on Postgres, so a reload
  // during that wait still let the request go to the route it had let go. A real row lock holds the wait open here.
  for (const change of ["deleted", "disabled", "replaced"] as const) {
    it(`sends no request whose unmetered call was still being taken when a reload ${change} its route, and gives the call back`, async () => {
      const r = await heldRoutes(streamToolCall, "unmetered");
      const h = await r.host();
      const { routes } = h;
      if (routes === undefined) throw new Error("no route set");
      const row = `_route_calls:${r.route.id}`;
      h.rc.post(asker.id, "chan-listed", "@alpha-bot first question", { mention: [alpha.id] });
      await until(() => r.held.asked() === 1, "the first step's provider request");
      // Another connection locks the route's call row, so the second step's call waits for it in Postgres.
      const lock = await h.pool.connect();
      let locked = true;
      const unlock = async (): Promise<void> => { if (!locked) return; locked = false; await lock.query("commit").catch(() => undefined); lock.release(); };
      cleanups.push(unlock);
      await lock.query("begin");
      await lock.query(`select spent_nano from ${h.schema}.token_agent_spend where agent_id = $1 for update`, [row]);
      r.release();
      // The second step's call is the locking select waiting in Postgres, behind this lock or the first step's spent
      // update queued on it.
      const waiting = async (): Promise<boolean> => (await h.pool.query<{ waiting: number }>(`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0 and query ilike '%for update%' and query like $1`, [`%"${h.schema}".token_agent_spend%`])).rows[0]?.waiting === 1;
      for (let wait = 0; wait < 100 && !(await waiting()); wait++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await waiting()).toBe(true);
      const next = { deleted: [r.spare], disabled: [{ ...r.route, enabled: false }, r.spare], replaced: [{ ...r.route, url: r.other.url }, r.spare] }[change];
      expect(await routes.reload(r.document(2, next))).toEqual({ outcome: "applied", version: 2, affected: new Set([r.route.id]) });
      await unlock();
      await until(() => h.answered("alpha-agent").length === 1, "the answer's end");
      // The call taken after the reload went to no provider: the route saw the first step only.
      expect([r.held.asked(), r.other.asked()]).toEqual([1, 0]);
      expect(h.logs.filter((line) => line["event"] === "failed")).toEqual([expect.objectContaining({ agentId: "alpha-agent", category: "spend limit" })]);
      expect(h.rc.sentBy("chan-listed", alpha.id).map((message) => message.msg)).toContainEqual(expect.stringContaining(team.persona.lines.spendLimit));
      await h.flush();
      // The first step's call is spent; the refused one was given back, and no agent or host hold is left.
      const calls = async () => (await h.pool.query<{ spent: string; reserved: string }>(`select spent_nano::text as spent, reserved_nano::text as reserved from ${h.schema}.token_agent_spend where agent_id = $1`, [row])).rows;
      for (let wait = 0; wait < 100 && !(await r.reserved(h)).every((one) => one.reserved === "0"); wait++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await calls()).toEqual([{ spent: "1", reserved: "0" }]);
      expect((await r.reserved(h)).filter((one) => one.reserved !== "0")).toEqual([]);
    });
  }

  it("lets a running answer finish its later steps on a route a reload left as it was", async () => {
    const r = await heldRoutes(streamToolCall);
    const h = await r.host();
    const { routes } = h;
    if (routes === undefined) throw new Error("no route set");
    h.rc.post(asker.id, "chan-listed", "@alpha-bot first question", { mention: [alpha.id] });
    await until(() => r.held.asked() === 1, "the first step's provider request");
    expect(await routes.reload(r.document(2, [r.route, r.spare]))).toEqual({ outcome: "applied", version: 2, affected: new Set() });
    r.release();
    await until(() => h.answered("alpha-agent").length === 1, "the answer's end");
    // Both steps went to the unchanged route, and the answer was posted.
    expect([r.held.asked(), r.other.asked(), r.builds()]).toEqual([2, 0, 1]);
    expect(h.logs.filter((line) => line["event"] === "failed")).toEqual([]);
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "answered", agentId: "alpha-agent" }));
  });

  it("keeps a zoned connector available during answers when the offline profile withholds a public tool", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    const { command } = fixture;
    expect(await command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads a synthetic catalog record.")).toMatchObject({ ok: true });
    expect(await command("zone", "--zone", "catalog-only", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const lookup = connectorToolId("catalog", "lookup");
    const reg = registry([{ bot: alpha, agentId: "alpha-agent", extra: { profile: { tools: [lookup, "docs_search"] } } }]);
    const h = await host(reg, { connectors, team: { ...team, offlineHeld: ["docs_search"] }, steps: [[{ text: "Ready." }]] });
    h.rc.post(asker.id, "chan-listed", "@alpha-bot what can you look up?", { mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 1, "the offline answer");
    const offered = JSON.stringify(h.models[0]?.tools[0] ?? []);
    expect(offered).toContain(lookup);
    expect(offered).not.toContain("docs_search");
  });

  it("remembers an earlier turn after the agent's connector is moved to another memory zone, and refuses a zone without memory", async () => {
    // One approved read-only connector on a loopback MCP server; only its listing is read, the model calls no tool.
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    const { command } = fixture;
    expect(await command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const zoned = { bot: alpha, agentId: "alpha-agent", extra: { profile: { tools: [connectorToolId("catalog", "lookup")] } } };
    const reg = registry([zoned]);
    const h = await host(reg, { connectors, steps: [[{ text: "Noted: the synthetic word is kiwi." }, { text: "You told me kiwi." }]] });
    const root = h.rc.post(asker.id, "chan-listed", "@alpha-bot remember the synthetic word kiwi", { mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 1, "the first answer");
    // The operator moves the connector to another zone that keeps memory: the agent still runs, and its next answer in
    // the same thread reads the earlier turn from the one thread it always had.
    expect(await command("unzone", "--zone", "zone-one")).toMatchObject({ ok: true });
    expect(await command("zone", "--zone", "zone-two", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    expect(await h.host.reload(raw([zoned], {}, 2), "request")).toMatchObject({ outcome: "applied", version: 2 });
    h.rc.post(asker.id, "chan-listed", "@alpha-bot which word did I give you?", { tmid: root._id, mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 2, "the follow-up");
    const prompt = JSON.stringify(h.models[0]?.prompts.at(-1));
    expect(prompt).toContain("remember the synthetic word kiwi");
    expect(prompt).toContain("Noted: the synthetic word is kiwi.");
    // A zone that keeps no memory is still refused while the host keeps memory: a reload naming it changes nothing.
    expect(await command("zone", "--zone", "zone-two", "--connectors", "catalog")).toMatchObject({ ok: true });
    expect(await h.host.reload(raw([zoned], {}, 3), "request")).toEqual({ outcome: "refused", version: 3, reason: "spec-refused" });
  });

  it("gives every agent about_me with its own facts, served while the connector file cannot be read and current after a reload", async () => {
    // Alpha holds an approved connector, so the operator's connector file decides its data tools.
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    const { command } = fixture;
    expect(await command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--public", "--memory")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const about: Step[] = [{ toolCalls: [{ name: "about_me", input: {} }] }, { text: "That is me." }];
    const a = (name: string, perHour: number) => ({ bot: alpha, agentId: "alpha-agent", agent: { roomScope: { mode: "channels_only", roomIds: ["chan-listed"] } }, extra: { profile: { name, tools: [connectorToolId("catalog", "lookup"), "docs_search"], model: { provider: "openrouter", id: "synthetic/alpha-model" } }, limits: { running: 1, perHour, perDay: 9 } } });
    const b = { bot: beta, agentId: "beta-agent", extra: { slashAlias: "beta-desk" } };
    const h = await host(registry([a("Alpha [Helper]", 7), b], { maxInFlight: 3 }), { connectors, steps: [about, about, about] });
    // The operator's connector file cannot be read: alpha's new answer gets no data tool, and still gets about_me.
    const registryText = readFileSync(fixture.registryFile, "utf8");
    writeFileSync(fixture.registryFile, "{");
    h.rc.post(asker.id, "chan-listed", "@alpha-bot who are you?", { mention: [alpha.id] });
    h.rc.post(other.id, "chan-listed", "@beta-bot who are you?", { mention: [beta.id] });
    await until(() => h.answered("alpha-agent").length === 1 && h.answered("beta-agent").length === 1, "both answers");
    const release = versions();
    const [alphaFacts, betaFacts] = [told(h.models[0]?.prompts[1]), told(h.models[1]?.prompts[1])];
    expect(alphaFacts).toMatchObject({
      agentId: "alpha-agent", name: "Alpha Helper", model: "openrouter/synthetic/alpha-model", tools: [], limitsThisRun: { unavailable: ["docs_search"] },
      questionLimits: { slots: 3, running: 1, perHour: 7, perDay: 9 }, serviceVersion: release.version, appVersion: release.appVersion, contractVersion,
    });
    // No alias set: alpha's page name, as the slug that names it alone, is what to type; beta's alias wins over its id.
    expect(alphaFacts["howToAsk"]).toContain("/token-test alpha-helper <question>");
    expect(alphaFacts["howToAsk"]).toContain("I don't answer direct messages");
    expect(betaFacts).toMatchObject({ agentId: "beta-agent", name: "beta-bot", model: `${config.model.provider}/${config.model.id}`, questionLimits: { slots: 3, ...config.limits.user } });
    expect(betaFacts["howToAsk"]).toContain("/token-test beta-desk <question>");
    expect(betaFacts["howToAsk"]).toContain("direct message");
    const releases = alphaFacts["recentReleases"] as { version: string }[];
    expect(releases[0]?.version).toBe(release.version);
    expect(JSON.stringify(releases)).not.toMatch(/[a-z][a-z0-9+.-]*:\/\/|\]\(|<[a-z][a-z0-9+.-]*:/i);
    // Nothing of the rooms, the people, the tokens, the keys, or the other agent.
    const shared = ["chan-listed", asker.id, other.id, "owner-1", alpha.id, beta.id, alpha.token, beta.token, "synthetic-router-value", "synthetic-shared-value", "/run/secrets"];
    for (const [facts, stranger] of [[alphaFacts, ["beta-agent", "beta-desk", "beta-bot"]], [betaFacts, ["alpha-agent", "alpha-bot", "Alpha"]]] as const) {
      for (const kept of [...shared, ...stranger]) expect(JSON.stringify(facts)).not.toContain(kept);
    }
    // Each agent's voice says its own name, never the host team's agent or display name, and about_me names no team.
    const system = (prompt: unknown): string => JSON.stringify((prompt as { role: string }[]).filter((message) => message.role === "system"));
    expect(system(h.models[0]?.prompts[0])).toContain("You appear in Rocket.Chat as Alpha Helper.");
    expect(system(h.models[1]?.prompts[0])).toContain("You appear in Rocket.Chat as beta-bot.");
    for (const facts of [alphaFacts, betaFacts]) expect(facts).not.toHaveProperty("team");
    for (const prompt of [h.models[0]?.prompts[0], h.models[1]?.prompts[0]]) {
      for (const template of ["Token test agent", "A synthetic team", "Buddy"]) expect(system(prompt)).not.toContain(template);
    }
    for (const facts of [alphaFacts, betaFacts]) for (const template of ["Token test agent", "A synthetic team"]) expect(JSON.stringify(facts)).not.toContain(template);
    // With the file mended, a reload renames alpha and lowers its hourly limit: its next answer says so.
    writeFileSync(fixture.registryFile, registryText);
    expect(await h.host.reload(raw([a("Alpha Two", 3), b], { maxInFlight: 3 }, 2), "request")).toMatchObject({ outcome: "applied", updated: 2 });
    h.rc.post(asker.id, "chan-listed", "@alpha-bot and now?", { mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 2, "alpha after the reload");
    expect(told(h.models[2]?.prompts[1])).toMatchObject({ agentId: "alpha-agent", name: "Alpha Two", questionLimits: { perHour: 3 } });
    expect(told(h.models[2]?.prompts[1])["howToAsk"]).toContain("/token-test alpha-two <question>");
  });

  it("keeps both agents answering across a restart with a missing skill dependency, without offering or reading that skill", async () => {
    const { team: skilled, dir } = await skillsSource(team, { "private-guide": ["needs: commands"], "plain-guide": ["needs: docs"] }, {}, false,
      { "private-guide": "Hidden ibis instructions.", "plain-guide": "Visible finch instructions." });
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const ids = ["private-guide", "plain-guide"];
    const skills = await loadSkills(dir, ids);
    const a = { bot: alpha, agentId: "alpha-agent", extra: { profile: { tools: ["docs_search", "docs_read"], skills: { commit: skilled.skills?.commit, ids } } } };
    const b = { bot: beta, agentId: "beta-agent" };
    const steps: Step[] = [
      { toolCalls: [{ name: "skill", input: { name: "private-guide" } }] },
      { toolCalls: [{ name: "skill_read", input: { skillName: "private-guide", path: "SKILL.md" } }] },
      { toolCalls: [{ name: "skill", input: { name: "plain-guide" } }] }, { text: "The answer is four." },
    ];
    let restart: Pick<Awaited<ReturnType<typeof host>>, "schema" | "rc"> | undefined;
    for (let start = 0; start < 2; start++) {
      const h = await host(registry([a, b]), { team: skilled, skills, steps: [[...steps]], ...(restart && { restart }) });
      expect(h.presences.get(a.agentId)?.state.admittedQuestionSeen).toBe(start === 1);
      h.rc.post(asker.id, "chan-listed", "@alpha-bot @beta-bot what is two plus two?", { mention: [alpha.id, beta.id] });
      await until(() => h.answered(a.agentId).length === 1 && h.answered(b.agentId).length === 1, "both answers");
      for (const bot of [alpha, beta]) expect(h.rc.sentBy("chan-listed", bot.id)).toHaveLength(start + 1);
      expect(h.rc.sentBy("chan-listed", alpha.id).at(-1)?.msg).toContain("The answer is four.");
      expect(h.rc.sentBy("chan-listed", beta.id).at(-1)?.msg).toContain("Synthetic answer.");
      expect(h.rc.sentBy("chan-listed", alpha.id).at(-1)?.msg).not.toMatch(/unavailable|private-guide|missing/i);
      const prompts = JSON.stringify(h.models[0]?.prompts);
      expect(prompts).not.toContain("Hidden ibis");
      expect(JSON.stringify(h.models[0]?.prompts[2])).not.toContain("Follow the synthetic steps");
      expect(prompts).toContain("Visible finch");
      expect(prompts).toContain("Follow the synthetic steps");
      const health = hostHealth(h.presences, h.roles, [], h.host.toolHealth, h.host.filesReach, false);
      expect(health.body.agents.find((one) => one.agentId === a.agentId)).toMatchObject({ skillsUnavailable: 1 });
      expect(JSON.stringify(health)).not.toContain("private-guide");
      h.host.stop("signal");
      await h.host.finished();
      await h.owner.release();
      restart = h;
    }
  });

  it("bounds unavailable skills in the first prompt and excludes stale ids, raw needs and descriptions", async () => {
    const source = { "chart-guide": ["needs: commands"], "lookup-guide": ["needs: connector:private-kind"], "other-guide": ["needs: teleport"], "extra-guide": ["needs: files"] };
    const { team: skilled, dir } = await skillsSource(team, source, {}, false, { "chart-guide": "Hidden ibis instructions." });
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const skills = { commit: "0".repeat(40), ids: [...Object.keys(source), "gone-guide"] };
    const a = { bot: alpha, agentId: "alpha-agent", extra: { profile: { tools: ["docs_search"], skills } } };
    const h = await host(registry([a]), { team: skilled });
    h.rc.post(asker.id, "chan-listed", "@alpha-bot what is two plus two?", { mention: [alpha.id] });
    await until(() => h.answered(a.agentId).length === 1, "unrelated answer");
    const prompt = JSON.stringify(h.models[0]?.prompts[0]);
    expect.soft(prompt).toContain("Unavailable right now: chart-guide (needs Commands), lookup-guide (needs a connector), other-guide (needs an unsupported capability), and 1 more. If a request needs one of these, say briefly that you cannot do that part right now, then help with the rest.");
    expect.soft(prompt).toContain("Some configured capabilities are unavailable on this service.");
    expect.soft(prompt).not.toMatch(/gone-guide|private-kind|teleport|Hidden ibis|extra-guide|an operator adds/);
    expect(h.rc.sentBy("chan-listed", alpha.id).at(-1)?.msg).toContain("Synthetic answer.");
  });

  it("reloads a selected skill without its runner and still refuses an explicit Files selection without storage", async () => {
    const { team: skilled, dir } = await skillsSource(team, { "run-guide": ["needs: commands"] });
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const a = { bot: alpha, agentId: "alpha-agent" };
    const h = await host(registry([a]), { team: skilled });
    const skills = { commit: skilled.skills?.commit, ids: ["run-guide"] };
    const next = (tools: string[], version: number) => h.host.reload(raw([{ ...a, extra: { profile: { tools, skills } } }], {}, version), "request");
    expect(await next(["docs_search"], 2)).toMatchObject({ outcome: "applied" });
    expect(await next([workspaceFilesTool], 3)).toMatchObject({ outcome: "refused", reason: "spec-refused" });
    expect(h.host.registry().agents[0]?.profile?.skills).toEqual(skills);
  });

  it("tracks runner reach per answer and room, including command-only recovery, browser preview and sessions", async () => {
    const source = { "run-guide": ["needs: commands"], "form-guide": ["needs: browser"], "image-guide": ["needs: browser-preview"], "live-guide": ["needs: browser, internet"] };
    const { team: skilled, dir } = await skillsSource(team, source);
    const root = mkdtempSync(join(tmpdir(), "skill-rooms-"));
    cleanups.push(() => { for (const folder of [root, dir]) rmSync(folder, { recursive: true, force: true }); return Promise.resolve(); });
    const ids = Object.keys(source);
    const skills = await loadSkills(dir, ids);
    let reachable = false, preview = false, sessions = false;
    const save = vi.fn(async () => undefined);
    const files: NonNullable<HostParts["files"]> = {
      settings: { root, expiryHours: 24, maxBytes: 1_048_576, maxInodes: 64, retentionDays: 7, maxReadBytes: 65_536, previewBytes: 1_024, cardMaxBytes: 3_072 },
      actions: { browserPolicy: { narrowed: async () => false, save }, internetPolicy: async () => undefined, withdrawDisallowedStanding: async () => [], withdrawAgentStanding: async () => [], cancelPendingFiles: async () => [], cancelPendingCommands: async () => [] } as unknown as NonNullable<HostParts["files"]>["actions"],
      commands: { settings: { timeoutSeconds: 30 } } as NonNullable<HostParts["files"]>["commands"],
      browser: { client: { browser: vi.fn() }, pages: new Map(), reachable: () => reachable, ready: () => preview, sessions: () => sessions } as unknown as NonNullable<HostParts["files"]>["browser"],
    };
    const a = { bot: alpha, agentId: "alpha-agent", agent: { approvalPolicy: { mode: "asker", approverUserIds: [], browser: "ask", computer: "ask", computerRoomIds: ["chan-listed"] } },
      extra: { profile: { tools: [workspaceFilesTool], skills: { commit: skilled.skills?.commit, ids } } } };
    const about: Step[] = [{ toolCalls: [{ name: "about_me", input: {} }] }, { text: "That is me." }];
    const h = await host(registry([a]), { files, team: skilled, skills, steps: [Array.from({ length: 9 }, () => about).flat()], relayUpdate: { url: "http://relay.invalid/update", sign: () => ({}) } });
    h.rc.room("dm-alpha", "d", [alpha.id, asker.id]);
    let turns = 0;
    const ask = async (dm = false) => {
      if (dm) h.rc.post(asker.id, "dm-alpha", "what can you do?");
      else h.rc.post(asker.id, "chan-listed", "@alpha-bot what can you do?", { mention: [alpha.id] });
      turns++;
      await until(() => h.answered(a.agentId).length === turns, "fresh capability status");
      return told(h.models[0]?.prompts[2 * turns - 1]);
    };
    const down = await ask();
    expect.soft(down["skills"]).toEqual([]);
    expect.soft(down["skillStates"]).toContainEqual(expect.objectContaining({ skill: "run-guide", state: "greyed",
      reason: "Needs Commands: the command runner is not answering right now. An operator can check it." }));
    for (const skill of ["form-guide", "image-guide"]) {
      expect.soft(down["skillStates"]).toContainEqual(expect.objectContaining({ skill, state: "greyed",
        reason: "Needs the browser: the browser runner is not answering right now. An operator can check it." }));
    }
    const offerNow = () => agentOffer({ bindings: { ...registry([a]), pageBrowser: "allow", pageComputer: "ask" }, team: skilled, githubMode: "token", filesEnabled: true, commandsEnabled: true, browserRunner: files.browser });
    const skillsView = async () => {
      const res = skillsResponse({ settings: { team: skilled, filesEnabled: true, commandsEnabled: true, browserRunner: files.browser, browserEnabled: true, commandsAllowed: true }, entries: h.host.entries(), host: h.host, healthy: true });
      const body = JSON.parse(await res.text()) as { agents: { id: string; skills: { skill: string; state: string }[] }[] };
      return Object.fromEntries((body.agents.find((one) => one.id === a.agentId)?.skills ?? []).map((one) => [one.skill, one.state]));
    };
    const downOffer = offerNow();
    expect.soft(downOffer.tools).toEqual(expect.arrayContaining([workspaceCommandsTool, workspaceBrowserTool]));
    for (const id of ["run-guide", "form-guide", "image-guide"]) {
      expect.soft(downOffer.skillEntries?.find((one) => one.id === id)?.state, `down offer ${id}`).toBe("greyed");
    }
    reachable = true;
    expect.soft(await ask()).toMatchObject({ skills: ["run-guide"], skillStates: [{ state: "ready" }, { state: "greyed", reason: expect.stringContaining("operator") as unknown }, {}, {}] });
    const cmdOffer = offerNow();
    expect.soft(cmdOffer.skillEntries?.find((one) => one.id === "run-guide")?.state).toBe("ready");
    expect.soft(cmdOffer.skillEntries?.find((one) => one.id === "image-guide")?.state).toBe("greyed");
    expect.soft(cmdOffer.skillEntries?.find((one) => one.id === "form-guide")?.state).toBe("greyed");
    reachable = false;
    expect.soft((await ask())["skills"]).toEqual([]);
    reachable = true;
    expect.soft((await ask())["skills"]).toEqual(["run-guide"]);
    preview = true;
    expect.soft((await ask())["skills"]).toEqual(["run-guide", "image-guide"]);
    const previewOffer = offerNow();
    expect.soft(previewOffer.skillEntries?.find((one) => one.id === "image-guide")?.state).toBe("ready");
    expect.soft(previewOffer.skillEntries?.find((one) => one.id === "form-guide")?.state).toBe("greyed");
    const system = () => JSON.stringify((h.models[0]?.prompts[2 * turns - 2] as { role: string }[]).filter((message) => message.role === "system"));
    expect.soft(system()).toMatch(/## Your tools in this conversation.*browser preview only.*Unavailable right now: form-guide \(needs an interactive browser\), live-guide \(needs an interactive browser\)/);
    sessions = true;
    expect.soft((await ask())["skills"]).toEqual(["run-guide", "form-guide", "image-guide"]);
    expect.soft(await skillsView()).toMatchObject({ "run-guide": "ready", "image-guide": "ready", "form-guide": "ready" });
    const readyOffer = offerNow();
    for (const id of ["run-guide", "form-guide", "image-guide"]) {
      expect.soft(readyOffer.skillEntries?.find((one) => one.id === id)?.state, `ready offer ${id}`).toBe("ready");
    }
    expect.soft(system()).toMatch(/offline browser.*Unavailable right now: live-guide \(needs an online browser\)\./);
    const restricted = await ask(true);
    expect.soft(restricted["skills"]).toEqual([]);
    expect.soft(restricted["skillStates"]).toContainEqual(expect.objectContaining({ skill: "run-guide",
      reason: "Needs Commands: an administrator allows Commands in this room." }));
    expect.soft(restricted["skillStates"]).toContainEqual(expect.objectContaining({ skill: "form-guide",
      reason: "Needs an interactive browser: an administrator enables Browser for this room." }));
    expect.soft((await ask())["skills"]).toEqual(["run-guide", "form-guide", "image-guide"]);
    expect.soft(h.logs.filter((line) => line["skill"] === "form-guide" && String(line["event"]).startsWith("skill-")).map((line) => line["event"]))
      .toEqual(["skill-unavailable", "skill-available"]);
    save.mockRejectedValueOnce(new Error("synthetic policy store unavailable"));
    expect(await h.host.reload(raw([a], {}, 2), "request")).toMatchObject({ outcome: "applied" });
    expect.soft((await ask())["skills"]).toEqual(["run-guide", "image-guide"]);
    expect.soft(await skillsView()).toMatchObject({ "run-guide": "ready", "image-guide": "ready", "form-guide": "greyed" });
    expect.soft(system()).toMatch(/browser preview only.*Unavailable right now: form-guide \(needs an interactive browser\)/);
  });

  it("tells about_me each skill's state, and answers without a skill it cannot use: one carried forward from an older skills commit, and one whose need the operator took away after the save", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    const { command } = fixture;
    expect(await command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--public", "--memory")).toMatchObject({ ok: true });
    expect(await command("satisfies", "--name", "catalog", "--kinds", "tickets")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    // tickets-skill needs a tickets connector, which catalog is; ready-skill needs the docs tools; commands-skill needs
    // a command runner this engine does not have.
    const { team: skilled, dir } = await skillsSource(team, { "tickets-skill": [], "ready-skill": ["needs: docs"], "commands-skill": ["needs: commands"] }, { "tickets-skill": { needs: ["connector:tickets"] } });
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const about: Step[] = [{ toolCalls: [{ name: "about_me", input: {} }] }, { text: "That is me." }];
    const tools = [connectorToolId("catalog", "lookup"), "docs_search", "docs_read"];
    const a = { bot: alpha, agentId: "alpha-agent", agent: { roomScope: { mode: "channels_only", roomIds: ["chan-listed"] } }, extra: { profile: { tools, skills: { commit: "0".repeat(40), ids: ["tickets-skill", "ready-skill", "commands-skill"] } } } };
    const h = await host(registry([a]), { connectors, team: skilled, steps: [[...about, ...about]] });
    h.rc.post(asker.id, "chan-listed", "@alpha-bot what can you do?", { mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 1, "the first answer");
    // Saved on an older skills commit, it is admitted though commands-skill needs what it lacks, and runs without it.
    expect(told(h.models[0]?.prompts[1])).toMatchObject({
      skills: ["tickets-skill", "ready-skill"],
      skillStates: [{ skill: "tickets-skill", state: "ready", uses: ["connector:tickets"] }, { skill: "ready-skill", state: "ready", uses: ["docs"] },
        { skill: "commands-skill", state: "greyed", reason: "Needs Commands: an operator adds a command runner to this engine." }],
    });
    // The operator unapproves the connector's tool: the next answer runs without the skill, and about_me says why.
    expect(await command("unapprove", "--name", "catalog", "--tool", "lookup")).toMatchObject({ ok: true });
    h.rc.post(asker.id, "chan-listed", "@alpha-bot and now?", { mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 2, "the second answer");
    const after = told(h.models[0]?.prompts[3]);
    expect(after).toMatchObject({ skills: ["ready-skill"], skillStates: [{ skill: "tickets-skill", state: "greyed" }, { skill: "ready-skill", state: "ready" }, { skill: "commands-skill", state: "greyed" }] });
    expect(JSON.stringify(after["skillStates"])).toContain("Needs the tickets connector: ");
  });

  it("accepts a follow-up right after an answer while noteAdmittedQuestion is still writing, holds running=1 until delivery, and drains the write on stop", async () => {
    let enterFirst: () => void = () => undefined;
    let releaseFirst: () => void = () => undefined;
    const firstEntered = new Promise<void>((resolve) => { enterFirst = resolve; });
    const firstRelease = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let enterAdmitted: () => void = () => undefined;
    let releaseAdmitted: () => void = () => undefined;
    const admittedEntered = new Promise<void>((resolve) => { enterAdmitted = resolve; });
    const admittedRelease = new Promise<void>((resolve) => { releaseAdmitted = resolve; });
    try {
      const h = await host(
        registry([{ bot: alpha, agentId: "alpha-agent", extra: { limits: { running: 1, perHour: 10, perDay: 20 } } }], { maxInFlight: 1 }),
        {
          steps: [[{ text: "First answer." }, { text: "Second answer." }]],
          holdFirst: { entered: enterFirst, release: firstRelease },
          wrapStore: (base) => ({
            ...base,
            noteAdmittedQuestion: async (agentId) => {
              enterAdmitted();
              await admittedRelease;
              await base.noteAdmittedQuestion(agentId);
            },
          }),
        },
      );
      const first = h.rc.post(asker.id, "chan-listed", "@alpha-bot first?", { mention: [alpha.id] });
      await firstEntered;
      expect(await h.slash("alpha-agent", asker, "overlap?")).toEqual({ outcome: "refused", reason: "user_busy" });
      releaseFirst();
      await admittedEntered;
      await until(() => h.answered("alpha-agent").length === 1, "first answer posted");
      expect(h.presences.get("alpha-agent")?.state).toMatchObject({ running: 0, admittedQuestionSeen: false });
      expect(await h.store.admittedQuestionSeen("alpha-agent")).toBe(false);
      h.rc.post(asker.id, "chan-listed", "@alpha-bot follow-up?", { tmid: first._id, mention: [alpha.id] });
      await until(() => h.answered("alpha-agent").length === 2, "follow-up answered while noteAdmittedQuestion is held");
      expect(h.calls()).toBe(2);
      expect(h.logs.filter((line) => line["event"] === "token-agent-refused" && line["reason"] === "user_busy")).toHaveLength(1);
      expect(await h.store.admittedQuestionSeen("alpha-agent")).toBe(false);
      h.host.stop("signal");
      let ended = false;
      const done = h.host.finished().then(() => { ended = true; });
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(ended).toBe(false);
      releaseAdmitted();
      await done;
      expect(ended).toBe(true);
      expect(await h.store.admittedQuestionSeen("alpha-agent")).toBe(true);
    } finally {
      releaseFirst();
      releaseAdmitted();
    }
  });

  it("labels a hyphenated connector from approved metadata on the host path, while explicit names overrides win", async () => {
    const fixture = await connectorFixture("query_docs");
    cleanups.push(() => fixture.close());
    const { command } = fixture;
    expect(await command("add", "--name", "my-docs", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "my-docs", "--tool", "query_docs", "--scope", "Reads one synthetic docs record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await command("zone", "--zone", "zone-docs", "--connectors", "my-docs", "--memory")).toMatchObject({ ok: true });
    const toolId = connectorToolId("my-docs", "query_docs");
    expect(toolId).toBe("connection_my_docs_query_docs");
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const entry = { bot: alpha, agentId: "alpha-agent", extra: { profile: { tools: [toolId] } } };
    const toolSteps: Step[] = [
      { toolCalls: [{ name: toolId, input: { term: "install" } }] },
      { text: "Docs answer." },
    ];
    const h1 = await host(registry([entry]), { connectors, steps: [toolSteps] });
    h1.rc.post(asker.id, "chan-listed", "@alpha-bot check install docs", { mention: [alpha.id] });
    await until(() => h1.answered("alpha-agent").length === 1, "answer with connector metadata label");
    const reply1 = h1.rc.sentBy("chan-listed", alpha.id)[0]?.msg ?? "";
    expect(reply1).toMatch(/^Docs answer\.\n\n_✅ Done · \d+ s · my-docs: query docs_$/);
    expect(reply1).not.toContain("my: docs");

    const h2 = await host(registry([entry]), { connectors, names: { [toolId]: "Docs lookup" }, steps: [toolSteps] });
    h2.rc.post(asker.id, "chan-listed", "@alpha-bot check install docs", { mention: [alpha.id] });
    await until(() => h2.answered("alpha-agent").length === 1, "answer with explicit override label");
    const reply2 = h2.rc.sentBy("chan-listed", alpha.id)[0]?.msg ?? "";
    expect(reply2).toMatch(/^Docs answer\.\n\n_✅ Done · \d+ s · Docs lookup_$/);
  });

  it("external present renewal before 401 keeps current presence deactivation and second-order 401 deactivation working", async () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const a = { bot: alpha, agentId: "alpha-agent" };
    const h = await host(registry([a]), {
      steps: [[{ text: "Alpha initial." }], [{ text: "Alpha after renewal." }], [{ text: "Alpha after 401 race." }]],
    });
    const initial = h.rc.post(asker.id, "chan-listed", "@alpha-bot before renewal", { mention: [alpha.id], at: Date.now() });
    await until(() => h.answered("alpha-agent").length === 1, "initial answer");
    // Primary race: external token replacement writes present before the old presence sees a 401, then page-source disables it.
    await h.host.tokenState.setTokenState("alpha-agent", "present");
    expect(await h.host.reload(raw([{ ...a, agent: { status: "disabled" } }], {}, 2), "source")).toMatchObject({ outcome: "applied", stopped: 1 });
    await sleep(15);
    h.rc.post(asker.id, "chan-listed", "@alpha-bot during renewal", { mention: [alpha.id], live: false, at: Date.now() });
    await sleep(15);
    expect(await h.host.reload(raw([a], {}, 3), "source")).toMatchObject({ outcome: "applied", started: 1 });
    const afterRenewal = h.rc.post(asker.id, "chan-listed", "@alpha-bot after renewal", { mention: [alpha.id], at: Date.now() });
    await until(() => h.answered("alpha-agent").length === 2, "post-renewal answer");
    // Second-order race: external replacement writes present, then the live presence hits 401 before reload disables it.
    // token_state stays present (so reload starts cleanly) while active becomes false (so off-interval mention is skipped).
    await h.host.tokenState.setTokenState("alpha-agent", "present");
    const livePresence = h.presences.get("alpha-agent");
    expect(livePresence).toBeDefined();
    livePresence?.tokenRefused();
    await livePresence?.finished;
    await sleep(15);
    h.rc.post(asker.id, "chan-listed", "@alpha-bot during 401 race", { mention: [alpha.id], live: false, at: Date.now() });
    await sleep(15);
    expect(await h.host.reload(raw([a], {}, 4), "source")).toMatchObject({ outcome: "applied", started: 1 });
    const after401Race = h.rc.post(asker.id, "chan-listed", "@alpha-bot after 401 race", { mention: [alpha.id], at: Date.now() });
    await until(() => h.answered("alpha-agent").length === 3, "post-401-race answer");
    await sleep(100);
    await h.rc.drain();
    expect([...new Set(h.rc.sentBy("chan-listed", alpha.id).map((m) => m.tmid))]).toEqual([initial._id, afterRenewal._id, after401Race._id]);
  });

  it("reports effective per-agent memoryRetentionDays in about_me (0 and host-capped), disables memory at 0 days, and rebuilds on reload", async () => {
    const a = { bot: alpha, agentId: "alpha-agent", extra: { memoryRetentionDays: 0 } };
    const b = { bot: beta, agentId: "beta-agent", extra: { memoryRetentionDays: 90 } };
    const h = await host(registry([a, b]), {
      steps: [
        // alpha (0 days): turn 1 calls about_me then answers; turn 2 in same thread checks zero recall
        [{ toolCalls: [{ name: "about_me", input: {} }] }, { text: "Alpha noted TOPAZ-77." }, { text: "Alpha no recall." }],
        // beta (90 days capped at host 30): turn 1 calls about_me then answers; turn 2 remembers; reload to 0 days -> new model with zero recall
        [{ toolCalls: [{ name: "about_me", input: {} }] }, { text: "Beta noted EMERALD-88." }, { text: "Beta recalls EMERALD-88." }],
        // beta rebuilt after reload to memoryRetentionDays: 0
        [{ toolCalls: [{ name: "about_me", input: {} }] }, { text: "Beta after zero reload." }],
      ],
    });
    const mAlpha1 = h.rc.post(asker.id, "chan-listed", "@alpha-bot remember TOPAZ-77 and tell me about yourself", { mention: [alpha.id] });
    await until(() => h.answered("alpha-agent").length === 1, "alpha turn 1");
    expect(told(h.models[0]!.prompts[1])["memoryRetentionDays"]).toBe(0);

    h.rc.post(asker.id, "chan-listed", "@alpha-bot what marker did I mention?", { mention: [alpha.id], tmid: mAlpha1._id });
    await until(() => h.answered("alpha-agent").length === 2, "alpha turn 2");
    expect(JSON.stringify(h.models[0]!.prompts[2])).not.toContain("TOPAZ-77");
    const alphaThreads = await h.pool.query<{ n: string }>(`select count(*) as n from "${h.schema}".mastra_threads where id like 'token-alpha-agent-%'`);
    expect(Number(alphaThreads.rows[0]?.n)).toBe(0);

    const mBeta1 = h.rc.post(asker.id, "chan-listed", "@beta-bot remember EMERALD-88 and tell me about yourself", { mention: [beta.id] });
    await until(() => h.answered("beta-agent").length === 1, "beta turn 1");
    expect(told(h.models[1]!.prompts[1])["memoryRetentionDays"]).toBe(30);

    h.rc.post(asker.id, "chan-listed", "@beta-bot what marker did I mention?", { mention: [beta.id], tmid: mBeta1._id });
    await until(() => h.answered("beta-agent").length === 2, "beta turn 2");
    expect(JSON.stringify(h.models[1]!.prompts[2])).toContain("EMERALD-88");

    // Reload beta from 90 -> 0: profileChanged triggers rebuild with memoryEnabled: false.
    expect(await h.host.reload(raw([a, { bot: beta, agentId: "beta-agent", extra: { memoryRetentionDays: 0 } }], {}, 2), "source")).toMatchObject({ outcome: "applied", updated: 2 });
    h.rc.post(asker.id, "chan-listed", "@beta-bot check retention now", { mention: [beta.id], tmid: mBeta1._id });
    await until(() => h.answered("beta-agent").length === 3, "beta turn 3 after reload");
    expect(told(h.models[2]!.prompts[1])["memoryRetentionDays"]).toBe(0);
    expect(JSON.stringify(h.models[2]!.prompts[0])).not.toContain("EMERALD-88");
  });
});

describe("a held seat and a removal's file approvals", () => {
  it("does not start a seat whose tombstone could not be written and keeps its profile", async () => {
    const reg = registry([{ bot: alpha, agentId: "alpha-agent", extra: { profile: { name: "Alpha", instructions: "Stay put." } } }]);
    reg.held = ["alpha-agent"];
    const h = await host(reg);
    expect(h.presences.get("alpha-agent")?.state).toMatchObject({ listening: false, stopped: true });
    expect(h.host.registry().agents.find((entry) => entry.agent.agentId === "alpha-agent")?.profile).toMatchObject({ name: "Alpha", instructions: "Stay put." });
    expect(h.logs.some((line) => line["event"] === "workspace-standing-withdrawn")).toBe(false);
  });

  it("keeps a removal pending when file approvals fail to withdraw, then settles once they do", async () => {
    let fail = true;
    const h = await host(registry([{ bot: alpha, agentId: "alpha-agent" }, { bot: beta, agentId: "beta-agent" }]), {
      files: {
        settings: {} as NonNullable<HostParts["files"]>["settings"],
        actions: {
          withdrawDisallowedStanding: () => Promise.resolve([]),
          internetPolicy: () => Promise.resolve(undefined),
          withdrawAgentStanding: () => fail ? Promise.reject(new Error("db down")) : Promise.resolve([]),
          cancelPendingFiles: () => Promise.resolve([]),
          cancelPendingCommands: () => Promise.resolve([]),
        } as unknown as NonNullable<HostParts["files"]>["actions"],
      },
    });
    expect(h.logs.some((line) => line["event"] === "workspace-files-off-failed")).toBe(true);
    const removed = raw([{ bot: beta, agentId: "beta-agent" }], {}, 2);
    expect(await h.host.reload(removed, "source", new Set(["alpha-agent"]))).toMatchObject({ outcome: "applied" });
    await until(() => h.logs.some((line) => line["event"] === "token-agent-retire" && line["reason"] === "approvals-withdraw-failed"), "withdrawal stays pending");
    expect(h.logs.some((line) => line["event"] === "token-agent-revoke-failed")).toBe(false);
    fail = false;
    expect(await h.host.reload(removed, "source", new Set(["alpha-agent"]))).toMatchObject({ outcome: "applied" });
    await until(() => h.logs.some((line) => line["event"] === "token-agent-retire" && line["reason"] !== "approvals-withdraw-failed"), "settlement continues");
    expect(h.logs.some((line) => line["event"] === "token-agent-revoke-failed" || (line["event"] === "token-agent-retire" && line["outcome"] === "released"))).toBe(true);
  });
});

describe("/healthz connector actions", () => {
  it("says whether connector actions are on for this host", () => {
    const state: Pick<Presence, "state">["state"] = { listening: true, stopped: false, tokenState: "present", running: 0, working: 0, admittedQuestionSeen: false };
    const presences = new Map<string, Pick<Presence, "state" | "current">>([["alpha-agent", { state, current: () => registry([{ bot: alpha, agentId: "alpha-agent" }]).agents[0]!.agent }]]);
    const roles = { health: () => ({ roleSource: "relay" as const, roleLookup: { state: "ok" as const } }) };
    expect(hostHealth(presences, roles, [], () => undefined, undefined, true).body).toMatchObject({ connectorActions: true, listening: true, status: "ok" });
    expect(hostHealth(presences, roles, [], () => undefined, undefined, false).body).toMatchObject({ connectorActions: false });
  });
});

describe.skipIf(url === undefined)("tokenHost.statusAgent boundary", () => {
  it("reports active, draft/disabled, and identical startup-stopped vs reload-stopped route-refused entries with withheld connector tools", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    const { command } = fixture;
    expect(await command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--public", "--memory")).toMatchObject({ ok: true });
    const toolId = connectorToolId("catalog", "lookup");
    const root = mkdtempSync(join(tmpdir(), "host-status-agent-"));
    cleanups.push(() => { rmSync(root, { recursive: true, force: true }); return Promise.resolve(); });
    const makeFiles = (): NonNullable<HostParts["files"]> => ({
      settings: { root, expiryHours: 24, maxBytes: 1_048_576, maxInodes: 64, retentionDays: 7, maxReadBytes: 65_536, previewBytes: 1_024, cardMaxBytes: 3_072 },
      actions: {
        withdrawDisallowedStanding: () => Promise.resolve([]),
        withdrawAgentStanding: () => Promise.resolve([]),
        cancelPendingFiles: () => Promise.resolve([]),
        cancelPendingCommands: () => Promise.resolve([]),
      } as unknown as NonNullable<HostParts["files"]>["actions"],
      commands: {} as NonNullable<HostParts["files"]>["commands"],
    });
    const relayUpdate: NonNullable<HostParts["relayUpdate"]> = { url: "http://relay.invalid/update", sign: () => ({}) };
    const specFor = (bot: typeof alpha, agentId: string, status: "active" | "draft" | "disabled" = "active"): AgentSpec => ({
      bot, agentId,
      agent: { status, approvalPolicy: { mode: "asker", approverUserIds: [], roomSaves: "ask", computer: "ask" } },
      extra: { profile: { tools: [toolId, "docs_search", workspaceFilesTool] } },
    });
    const expectedStopped = {
      toolsActive: 1, withheld: [{ tool: toolId, connector: "catalog", reason: "tool-unapproved" }],
      files: "none", commandsPolicy: undefined, connectorActions: false,
    };

    // 1. Active listening agent vs withheld tool vs route-loss reload-stopped vs draft/disabled entries.
    const agents1: string[] = [];
    const connectors1: TokenConnectors = { runtime: fixture.runtime(agents1), installationId: "token-test", agents: agents1, retentionDays: 30, githubMode: "token" };
    const down1 = new Set<string>();
    const h1 = await host(registry([specFor(alpha, "alpha-agent"), specFor(beta, "beta-agent", "disabled")]), {
      connectors: connectors1, admissions: hostAdmissions(connectors1.runtime), files: makeFiles(), relayUpdate,
      routeRefusal: (entry) => down1.has(entry.agent.agentId) ? "model-route-unavailable" : undefined,
    });
    const alphaActive = h1.host.entries().find((e) => e.agent.agentId === "alpha-agent")!;
    expect(h1.host.statusAgent(alphaActive)).toEqual({
      toolsActive: 2, withheld: [], files: "thread",
      commandsPolicy: { mode: "ask", files: "thread", named: false, someRooms: false, connectors: true },
      connectorActions: false,
    });
    expect(await command("unapprove", "--name", "catalog", "--tool", "lookup")).toMatchObject({ ok: true });
    expect(h1.host.statusAgent(alphaActive)).toEqual({
      toolsActive: 1, withheld: [{ tool: toolId, connector: "catalog", reason: "tool-unapproved" }], files: "none",
      commandsPolicy: { mode: "ask", files: "none", named: false, someRooms: false, connectors: true },
      connectorActions: false,
    });
    down1.add("alpha-agent");
    expect(await h1.host.reapply(() => true)).toMatchObject({ outcome: "applied", stopped: 1 });
    expect(h1.presences.get("alpha-agent")?.state.listening).toBe(false);
    expect(h1.host.statusAgent(h1.host.entries().find((e) => e.agent.agentId === "alpha-agent")!)).toEqual(expectedStopped);
    expect(await h1.host.reload(raw([specFor(alpha, "alpha-agent", "draft"), specFor(beta, "beta-agent", "disabled")], {}, 2), "source")).toMatchObject({ outcome: "applied" });
    for (const entry of h1.host.entries()) {
      expect(h1.host.statusAgent(entry)).toEqual({ toolsActive: 0, withheld: [], files: "none", commandsPolicy: undefined, connectorActions: false });
    }

    // 2. Startup-stopped (built via effective(entry), !listening) vs reload-stopped (added while route-refused,
    //    absent from agents map) active entries produce identical summaries with withheld connector diagnostics.
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    const agents2: string[] = [];
    const connectors2: TokenConnectors = { runtime: fixture.runtime(agents2), installationId: "token-test", agents: agents2, retentionDays: 30, githubMode: "token" };
    const down = new Set(["alpha-agent", "beta-agent"]);
    const h2 = await host(registry([specFor(alpha, "alpha-agent")]), {
      connectors: connectors2, admissions: hostAdmissions(connectors2.runtime), files: makeFiles(), relayUpdate,
      routeRefusal: (entry) => down.has(entry.agent.agentId) ? "model-route-unavailable" : undefined,
    });
    expect(h2.presences.get("alpha-agent")?.state.listening).toBe(false);
    expect(await h2.host.reload(raw([specFor(alpha, "alpha-agent"), specFor(beta, "beta-agent")], {}, 2), "source")).toMatchObject({ outcome: "applied" });
    expect(h2.presences.get("beta-agent")).toBeUndefined();
    expect(await command("unapprove", "--name", "catalog", "--tool", "lookup")).toMatchObject({ ok: true });
    const startupStopped = h2.host.entries().find((e) => e.agent.agentId === "alpha-agent")!;
    const reloadStopped = h2.host.entries().find((e) => e.agent.agentId === "beta-agent")!;
    expect(h2.host.statusAgent(startupStopped)).toEqual(expectedStopped);
    expect(h2.host.statusAgent(reloadStopped)).toEqual(expectedStopped);
  });
});

describe.skipIf(url === undefined)("an admin agent beside a file agent", () => {
  // The admin join gives every registry a `retiring` list (admin/agent-documents.ts join), which the operator's file
  // never names: the reload parses what it applies as that file, so an edit or a removal must reach it without one.
  it("applies the admin agent's edit and removal through the reload's parse, and settles the removal", async () => {
    const entry = (agent?: Record<string, unknown>): HostEntry => {
      const [one] = registry([{ bot: beta, agentId: "admin-agent", ...agent === undefined ? {} : { agent } }]).agents;
      if (one === undefined) throw new Error("no admin entry");
      return one;
    };
    let admin = entry();
    let removed = false;
    let heard: (outcome: Retirement) => void = () => undefined;
    const settled = new Promise<Retirement>((resolve) => { heard = resolve; });
    // As the real join: the removed agent is retired again at every apply until its retirement is heard.
    const adminJoin: AdminJoin = {
      refresh: () => Promise.resolve(),
      join: (reg) => ({ registry: { ...reg, agents: [...reg.agents, ...removed ? [] : [admin]], retiring: [...reg.retiring ?? [], ...removed ? [admin] : []] }, retire: new Set(removed ? [admin.agent.agentId] : []) }),
      settled: (outcome) => { heard(outcome); return Promise.resolve(); },
    };
    const source = joinAdminAgents(fileRegistrySource(() => raw([{ bot: alpha, agentId: "file-agent" }]), { allowEmpty: true }), adminJoin);
    const h = await host(await source.initial());
    const watching = new AbortController();
    cleanups.push(() => { watching.abort(); return Promise.resolve(); });
    void source.watch((next, { via, retire, settled: done }) => h.host.reload(next, via, retire, done), watching.signal);
    admin = entry({ askerScope: { mode: "selected_users", userIds: [asker.id] } });
    expect(await source.rejoin()).toMatchObject({ outcome: "applied" });
    expect(h.host.entries().find((one) => one.agent.agentId === "admin-agent")?.agent.askerScope.mode).toBe("selected_users");
    removed = true;
    expect(await source.rejoin()).toMatchObject({ outcome: "applied", retiring: 1 });
    // The removed agent left the host's agents when the removal applied; its retirement settles apart.
    expect([(await settled).agentId, h.presences.has("admin-agent"), h.presences.get("file-agent")?.state.listening]).toEqual(["admin-agent", false, true]);
  });
});

describe("a joined source's last registry", () => {
  // Only a source registry whose change applied is the one a later rejoin joins. A refused or thrown apply is passed
  // on as before and leaves the registry the host runs; the source's next send of the same change applies.
  for (const failure of ["refused", "thrown"] as const) {
    it(`keeps the last applied registry when a change's apply is ${failure}, and applies the change sent again`, async () => {
      const first = registry([{ bot: alpha, agentId: "file-agent" }]);
      const second = registry([{ bot: alpha, agentId: "file-agent" }, { bot: beta, agentId: "other-agent" }]);
      let send: RegistryChange = () => Promise.reject(new Error("not watching"));
      const source: RegistrySource = { initial: () => Promise.resolve(first), watch: (onChange) => { send = onChange; return new Promise<void>(() => undefined); } };
      const joined = joinAdminAgents(source, { refresh: () => Promise.resolve(), join: (reg) => ({ registry: reg, retire: new Set() }), settled: () => Promise.resolve() });
      await joined.initial();
      const applied: string[][] = [];
      let fail = true;
      void joined.watch((next) => {
        const ids = next?.agents.map((entry) => entry.agent.agentId) ?? [];
        if (fail && ids.length === 2) {
          fail = false;
          return failure === "thrown" ? Promise.reject(new Error("synthetic apply failure")) : Promise.resolve({ outcome: "refused" as const, reason: "token-unreadable" as const });
        }
        applied.push(ids);
        return Promise.resolve({ outcome: "applied" as const, version: 1, started: 0, stopped: 0, updated: 0 });
      }, new AbortController().signal);
      const failed = send(second, { via: "source", retire: new Set(["gone-agent"]) });
      if (failure === "thrown") await expect(failed).rejects.toThrow("synthetic apply failure");
      else expect(await failed).toEqual({ outcome: "refused", reason: "token-unreadable" });
      expect(await joined.rejoin()).toMatchObject({ outcome: "applied" });
      expect(await send(second, { via: "source", retire: new Set(["gone-agent"]) })).toMatchObject({ outcome: "applied" });
      expect(await joined.rejoin()).toMatchObject({ outcome: "applied" });
      expect(applied).toEqual([["file-agent"], ["file-agent", "other-agent"], ["file-agent", "other-agent"]]);
    });
  }
});

describe.skipIf(url === undefined)("a reload whose new agent cannot be built", () => {
  // Past the host's commit, an agent the reload adds whose partition read fails stays out alone. The reload applies, so
  // the seat the same change retires stays retired and settles, a healthy peer keeps answering, and a later admin
  // publish joins the registry the host runs, not the one before the change.
  it("keeps a seat the change retires retired and settled when an agent it adds cannot be built, through a later admin publish", async () => {
    const first = registry([{ bot: alpha, agentId: "alpha-seat" }, { bot: beta, agentId: "beta-seat" }]);
    const second = registry([{ bot: beta, agentId: "beta-seat" }, { bot: gamma, agentId: "gamma-seat" }]);
    let send: RegistryChange = () => Promise.reject(new Error("not watching"));
    const source: RegistrySource = { initial: () => Promise.resolve(first), watch: (onChange) => { send = onChange; return new Promise<void>(() => undefined); } };
    const joined = joinAdminAgents(source, { refresh: () => Promise.resolve(), join: (reg) => ({ registry: reg, retire: new Set() }), settled: () => Promise.resolve() });
    const h = await host(await joined.initial(), { logout: true, failPartitionOnce: "gamma-seat" });
    const watching = new AbortController();
    cleanups.push(() => { watching.abort(); return Promise.resolve(); });
    void joined.watch((next, { via, retire, settled }) => h.host.reload(next, via, retire, settled), watching.signal);
    let heard: (outcome: Retirement) => void = () => undefined;
    const settled = new Promise<Retirement>((resolve) => { heard = resolve; });
    const change = await send(second, { via: "source", retire: new Set(["alpha-seat"]), settled: heard }).catch((error: unknown) => (error instanceof Error ? error.message : "thrown"));
    const builtIds = () => h.host.built().map((one) => one.presence.current().agentId).sort();
    const afterChange = { change, presences: [...h.presences.keys()].sort(), built: builtIds(), failed: h.logs.filter((line) => line["event"] === "token-agent-start-failed") };
    // A later admin publish, before the source sends anything again: the next reload also retries the failed build.
    const published = await joined.rejoin();
    expect({ afterChange, published, presences: [...h.presences.keys()].sort() }).toEqual({
      afterChange: { change: { outcome: "applied", version: expect.any(Number) as unknown, started: 0, stopped: 1, updated: 1, retiring: 1 }, presences: ["beta-seat"], built: ["alpha-seat", "beta-seat"],
        failed: [{ event: "token-agent-start-failed", agentId: "gamma-seat", error: "Error" }] },
      published: expect.objectContaining({ outcome: "applied", started: 1 }) as unknown, presences: ["beta-seat", "gamma-seat"],
    });
    expect(await settled).toEqual({ agentId: "alpha-seat", outcome: "released", token: "revoked" });
    const me = await h.rc.fetch("http://rc.invalid/api/v1/me", { headers: { "X-User-Id": alpha.id, "X-Auth-Token": alpha.token } });
    h.rc.post(asker.id, "chan-listed", "@beta-bot still there?", { mention: [beta.id] });
    await until(() => h.answered("beta-seat").length === 1, "beta's answer");
    expect([me.status, h.presences.has("alpha-seat"), h.presences.get("beta-seat")?.state.listening]).toEqual([401, false, true]);
  });
});

describe.skipIf(url === undefined)("a file whose every entry an admin agent holds", () => {
  // The file's only entry names the admin agent's bot, so it is held: refusing the whole file would stop the start and
  // every reload, the healthy admin agent with them.
  it("starts, reloads and restarts with the admin agent running", async () => {
    const admin: AdminReservation[] = [{ agentId: "admin-agent", botUserId: alpha.id, released: false }];
    const [adminEntry] = registry([{ bot: alpha, agentId: "admin-agent" }]).agents;
    if (adminEntry === undefined) throw new Error("no admin entry");
    const held = new Map<string, string | undefined>();
    const ids = withAdminOwners({ admitFile: (entries: readonly HostEntry[]) => Promise.resolve({ kept: [...entries], held: new Map() }), retireFiles: () => Promise.resolve(true) }, () => admin, (agentId, reason) => { held.set(agentId, reason); });
    const adminJoin: AdminJoin = { refresh: () => Promise.resolve(), join: (reg) => ({ registry: { ...reg, agents: [...reg.agents, adminEntry] }, retire: new Set() }), settled: () => Promise.resolve() };
    const source = () => joinAdminAgents(fileRegistrySource(() => raw([{ bot: alpha, agentId: "file-agent" }]), { ids, allowEmpty: true }), adminJoin);
    const first = source();
    const started = await first.initial();
    expect([started.agents.map((entry) => entry.agent.agentId), held.get("file-agent")]).toEqual([["admin-agent"], "identity-held-by-admin-agent"]);
    const h = await host(started);
    const watching = new AbortController();
    cleanups.push(() => { watching.abort(); return Promise.resolve(); });
    void first.watch((next, { via, retire, settled }) => h.host.reload(next, via, retire, settled), watching.signal);
    expect(await first.request()).toMatchObject({ outcome: "applied" });
    expect(h.presences.get("admin-agent")?.state.listening).toBe(true);
    // The next start reads the same file and the same admin agent.
    expect((await source().initial()).agents.map((entry) => entry.agent.agentId)).toEqual(["admin-agent"]);
  });

  // A reload while the id ledger cannot be read holds every entry `agent-id-unrecorded`. Applied, the joined registry
  // would list no agent and stop each file agent as removed until the next good read.
  it("keeps the file agents running through a reload the id ledger cannot record", async () => {
    let outage = false;
    const ids = { retireFiles: () => Promise.resolve(true), admitFile: (entries: readonly HostEntry[]) => Promise.resolve(outage
      ? { kept: [], held: new Map(entries.map((one): [string, string] => [one.agent.agentId, "agent-id-unrecorded"])) } : { kept: [...entries], held: new Map<string, string>() }) };
    const noAdmin: AdminJoin = { refresh: () => Promise.resolve(), join: (reg) => ({ registry: reg, retire: new Set() }), settled: () => Promise.resolve() };
    const logs: Record<string, unknown>[] = [];
    const source = joinAdminAgents(fileRegistrySource(() => raw([{ bot: alpha, agentId: "file-agent" }]), {
      ids, allowEmpty: true, reconcileRooms: () => Promise.resolve(false), log: (line) => { logs.push(line); },
    }), noAdmin);
    const h = await host(await source.initial());
    const watching = new AbortController();
    cleanups.push(() => { watching.abort(); return Promise.resolve(); });
    void source.watch((next, { via, retire, settled }) => h.host.reload(next, via, retire, settled), watching.signal);
    outage = true;
    expect(await source.request()).toMatchObject({ outcome: "refused" });
    expect(h.presences.get("file-agent")?.state.listening).toBe(true);
    outage = false;
    // The file applied this time. A failed lock write cannot turn that into a refused reload.
    expect(await source.request()).toMatchObject({ outcome: "applied" });
    expect(logs).toContainEqual({ event: "room-ceiling-reconcile-failed", via: "request", version: 1 });
    expect(h.presences.get("file-agent")?.state.listening).toBe(true);
  });

  // A fresh admin-on install has no agent until an admin creates one through the admin API, the CLI or the chat form:
  // refusing a joined registry with none would stop that start, and every apply after the last agent is removed.
  it("starts with no agent, healthy and waiting, runs the first admin agent at once, and applies the retirement of the last", async () => {
    const [adminEntry] = registry([{ bot: alpha, agentId: "admin-agent" }]).agents;
    if (adminEntry === undefined) throw new Error("no admin entry");
    let admins: HostEntry[] = [];
    let retiring: HostEntry[] = [];
    // As the admin agents join (agent-documents.ts): a `retiring` list always, and each pending retirement in `retire`.
    const fresh = joinAdminAgents(fileRegistrySource(() => ({ agents: [] }), { allowEmpty: true }), { refresh: () => Promise.resolve(),
      join: (reg) => ({ registry: { ...reg, agents: [...reg.agents, ...admins], retiring }, retire: new Set(retiring.map((entry) => entry.agent.agentId)) }), settled: () => Promise.resolve() });
    // One scripted model for the agent the admin creates later; the host is built with none.
    const h = await host(await fresh.initial(), { steps: [[{ text: "Synthetic answer." }]] });
    const watching = new AbortController();
    cleanups.push(() => { watching.abort(); return Promise.resolve(); });
    void fresh.watch((next, { via, retire, settled }) => h.host.reload(next, via, retire, settled), watching.signal);
    const health = () => hostHealth(h.presences, h.roles, [], h.host.toolHealth, undefined, false, undefined, h.host.empty());
    expect(health()).toMatchObject({ status: 200, body: { listening: false, noAgentYet: true, agents: [] } });
    // A first agent created as a draft builds no presence, yet the host runs it: not waiting, as after a restart.
    admins = [{ ...adminEntry, agent: { ...adminEntry.agent, status: "draft" } }];
    expect(await fresh.rejoin()).toMatchObject({ outcome: "applied", started: 0 });
    expect([h.presences.size, health().status, health().body.noAgentYet]).toEqual([0, 503, undefined]);
    admins = [adminEntry];
    expect(await fresh.rejoin()).toMatchObject({ outcome: "applied", started: 1 });
    expect(h.presences.get("admin-agent")?.state.listening).toBe(true);
    admins = [];
    retiring = [adminEntry];
    expect(await fresh.rejoin()).toMatchObject({ outcome: "applied", retiring: 1 });
    retiring = [];
    expect(await fresh.rejoin()).toMatchObject({ outcome: "applied", started: 0 });
    expect(health().status).toBe(200);
    // A stopping host is not waiting: it no longer owns the schema an admin would write to.
    h.host.stop("signal");
    expect([health().status, health().body.noAgentYet]).toEqual([503, undefined]);
  });

  it("enforces Undo permission, room match, and admin-row protection at the signed /relay boundary (ADR 0084)", async () => {
    const h = await host(registry([{
      bot: alpha, agentId: "alpha-agent",
      agent: { askerScope: { mode: "selected_users", userIds: [asker.id] } },
    }]), { lessons: true, steps: [[{ text: "Noted." }]] });
    const lessons = h.lessons!;
    const door = relayIngress({
      verify: relayVerifier(seal(secret)), presences: h.presences, entries: h.host.entries,
      vote: h.host.vote, lessonUndo: h.host.lessonUndo, log: (line) => { h.logs.push(line); },
    });
    const undo = (event: Record<string, unknown>) => {
      const body = JSON.stringify({ kind: "lesson-undo", nonce: randomUUID(), agentId: "alpha-agent", roomId: "chan-listed", userId: asker.id, username: asker.username, ...event });
      return door(new Request("http://host.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }));
    };
    await h.slash("alpha-agent", asker, "From now on, list draft PRs separately.");
    await until(() => h.answered("alpha-agent").length === 1, "alpha's channel answer");
    const replyId = String(h.answered("alpha-agent").at(-1)?.["replyId"]);
    const [chatRow] = await lessons.listForAdmin("alpha-agent", { scope: "room", roomId: "chan-listed" });
    expect(chatRow).toBeDefined();
    // Seed an admin-sourced room row directly to verify Undo never deletes admin-owned rows.
    const adminLessonId = randomUUID();
    await h.pool.query(
      `insert into "${h.schema}".agent_core_lessons (lesson_id, agent_id, scope, room_id, text, source)
       values ($1, 'alpha-agent', 'room', 'chan-listed', 'Admin pinned channel rule.', 'admin')`,
      [adminLessonId],
    );

    // 1. Clicker failing asker/presence check is refused without deleting the lesson.
    expect(await (await undo({ replyId, lessonId: chatRow!.lessonId, userId: other.id, username: other.username })).json())
      .toEqual({ outcome: "refused", reason: "asker-not-allowed" });
    // 2. replyId from another room returns unknown-answer without deleting the lesson.
    expect(await (await undo({ replyId, lessonId: chatRow!.lessonId, roomId: "chan-other" })).json())
      .toEqual({ outcome: "refused", reason: "unknown-answer" });
    // 3. Admin-sourced room row is never deleted by Undo.
    expect(await (await undo({ replyId, lessonId: adminLessonId })).json())
      .toEqual({ outcome: "refused", reason: "lesson-not-found", botUserId: alpha.id });
    expect((await lessons.getForAdmin("alpha-agent", adminLessonId))?.lessonId).toBe(adminLessonId);
    // 4. Allowed clicker in the answer's room deletes the chat-sourced room lesson.
    expect(await (await undo({ replyId, lessonId: chatRow!.lessonId })).json())
      .toEqual({ outcome: "accepted", botUserId: alpha.id });
    expect(await lessons.getForAdmin("alpha-agent", chatRow!.lessonId)).toBeUndefined();
  });
});
