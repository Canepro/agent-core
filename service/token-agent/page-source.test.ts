import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_TOKEN_FILE_PREFIX, type AgentCaller, adminAgents } from "../admin/agent-documents.ts";
import { agentTokens } from "../admin/agent-token.ts";
import { adminCoordinator } from "../admin/coordinator.ts";
import { otherOwners } from "../admin/owners.ts";
import { adminKeys } from "../admin/secrets.ts";
import { postgresAdminStore } from "../admin/store.ts";
import { loadConfig } from "../config.ts";
import { defaultQuestionLimits } from "../limits.ts";
import type { Turns } from "../memory.ts";
import { acquireOwnership, defaultOwnership } from "../ownership.ts";
import { createPageReadBudget } from "../seats/read-budget.ts";
import { createSeatRecordClient, SEAT_HEAD_PATH, SEAT_REPORT_PATH, SEAT_VERSION_PATH, type SeatTransportRequest, type SeatTransportResponse } from "../seats/transport.ts";
import { relayVerifier, sealedFile } from "../consumers/rocketchat-token.ts";
import { seal } from "../secrets/types.ts";
import { signedHeaders } from "../signing.ts";
import { teamTools } from "../tools/index.ts";
import { skillsSource } from "../test/skills-source.ts";
import { scriptedModel, type Step } from "../test/fake-model.ts";
import { memoryLedger } from "../test/ledger.ts";
import { mcpReceiver } from "../test/mcp-https.ts";
import { ownDatabase } from "../test/own-database.ts";
import { fakeRocketChat, fakeTokenPage, testRoles, tokenTestTeam, until } from "../test/token-agent.ts";
import { postgresSpend, postgresTokenUsage } from "./accounting.ts";
import { agentIds } from "./agent-ids.ts";
import { agentState, fileTokenPaths } from "./agent-state.ts";
import { slots } from "./admission.ts";
import { type HostParts, tokenHost } from "./host.ts";
import { entryCheckIngress, relayIngress } from "./ingress.ts";
import { type HostEntry, parseRegistry, type Registry } from "./model.ts";
import { REPORT_MIN_INTERVAL_MS } from "./page-report.ts";
import { type PlaceStore, postgresPlaceStore } from "./place-store.ts";
import { pageRegistrySource } from "./page-source.ts";
import { createClaimGate, legacyPeer, placeAdmission } from "./places.ts";
import { type AdminJoin, hostSnapshot, joinAdminAgents, type RegistryChange } from "./registry-source.ts";
import { agentSpec, type ModelChoice, specRefusal } from "./spec.ts";
import { postgresPresenceStore, type PresenceStore, type Queryable } from "./state.ts";
import { postgresTaintStore } from "./data-guard.ts";
import { type TokenClaims, tokenClaims } from "./token-claim.ts";

// The Agents page as the token host's source (page-source.ts): records read
// from the page's engine routes through the real record client and envelope
// checks, the host started, edited, stopped and retired from them, and the
// engine's report back, started as main.ts starts it and never called by
// hand after. One fake page, one fake workspace, one schema. Every wait is
// on an event at a boundary the test already owns (a log line, a report the
// fake page received, a held model call or REST write, a turn's promise),
// never on the clock. All ids, names and text are synthetic.

const url = ownDatabase("token_page");
const team = tokenTestTeam();
const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value", AGENT_CORE_GITHUB_REPOSITORIES: "acme/app", AGENT_CORE_JIRA_URL: "https://synthetic.atlassian.net", AGENT_CORE_JIRA_EMAIL: "jira-reader@example.invalid", AGENT_CORE_JIRA_API_TOKEN: "synthetic-jira-value" });
const engineId = "engine-synthetic-1";
const bots = ["alpha", "beta", "gamma", "delta"].map((name) => ({ id: `bot-${name}-1`, username: `${name}-bot`, token: `synthetic-${name}-token-0123456789` }));
// Delta has no entry in the bindings file: only a token the page hands over binds it (token-claim.ts).
const [alpha, beta, gamma, delta] = bots as [typeof bots[0], typeof bots[0], typeof bots[0], typeof bots[0]];
const asker = { id: "user-asker-1", username: "asker-one" };
const commit = "c".repeat(40);
const operation = (n: number) => `00000000-0000-4000-8000-0000000000d${String(n)}`;
// The engine's claim key pair (token-claim.ts): the fake page seals each handed-over token to its public half.
const claimKeys = generateKeyPairSync("rsa", { modulusLength: 3072 });
const removing = (n: number, expected: number) => ({ status: "removing", removal: { operationId: operation(n), expectedHeadVersion: expected, requestedAt: "2026-12-01T00:00:00.000Z" } });

/** Items as they arrive, and a promise for the moment the n-th one that matches has arrived. */
function events<T>() {
  const items: T[] = [];
  const waiting: { match: (item: T) => boolean; count: number; resolve: (item: T) => void }[] = [];
  const settle = (): void => {
    for (const one of [...waiting]) {
      const found = items.filter(one.match);
      if (found.length < one.count) continue;
      waiting.splice(waiting.indexOf(one), 1);
      one.resolve(found[one.count - 1] as T);
    }
  };
  return {
    items,
    push(item: T): void { items.push(item); settle(); },
    when(match: (item: T) => boolean, count = 1): Promise<T> {
      return new Promise((resolve) => { waiting.push({ match, count, resolve }); settle(); });
    },
  };
}

/** A gate a test opens: `entered` once the held call reaches it, and the call goes on at `release()`. */
function gate() {
  let enter: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, released, enter, release };
}

/** One page agent's record, as the Agents page stores it: published by default. */
function record(id: string, version: number, extra: Record<string, unknown> = {}) {
  return {
    contractVersion: "1.1.0", id, version, updatedAt: "2026-12-01T00:00:00.000Z", name: `Agent ${id}`, instructions: `You are ${id}; answer briefly.`,
    model: { provider: "openrouter", id: `synthetic/${id}-model` }, tools: ["docs_search"], skills: { commit, ids: [] }, memory: { retentionDays: 30 },
    limits: { perPersonHour: 50, perPersonDay: 200, dailySpendUsd: 5 }, status: "published", chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-listed"] }, ...extra,
  };
}

interface PageSettings { version?: number; pageCredentialGroups?: readonly string[] }
interface Report { contractVersion: string; capacity?: { roomCeiling?: { mode: string; rooms: string[]; locked: boolean }; defaultAllowedTools?: string[]; newAgentAllowedTools?: string[] }; catalogue?: { tools?: string[] }; setup?: { credentialGroups?: { group: string; status: string; exclusionsApplied: boolean }[] }; seats: Record<string, unknown>[] }
const seatOf = (report: Report, seatId: string) => report.seats.find((seat) => seat["seatId"] === seatId);

/** The page's engine routes: each agent's head and versions, set per test; each report kept, answered by the next reply set. */
function fakePage(tokens?: ReturnType<typeof fakeTokenPage>, reportVersions = ["1.2.0", "1.10.0"]) {
  const heads = new Map<string, { bytes?: string; version: number; state?: string; corrupt?: boolean }>();
  const versions = new Map<string, { headVersion: number; bytes?: string } | { status: number }>();
  const reports = events<Report>();
  const replies: (() => SeatTransportResponse)[] = [];
  // Runs once, inside the next head read of that seat, before the read answers.
  const onHead = new Map<string, () => void | Promise<void>>();
  const offer = (versions: string[] | undefined) => (): SeatTransportResponse => ({ status: 200, body: Buffer.from(JSON.stringify({ success: true, ...(versions === undefined ? {} : { acceptedReportVersions: versions }) })) });
  const envelope = (requestId: string, seatId: string, kind: string, head: number, version: number, bytes: string | undefined, state = "claimed", corrupt = false) => {
    const digest = bytes === undefined ? null : createHash("sha256").update(bytes).digest("hex");
    return { status: 200, body: Buffer.from(JSON.stringify({ contractVersion: "1.1.0", requestId, engineId, seatId, seatState: state, kind, headVersion: head, version, digest: corrupt ? "0".repeat(64) : digest, ...(bytes === undefined ? {} : { bytes }) })) };
  };
  const execute = async (req: SeatTransportRequest): Promise<SeatTransportResponse> => {
    const handover = tokens?.execute(req);
    if (handover !== undefined) return handover;
    const target = new URL(req.url);
    const requestId = req.headers["x-request-id"] ?? "";
    const seatId = target.searchParams.get("seat") ?? "";
    if (target.pathname.endsWith(SEAT_REPORT_PATH)) {
      reports.push(JSON.parse(req.body?.toString("utf8") ?? "{}") as Report);
      return (replies.shift() ?? offer(reportVersions))();
    }
    if (target.pathname.endsWith(SEAT_VERSION_PATH)) {
      const asked = Number(target.searchParams.get("version"));
      const found = versions.get(`${seatId}:${String(asked)}`) ?? { status: 404 };
      return "status" in found ? { status: found.status, body: Buffer.alloc(0) } : envelope(requestId, seatId, "version", found.headVersion, asked, found.bytes);
    }
    if (!target.pathname.endsWith(SEAT_HEAD_PATH)) return { status: 404, body: Buffer.alloc(0) };
    const hook = onHead.get(seatId);
    onHead.delete(seatId);
    await hook?.();
    const head = heads.get(seatId) ?? { version: 0 };
    return envelope(requestId, seatId, "head", head.version, head.version, head.bytes, head.state, head.corrupt);
  };
  const put = (id: string, version: number, extra: Record<string, unknown> = {}, corrupt = false) => { heads.set(id, { bytes: JSON.stringify(record(id, version, extra)), version, corrupt }); };
  const reported = (match: (report: Report) => boolean) => reports.when(match);
  return { heads, versions, reports, replies, onHead, offer, put, reported, execute, client: createSeatRecordClient({ workspaceUrl: "https://page.invalid", boundWorkspaceOrigin: "https://page.invalid", engineId, execute }) };
}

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

/** A host fed by the page source, wired as main.ts wires it, with a scripted model for every Mastra agent it builds. */
async function pageHost(page: ReturnType<typeof fakePage>, options: { skilled?: typeof team; bound?: readonly string[]; pace?: { claimsMs: number; sweepMs: number }; logout?: () => Promise<Response>; drainMs?: number; deliver?: (settle: () => void) => void; zoneRefused?: ReadonlySet<string>; routeDown?: ReadonlySet<string>; claimsDir?: string; freeSeats?: Registry["freeSeats"]; roomCeiling?: readonly string[]; extraTools?: readonly string[]; schema?: string; steps?: Step[]; wrapDb?: (db: Queryable) => Queryable; wrapClaims?: (claims: TokenClaims) => TokenClaims; places?: PlaceStore; ledger?: boolean; ownToken?: readonly string[]; newestReport?: boolean; pageSettings?: PageSettings; admin?: boolean; holdStartRejoin?: boolean } = {}) {
  const hostTeam = options.skilled ?? (options.extraTools === undefined ? team : tokenTestTeam(options.extraTools));
  const claimRoomList = options.roomCeiling ?? ["chan-listed", "chan-other"];
  const schema = options.schema ?? `page_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const { pool, end: endPool } = testPool();
  if (options.schema === undefined) await pool.query(`create schema ${schema}`);
  const storage = new PostgresStore({ id: "token-page-test", pool, schemaName: schema });
  await storage.init();
  const rawStore = postgresPresenceStore(options.wrapDb === undefined ? pool : options.wrapDb(pool), schema);
  await rawStore.init();
  const taint = postgresTaintStore(pool, schema);
  await taint.init();
  const owner = await acquireOwnership({ database: { connectionString: url ?? "" }, team: "token-test", schema, settings: defaultOwnership, log: () => undefined });
  const rc = fakeRocketChat(bots);
  rc.user(asker.id, asker.username);
  for (const room of new Set(["chan-listed", "chan-other", ...claimRoomList])) rc.room(room, "c", [...bots.map((one) => one.id), asker.id]);
  // The workspace's logout, set per test; a token in `dead` is refused by logout and by every other call.
  const logouts: string[] = [];
  const dead = new Set<string>();
  const control: {
    logout: (signal?: AbortSignal | null) => Promise<Response>;
    update?: () => Promise<Response>;
    send?: { botId: string; held: ReturnType<typeof gate> };
    me?: { token: string; held: ReturnType<typeof gate>; signal?: AbortSignal | undefined };
    needsToken?: { agentId: string; held: ReturnType<typeof gate> };
    model?: ReturnType<typeof gate>;
  } = { logout: options.logout ?? (() => Promise.resolve(Response.json({ status: "success" }))) };
  const store: PresenceStore = {
    ...rawStore,
    setTokenState: async (agentId, state) => {
      const held = state === "needs-token" && control.needsToken?.agentId === agentId ? control.needsToken.held : undefined;
      if (held !== undefined) { control.needsToken = undefined; held.enter(); await held.released; }
      await rawStore.setTokenState(agentId, state);
    },
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
    const headers = new Headers(init?.headers);
    const userId = headers.get("X-User-Id") ?? "";
    if (dead.has(userId)) return Response.json({ status: "error" }, { status: 401 });
    if (path === "/api/v1/logout") { logouts.push(userId); return control.logout(init?.signal); }
    if (path === "/api/v1/chat.update" && control.update !== undefined) return control.update();
    const me = control.me;
    if (path === "/api/v1/me" && me?.token === headers.get("X-Auth-Token")) {
      control.me = undefined;
      me.signal = init?.signal ?? undefined;
      me.held.enter();
      await me.held.released;
    }
    const send = control.send;
    // A held REST write ignores the turn's abort, as a request already on the wire does.
    if (path === "/api/v1/chat.sendMessage" && send?.botId === userId) { control.send = undefined; send.held.enter(); await send.held.released; }
    return rc.fetch(input, { ...init, signal: null });
  };
  const logs = events<Record<string, unknown>>();
  const log = (line: Record<string, unknown>) => { logs.push(line); };
  const settings = { team: hostTeam, config };
  // As the connector runtime answers once the operator changes a zone an agent's profile no longer fits: that entry alone
  // refuses. `routeDown`: as the host's routes answer for an agent whose model route the operator removed or turned off.
  const refusal = (entry: Parameters<typeof specRefusal>[0]) => entry.profile?.tools !== undefined && options.zoneRefused?.has(entry.agent.agentId) === true ? "connector-zone-mixed"
    : entry.profile?.tools !== undefined && options.routeDown?.has(entry.agent.agentId) === true ? "model-route-unavailable" : specRefusal(entry, settings);
  const readBindings = () => ({
    agents: bots.filter((bot) => bot !== delta && (options.bound?.includes(bot.username.replace("-bot", "")) ?? true)).map((bot) => ({
      agent: { agentId: bot.username.replace("-bot", ""), userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: claimRoomList }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 } },
      tokenFile: options.ownToken?.includes(bot.username.replace("-bot", "")) === true && options.claimsDir !== undefined ? join(options.claimsDir, `${bot.username.replace("-bot", "")}.token`) : `/run/secrets/${bot.username}`,
    })),
    ...(options.freeSeats === undefined ? {} : { freeSeats: options.freeSeats }),
    ...options.pageSettings,
  });
  const bindings = parseRegistry(readBindings(), options.claimsDir === undefined ? undefined : claimRoomList);
  // Room for every read these tests make, and no listing or sweep of its own: each read here is one the test asks for.
  const reads = { ...createPageReadBudget({ readsPerMinute: 100_000, log }), pace: options.pace ?? { claimsMs: 3_600_000, sweepMs: 3_600_000 } };
  // With `ledger`, the place tables, the id ledger and the claim gate as main.ts wires them (ADR 0079 section 3).
  const places = options.places ?? (options.ledger === true ? postgresPlaceStore(pool, schema) : undefined);
  if (options.ledger === true && options.places === undefined) await places?.init();
  // As main.ts: the file agents' own token paths, which neither the ledger nor the claim sweep reads as a claim's.
  const fileTokens = fileTokenPaths(bindings.agents);
  const ids = options.ledger === true ? agentIds(pool, schema, agentState(pool, schema, { claimsDir: options.claimsDir, fileTokens })) : undefined;
  const claimGate = ids === undefined || places === undefined ? undefined : createClaimGate(places, ids);
  const ledgerClaims = ids === undefined || places === undefined || claimGate === undefined ? {} : { gate: claimGate, ids, retired: (agentId: string) => places.isRetired(agentId), remember: (agentId: string) => places.remember(agentId).then(() => undefined) };
  const claims = options.claimsDir === undefined ? undefined : tokenClaims({
    workspaceUrl: "https://page.invalid", engineId, execute: page.execute, key: claimKeys.privateKey, rcUrl: "http://rc.invalid", fetch,
    dir: options.claimsDir, fileTokens, team: "token-test", rooms: claimRoomList, host: bindings.host, reads, log, ...ledgerClaims,
  });
  // `wrapClaims`, when a test sets it, stands between the source and the claims, as a slow or failing disk would.
  const sourceClaims = claims === undefined || options.wrapClaims === undefined ? claims : options.wrapClaims(claims);
  const claimsDir = options.claimsDir;
  const ledgerSource = ids === undefined || claimGate === undefined || claimsDir === undefined ? {} : { ids, gate: claimGate, tokenFile: (seatId: string) => join(claimsDir, `${seatId}.token`) };
  const source = pageRegistrySource({ bindings, client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"], refusal, log, reads, claims: sourceClaims, ...(places === undefined ? {} : { places }), ...ledgerSource,
    ...(options.pageSettings === undefined ? {} : { readBindings }),
    ...(options.newestReport === true || options.pageSettings !== undefined ? { dynamicPlaces: true, envRooms: claimRoomList, peer: legacyPeer(["1.8.0"]) } : {}) });
  // With `admin`, the admin agents join the page source as main.ts wires them: their own store, keys, places and ids,
  // the real join, and the coordinator that publishes each change through it to the host's reload.
  const hostNow: { host?: ReturnType<typeof tokenHost> } = {};
  // Held admin refreshes, in order (or one that fails); a held apply of the page's next change; the page's changes as they reach the join.
  const holds = { refresh: [] as (ReturnType<typeof gate> | "fail")[], sourceApply: undefined as ReturnType<typeof gate> | undefined, pageChanges: events<Registry | undefined>() };
  const adminSide = options.admin !== true ? undefined : await (async () => {
    const dir = mkdtempSync(join(tmpdir(), "page-admin-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const put = (name: string, text: string): string => { writeFileSync(join(dir, name), text, { mode: 0o600 }); return join(dir, name); };
    const keys = adminKeys({ TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_TOKEN_FILE: put("admin-token", randomBytes(32).toString("hex")), TOKEN_AGENT_ADMIN_KEK_FILE: put("kek", JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(32).toString("base64") } })) }, undefined);
    const adminStore = postgresAdminStore(pool, schema);
    await adminStore.init();
    const adminPlaces = postgresPlaceStore(pool, schema);
    await adminPlaces.init();
    const fromFile = (entry: HostEntry): boolean => bindings.agents.some((one) => one.agent.agentId === entry.agent.agentId);
    const agents = adminAgents({
      db: pool, store: adminStore, settings, places: adminPlaces, log, sharesToken: () => false, ids: agentIds(pool, schema, agentState(pool, schema, { fileTokens })),
      tokens: agentTokens({ schema, keys, dir: undefined, rcUrl: "http://rc.invalid", fetch, allowedBotRoles: ["bot"] }),
      owners: () => otherOwners({ declared: bindings, running: (hostNow.host?.entries() ?? []).filter((entry) => !entry.tokenFile.startsWith(ADMIN_TOKEN_FILE_PREFIX)), held: new Map(), fromFile }),
      admission: placeAdmission(50), freeSeats: () => bindings.freeSeats ?? [], offer: () => undefined,
    });
    await agents.load();
    // The join as main.ts builds it, with two seams a test may use: each admin refresh first takes the next held gate,
    // and each change the page hands the join is counted as it arrives.
    const adminJoin: AdminJoin = { refresh: async () => { const held = holds.refresh.shift(); if (held === "fail") throw new Error("synthetic refresh failure"); if (held !== undefined) { held.enter(); await held.released; } await agents.refresh(); }, join: (registry, restart) => agents.join(registry, restart), settled: (outcome) => agents.settled(outcome) };
    const counted = Object.assign(Object.create(source) as typeof source, { watch: (onChange: RegistryChange, stop: AbortSignal) => source.watch((next, how) => { holds.pageChanges.push(next); return onChange(next, how); }, stop) });
    return { agents, store: adminStore, joined: joinAdminAgents(counted, adminJoin) };
  })();
  // Each Mastra agent built gets the next scripted model, held at `control.model` when a test sets one.
  const built: { choice: ModelChoice | undefined; model: ReturnType<typeof scriptedModel> }[] = [];
  const turns: Turns = new Map();
  let notifyAdmitted = (): void => undefined;
  const parts: HostParts = {
    team: hostTeam, spec: (entry) => agentSpec(entry, settings), refusal, storage, store, taint, lost: owner.lost, engine: slots(4),
    host: bindings.host, limits: defaultQuestionLimits, rcUrl: "http://rc.invalid", fetch, socket: rc.socket, relayAppId: undefined, personKey: (id) => `person-${id}`,
    maxSteps: 5, deadlineMs: 20_000, retryDelaysMs: [], turns, drainMs: options.drainMs,
    partition: async (agentId) => ({ ledger: memoryLedger(), usage: await postgresTokenUsage(pool, schema, 31, agentId) }),
    spend: await postgresSpend(pool, schema, undefined), cost: () => undefined,
    model: (_usage, choice) => {
      const scripted = scriptedModel(options.steps ?? [{ text: "Synthetic answer." }, { text: "Synthetic answer." }, { text: "Synthetic answer." }]);
      const doStream = async (call: { prompt: unknown; tools?: unknown; abortSignal?: AbortSignal }) => {
        const held = control.model;
        control.model = undefined;
        if (held !== undefined) {
          held.enter();
          await Promise.race([held.released, new Promise((_resolve, reject) => { call.abortSignal?.addEventListener("abort", () => { reject(new Error("aborted")); }, { once: true }); })]);
        }
        return scripted.model.doStream(call);
      };
      built.push({ choice, model: scripted });
      return { model: { ...scripted.model, doStream } as unknown as MastraModelConfig };
    },
    tools: (set, access) => teamTools(set.tools, config, fetch, access), about: { versions: {}, changelog: undefined, config },
    log, onAdmittedQuestion: () => { notifyAdmitted(); }, roles: testRoles(rc, { log }).roles,
  };
  // As main.ts reads a token file; the operator's bindings here name no real file.
  const host = tokenHost(parts, await (adminSide?.joined ?? source).initial(), (entry) => adminSide?.agents.token(entry.tokenFile, entry.agent.agentId, entry.agent.userId)
    ?? (entry.tokenFile.startsWith("/run/secrets/") ? seal(bots.find((bot) => bot.id === entry.agent.userId)?.token ?? "") : sealedFile(entry.tokenFile, `token-agent:${entry.agent.agentId}`)));
  hostNow.host = host;
  await claims?.restore(host.tokenState);
  await host.build();
  const snapshot = () => hostSnapshot(host.presences);
  const report = (): void => { void source.report(snapshot); };
  notifyAdmitted = report;
  await host.start();
  // As main.ts: the source applies each change itself and reports after it; the host's state is read when it reports.
  const watching = new AbortController();
  // `deliver`, when a test sets it, chooses the moment each settlement reaches the source.
  if (adminSide !== undefined) {
    const coordinator = adminCoordinator({ store: adminSide.store, db: pool, documents: adminSide.agents.specs(), log: () => undefined });
    adminSide.agents.connect({ coordinator, rejoin: (restart) => adminSide.joined.rejoin(restart) });
    await coordinator.start();
  }
  const watched = (adminSide?.joined ?? source).watch(async (next, { via, retire, settled, pause }) => {
    const held = via === "source" ? holds.sourceApply : undefined;
    if (held !== undefined) { holds.sourceApply = undefined; held.enter(); await held.released; }
    return host.reload(next, via, retire, settled === undefined || options.deliver === undefined ? settled : (one) => { options.deliver?.(() => { settled(one); }); }, pause);
  }, watching.signal);
  const hold = (): ReturnType<typeof gate> => { const one = gate(); holds.refresh.push(one); return one; };
  const failRefresh = (): void => { holds.refresh.push("fail"); };
  // As main.ts: admin retirements pending from before the start are tried again at once, not awaited.
  const startHold = options.holdStartRejoin === true ? hold() : undefined;
  const admin = adminSide === undefined ? undefined : {
    agents: adminSide.agents, started: adminSide.joined.rejoin(), startHold, holdRefresh: hold, failRefresh,
    holdSourceApply: (): ReturnType<typeof gate> => { const one = gate(); holds.sourceApply = one; return one; },
    pageChanged: (count: number) => holds.pageChanges.when(() => true, count), pageChanges: () => holds.pageChanges.items.length,
  };
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    watching.abort();
    await watched;
    host.stop("signal");
    await host.finished();
    await owner.release();
    await storage.close();
    await endPool();
  };
  cleanups.push(close);
  await source.report(snapshot);
  const answered = (agentId: string, count = 1) => logs.when((line) => line["event"] === "token-agent-answer-posted" && line["agentId"] === agentId, count);
  const logged = (match: Record<string, unknown>, count = 1) => logs.when((line) => Object.entries(match).every(([key, value]) => line[key] === value), count);
  const ask = (bot: { id: string; username: string }, text: string, room = "chan-listed") => rc.post(asker.id, room, `@${bot.username} ${text}`, { mention: [bot.id] });
  /** Holds the next model call, REST call, or needs-token write until `release()`. */
  const holdModel = () => (control.model = gate());
  const holdSend = (botId: string) => { const held = gate(); control.send = { botId, held }; return held; };
  const holdMe = (token: string) => { const entry: { token: string; held: ReturnType<typeof gate>; signal?: AbortSignal | undefined } = { token, held: gate() }; control.me = entry; return entry; };
  const holdNeedsToken = (agentId: string) => { const held = gate(); control.needsToken = { agentId, held }; return held; };
  return { rc, host, source, store, schema, places, close, built, logs, logouts, dead, control, turns, answered, logged, ask, holdModel, holdSend, holdMe, holdNeedsToken, admin };
}

describe.skipIf(url === undefined)("the Agents page as the token host's source", () => {
  it("creates, edits and retires agents live while answers run, each alone, and reports the release at once", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1, { instructions: "You are beta; answer in one line.", tools: ["docs_search", "docs_read"] });
    const h = await pageHost(page);
    // The first report goes at 1.2.0; the workspace offers 1.10.0, and the next follows at once at 1.10.0.
    expect(page.reports.items.map((one) => one.contractVersion)).toEqual(["1.2.0", "1.10.0"]);
    expect(h.built.map((one) => one.choice?.id)).toEqual(["synthetic/alpha-model", "synthetic/beta-model", undefined]);
    h.ask(alpha, "first question");
    h.ask(beta, "first question");
    await Promise.all([h.answered("alpha"), h.answered("beta")]);
    const system = (index: number) => JSON.stringify(h.built[index]?.model.prompts.at(-1));
    const tools = (index: number) => Object.keys(Object.fromEntries((h.built[index]?.model.tools.at(-1) as { name: string }[] | undefined ?? []).map((tool) => [tool.name, true]))).sort();
    expect(system(0)).toContain("You are alpha; answer briefly.");
    expect(system(1)).toContain("You are beta; answer in one line.");
    expect([tools(0), tools(1)]).toEqual([["about_me", "docs_search"], ["about_me", "docs_read", "docs_search"]]);
    expect(h.host.presences.get("gamma")?.state.listening).toBe(false);
    // Edited live while alpha's answer is held in its model call: only alpha's Mastra agent is built again, neither
    // presence restarts, and the held answer ends on the agent it started with.
    const presences = [h.host.presences.get("alpha"), h.host.presences.get("beta")];
    const held = h.holdModel();
    h.ask(alpha, "held across the edit");
    await held.entered;
    page.put("alpha", 2, { instructions: "You are alpha, edited.", tools: ["docs_read"], model: { provider: "openrouter", id: "synthetic/alpha-edited" }, chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-other"] } });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", started: 0, stopped: 0 });
    expect(h.built.map((one) => one.choice?.id).slice(3)).toEqual(["synthetic/alpha-edited"]);
    expect([h.host.presences.get("alpha"), h.host.presences.get("beta")]).toEqual(presences);
    held.release();
    await h.answered("alpha", 2);
    expect(system(0)).toContain("You are alpha; answer briefly.");
    expect(h.built[3]?.model.calls()).toBe(0);
    h.ask(alpha, "in the other room", "chan-other");
    await h.answered("alpha", 3);
    expect(system(3)).toContain("You are alpha, edited.");
    expect(tools(3)).toEqual(["about_me", "docs_read"]);
    h.ask(alpha, "in the old room");
    await h.logged({ agentId: "alpha", reason: "room-not-listed" });
    // Created on the page: gamma publishes and starts within one read.
    page.put("gamma", 1);
    expect(await h.source.request()).toMatchObject({ outcome: "applied", started: 1 });
    h.ask(gamma, "hello");
    await h.answered("gamma");
    // Removed while an answer is held in its model call: the stop aborts it, the drain is confirmed, the token's
    // session ends, and the source reports the release itself, without waiting for the steady timer.
    const inFlight = h.holdModel();
    h.ask(alpha, "held across the removal", "chan-other");
    await inFlight.entered;
    const retiring = h.host.presences.get("alpha");
    page.put("alpha", 3, removing(1, 2));
    expect(await h.source.request()).toMatchObject({ outcome: "applied", stopped: 1, retiring: 1 });
    const released = await page.reported((one) => (seatOf(one, "alpha")?.["removal"] as { state?: string } | undefined)?.state === "release-complete");
    expect(h.logs.items).toContainEqual({ event: "token-agent-retire", agentId: "alpha", outcome: "released", token: "revoked" });
    expect(h.logouts).toEqual([alpha.id]);
    expect(retiring?.state).toMatchObject({ stopped: true, running: 0, working: 0 });
    expect(h.host.presences.has("alpha")).toBe(false);
    expect(released.contractVersion).toBe("1.10.0");
    expect(seatOf(released, "alpha")).toMatchObject({ state: "retired", reason: "seat-retired", removal: { operationId: operation(1), releasedAt: expect.any(String) as unknown } });
    expect(seatOf(released, "beta")).toMatchObject({ state: "claimed", availability: "available", reason: "ready", acceptedVersion: 1 });
    // Nothing changed since: a read applies nothing and ends no other token.
    expect(await h.source.request()).toEqual({ outcome: "applied", version: expect.any(Number) as unknown, started: 0, stopped: 0, updated: 0 });
    expect(h.logouts).toEqual([alpha.id]);
    h.ask(beta, "still there?");
    await h.answered("beta", 2);
  });

  it("stops a running seat when its tombstone cannot be written and keeps the profile", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    const store: PlaceStore = {
      init: () => Promise.resolve(), boundIds: () => Promise.resolve(new Set()), remember: () => Promise.resolve(true),
      isRetired: () => Promise.resolve(false), retire: () => Promise.resolve(false), markReleased: () => Promise.resolve(true), markAcked: () => Promise.resolve(true),
      unacked: () => Promise.resolve([]), readPeer: () => Promise.resolve(undefined), writePeer: () => Promise.resolve(true),
    };
    const h = await pageHost(page, { bound: ["alpha"], places: store });
    expect(h.host.presences.get("alpha")?.state.listening).toBe(true);
    const profile = h.host.registry().agents.find((entry) => entry.agent.agentId === "alpha")?.profile;
    page.put("alpha", 2, removing(1, 1));
    expect(await h.source.request()).toMatchObject({ outcome: "applied" });
    expect(h.host.presences.get("alpha")?.state).toMatchObject({ listening: false, stopped: true });
    expect(h.host.registry().agents.find((entry) => entry.agent.agentId === "alpha")?.profile).toEqual(profile);
    expect(h.logs.items.some((line) => line["event"] === "workspace-standing-withdrawn" || line["event"] === "workspace-approval-cancelled")).toBe(false);
  });

  it("keeps a paused seat stopped across another seat's reload and settles once the tombstone lands", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1);
    let land = false;
    const store: PlaceStore = {
      init: () => Promise.resolve(), boundIds: () => Promise.resolve(new Set()), remember: () => Promise.resolve(true),
      isRetired: () => Promise.resolve(false), retire: () => Promise.resolve(land), markReleased: () => Promise.resolve(true), markAcked: () => Promise.resolve(true),
      unacked: () => Promise.resolve([]), readPeer: () => Promise.resolve(undefined), writePeer: () => Promise.resolve(true),
    };
    const h = await pageHost(page, { bound: ["alpha", "beta"], places: store });
    const profile = h.host.registry().agents.find((entry) => entry.agent.agentId === "alpha")?.profile;
    page.put("alpha", 2, removing(1, 1));
    expect(await h.source.request()).toMatchObject({ outcome: "applied" });
    expect(h.host.presences.get("alpha")?.state).toMatchObject({ listening: false, stopped: true });
    // Another seat's head changes while alpha's tombstone write is still failing: alpha must stay stopped.
    page.put("beta", 2, { instructions: "You are beta, edited while alpha is paused." });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", started: 0, updated: 1 });
    expect(h.host.presences.get("alpha")?.state).toMatchObject({ listening: false, stopped: true });
    expect(h.host.registry().agents.find((entry) => entry.agent.agentId === "alpha")?.profile).toEqual(profile);
    expect(h.logs.items.some((line) => line["event"] === "workspace-standing-withdrawn" || line["event"] === "workspace-approval-cancelled")).toBe(false);
    expect(h.logouts).toEqual([]);
    h.ask(beta, "still running?");
    await h.answered("beta");
    expect(JSON.stringify(h.built.at(-1)?.model.prompts.at(-1))).toContain("You are beta, edited while alpha is paused.");
    // Once the tombstone write lands, alpha settles cleanly.
    land = true;
    expect(await h.source.request()).toMatchObject({ outcome: "applied", retiring: 1 });
    await page.reported((one) => (seatOf(one, "alpha")?.["removal"] as { state?: string } | undefined)?.state === "release-complete");
    expect(h.logs.items).toContainEqual({ event: "token-agent-retire", agentId: "alpha", outcome: "released", token: "revoked" });
    expect(h.logouts).toEqual([alpha.id]);
    expect(h.host.presences.has("alpha")).toBe(false);
  });

  it("keeps a startup-held seat stopped across another seat's reload and settles once the tombstone lands", async () => {
    const page = fakePage();
    page.put("alpha", 1, removing(1, 1));
    page.put("beta", 1);
    let land = false;
    const store: PlaceStore = {
      init: () => Promise.resolve(), boundIds: () => Promise.resolve(new Set()), remember: () => Promise.resolve(true),
      isRetired: () => Promise.resolve(false), retire: () => Promise.resolve(land), markReleased: () => Promise.resolve(true), markAcked: () => Promise.resolve(true),
      unacked: () => Promise.resolve([]), readPeer: () => Promise.resolve(undefined), writePeer: () => Promise.resolve(true),
    };
    const h = await pageHost(page, { bound: ["alpha", "beta"], places: store });
    expect(h.host.presences.get("alpha")?.state).toMatchObject({ listening: false, stopped: true });
    expect(h.host.presences.get("beta")?.state.listening).toBe(true);
    page.put("beta", 2, { instructions: "You are beta, edited beside a startup-held seat." });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", started: 0, updated: 1 });
    expect(h.host.presences.get("alpha")?.state).toMatchObject({ listening: false, stopped: true });
    expect(h.logouts).toEqual([]);
    land = true;
    expect(await h.source.request()).toMatchObject({ outcome: "applied", retiring: 1 });
    await page.reported((one) => (seatOf(one, "alpha")?.["removal"] as { state?: string } | undefined)?.state === "release-complete");
    expect(h.logouts).toEqual([alpha.id]);
    expect(h.host.presences.has("alpha")).toBe(false);
  });

  // The page's start registry names its held seats (page-source.ts initial), and the admin join keeps that registry as
  // the source's last until the page changes. An admin publish must still apply on the host's strict reload, the held
  // seat must stay held without answering, and only the page's own change may move it.
  it("publishes an admin agent's create, edit and removal beside a startup-held seat, which only the page's change moves", async () => {
    const page = fakePage();
    page.put("alpha", 1, removing(1, 1));
    page.put("beta", 1);
    let land = false;
    const store: PlaceStore = {
      init: () => Promise.resolve(), boundIds: () => Promise.resolve(new Set()), remember: () => Promise.resolve(true),
      isRetired: () => Promise.resolve(false), retire: () => Promise.resolve(land), markReleased: () => Promise.resolve(true), markAcked: () => Promise.resolve(true),
      unacked: () => Promise.resolve([]), readPeer: () => Promise.resolve(undefined), writePeer: () => Promise.resolve(true),
    };
    const h = await pageHost(page, { bound: ["alpha", "beta"], places: store, admin: true });
    if (h.admin === undefined) throw new Error("no admin side");
    const { agents } = h.admin;
    const operator: AgentCaller = { handoff: { caller: { class: 1, by: { kind: "operator-token", id: "root" }, surface: "api" }, condition: undefined }, operator: true };
    const alphaHeld = () => h.host.presences.get("alpha")?.state;
    // The start's own rejoin (main.ts) applies, and alpha stays held.
    expect(await h.admin.started).toMatchObject({ outcome: "applied" });
    expect(alphaHeld()).toMatchObject({ listening: false, stopped: true });
    h.ask(alpha, "are you there?");
    const created = await agents.create({ agent: { agentId: "second", userId: delta.id, roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, behaviour: { team: "token-test" } } }, { custody: "sealed-db", token: seal(delta.token) }, operator, false);
    expect(created).toMatchObject({ ok: true, applied: true });
    h.ask(delta, "a question for the admin agent");
    await h.answered("second");
    expect(alphaHeld()).toMatchObject({ listening: false, stopped: true });
    const edited = await agents.patch("second", { agent: { askerScope: { mode: "selected_users", userIds: [asker.id] } } }, undefined, operator, created.ok ? created.revision : undefined, false);
    expect(edited).toMatchObject({ ok: true, applied: true });
    expect(h.host.entries().find((entry) => entry.agent.agentId === "second")?.agent.askerScope.mode).toBe("selected_users");
    expect(alphaHeld()).toMatchObject({ listening: false, stopped: true });
    expect(await agents.remove("second", operator, edited.ok ? edited.revision : undefined, false)).toMatchObject({ ok: true, applied: true });
    await until(async () => { const shown = await agents.show("second"); return shown.ok && shown.view.held === "retired"; }, "the admin retirement settled");
    expect([h.logouts, alphaHeld()]).toEqual([[delta.id], expect.objectContaining({ listening: false, stopped: true })]);
    expect(h.logs.items.some((line) => line["event"] === "token-agent-answer-posted" && line["agentId"] === "alpha")).toBe(false);
    // Only the page's own change moves alpha: once its tombstone lands, it settles.
    land = true;
    expect(await h.source.request()).toMatchObject({ outcome: "applied", retiring: 1 });
    await page.reported((one) => (seatOf(one, "alpha")?.["removal"] as { state?: string } | undefined)?.state === "release-complete");
    expect([h.logouts, h.host.presences.has("alpha")]).toEqual([[delta.id, alpha.id], false]);
  });

  // An admin join and a page change at once: the join waits at its refresh while the page retires a seat. Joined one at
  // a time, the join applies the registry from before the page's change, and the page's own apply then retires and
  // settles the seat. Joining the page's newer registry without its `retire` would stop the seat as a plain removal,
  // and its retirement would find no agent and never settle.
  for (const trigger of ["an admin create", "the start's own rejoin"] as const) {
    it(`settles a page seat's retirement that lands while ${trigger} is joining`, async () => {
      const page = fakePage();
      page.put("alpha", 1);
      page.put("beta", 1);
      const h = await pageHost(page, { bound: ["alpha", "beta"], admin: true, holdStartRejoin: trigger === "the start's own rejoin" });
      if (h.admin === undefined) throw new Error("no admin side");
      const operator: AgentCaller = { handoff: { caller: { class: 1, by: { kind: "operator-token", id: "root" }, surface: "api" }, condition: undefined }, operator: true };
      const held = h.admin.startHold ?? h.admin.holdRefresh();
      const joining: Promise<unknown> = h.admin.startHold !== undefined ? h.admin.started
        : h.admin.agents.create({ agent: { agentId: "second", userId: delta.id, roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, behaviour: { team: "token-test" } } }, { custody: "sealed-db", token: seal(delta.token) }, operator, false);
      await held.entered;
      const applying = h.admin.holdSourceApply();
      const before = h.admin.pageChanges();
      page.put("alpha", 2, removing(1, 1));
      const retiring = h.source.request();
      await h.admin.pageChanged(before + 1);
      held.release();
      expect(await joining).toMatchObject(h.admin.startHold !== undefined ? { outcome: "applied" } : { ok: true, applied: true });
      applying.release();
      expect(await retiring).toMatchObject({ outcome: "applied", retiring: 1 });
      const alphaRetire = () => h.logs.items.filter((line) => line["event"] === "token-agent-retire" && line["agentId"] === "alpha");
      await until(() => alphaRetire().length > 0, "alpha's retirement");
      expect(alphaRetire()).toEqual([{ event: "token-agent-retire", agentId: "alpha", outcome: "released", token: "revoked" }]);
      await page.reported((one) => (seatOf(one, "alpha")?.["removal"] as { state?: string } | undefined)?.state === "release-complete");
      expect([h.logouts.includes(alpha.id), h.host.presences.has("alpha"), h.host.presences.get("beta")?.state.listening]).toEqual([true, false, true]);
    });
  }

  // A page change whose turn fails at the admin refresh never applied: an admin change before the page's retry joins
  // the registry the host runs, alpha still in it, and the retry then retires and settles the seat. Joining the failed
  // change instead would stop alpha as a plain removal, and its retirement would find no agent and never settle.
  it("settles a page seat's retirement whose first change failed at the admin refresh, across an admin change before the retry", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1);
    const h = await pageHost(page, { bound: ["alpha", "beta"], admin: true });
    if (h.admin === undefined) throw new Error("no admin side");
    expect(await h.admin.started).toMatchObject({ outcome: "applied" });
    const operator: AgentCaller = { handoff: { caller: { class: 1, by: { kind: "operator-token", id: "root" }, surface: "api" }, condition: undefined }, operator: true };
    h.admin.failRefresh();
    page.put("alpha", 2, removing(1, 1));
    await expect(h.source.request()).rejects.toThrow("synthetic refresh failure");
    expect(await h.admin.agents.create({ agent: { agentId: "second", userId: delta.id, roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, behaviour: { team: "token-test" } } }, { custody: "sealed-db", token: seal(delta.token) }, operator, false)).toMatchObject({ ok: true, applied: true });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", retiring: 1 });
    const alphaRetire = () => h.logs.items.filter((line) => line["event"] === "token-agent-retire" && line["agentId"] === "alpha");
    await until(() => alphaRetire().length > 0, "alpha's retirement");
    expect(alphaRetire()).toEqual([{ event: "token-agent-retire", agentId: "alpha", outcome: "released", token: "revoked" }]);
    await page.reported((one) => (seatOf(one, "alpha")?.["removal"] as { state?: string } | undefined)?.state === "release-complete");
    expect([h.logouts.includes(alpha.id), h.host.presences.has("alpha"), h.host.presences.get("beta")?.state.listening]).toEqual([true, false, true]);
    h.ask(beta, "still there?");
    await h.answered("beta");
  });

  it("keeps a running seat, its profile and its approvals when one tombstone read fails", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    let reads = 0;
    const store: PlaceStore = {
      init: () => Promise.resolve(), boundIds: () => Promise.resolve(new Set()), remember: () => Promise.resolve(true),
      isRetired: () => { reads += 1; return Promise.resolve(reads === 2 ? "unavailable" as const : false); },
      retire: () => Promise.resolve(true), markReleased: () => Promise.resolve(true), markAcked: () => Promise.resolve(true),
      unacked: () => Promise.resolve([]), readPeer: () => Promise.resolve(undefined), writePeer: () => Promise.resolve(true),
    };
    const h = await pageHost(page, { bound: ["alpha"], places: store });
    const profile = h.host.registry().agents.find((entry) => entry.agent.agentId === "alpha")?.profile;
    expect(h.host.presences.get("alpha")?.state.listening).toBe(true);
    await h.source.request();
    expect(h.host.presences.get("alpha")?.state.listening).toBe(true);
    expect(h.host.registry().agents.find((entry) => entry.agent.agentId === "alpha")?.profile).toEqual(profile);
    expect(h.logs.items.filter((line) => line["reason"] === "retired-store-unavailable")).toEqual([
      { event: "page-source-entry-refused", agentId: "alpha", reason: "retired-store-unavailable" },
    ]);
    await h.source.request();
    expect(h.host.presences.get("alpha")?.state.listening).toBe(true);
    expect(h.logs.items.filter((line) => line["reason"] === "retired-store-unavailable")).toHaveLength(1);
  });

  it("refuses one corrupt or out-of-bounds entry alone: its siblings are created, edited and answered", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1);
    const h = await pageHost(page);
    page.put("beta", 2, {}, true);
    page.put("gamma", 1, { limits: { perPersonHour: 500_000, perPersonDay: 1, dailySpendUsd: 1 } });
    page.put("alpha", 2, { instructions: "You are alpha, still editable." });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", stopped: 1 });
    expect(h.logs.items.filter((line) => line["event"] === "page-source-entry-refused")).toEqual([
      { event: "page-source-entry-refused", agentId: "beta", reason: "digest-mismatch" },
      { event: "page-source-entry-refused", agentId: "gamma", reason: "entry-invalid" },
    ]);
    h.ask(alpha, "are you there?");
    await h.answered("alpha");
    expect(JSON.stringify(h.built.at(-1)?.model.prompts.at(-1))).toContain("You are alpha, still editable.");
    // A tool this agent's credential groups do not open refuses that agent only; fixing it brings beta back.
    page.put("gamma", 2, { tools: ["jira_search"] });
    page.put("beta", 3);
    expect(await h.source.request()).toMatchObject({ outcome: "applied", started: 1 });
    // The page and the log carry the record's own fixed code, not a generic one.
    expect(h.logs.items.some((line) => line["event"] === "page-source-entry-refused" && line["agentId"] === "gamma" && line["reason"] === "tool-not-allowed")).toBe(true);
    h.ask(beta, "back?");
    await h.answered("beta");
    await page.reported((one) => JSON.stringify(one.seats.map((seat) => [seat["seatId"], seat["availability"]])) === JSON.stringify([["alpha", "available"], ["beta", "available"], ["gamma", "unavailable"]]));
    // No log line carries a record's name, instructions or a token.
    expect(JSON.stringify(h.logs.items)).not.toMatch(/Agent alpha|still editable|synthetic-[a-z]+-token/);
  });

  it("closes an agent once a newer head is known and its body is not: a failed read, or a head that moved on again", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1);
    const h = await pageHost(page);
    const v2 = JSON.stringify(record("alpha", 2, { instructions: "You are alpha, version two." }));
    // Version 2 is the head, its body comes only from the version route, and that read fails: alpha stops, beta stays.
    page.heads.set("alpha", { version: 2 });
    page.versions.set("alpha:2", { status: 503 });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", stopped: 1 });
    expect(h.logs.items).toContainEqual({ event: "page-source-entry-refused", agentId: "alpha", reason: "head-body-unavailable" });
    expect([h.host.presences.get("alpha")?.state.listening, h.host.presences.get("beta")?.state.listening]).toEqual([false, true]);
    await page.reported((one) => seatOf(one, "alpha")?.["reason"] === "head-body-unavailable");
    // The version read answers with version 2's body, but its envelope says the head is 3 now: version 2 never runs.
    page.versions.set("alpha:2", { headVersion: 3, bytes: v2 });
    await h.source.request();
    expect(h.logs.items).toContainEqual({ event: "page-source-entry-refused", agentId: "alpha", reason: "head-advanced" });
    expect(h.host.presences.get("alpha")?.state.listening).toBe(false);
    // A head read with its own body brings alpha back; beta answered throughout.
    h.ask(beta, "still here?");
    await h.answered("beta");
    page.put("alpha", 3, { instructions: "You are alpha, version three." });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", started: 1 });
    h.ask(alpha, "back?");
    await h.answered("alpha");
    expect(JSON.stringify(h.built.at(-1)?.model.prompts.at(-1))).toContain("You are alpha, version three.");
  });

  it("checks a cached head against the connector policy now: a zone it no longer fits turns that agent off alone, and a sibling's edit applies", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1);
    const zoneRefused = new Set<string>();
    const h = await pageHost(page, { zoneRefused });
    // Alpha's head stays at version 1 without its body, which the source read whole before; its zone refuses it now.
    page.heads.set("alpha", { version: 1 });
    zoneRefused.add("alpha");
    page.put("beta", 2, { instructions: "You are beta, edited beside a refusal." });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", stopped: 0 });
    expect(h.logs.items).toContainEqual({ event: "page-source-entry-refused", agentId: "alpha", reason: "connector-zone-mixed" });
    expect(h.host.entries().find((entry) => entry.agent.agentId === "alpha")).toMatchObject({ agent: { status: "refused" }, profile: { name: "Agent alpha" } });
    // Alpha only says, by its page name, that it is off; no model of its own is called.
    const calls = () => h.built.reduce((sum, one) => sum + one.model.calls(), 0);
    const before = calls();
    const asked = h.ask(alpha, "are you there?");
    await h.logged({ event: "token-agent-refused", agentId: "alpha", reason: "agent-off" });
    expect(h.rc.sentBy("chan-listed").filter((m) => m.tmid === asked._id).map((m) => m.msg)).toEqual([expect.stringMatching(/^\S+ Agent alpha is switched off by its setup right now, so it cannot answer\./) as unknown]);
    expect(calls()).toBe(before);
    h.ask(beta, "edited?");
    await h.answered("beta");
    expect(JSON.stringify(h.built.at(-1)?.model.prompts.at(-1))).toContain("You are beta, edited beside a refusal.");
  });

  it("keeps a draft, and a refused agent the administrator then disables, off and silent while their setup stays refused", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1);
    page.put("gamma", 1, { status: "draft" });
    const h = await pageHost(page, { zoneRefused: new Set(["alpha", "gamma"]) });
    const status = (agentId: string) => h.host.entries().find((entry) => entry.agent.agentId === agentId)?.agent.status;
    const listening = (agentId: string) => h.host.presences.get(agentId)?.state.listening === true;
    // Published, alpha is refused and listens to say it is off; the draft with the same setup never connects.
    expect([status("alpha"), listening("alpha"), status("gamma"), listening("gamma")]).toEqual(["refused", true, "disabled", false]);
    // The administrator disables alpha and leaves its setup as it was: it stops.
    page.put("alpha", 2, { status: "disabled" });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", stopped: 1 });
    expect([status("alpha"), listening("alpha")]).toEqual(["disabled", false]);
    h.ask(alpha, "are you there?");
    h.ask(gamma, "are you there?");
    h.ask(beta, "and you?");
    await h.answered("beta");
    expect([h.rc.sentBy("chan-listed", alpha.id), h.rc.sentBy("chan-listed", gamma.id)]).toEqual([[], []]);
    expect(h.logs.items.filter((line) => line["reason"] === "agent-off")).toEqual([]);
  });

  it("keeps a selected skill on page re-evaluation and reports the missing runner while the seat answers", async () => {
    const page = fakePage();
    const { team: skilled, dir } = await skillsSource(team, { "run-guide": ["needs: commands"] });
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const skills = { commit: skilled.skills?.commit, ids: ["run-guide"] };
    page.put("alpha", 1, { skills });
    const h = await pageHost(page, { bound: ["alpha"], skilled });
    await h.source.reevaluate();
    expect(h.host.registry().agents[0]?.profile?.skills).toEqual(skills);
    expect(seatOf(page.reports.items.at(-1)!, "alpha")).toMatchObject({
      availability: "available", toolHealth: "degraded", advice: expect.stringMatching(/run-guide.*Commands.*operator/) as unknown,
    });
    h.ask(alpha, "What is two plus two?");
    await h.answered("alpha");
  });

  it("directs a model outage to the server and tells the administrator what to change before saving", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1);
    const h = await pageHost(page, { routeDown: new Set(["alpha"]), zoneRefused: new Set(["beta"]) });
    const asked = h.ask(alpha, "are you there?");
    const zoned = h.ask(beta, "and you?");
    await Promise.all([h.logged({ event: "token-agent-refused", agentId: "alpha", reason: "agent-off" }), h.logged({ event: "token-agent-refused", agentId: "beta", reason: "agent-off" })]);
    const told = (bot: { id: string }, question: { _id: string }) => h.rc.sentBy("chan-listed", bot.id).filter((m) => m.tmid === question._id).map((m) => m.msg);
    const [line] = told(alpha, asked);
    expect(line).toMatch(/^\S+ Agent alpha is switched off right now because the server's model setup needs fixing, so it cannot answer\./);
    expect(line).not.toMatch(/Agents page|administrator/);
    // A refusal an administrator can fix on the Agents page keeps that line.
    expect(told(beta, zoned)).toEqual([expect.stringMatching(/An administrator can fix it on the Agents page/) as unknown]);
    const checked = await h.source.checkEntry("alpha", record("alpha", 2), engineId);
    expect(checked).toEqual({ outcome: "refused", reason: "model-route-unavailable", advice: "The server operator needs to set up the model route or provider this agent uses." });
    expect(JSON.stringify(checked)).not.toMatch(/Agents page|untick|publish again/i);
  });

  it("checks an entry before a save with the code and advice publish refuses it with, and changes nothing", async () => {
    const page = fakePage();
    for (const bot of ["alpha", "beta", "gamma"]) page.put(bot, 1);
    const zoneRefused = new Set<string>();
    const h = await pageHost(page, { zoneRefused, ledger: true, newestReport: true, freeSeats: [{ seatId: "spare", botUserId: delta.id, credentialGroups: [] }] });
    const secret = "synthetic-synthetic-synthetic-synthetic";
    const logs: Record<string, unknown>[] = [];
    const door = entryCheckIngress({ verify: relayVerifier(seal(secret)), check: (agentId, one, engine) => h.source.checkEntry(agentId, one, engine), log: (line) => { logs.push(line); } });
    const check = async (agentId: string, one: unknown, sign = secret, engine = engineId) => {
      const body = JSON.stringify({ kind: "entry-check", engineId: engine, nonce: randomUUID(), agentId, record: one });
      const response = await door(new Request("http://host.invalid/v1/entry-check", { method: "POST", headers: signedHeaders(sign, body), body }));
      return [response.status, await response.json() as unknown] as const;
    };
    const candidates: [string, number, Record<string, unknown>][] = [
      ["alpha", 2, { tools: ["docs_search", "workspace_files"] }],
      ["alpha", 3, { tools: ["docs_search", "workspace_commands"] }],
      ["alpha", 4, { chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-nowhere"] } }],
      ["beta", 2, {}],
      ["gamma", 2, { instructions: "You are gamma, checked first." }],
    ];
    for (const [id, version, extra] of candidates) {
      // The operator's zones change under beta just before its check: a sibling's earlier read never refuses it first.
      if (id === "beta") zoneRefused.add("beta");
      const before = h.logs.items.length;
      const [status, checked] = await check(id, record(id, version, extra));
      // The check reads nothing from the page and changes nothing the host or its report holds.
      expect([status, h.logs.items.length]).toEqual([200, before]);
      page.put(id, version, extra);
      await h.source.request();
      const refused = h.logs.items.slice(before).filter((line) => line["event"] === "page-source-entry-refused" && line["agentId"] === id).at(-1)?.["reason"];
      const published = refused === undefined ? { outcome: "ok" } : { outcome: "refused", reason: refused };
      expect({ id, version, checked }).toMatchObject({ id, version, checked: published });
    }
    // The page's advice comes with the code; a record that runs has none, and the log holds codes alone.
    expect((await check("beta", record("beta", 3)))[1]).toEqual({ outcome: "refused", reason: "connector-zone-mixed", advice: expect.stringMatching(/^This agent combines connector tools/) as unknown });
    expect((await check("alpha", record("alpha", 5)))[1]).toEqual({ outcome: "ok" });
    expect(await check("delta", record("delta", 1))).toEqual([400, { outcome: "refused", reason: "unknown-agent" }]);
    expect(logs.filter((line) => line["event"] === "page-entry-checked").map((line) => line["reason"])).toEqual(["workspace-files-disabled", "workspace-commands-disabled", "room-not-allowed", "connector-zone-mixed", "ok", "connector-zone-mixed", "ok", "unknown-agent"]);
    expect(await check("alpha", {}, secret, "another-engine")).toEqual([409, { outcome: "refused", reason: "engine-mismatch" }]);
    const fresh = "dyn-abcd1234efgh";
    expect(await check(fresh, record(fresh, 1))).toEqual([200, { outcome: "ok" }]);
    zoneRefused.add(fresh);
    expect(await check(fresh, record(fresh, 1))).toEqual(await check("beta", record("beta", 3)));
    // No binding from either check. An edit still needs one, and a declared seat uses the host room limit.
    expect(await check(fresh, record(fresh, 2))).toEqual([400, { outcome: "refused", reason: "unknown-agent" }]);
    expect(await check("spare", record("spare", 1, { chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-nowhere"] } }))).toEqual([200, { outcome: "refused", reason: "room-not-allowed", advice: expect.stringMatching(/room this engine is not allowed/) as unknown }]);
    expect((await h.places?.boundIds())?.has(fresh)).toBe(false);
    // Even after a restart when the id has no in-memory binding, the retirement record still rules it out.
    await h.places?.retire(fresh, delta.id, operation(1));
    expect(await check(fresh, record(fresh, 1))).toEqual([400, { outcome: "refused", reason: "unknown-agent" }]);
    expect((await check("alpha", record("alpha", 6), "synthetic-forged-forged-forged-forged"))[0]).toBe(401);
    // A check that throws answers the fixed code, never a 500 with the error's text, and logs its class alone.
    const failed: Record<string, unknown>[] = [];
    const broken = entryCheckIngress({ verify: relayVerifier(seal(secret)), check: () => { throw new Error("synthetic detail at /srv/synthetic-path"); }, log: (line) => { failed.push(line); } });
    const thrownBody = JSON.stringify({ kind: "entry-check", engineId, nonce: randomUUID(), agentId: "alpha", record: record("alpha", 7) });
    const thrown = await broken(new Request("http://host.invalid/v1/entry-check", { method: "POST", headers: signedHeaders(secret, thrownBody), body: thrownBody }));
    expect([thrown.status, await thrown.json() as unknown, failed.map((line) => line["event"])]).toEqual([503, { error: "entry check unavailable" }, ["page-entry-check-failed"]]);
    expect(JSON.stringify(failed)).not.toMatch(/synthetic detail|srv/);
    expect(JSON.stringify(logs)).not.toMatch(/Agent [a-z]+|You are|docs_search/);
    expect(logs.filter((line) => line["event"] === "page-entry-checked" && line["agentId"] === fresh).map((line) => line["reason"])).toEqual(["ok", "connector-zone-mixed", "unknown-agent", "unknown-agent"]);
  });

  it("holds the day's spend before any model call: a page budget of 0 refuses every answer", async () => {
    const page = fakePage();
    page.put("alpha", 1, { limits: { perPersonHour: 50, perPersonDay: 200, dailySpendUsd: 0 } });
    page.put("beta", 1);
    const h = await pageHost(page);
    h.ask(alpha, "anything?");
    h.ask(beta, "anything?");
    await Promise.all([h.logged({ event: "token-agent-refused", agentId: "alpha", reason: "spend-limit" }), h.answered("beta")]);
    expect([h.built[0]?.model.calls(), h.built[1]?.model.calls()]).toEqual([0, 1]);
  });

  it("reports a removal released only once its drain and its token's end are both confirmed, trying again until then", async () => {
    const page = fakePage();
    for (const bot of ["alpha", "beta", "gamma"]) page.put(bot, 1);
    const h = await pageHost(page, { drainMs: 50 });
    const removal = (seatId: string) => (one: { seats: Record<string, unknown>[] }) => (seatOf(one as Report, seatId)?.["removal"] as { state?: string } | undefined)?.state;
    // A REST write held past the drain's deadline: alpha stops and closes, but its token is not ended.
    const send = h.holdSend(alpha.id);
    h.ask(alpha, "slow write");
    await send.entered;
    const retiring = h.host.presences.get("alpha");
    page.put("alpha", 2, removing(1, 1));
    const retire = (agentId: string, outcome: Record<string, unknown>, count = 1) => h.logged({ event: "token-agent-retire", agentId, ...outcome }, count);
    expect(await h.source.request()).toMatchObject({ retiring: 1 });
    await retire("alpha", { outcome: "pending", reason: "drain-incomplete" });
    expect(h.logouts).toEqual([]);
    expect(retiring?.state).toMatchObject({ stopped: true, listening: false });
    expect(seatOf(await page.reported((one) => removal("alpha")(one) === "removing"), "alpha")).toMatchObject({ state: "removing", reason: "seat-removing" });
    // The write lands, its turn ends, and the next read settles alpha.
    send.release();
    await Promise.all(h.turns.values());
    await h.source.request();
    await retire("alpha", { outcome: "released", token: "revoked" });
    await page.reported((one) => removal("alpha")(one) === "release-complete");
    // A logout rejected on the network, then an HTTP 500: the token still works (GET /me), so beta stays removing.
    h.control.logout = () => Promise.reject(new TypeError("synthetic network failure"));
    page.put("beta", 2, removing(2, 1));
    await h.source.request();
    await retire("beta", { outcome: "pending", reason: "revoke-unconfirmed" });
    expect(h.logs.items).toContainEqual({ event: "token-agent-revoke-failed", agentId: "beta", error: "TypeError" });
    h.control.logout = () => Promise.resolve(Response.json({ status: "error" }, { status: 500 }));
    await h.source.request();
    await retire("beta", { outcome: "pending", reason: "revoke-unconfirmed" }, 2);
    expect(h.logs.items).toContainEqual({ event: "token-agent-revoke-failed", agentId: "beta", status: 500 });
    expect(seatOf(await page.reported((one) => removal("beta")(one) === "removing"), "beta")).toMatchObject({ state: "removing" });
    expect(page.reports.items.some((one) => removal("beta")(one) === "release-complete")).toBe(false);
    // A logout answered 401 while GET /me still answers 200: the held 401 is logged with the 200, and beta stays removing.
    h.control.logout = () => Promise.resolve(Response.json({ status: "error" }, { status: 401 }));
    await h.source.request();
    await retire("beta", { outcome: "pending", reason: "revoke-unconfirmed" }, 3);
    expect(h.logs.items.filter((line) => line["event"] === "token-agent-revoke-failed" && line["agentId"] === "beta").slice(-2)).toEqual([401, 200].map((status) => ({ event: "token-agent-revoke-failed", agentId: "beta", status })));
    h.control.logout = () => Promise.resolve(Response.json({ status: "success" }));
    await h.source.request();
    await retire("beta", { outcome: "released", token: "revoked" });
    await page.reported((one) => removal("beta")(one) === "release-complete");
    // Gamma's seat is first seen retired, its tombstone the removing record, and its token is already dead: logout
    // and GET /me both answer 401, which settles it as already invalid.
    h.dead.add(gamma.id);
    page.heads.set("gamma", { version: 2, state: "retired", bytes: JSON.stringify(record("gamma", 2, removing(3, 1))) });
    await h.source.request();
    await retire("gamma", { outcome: "released", token: "already-invalid" });
    expect(seatOf(await page.reported((one) => removal("gamma")(one) === "release-complete"), "gamma")).toMatchObject({ removal: { operationId: operation(3) } });
    // Two 401s are a token already ended, not a failure: no revoke-failed line for gamma.
    expect(h.logs.items.filter((line) => line["event"] === "token-agent-revoke-failed" && line["agentId"] === "gamma")).toEqual([]);
    // Every logout went to its own agent; settled agents are never logged out again.
    expect(h.logouts).toEqual([alpha.id, beta.id, beta.id, beta.id, beta.id]);
    expect(await h.source.request()).toEqual({ outcome: "applied", version: expect.any(Number) as unknown, started: 0, stopped: 0, updated: 0 });
    // A removal is final: the steady report after more reads still shows all three released.
    await h.source.report(() => hostSnapshot(h.host.presences));
    const last = page.reports.items.at(-1) ?? { seats: [] };
    expect(["alpha", "beta", "gamma"].map((seatId) => removal(seatId)(last))).toEqual(["release-complete", "release-complete", "release-complete"]);
    expect(JSON.stringify(h.logs.items)).not.toMatch(/Agent [a-z]+|synthetic-[a-z]+-token|synthetic network failure/);
  });

  it("drops a retired agent from name resolution at once, running or turned off first, and still reports its release", async () => {
    const page = fakePage();
    for (const bot of ["alpha", "beta"]) page.put(bot, 1);
    const h = await pageHost(page);
    const secret = "synthetic-synthetic-synthetic-synthetic";
    const door = relayIngress({ verify: relayVerifier(seal(secret)), presences: h.host.presences, entries: h.host.entries, vote: h.host.vote, log: () => undefined });
    const ask = async (agentId: string) => {
      const body = JSON.stringify({ nonce: randomUUID(), kind: "slash", agentId, roomId: "chan-listed", userId: asker.id, username: asker.username, text: "are you there?" });
      const response = await door(new Request("http://host.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }));
      return [response.status, await response.json()] as const;
    };
    const released = (seatId: string) => (one: Report) => (seatOf(one, seatId)?.["removal"] as { state?: string } | undefined)?.state === "release-complete";
    // Alpha is turned off first: its exact id gets the unavailable notice.
    page.put("alpha", 2, { status: "disabled" });
    await h.source.request();
    expect(await ask("alpha")).toEqual([503, { outcome: "unavailable", reason: "disabled" }]);
    // Alpha (off, then removed) and beta (running, then removed) retire: the page hears both released, and neither id is known.
    page.put("alpha", 3, removing(1, 2));
    page.put("beta", 2, removing(2, 1));
    await h.source.request();
    const report = await page.reported((one) => released("alpha")(one) && released("beta")(one));
    for (const seatId of ["alpha", "beta"]) expect(seatOf(report, seatId)).toMatchObject({ state: "retired", removal: { releasedAt: expect.any(String) as unknown } });
    expect(h.host.entries().map((entry) => entry.agent.agentId)).toEqual(["gamma"]);
    const unknown = [400, { outcome: "refused", reason: "unknown-agent" }];
    expect([await ask("alpha"), await ask("beta")]).toEqual([unknown, unknown]);
    expect(h.built.every((one) => one.model.calls() === 0)).toBe(true);
  });

  it("settles a removal already on the page before the start: never routed, its token ended, and its release reported", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    // Beta's removal began while the engine was stopped: the first read already sees it removing.
    page.put("beta", 2, removing(1, 1));
    const h = await pageHost(page);
    const secret = "synthetic-synthetic-synthetic-synthetic";
    const door = relayIngress({ verify: relayVerifier(seal(secret)), presences: h.host.presences, entries: h.host.entries, vote: h.host.vote, log: () => undefined });
    const body = JSON.stringify({ nonce: randomUUID(), kind: "slash", agentId: "beta", roomId: "chan-listed", userId: asker.id, username: asker.username, text: "are you there?" });
    const response = await door(new Request("http://host.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }));
    expect([response.status, await response.json()]).toEqual([400, { outcome: "refused", reason: "unknown-agent" }]);
    expect(h.host.entries().map((entry) => entry.agent.agentId)).not.toContain("beta");
    expect(h.host.presences.has("beta")).toBe(false);
    await h.source.request();
    await h.logged({ event: "token-agent-retire", agentId: "beta", outcome: "released", token: "revoked" });
    expect(h.logouts).toEqual([beta.id]);
    // The first reload carries only the retirement: the same registry as the start, so alpha is not updated.
    expect(h.logs.items.find((line) => line["event"] === "token-agent-reload")).toMatchObject({ via: "source", outcome: "applied", started: 0, stopped: 0, updated: 0, retiring: 1 });
    const report = await page.reported((one) => (seatOf(one, "beta")?.["removal"] as { state?: string } | undefined)?.state === "release-complete");
    expect(seatOf(report, "beta")).toMatchObject({ state: "retired", removal: { releasedAt: expect.any(String) as unknown } });
    expect(h.built.every((one) => one.model.calls() === 0)).toBe(true);
  });

  it("settles the last file-bound agent's removal from before the start on its own, trying again after a failed logout", async () => {
    const page = fakePage();
    // Beta is the only binding, its removal began while the engine was stopped, and nothing ever asks for a reload.
    page.put("beta", 2, removing(1, 1));
    let attempts = 0;
    const logout = () => Promise.resolve((attempts += 1) === 1 ? Response.json({ status: "error" }, { status: 500 }) : Response.json({ status: "success" }));
    const h = await pageHost(page, { bound: ["beta"], pace: { claimsMs: 3_600_000, sweepMs: 1_000 }, logout });
    const secret = "synthetic-synthetic-synthetic-synthetic";
    const door = relayIngress({ verify: relayVerifier(seal(secret)), presences: h.host.presences, entries: h.host.entries, vote: h.host.vote, log: () => undefined });
    const body = JSON.stringify({ nonce: randomUUID(), kind: "slash", agentId: "beta", roomId: "chan-listed", userId: asker.id, username: asker.username, text: "are you there?" });
    const response = await door(new Request("http://host.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }));
    expect([response.status, await response.json()]).toEqual([400, { outcome: "refused", reason: "unknown-agent" }]);
    expect([h.host.entries(), h.host.presences.size]).toEqual([[], 0]);
    await h.logged({ event: "token-agent-retire", agentId: "beta", outcome: "pending", reason: "revoke-unconfirmed" });
    await h.logged({ event: "token-agent-retire", agentId: "beta", outcome: "released", token: "revoked" });
    expect(h.logouts).toEqual([beta.id, beta.id]);
    const report = await page.reported((one) => (seatOf(one, "beta")?.["removal"] as { state?: string } | undefined)?.state === "release-complete");
    expect(seatOf(report, "beta")).toMatchObject({ state: "retired", removal: { state: "release-complete", releasedAt: expect.any(String) as unknown } });
    expect(h.built.every((one) => one.model.calls() === 0)).toBe(true);
  });

  it("settles a retirement apart from its siblings: a held logout holds no create or edit, and the release reports once", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1);
    const h = await pageHost(page);
    // The startup pair holds the next report 2 * REPORT_MIN_INTERVAL_MS (page-report.ts), past the held logout's own
    // 10-second timeout (retire.ts): it passes first, so the reports below come while the logout is still held.
    await new Promise((resolve) => setTimeout(resolve, 2 * REPORT_MIN_INTERVAL_MS));
    const removal = (one: Report) => (seatOf(one, "alpha")?.["removal"] as { state?: string } | undefined)?.state;
    // Alpha's logout is held on the wire until released or aborted: alpha closes at once and stays removing meanwhile.
    const hold = () => {
      const held = { ...gate(), abortedBy: "" };
      h.control.logout = async (signal) => {
        held.enter();
        await Promise.race([held.released, new Promise((_resolve, reject) => { signal?.addEventListener("abort", () => { held.abortedBy = (signal.reason as Error).name; reject(new Error("aborted")); }, { once: true }); })]);
        return Response.json({ status: "success" });
      };
      return held;
    };
    const logout = hold();
    const retiring = h.host.presences.get("alpha");
    page.put("alpha", 2, removing(1, 1));
    expect(await h.source.request()).toMatchObject({ outcome: "applied", stopped: 1, retiring: 1 });
    await logout.entered;
    expect(retiring?.state).toMatchObject({ stopped: true, listening: false });
    // Gamma is created and beta edited meanwhile: both apply and answer before alpha's logout returns.
    page.put("gamma", 1);
    page.put("beta", 2, { instructions: "You are beta, edited while alpha retires." });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", started: 1, updated: 1, retiring: 1 });
    h.ask(gamma, "hello");
    h.ask(beta, "edited?");
    await Promise.all([h.answered("gamma"), h.answered("beta")]);
    expect(h.built.some((one) => one.model.prompts.some((prompt) => JSON.stringify(prompt).includes("edited while alpha retires")))).toBe(true);
    expect(seatOf(await page.reported((one) => removal(one) === "removing" && seatOf(one, "gamma")?.["availability"] === "available"), "alpha")).toMatchObject({ state: "removing" });
    // Asked again while it runs, alpha's one settlement stands: one logout, and no release yet.
    expect(h.logouts).toEqual([alpha.id]);
    expect(page.reports.items.some((one) => removal(one) === "release-complete")).toBe(false);
    logout.release();
    await page.reported((one) => removal(one) === "release-complete");
    expect(h.logs.items.filter((line) => line["event"] === "token-agent-retire")).toEqual([{ event: "token-agent-retire", agentId: "alpha", outcome: "released", token: "revoked" }]);
    expect(page.reports.items.filter((one) => removal(one) === "release-complete")).toHaveLength(1);
    expect(h.logouts).toEqual([alpha.id]);
    // A host stop while beta's logout is held aborts it (not its own timeout): beta stays pending, and nothing runs on.
    const last = hold();
    page.put("beta", 3, removing(2, 2));
    await h.source.request();
    await last.entered;
    h.host.stop("signal");
    await h.host.finished();
    expect(last.abortedBy).toBe("AbortError");
    expect(h.logs.items).toContainEqual({ event: "token-agent-retire", agentId: "beta", outcome: "pending", reason: "revoke-unconfirmed" });
  });

  it("keeps a release that lands while a read is under way: no read writes the retirement back, and the token ends once", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1);
    // Alpha's settlement is held here once it has finished, and handed to the source at the moment the test picks.
    let held: (() => void) | undefined;
    const h = await pageHost(page, { deliver: (settle) => { held = settle; } });
    const removal = (one: Report | undefined) => (seatOf(one ?? { contractVersion: "", seats: [] }, "alpha")?.["removal"] as { state?: string } | undefined)?.state;
    page.put("alpha", 2, removing(1, 1));
    expect(await h.source.request()).toMatchObject({ outcome: "applied", stopped: 1, retiring: 1 });
    await h.logged({ event: "token-agent-retire", agentId: "alpha", outcome: "released", token: "revoked" });
    expect(held).toBeDefined();
    // The next read passes alpha's retired state, then asks for beta's head: the release lands inside that ask,
    // after alpha was passed and before the read commits anything.
    page.onHead.set("beta", () => { held?.(); });
    await h.source.request();
    expect(page.onHead.size).toBe(0);
    await page.reported((one) => removal(one) === "release-complete");
    // Later reads and reports keep it released, and alpha's token is never logged out again.
    await h.source.request();
    await h.source.report(() => hostSnapshot(h.host.presences));
    expect(removal(page.reports.items.at(-1))).toBe("release-complete");
    expect(h.logouts).toEqual([alpha.id]);
    expect(h.logs.items.filter((line) => line["event"] === "token-agent-retire")).toHaveLength(1);
  });

  it("keeps a page agent answering on the last offer after a 403 without a version list", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    const h = await pageHost(page, { bound: ["alpha"] });
    page.replies.push(() => ({ status: 403, body: Buffer.from(JSON.stringify({ success: false, error: "forbidden" })) }));
    const later = Date.now() + 20_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await h.source.report(() => hostSnapshot(h.host.presences));
      expect(h.logs.items).toContainEqual({ event: "page-source-report-failed", reason: "report-refused" });
      expect(h.logs.items.some((line) => line["event"] === "page-update-required")).toBe(false);
      expect(page.reports.items.map((one) => one.contractVersion)).toEqual(["1.2.0", "1.10.0", "1.10.0"]);
    } finally { clock.mockRestore(); }
    h.ask(alpha, "Still there?");
    await h.answered("alpha");
  });

  it("brings the next report down to 1.2.0 when a refusal offers only 1.2.0", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    const h = await pageHost(page);
    expect(page.reports.items.map((one) => one.contractVersion)).toEqual(["1.2.0", "1.10.0"]);
    // The workspace stops taking 1.10.0 and offers 1.2.0 in its refusal: the follow-up goes at 1.2.0 at once.
    page.replies.push(() => ({ status: 400, body: Buffer.from(JSON.stringify({ success: false, error: "report-version-unsupported", acceptedReportVersions: ["1.2.0"] })) }), page.offer(["1.2.0"]));
    page.put("alpha", 2, { instructions: "You are alpha, edited." });
    await h.source.request();
    await page.reports.when(() => true, 4);
    expect(page.reports.items.map((one) => one.contractVersion)).toEqual(["1.2.0", "1.10.0", "1.10.0", "1.2.0"]);
    expect(h.logs.items).toContainEqual({ event: "page-source-report-failed", reason: "report-refused" });
    await vi.waitFor(() => { expect(h.host.registry().agents.find((entry) => entry.agent.agentId === "alpha")?.agent.status).toBe("disabled"); });
    // A Retry-After holds the next report: one asked for inside it posts nothing. The refused one goes once the
    // 6-second floor after the last report has passed (page-report.ts).
    page.replies.push(() => ({ status: 429, body: Buffer.alloc(0), retryAfterSeconds: 600 }));
    await h.source.report(() => hostSnapshot(h.host.presences));
    await h.logged({ event: "page-source-report-failed", reason: "report-http-429" });
    expect(page.reports.items).toHaveLength(5);
    await h.source.report(() => hostSnapshot(h.host.presences));
    expect(page.reports.items).toHaveLength(5);
  });

  it("runs a page agent bound only by the token the page hands over, and on removal ends that token and its file before the release", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const tokens = fakeTokenPage(engineId, claimKeys.publicKey);
    tokens.mint("delta", delta);
    const page = fakePage(tokens);
    page.put("alpha", 1);
    page.put("delta", 1);
    const h = await pageHost(page, { claimsDir: dir });
    // Opened, confirmed as delta's bot, kept 0600 and acknowledged before the host read it: delta answers with no
    // entry in the bindings file.
    expect(tokens.calls.slice(0, 3)).toEqual(["tokenClaims", "tokenClaim", "tokenAck"]);
    const file = join(dir, "delta.token");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    h.ask(delta, "hello");
    h.ask(alpha, "hello");
    await Promise.all([h.answered("delta"), h.answered("alpha")]);
    await page.reported((one) => seatOf(one, "delta")?.["availability"] === "available" && seatOf(one, "alpha")?.["availability"] === "available");
    // Removed with its logout held: closed at once, the file still there and no release reported until the logout confirms.
    const logout = gate();
    h.control.logout = async () => { logout.enter(); await logout.released; return Response.json({ status: "success" }); };
    page.put("delta", 2, removing(1, 1));
    expect(await h.source.request()).toMatchObject({ outcome: "applied", stopped: 1, retiring: 1 });
    await logout.entered;
    expect(existsSync(file)).toBe(true);
    const removal = (one: Report) => (seatOf(one, "delta")?.["removal"] as { state?: string } | undefined)?.state;
    expect(page.reports.items.some((one) => removal(one) === "release-complete")).toBe(false);
    logout.release();
    await page.reported((one) => removal(one) === "release-complete");
    expect(h.logouts).toEqual([delta.id]);
    expect(existsSync(file)).toBe(false);
    const order = h.logs.items.map((line) => line["event"]).filter((event) => event === "token-agent-retire" || event === "token-claim-removed");
    expect(order).toEqual(["token-agent-retire", "token-claim-removed"]);
    // Alpha, bound by the operator's file, never touched the page's handover and still answers.
    h.ask(alpha, "still there?");
    await h.answered("alpha", 2);
    expect(JSON.stringify(h.logs.items)).not.toContain(delta.token);
  });

  it("removes a removed claimed agent's token file apart from its retirement: a read while it runs, or after it fails, never retires it again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const tokens = fakeTokenPage(engineId, claimKeys.publicKey);
    tokens.mint("delta", delta);
    const page = fakePage(tokens);
    page.put("delta", 1);
    // The first removal of delta's file is held, then fails and leaves the file; the next one goes through as it is.
    const held = gate();
    let removals = 0;
    const h = await pageHost(page, { claimsDir: dir, wrapClaims: (claims) => ({ ...claims, release: async (seatId) => {
      if ((removals += 1) > 1) return claims.release(seatId);
      held.enter();
      await held.released;
      return false;
    } }) });
    const file = join(dir, "delta.token");
    const removal = (one: Report) => (seatOf(one, "delta")?.["removal"] as { state?: string } | undefined)?.state;
    const lines = (event: string) => h.logs.items.filter((line) => line["event"] === event);
    page.put("delta", 2, removing(1, 1));
    expect(await h.source.request()).toMatchObject({ outcome: "applied", stopped: 1, retiring: 1 });
    await held.entered;
    // Read again while the removal runs: the host, which has released delta and forgotten it, is not asked again.
    expect(await h.source.request()).toEqual({ outcome: "applied", version: expect.any(Number) as unknown, started: 0, stopped: 0, updated: 0 });
    expect(existsSync(file)).toBe(true);
    // The removal fails: the next cycle tries the file again, and only the file.
    held.release();
    await page.reported((one) => removal(one) === "release-complete");
    expect(removals).toBe(2);
    expect(existsSync(file)).toBe(false);
    expect(lines("token-agent-retire")).toEqual([{ event: "token-agent-retire", agentId: "delta", outcome: "released", token: "revoked" }]);
    expect(lines("token-claim-removed")).toEqual([{ event: "token-claim-removed", seatId: "delta" }]);
    expect(h.logouts).toEqual([delta.id]);
    // A later read leaves it released and never retires it again.
    await h.source.request();
    expect(lines("token-agent-retire")).toHaveLength(1);
  });

  // A ledger that refused a seat's own renewal would stop every page agent whose token the page renewed while the engine was down.
  it("binds a renewal the page minted while the engine was down: the seat answers and no seat-retired is reported", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
    const first = delta.token;
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); delta.token = first; return Promise.resolve(); });
    const tokens = fakeTokenPage(engineId, claimKeys.publicKey);
    tokens.mint("delta", delta);
    const page = fakePage(tokens);
    page.put("delta", 1);
    const h = await pageHost(page, { claimsDir: dir, ledger: true });
    h.ask(delta, "hello");
    await h.answered("delta");
    await h.close();
    delta.token = "synthetic-delta-token-renewed-0123";
    tokens.mint("delta", delta);
    const again = await pageHost(page, { claimsDir: dir, ledger: true, schema: h.schema });
    // A fresh fake workspace numbers its messages from one again; this one takes the id the first question used.
    again.rc.post(asker.id, "chan-other", "chatter", { live: false });
    again.ask(delta, "hello again");
    await again.answered("delta");
    expect(readFileSync(join(dir, "delta.token"), "utf8")).toBe(`${delta.token}\n`);
    expect(again.logs.items.filter((line) => line["event"] === "token-claim-refused")).toEqual([]);
    expect(JSON.stringify(page.reports.items)).not.toContain("seat-retired");
  });

  // Without the source column, an admin tombstone would be restored as a page seat, reported to the page and released.
  it("keeps an unacknowledged admin tombstone from the page after a restart: not reported, no page entry, still unreleased", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const schema = `page_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const { pool, end } = testPool();
    cleanups.push(end);
    await pool.query(`create schema ${schema}`);
    const places = postgresPlaceStore(pool, schema);
    await places.init();
    await places.retire("admin-x", "bot-admin-1", operation(1), "admin");
    const page = fakePage(fakeTokenPage(engineId, claimKeys.publicKey));
    page.put("alpha", 1);
    const h = await pageHost(page, { claimsDir: dir, ledger: true, schema, places });
    await page.reported((one) => seatOf(one, "alpha") !== undefined);
    expect(page.reports.items.some((one) => seatOf(one, "admin-x") !== undefined)).toBe(false);
    expect(h.host.entries().map((entry) => entry.agent.agentId)).not.toContain("admin-x");
    expect(h.logouts).toEqual([]);
    expect((await pool.query(`select source, released_at from ${schema}.token_agent_retired where agent_id = 'admin-x'`)).rows).toEqual([{ source: "admin", released_at: null }]);
  });

  // The restart's stray-token sweep would remove the file the start reads to log the retiring seat out.
  it("keeps a retiring page seat's token file through the restart's first listing, logs it out and removes it once settled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const schema = `page_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const { pool, end } = testPool();
    cleanups.push(end);
    await pool.query(`create schema ${schema}`);
    const places = postgresPlaceStore(pool, schema);
    await places.init();
    await places.retire("delta", delta.id, operation(1), "page");
    const file = join(dir, "delta.token");
    writeFileSync(file, `${delta.token}\n`, { mode: 0o600 });
    const page = fakePage(fakeTokenPage(engineId, claimKeys.publicKey));
    let afterListing: boolean | undefined;
    const wrapClaims = (claims: TokenClaims): TokenClaims => ({ ...claims, bindings: async (...args) => { const out = await claims.bindings(...args); afterListing ??= existsSync(file); return out; } });
    // The start reads each retiring seat's token: before this fix the first listing removed it and the start failed.
    let failed: unknown;
    const h = await pageHost(page, { claimsDir: dir, ledger: true, schema, places, wrapClaims }).catch((error: unknown) => { failed = error; return undefined; });
    expect([afterListing, failed]).toEqual([true, undefined]);
    if (h === undefined) return;
    await vi.waitFor(async () => {
      expect((await pool.query(`select released_at is not null as released from ${schema}.token_agent_retired where agent_id = 'delta'`)).rows).toEqual([{ released: true }]);
    }, { timeout: 10_000 });
    expect(h.logouts).toEqual([delta.id]);
    expect(existsSync(file)).toBe(false);
  });

  // Read as a page claim's mark, a file agent's own token in the claim folder would hold the agent and be swept.
  it("runs a file agent whose own token sits in the claim folder across a restart: not held, its file kept", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const file = join(dir, "alpha.token");
    writeFileSync(file, `${alpha.token}\n`, { mode: 0o600 });
    const page = fakePage(fakeTokenPage(engineId, claimKeys.publicKey));
    page.put("alpha", 1);
    let failed: unknown;
    const h = await pageHost(page, { claimsDir: dir, ledger: true, bound: ["alpha"], ownToken: ["alpha"] }).catch((error: unknown) => { failed = error; return undefined; });
    expect(failed).toBeUndefined();
    if (h === undefined) return;
    expect(h.logs.items.filter((line) => line["event"] === "token-agent-file-entry-held")).toEqual([]);
    h.ask(alpha, "hello");
    await h.answered("alpha");
    expect(existsSync(file)).toBe(true);
  });

  // A file entry the ledger holds but still in the file-bound set would keep the page seat with its id from ever binding.
  it("holds a file entry whose id a page seat used, out of the file-bound set, and the page seat binds and answers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const schema = `page_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const { pool, end } = testPool();
    cleanups.push(end);
    await pool.query(`create schema ${schema}`);
    const places = postgresPlaceStore(pool, schema);
    await places.init();
    await pool.query(`insert into ${schema}.token_agent_ids values ('alpha', 'page', $1, now())`, [alpha.id]);
    const tokens = fakeTokenPage(engineId, claimKeys.publicKey);
    tokens.mint("alpha", alpha);
    const page = fakePage(tokens);
    page.put("alpha", 1);
    const h = await pageHost(page, { claimsDir: dir, ledger: true, schema, places, bound: ["alpha"] });
    expect(h.logs.items).toContainEqual({ event: "token-agent-file-entry-held", agentId: "alpha", reason: "agent-id-retired" });
    expect(tokens.calls).toContain("tokenClaim");
    h.ask(alpha, "hello");
    await h.answered("alpha");
    expect(h.host.entries().find((entry) => entry.agent.agentId === "alpha")?.tokenFile).toBe(join(dir, "alpha.token"));
  });

  it("runs a claimed agent again on the page's replacement token once its old token was refused and stored as needing one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
    const first = delta.token;
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); delta.token = first; return Promise.resolve(); });
    const tokens = fakeTokenPage(engineId, claimKeys.publicKey);
    tokens.mint("delta", delta);
    const page = fakePage(tokens);
    page.put("delta", 1);
    const h = await pageHost(page, { claimsDir: dir });
    // The workspace ends delta's token: the next call answers 401, and the agent stores needs-token and stops.
    delta.token = "synthetic-delta-token-replaced-0123";
    h.ask(delta, "hello");
    await h.host.presences.get("delta")?.finished;
    expect(await h.store.tokenState("delta")).toBe("needs-token");
    // The page hands a replacement over: confirmed and kept, present is fenced and written, and the agent starts on the next read.
    tokens.mint("delta", delta);
    await h.source.request();
    expect(await h.store.tokenState("delta")).toBe("present");
    expect(h.host.presences.get("delta")?.state.stopped).toBe(true);
    await h.source.request();
    expect(await h.store.tokenState("delta")).toBe("present");
    expect(h.logs.items.filter((line) => line["event"] === "token-agent-started" && line["agentId"] === "delta")).toHaveLength(2);
    h.ask(delta, "hello again");
    await h.answered("delta");
  });

  it("keeps a replacement present when an old presence's reconnect 401 or in-flight needs-token write lands across renewal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
    const first = delta.token;
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); delta.token = first; return Promise.resolve(); });
    const tokens = fakeTokenPage(engineId, claimKeys.publicKey);
    tokens.mint("delta", delta);
    const page = fakePage(tokens);
    page.put("delta", 1);
    const h = await pageHost(page, { claimsDir: dir });
    // Part 1: hold the old presence's untracked reconnect /api/v1/me across seat renewal without awaiting its finished.
    const heldMe = h.holdMe(first);
    h.rc.dropLive();
    await heldMe.held.entered;
    delta.token = "synthetic-delta-token-second-0123";
    tokens.mint("delta", delta);
    await h.source.request();
    await h.source.request();
    expect(heldMe.signal?.aborted).toBe(true);
    // Release the old /me now that the replacement is listening: it answers 401, yet must not touch state or log needs-token.
    heldMe.held.release();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(await h.store.tokenState("delta")).toBe("present");
    expect(h.logs.items.filter((line) => line["event"] === "token-agent-needs-token" && line["agentId"] === "delta")).toHaveLength(0);
    expect(h.host.presences.get("delta")?.state).toMatchObject({ listening: true, stopped: false, tokenState: "present" });
    h.ask(delta, "after late 401");
    await h.answered("delta");
    // Part 2: hold an already-dispatched needs-token SQL write across renewal without awaiting the old presence's finished.
    const heldWrite = h.holdNeedsToken("delta");
    delta.token = "synthetic-delta-token-third-01234";
    h.ask(delta, "triggers 401");
    await heldWrite.entered;
    tokens.mint("delta", delta);
    const renewal = h.source.request();
    await h.logged({ event: "token-claim-bound", seatId: "delta" }, 3);
    await new Promise((resolve) => setTimeout(resolve, 25));
    heldWrite.release();
    await renewal;
    await h.source.request();
    expect(await h.store.tokenState("delta")).toBe("present");
    h.ask(delta, "after delayed write");
    await h.answered("delta", 2);
    // An unchanged revoked token still records needs-token and keeps the seat stopped across later reads.
    delta.token = "synthetic-delta-token-revoked-012";
    h.ask(delta, "revoked");
    await h.host.presences.get("delta")?.finished;
    expect(await h.store.tokenState("delta")).toBe("needs-token");
    await h.source.request();
    expect(await h.store.tokenState("delta")).toBe("needs-token");
    expect(h.host.presences.get("delta")?.state.stopped).toBe(true);
  });

  const credentialed = ["github_search_issues", "jira_search"];
  function credentialPage(stock = false) {
    const claimsDir = mkdtempSync(join(tmpdir(), "token-page-groups-"));
    cleanups.push(() => { rmSync(claimsDir, { recursive: true, force: true }); return Promise.resolve(); });
    const tokens = fakeTokenPage(engineId, claimKeys.publicKey);
    return { page: fakePage(tokens), tokens, claimsDir, extraTools: stock ? ["github_search_issues"] : credentialed };
  }

  it.each([true, false])("keeps a declared free seat's GitHub grant alone through claim (stock tools %s)", async (stock) => {
    const { page, tokens, ...options } = credentialPage(stock);
    const h = await pageHost(page, {
      ...options, ...(!stock ? { pageSettings: { pageCredentialGroups: ["jira"] } } : {}), roomCeiling: ["room-a", "room-b"],
      freeSeats: [{ seatId: "delta", botUserId: delta.id, credentialGroups: ["github"] }],
    });
    const initial = await page.reported((one) => one.contractVersion === "1.10.0" && seatOf(one, "delta")?.["state"] === "provisioned");
    if (!stock) expect(initial.capacity?.defaultAllowedTools).toContain("jira_search");
    expect(seatOf(initial, "delta")).toMatchObject({ availability: "unavailable", reason: "seat-provisioned", acceptedVersion: 0, poisonFloor: 0, identity120Seen: false, admittedQuestionSeen: false });
    tokens.mint("delta", delta);
    page.put("delta", 1, { tools: ["docs_read", "github_search_issues"], chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["room-a"] } });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", started: 1 });
    expect(h.logs.items.filter((line) => line["event"] === "page-source-entry-refused")).toEqual([]);
    const live = await page.reported((one) => one.contractVersion === "1.10.0" && seatOf(one, "delta")?.["availability"] === "available");
    expect(seatOf(live, "delta")).toMatchObject({ state: "claimed", reason: "ready", acceptedVersion: 1 });
    for (const report of [initial, live]) {
      expect(report.catalogue?.tools).toContain("github_search_issues");
      expect(report.setup?.credentialGroups).toContainEqual({ group: "github", status: "open", exclusionsApplied: false });
      const seats = report.seats.filter((seat) => seat["seatId"] === "delta");
      expect(seats).toMatchObject([{ botId: delta.id, allowedTools: expect.arrayContaining(["github_search_issues"]) as unknown }]);
      expect(seats[0]).not.toHaveProperty("allowedRooms");
      expect(seats[0]?.["allowedTools"]).not.toContain("jira_search");
    }
    h.ask(delta, "hello after claim", "room-a");
    await h.answered("delta");
  });

  async function claimedPage(pageSettings: PageSettings = {}) {
    const { page, tokens, ...options } = credentialPage();
    tokens.mint("delta", delta);
    page.put("alpha", 1);
    page.put("delta", 1, { tools: ["docs_read", ...credentialed] });
    const h = await pageHost(page, { ...options, pageSettings });
    const report = await page.reported((one) => one.contractVersion === "1.10.0" && seatOf(one, "delta")?.["acceptedVersion"] === 1 &&
      (pageSettings.pageCredentialGroups === undefined ? seatOf(one, "delta")?.["state"] === "claimed" : seatOf(one, "delta")?.["availability"] === "available"));
    return { page, h, report };
  }

  it("refuses credentialed tools when the page setting is absent", async () => {
    const { report } = await claimedPage();
    expect(seatOf(report, "delta")).toMatchObject({ availability: "unavailable", reason: "tool-not-allowed" });
    expect(report).toHaveProperty("capacity.defaultAllowedTools", [...tokenTestTeam(credentialed).tools].sort());
    expect(seatOf(report, "delta")?.["allowedTools"]).not.toContain("github_search_issues");
  });

  it("offers GitHub and Jira to page agents and their model without widening file agents", async () => {
    const { h, report } = await claimedPage({ pageCredentialGroups: ["github", "jira"] });
    expect(report.capacity?.newAgentAllowedTools).toEqual(expect.arrayContaining(credentialed));
    expect(seatOf(report, "delta")?.["allowedTools"]).toEqual(expect.arrayContaining(credentialed));
    for (const tool of credentialed) expect(seatOf(report, "alpha")?.["allowedTools"]).not.toContain(tool);
    h.ask(delta, "find the issue");
    await h.answered("delta");
    expect(h.built.flatMap((one) => one.model.tools)).toContainEqual(expect.arrayContaining(credentialed.map((name) => expect.objectContaining({ name }) as unknown)));
  });

  it("refuses a cached page agent when a reload removes its Jira grant", async () => {
    const settings = { version: 1, pageCredentialGroups: ["github", "jira"] };
    const { h, page, report } = await claimedPage(settings);
    expect(report.capacity?.newAgentAllowedTools).toEqual(expect.arrayContaining(credentialed));
    page.heads.set("delta", { version: 1 }); // No new body to decode. Only the cached grant can change.
    settings.version = 2;
    settings.pageCredentialGroups = ["github"];
    await h.source.request();
    expect(h.host.entries().find((entry) => entry.agent.agentId === "delta")?.agent.status).toBe("refused");
    const closed = await page.reported((one) => one.contractVersion === "1.10.0" && seatOf(one, "delta")?.["reason"] === "seat-tool-needs-credential-fence");
    expect(closed.capacity?.newAgentAllowedTools).toContain("github_search_issues");
    expect(closed.capacity?.newAgentAllowedTools).not.toContain("jira_search");
    expect(seatOf(closed, "delta")).toMatchObject({ acceptedVersion: 1, availability: "unavailable", reason: "seat-tool-needs-credential-fence" });
  });

  it("reports admittedQuestionSeen truthfully across listening, refused, failed, completed, retired and free seats", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    const h = await pageHost(page, {
      freeSeats: [{ seatId: "delta", botUserId: delta.id, credentialGroups: [] }],
      steps: [{ error: "synthetic provider failure" }, { text: "Synthetic proved answer." }],
    });
    // Brand-new listening agent and declared free seat both start unproved, with identity120Seen kept false.
    const initial = await page.reported((one) => one.contractVersion === "1.10.0" && seatOf(one, "alpha")?.["availability"] === "available");
    expect(seatOf(initial, "alpha")).toMatchObject({ availability: "available", acceptedVersion: 1, admittedQuestionSeen: false, identity120Seen: false });
    expect(seatOf(initial, "delta")).toMatchObject({ state: "provisioned", admittedQuestionSeen: false, identity120Seen: false });
    // A refused question (unlisted room) never marks admittedQuestionSeen.
    h.ask(alpha, "from unlisted room", "chan-other");
    await h.logged({ event: "token-agent-refused", agentId: "alpha", reason: "room-not-listed" });
    await h.source.report(() => hostSnapshot(h.host.presences));
    expect(seatOf(page.reports.items.at(-1)!, "alpha")).toMatchObject({ availability: "available", admittedQuestionSeen: false, identity120Seen: false });
    // A failed answer (FailureCategory !== undefined) never marks admittedQuestionSeen.
    h.ask(alpha, "triggers model failure");
    await Promise.all([h.logged({ event: "failed", agentId: "alpha" }), h.answered("alpha", 1)]);
    await h.source.report(() => hostSnapshot(h.host.presences));
    expect(seatOf(page.reports.items.at(-1)!, "alpha")).toMatchObject({ availability: "available", admittedQuestionSeen: false, identity120Seen: false });
    // A completed real answer immediately triggers a report with admittedQuestionSeen true (and identity120Seen false).
    h.ask(alpha, "real question");
    await h.answered("alpha", 2);
    const proved = await page.reported((one) => seatOf(one, "alpha")?.["admittedQuestionSeen"] === true);
    expect(seatOf(proved, "alpha")).toMatchObject({ availability: "available", reason: "ready", acceptedVersion: 1, admittedQuestionSeen: true, identity120Seen: false });
    expect(seatOf(proved, "delta")).toMatchObject({ state: "provisioned", admittedQuestionSeen: false, identity120Seen: false });
    // Retiring a previously proved seat reports admittedQuestionSeen false again.
    page.put("alpha", 2, removing(1, 1));
    await h.source.request();
    const released = await page.reported((one) => (seatOf(one, "alpha")?.["removal"] as { state?: string } | undefined)?.state === "release-complete");
    expect(seatOf(released, "alpha")).toMatchObject({ state: "retired", admittedQuestionSeen: false, identity120Seen: false });
    expect(seatOf(released, "delta")).toMatchObject({ state: "provisioned", admittedQuestionSeen: false, identity120Seen: false });
  });

  it("persists admittedQuestionSeen in Postgres across restart on the first report while an unanswered sibling stays false", async () => {
    const page1 = fakePage();
    page1.put("alpha", 1);
    page1.put("beta", 1);
    const h1 = await pageHost(page1);
    h1.ask(alpha, "prove alpha before restart");
    await h1.answered("alpha");
    await page1.reported((one) => seatOf(one, "alpha")?.["admittedQuestionSeen"] === true);
    expect(seatOf(page1.reports.items.at(-1)!, "beta")).toMatchObject({ availability: "available", admittedQuestionSeen: false, identity120Seen: false });
    const sharedSchema = h1.schema;
    await h1.close();

    // Fresh host against the same Postgres schema: first listening report keeps alpha proved without another answer, while beta stays false.
    const page2 = fakePage();
    page2.put("alpha", 1);
    page2.put("beta", 1);
    const h2 = await pageHost(page2, { schema: sharedSchema });
    const firstReport = page2.reports.items[0];
    const negotiatedReport = page2.reports.items[1];
    expect(firstReport?.contractVersion).toBe("1.2.0");
    expect(negotiatedReport?.contractVersion).toBe("1.10.0");
    expect(seatOf(firstReport!, "alpha")).toMatchObject({ availability: "unavailable" });
    expect(seatOf(firstReport!, "beta")).toMatchObject({ availability: "unavailable" });
    expect(seatOf(negotiatedReport!, "alpha")).toMatchObject({ availability: "available", acceptedVersion: 1, admittedQuestionSeen: true, identity120Seen: false });
    expect(seatOf(negotiatedReport!, "beta")).toMatchObject({ availability: "available", acceptedVersion: 1, admittedQuestionSeen: false, identity120Seen: false });
    expect(h2.built.every((one) => one.model.calls() === 0)).toBe(true);
  });

  it("keeps admittedQuestionSeen false when the model succeeds but final reply delivery fails", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    const h = await pageHost(page);
    h.control.update = () => Promise.resolve(Response.json({ status: "error" }, { status: 502 }));
    h.ask(alpha, "answer whose final delivery fails");
    await Promise.all([h.answered("alpha"), h.logged({ event: "reply-undelivered", agentId: "alpha" })]);
    await Promise.all(h.turns.values());
    await h.source.report(() => hostSnapshot(h.host.presences));
    expect(h.built[0]?.model.calls()).toBe(1);
    expect(h.logs.items.some((line) => line["event"] === "failed" && line["agentId"] === "alpha")).toBe(false);
    expect(seatOf(page.reports.items.at(-1)!, "alpha")).toMatchObject({ availability: "available", admittedQuestionSeen: false, identity120Seen: false });
    expect(await h.store.admittedQuestionSeen("alpha")).toBe(false);
  });

  it("preserves admittedQuestionSeen when concurrent token renewal advances the epoch before the first answer finishes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
    const first = delta.token;
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); delta.token = first; return Promise.resolve(); });
    const tokens = fakeTokenPage(engineId, claimKeys.publicKey);
    tokens.mint("delta", delta);
    const page = fakePage(tokens);
    page.put("delta", 1);
    const h = await pageHost(page, { claimsDir: dir });
    const held = h.holdModel();
    h.ask(delta, "first answer overlapping renewal");
    await held.entered;
    // Renewal calls host.tokenState.setTokenState("delta", "present") during bind(), before head reads and stop.
    tokens.mint("delta", delta);
    page.onHead.set("delta", async () => { held.release(); await Promise.all(h.turns.values()); });
    expect(await h.source.request()).toMatchObject({ outcome: "applied", stopped: 1 });
    expect(await h.store.admittedQuestionSeen("delta")).toBe(true);
    expect(h.host.presences.get("delta")?.state.stopped).toBe(true);
    await page.reported((one) => seatOf(one, "delta")?.["availability"] === "unavailable");
    const beforeStart = page.reports.items.length;
    expect(await h.source.request()).toMatchObject({ outcome: "applied", started: 1 });
    const replaced = await page.reported((one) => page.reports.items.indexOf(one) >= beforeStart && seatOf(one, "delta")?.["availability"] === "available");
    expect(seatOf(replaced, "delta")).toMatchObject({ availability: "available", acceptedVersion: 1, admittedQuestionSeen: true, identity120Seen: false });
    expect(h.built.at(-1)?.model.calls()).toBe(0);
  });

  it("keeps admittedQuestionSeen false when persistence rejects, recovers via bounded retry without another question, and hydrates after restart", async () => {
    const page1 = fakePage();
    page1.put("alpha", 1);
    let dbDown = true;
    const h1 = await pageHost(page1, {
      wrapDb: (db) => ({
        query: (text, values) => {
          if (dbDown && text.includes("admitted_question_seen") && text.startsWith("insert")) return Promise.reject(new Error("synthetic transient db write failure"));
          return db.query(text, values);
        },
      }),
    });
    h1.ask(alpha, "first answer during db outage");
    await Promise.all([h1.answered("alpha"), h1.logged({ event: "token-agent-admitted-state-failed", agentId: "alpha", error: "Error" })]);
    await Promise.all(h1.turns.values());
    await h1.source.report(() => hostSnapshot(h1.host.presences));
    expect(seatOf(page1.reports.items.at(-1)!, "alpha")).toMatchObject({ availability: "available", admittedQuestionSeen: false, identity120Seen: false });
    expect(await h1.store.admittedQuestionSeen("alpha")).toBe(false);
    // DB recovers: bounded retry persists true and triggers an immediate report without any second question.
    dbDown = false;
    const proved = await page1.reported((one) => seatOf(one, "alpha")?.["admittedQuestionSeen"] === true);
    expect(seatOf(proved, "alpha")).toMatchObject({ availability: "available", acceptedVersion: 1, admittedQuestionSeen: true, identity120Seen: false });
    expect(await h1.store.admittedQuestionSeen("alpha")).toBe(true);
    expect(h1.built.reduce((sum, one) => sum + one.model.calls(), 0)).toBe(1);
    const sharedSchema = h1.schema;
    await h1.close();
    // Restart hydrates true from Postgres on the first listening report with zero new model calls.
    const page2 = fakePage();
    page2.put("alpha", 1);
    const h2 = await pageHost(page2, { schema: sharedSchema });
    expect(seatOf(page2.reports.items[1]!, "alpha")).toMatchObject({ availability: "available", acceptedVersion: 1, admittedQuestionSeen: true, identity120Seen: false });
    expect(h2.built.every((one) => one.model.calls() === 0)).toBe(true);
  });
});

/** A copy of this checkout's engine with the synthetic Ledger team beside its own, which needs no credential and no skills. */
function withLedger(root: string, copy: string): string {
  // The start reads the relay app manifest at tools/token-app/app.json (service/startup.ts).
  for (const path of ["service", "teams", "package.json", "version.txt", "CHANGELOG.md", join("tools", "token-app", "app.json")]) cpSync(join(root, path), join(copy, path), { recursive: true });
  cpSync(join(root, "service", "test", "teams", "ledger"), join(copy, "teams", "ledger"), { recursive: true });
  rmSync(join(copy, "teams", "ledger", "skills.json"), { force: true });
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"));
  return copy;
}

const listening = (server: Server) => new Promise<number>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve((server.address() as AddressInfo).port); }); });

describe("the token host's start", () => {
  it("refuses a removal from before the start whose binding names another team, before any token file is read or ended", async () => {
    const release = withLedger(join(import.meta.dirname, "..", ".."), mkdtempSync(join(tmpdir(), "token-start-release-")));
    const files = mkdtempSync(join(tmpdir(), "token-start-files-"));
    const page = fakePage();
    // Beta's removal began while the engine was stopped; its binding names another team, and its token file does not exist.
    page.put("beta", 2, removing(1, 1));
    let headReads = 0;
    page.onHead.set("beta", () => { headReads += 1; });
    let origin = "";
    const https = await mcpReceiver((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      request.on("end", () => {
        const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, String(value)]));
        void page.execute({ method: request.method === "POST" ? "POST" : "GET", url: `${origin}${request.url ?? ""}`, headers, body: Buffer.concat(chunks), timeoutMs: 5_000, maxResponseBytes: 1_000_000, redirect: "error" })
          .then((answer) => { response.writeHead(answer.status, { "content-type": "application/json" }).end(answer.body); });
      });
    });
    origin = https.origin;
    const workspace: string[] = [];
    const rc = createHttpServer((request, response) => { workspace.push(request.url ?? ""); response.writeHead(404).end(); });
    const rcPort = await listening(rc);
    cleanups.push(async () => {
      await Promise.all([new Promise((resolve) => https.server.close(resolve)), new Promise((resolve) => rc.close(resolve))]);
      for (const dir of [release, files]) rmSync(dir, { recursive: true, force: true });
    });
    const file = (name: string, text: string | Buffer) => { writeFileSync(join(files, name), text, { mode: 0o600 }); return join(files, name); };
    const agent = { agentId: "beta", userId: beta.id, username: beta.username, ownerUserId: "owner-1", status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "qa", flushMs: 250, maxEditsPerTurn: 3 } };
    const rcUrl = `http://127.0.0.1:${String(rcPort)}`;
    const database = process.env["AGENT_CORE_TEST_DATABASE_URL"] ?? "postgres://db.invalid/agent";
    const schema = `page_team_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const child = spawn(process.execPath, ["service/token-agent/main.ts"], {
      cwd: release, stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env["PATH"] ?? "", NODE_EXTRA_CA_CERTS: file("ca.pem", https.ca), AGENT_CORE_TEAM: "ledger", AGENT_CORE_SKILLS_DIR: join(files, "no-skills"),
        AGENT_CORE_DATABASE_URL: database, TOKEN_AGENT_SCHEMA: schema, AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
        // Priced, so a start without the team check goes on to read the token files.
        AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION: "1", AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION: "1", AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION: "1", AGENT_CORE_USAGE_CURRENCY: "USD", AGENT_CORE_USAGE_MONTHLY_BUDGET: "10",
        TOKEN_AGENT_RC_URL: rcUrl, TOKEN_AGENT_RC_PLAIN_HTTP: rcUrl, TOKEN_AGENT_REGISTRY: file("bindings.json", JSON.stringify({ agents: [{ agent, tokenFile: join(files, "beta-token-absent") }] })),
        TOKEN_AGENT_PAGE_URL: origin, TOKEN_AGENT_PAGE_ENGINE_ID: engineId, TOKEN_AGENT_PAGE_WORKSPACE_ID: "workspace-1", TOKEN_AGENT_PAGE_TOKEN_FILE: file("page-token", "synthetic-page-bearer-0123456789"),
      },
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    const code = await new Promise<number | null>((resolve) => { child.on("exit", resolve); });
    if (process.env["AGENT_CORE_TEST_DATABASE_URL"] !== undefined) {
      const pool = new pg.Pool({ connectionString: database });
      await pool.query(`drop schema if exists "${schema}" cascade`);
      await pool.end();
    }
    const lines = output.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(code).toBe(1);
    expect(lines.filter((line) => line["event"] === "token-agent-startup-failed")).toEqual([expect.objectContaining({ step: "database", errorClass: "Error" })]);
    // The lock is held before the page is read. The page named beta removing, then the team check stopped the start
    // before any token file was read (`secrets`), and the workspace was never called.
    expect([headReads, lines.filter((line) => String(line["event"]).startsWith("page-source-")).length]).toEqual([1, 0]);
    expect(workspace).toEqual([]);
  }, 60_000);
});

describe("retirement tombstones before a head is admitted", () => {
  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>) => { logs.push(line); };
  const hostTeam = tokenTestTeam();
  const bindings = parseRegistry({ agents: [{
    agent: { agentId: "alpha", userId: alpha.id, username: alpha.username, ownerUserId: "owner-1", status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: hostTeam.name } },
    tokenFile: "/run/secrets/alpha",
  }] });
  const places = (over: Partial<PlaceStore>): PlaceStore => ({
    init: () => Promise.resolve(), boundIds: () => Promise.resolve(new Set()), remember: () => Promise.resolve(true),
    isRetired: () => Promise.resolve(false), retire: () => Promise.resolve(true), markReleased: () => Promise.resolve(true), markAcked: () => Promise.resolve(true),
    unacked: () => Promise.resolve([]), readPeer: () => Promise.resolve(undefined), writePeer: () => Promise.resolve(true), ...over,
  });
  const sourceFor = (page: ReturnType<typeof fakePage>, store: PlaceStore, extra: { gate?: boolean; claims?: boolean; tokenFile?: boolean } = {}) => {
    const order: string[] = [];
    const wrapped: PlaceStore = {
      ...store,
      unacked: () => { order.push("unacked"); return store.unacked(); },
      isRetired: (agentId) => { order.push(`isRetired:${agentId}`); return store.isRetired(agentId); },
    };
    const reads = createPageReadBudget({ readsPerMinute: 180, log });
    const source = pageRegistrySource({
      bindings, client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
      refusal: () => undefined, log, reads, places: wrapped,
      ...(extra.tokenFile === true ? { tokenFile: () => import.meta.filename, envRooms: ["chan-listed"] } : {}),
      ...(extra.gate === true ? { gate: { prepare: (view) => { order.push(`prepare:${String(view.retiringKept)}`); }, addsRow: () => true, decide: () => Promise.resolve(undefined), peekRefusals: () => [], acknowledgeRefusals: () => undefined, pruneRefusals: () => undefined, refuse: () => undefined, release: () => undefined, hold: () => true, settle: () => undefined } } : {}),
      ...(extra.claims === true ? { claims: { bindings: () => Promise.resolve({ entries: [], renewed: new Set<string>() }), listing: () => new Set<string>(), pending: () => false, release: () => Promise.resolve(true), restore: () => Promise.resolve(), setRooms: () => undefined } } : {}),
    });
    return { source, order };
  };

  afterEach(() => { logs.length = 0; });

  it("waits for a fresh 1.10.0 offer even after a compatible restart and recovers on upgrade", async () => {
    const page = fakePage(undefined, ["1.9.1", "1.2.0"]);
    page.put("alpha", 1);
    const source = pageRegistrySource({
      bindings, client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
      refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 180, log }), peer: legacyPeer(["1.10.0"]),
    });
    const initial = await source.initial();
    expect(initial.agents[0]?.agent.status).toBe("disabled");
    const stop = new AbortController();
    const changes = events<Registry>();
    const watched = source.watch((next) => {
      if (next) changes.push(next);
      return Promise.resolve({ outcome: "applied", version: next?.version ?? 1, started: 1, stopped: 0, updated: 0 });
    }, stop.signal);
    const clock = vi.spyOn(Date, "now");
    try {
      const report = () => source.report(() => ({ listening: false, agents: [] }));
      await report();
      expect(source.pageUpdateRequired()).toBe(true);
      expect(logs.filter((line) => line["event"] === "page-update-required")).toEqual([{ event: "page-update-required", highestOffered: "1.9.1" }]);
      expect(page.reports.items.at(-1)).toMatchObject({ contractVersion: "1.9.1", seats: [
        { availability: "unavailable", advice: "Update the AI agents page to report contract 1.10.0." },
      ] });
      page.replies.push(page.offer(["1.10.0"]), page.offer(["1.10.0"]));
      clock.mockReturnValue(Date.now() + 20_000);
      await report();
      expect((await changes.when(() => true)).agents[0]?.agent.status).toBe("active");
      expect(source.pageUpdateRequired()).toBe(false);
    } finally { clock.mockRestore(); stop.abort(); await watched; }
  });

  it("checks a static free seat and a claimed seat before its first head without reserving either", async () => {
    const page = fakePage();
    const source = pageRegistrySource({
      bindings: { ...bindings, freeSeats: [{ seatId: "spare", botUserId: delta.id, credentialGroups: [] }] },
      client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
      refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 180, log }),
      ids: {
        admitFile: (entries) => Promise.resolve({ kept: [...entries], held: new Map() }),
        retireFiles: () => Promise.resolve(true), pageBots: () => Promise.resolve(new Map([["retry", "bot-retry"]])),
      },
    });
    await source.initial();
    for (const id of ["spare", "alpha", "retry"]) {
      expect(await source.checkEntry(id, record(id, 1), engineId)).toEqual({ outcome: "ok" });
      expect(await source.checkEntry(id, record(id, 2), engineId)).toMatchObject({ reason: "unknown-agent" });
    }
  });

  it("restores unacked tombstones before the gate counts them and does not fetch those heads", async () => {
    const page = fakePage();
    page.put("alpha", 4);
    let heads = 0;
    page.onHead.set("alpha", () => { heads += 1; });
    const { source, order } = sourceFor(page, places({
      unacked: () => Promise.resolve([
        { agentId: "alpha", botUserId: alpha.id, operationId: operation(1), releasedAt: undefined, releaseAckedAt: undefined },
        { agentId: "restored", botUserId: "bot-restored-1", operationId: operation(2), releasedAt: undefined, releaseAckedAt: undefined },
      ]),
    }), { gate: true, claims: true, tokenFile: true });
    const registry = await source.initial();
    expect(order[0]).toBe("unacked");
    expect(order).toContain("prepare:2");
    expect(order.some((line) => line.startsWith("isRetired:"))).toBe(false);
    expect(heads).toBe(0);
    expect(registry.agents.map((entry) => entry.agent.agentId)).not.toContain("alpha");
    expect(registry.retiring?.map((entry) => entry.agent.agentId).sort()).toEqual(["alpha", "restored"]);
  });

  it("refuses a published head when Postgres already has the tombstone, and fails closed when the table cannot be read", async () => {
    const published = () => { const page = fakePage(); page.put("alpha", 3); return page; };
    const retiredPage = published();
    let retiredHeads = 0;
    retiredPage.onHead.set("alpha", () => { retiredHeads += 1; });
    const retired = await sourceFor(retiredPage, places({ isRetired: () => Promise.resolve(true) })).source.initial();
    expect(retiredHeads).toBe(0);
    expect(retired.agents.map((entry) => entry.agent.agentId)).not.toContain("alpha");
    expect(retired.retiring?.map((entry) => entry.agent.agentId)).toEqual(["alpha"]);
    const closedPage = published();
    let closedHeads = 0;
    closedPage.onHead.set("alpha", () => { closedHeads += 1; });
    const closed = await sourceFor(closedPage, places({ isRetired: () => Promise.resolve("unavailable") })).source.initial();
    expect(closedHeads).toBe(0);
    expect(closed.agents.find((entry) => entry.agent.agentId === "alpha")).toMatchObject({ profile: undefined, agent: { status: "disabled" } });
    expect(closed.retiring ?? []).toEqual([]);
    expect(logs.filter((line) => line["event"] === "page-source-entry-refused" && line["reason"] === "retired-store-unavailable")).toEqual([
      { event: "page-source-entry-refused", agentId: "alpha", reason: "retired-store-unavailable" },
    ]);
  });

  it("keeps a failed tombstone paused across a later head and a rejudge, then retires once the write lands", async () => {
    const page = fakePage();
    page.put("alpha", 2, removing(1, 1));
    let heads = 0;
    const arm = (): void => { page.onHead.set("alpha", () => { heads += 1; arm(); }); };
    arm();
    let land = false;
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      const { source } = sourceFor(page, places({ retire: () => Promise.resolve(land) }));
      const first = await source.initial();
      expect(heads).toBe(1);
      expect(first.held).toEqual(["alpha"]);
      page.put("alpha", 3);
      await source.request();
      await source.reevaluate();
      expect(heads).toBe(1);
      await source.report(() => ({ listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }] }));
      expect(seatOf(page.reports.items.at(-1)!, "alpha")).toMatchObject({ availability: "unavailable", reason: "retired-store-unavailable" });
      land = true;
      await source.request();
      expect(heads).toBe(1);
      skew += 20_000;
      await source.report(() => ({ listening: false, agents: [] }));
      expect(seatOf(page.reports.items.at(-1)!, "alpha")).toMatchObject({
        state: "removing", reason: "seat-removing", removal: { state: "removing", operationId: operation(1) },
      });
    } finally { clock.mockRestore(); }
  });

  it("rejects startup when unacked tombstones cannot be read", async () => {
    const page = fakePage();
    const { source } = sourceFor(page, places({ unacked: () => Promise.reject(new Error("relation missing")) }));
    await expect(source.initial()).rejects.toThrow(new Error("token-agent-retired-store-unavailable"));
  });

  it("acknowledges release-complete seats after a later empty reply and does not replay them", async () => {
    const page = fakePage();
    const offer = (heads: string[]) => () => ({ status: 200, body: Buffer.from(JSON.stringify({ success: true, acceptedReportVersions: ["1.8.0"], heads })) });
    page.replies.push(offer(["alpha", "gone-seat"]), offer(["alpha", "gone-seat"]));
    const acked: string[] = [];
    let failAck = true;
    let rows = [
      { agentId: "alpha", botUserId: alpha.id, operationId: operation(1), releasedAt: "2026-12-02T00:00:00.000Z", releaseAckedAt: undefined },
      { agentId: "gone-seat", botUserId: "bot-gone-1", operationId: operation(2), releasedAt: "2026-12-02T00:00:00.000Z", releaseAckedAt: undefined },
    ];
    const store = places({
      unacked: () => Promise.resolve(rows),
      isRetired: () => Promise.resolve(false),
      markAcked: (agentId) => {
        if (failAck && agentId === "gone-seat") { failAck = false; return Promise.resolve(false); }
        acked.push(agentId);
        rows = rows.filter((row) => row.agentId !== agentId);
        return Promise.resolve(true);
      },
    });
    const gate = createClaimGate(store);
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      const opened = pageRegistrySource({
        bindings, client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
        refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 180, log }), places: store, gate, operatorMaxPlaces: 1,
        tokenFile: () => import.meta.filename, envRooms: ["chan-listed"],
        peer: { ...legacyPeer(["1.2.0"]) },
        claims: { bindings: () => Promise.resolve({ entries: [], renewed: new Set<string>() }), listing: () => new Set<string>(), pending: () => false, release: () => Promise.resolve(true), restore: () => Promise.resolve(), setRooms: () => undefined },
      });
      const first = await opened.initial();
      expect(first.agents.map((entry) => entry.agent.agentId)).not.toContain("alpha");
      expect(first.agents.map((entry) => entry.agent.agentId)).not.toContain("gone-seat");
      expect(first.retiring ?? []).toEqual([]);
      expect(await gate.decide({ seatId: "fresh-seat", botUserId: "bot-fresh-1", claimId: "claim-1" }, 0)).toBeUndefined();
      expect(await gate.decide({ seatId: "another-seat", botUserId: "bot-fresh-2", claimId: "claim-2" }, 1)).toBe("capacity-full");
      await opened.report(() => ({ listening: false, agents: [] }));
      expect(page.reports.items.some((one) => one.seats.some((seat) => (seat["removal"] as { state?: string } | undefined)?.state === "release-complete"))).toBe(true);
      expect(acked).toEqual([]);
      const beforeAck = pageRegistrySource({
        bindings, client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
        refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 180, log }), places: store,
        tokenFile: () => import.meta.filename, envRooms: ["chan-listed"],
      });
      expect((await beforeAck.initial()).agents.map((entry) => entry.agent.agentId)).not.toContain("alpha");
      skew += 20_000;
      page.replies.push(offer([]));
      await opened.report(() => ({ listening: false, agents: [] }));
      await opened.request();
      expect(acked.sort()).toEqual(["alpha", "gone-seat"]);
      expect(logs.filter((line) => line["reason"] === "release-ack-failed")).toEqual([
        { event: "page-source-entry-refused", agentId: "gone-seat", reason: "release-ack-failed" },
      ]);
      const replay = pageRegistrySource({
        bindings, client: fakePage().client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
        refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 180, log }), places: store,
        tokenFile: () => import.meta.filename, envRooms: ["chan-listed"],
      });
      const restarted = await replay.initial();
      expect(restarted.retiring ?? []).toEqual([]);
      expect(restarted.agents.map((entry) => entry.agent.agentId)).not.toContain("gone-seat");
    } finally { clock.mockRestore(); }
  });

  it("refuses a new page claim when admin agents fill the operator's ceiling, and admits it without them", async () => {
    const claims = { bindings: () => Promise.resolve({ entries: [], renewed: new Set<string>() }), listing: () => new Set<string>(), pending: () => false, release: () => Promise.resolve(true), restore: () => Promise.resolve(), setRooms: () => undefined };
    const decide = async (admin: ReadonlyMap<string, string>) => {
      const store = places({});
      // The operator's ceiling as main.ts shares it, the admin agents counted in it; an engine before it had none.
      const admission = (placeAdmission as typeof placeAdmission | undefined)?.(2);
      admission?.count(() => admin.keys());
      const gate = createClaimGate(store, undefined, admission);
      await pageRegistrySource({
        bindings, client: fakePage().client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
        refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 180, log }), places: store, gate, operatorMaxPlaces: 2,
        tokenFile: () => import.meta.filename, envRooms: ["chan-listed"], claims, adminBots: () => admin, admission,
      }).initial();
      return gate.decide({ seatId: "fresh-seat", botUserId: "bot-fresh-1", claimId: "claim-1" }, 0);
    };
    expect(await decide(new Map([["admin-one", "bot-admin-1"]]))).toBe("capacity-full");
    expect(await decide(new Map())).toBeUndefined();
  });

  // A claimed seat answers to its id: a seat whose id an admin agent answers to would put two agents on one name.
  it("refuses a page claim on a seat whose id an admin agent answers to", async () => {
    const claims = { bindings: () => Promise.resolve({ entries: [], renewed: new Set<string>() }), listing: () => new Set<string>(), pending: () => false, release: () => Promise.resolve(true), restore: () => Promise.resolve(), setRooms: () => undefined };
    const store = places({});
    const gate = createClaimGate(store);
    await pageRegistrySource({
      bindings, client: fakePage().client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
      refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 180, log }), places: store, gate,
      tokenFile: () => import.meta.filename, envRooms: ["chan-listed"], claims, adminBots: () => new Map([["helper", "bot-h"]]), adminNames: () => ["helper", "fresh-seat"],
    }).initial();
    expect(await gate.decide({ seatId: "fresh-seat", botUserId: "bot-fresh-1", claimId: "claim-1" }, 0)).toBe("seat-collision");
  });

  it("restores a saved peer on the first report, logs a bad limit and a failed save, and resets after a 413", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    const saved = { ...legacyPeer(["1.8.0"]), maxReportBodyBytes: 1024 * 1024, maxReportSeats: 500, adminMaxPlaces: 80, maxModelRoutes: 32 };
    const source = pageRegistrySource({
      bindings, client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token",
      modelRoutes: Array.from({ length: 40 }, (_, index) => `openrouter/model-${String(index)}`),
      refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 180, log }),
      places: places({ writePeer: () => Promise.resolve(false) }), pageOrigin: "https://page.invalid", peer: saved,
    });
    await source.initial();
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      page.replies.push(() => ({ status: 200, body: Buffer.from(JSON.stringify({ success: true, acceptedReportVersions: ["1.8.0"], limits: { maxPlaces: 0, maxModelRoutes: 40 } })) }));
      await source.report(() => ({ listening: false, agents: [] }));
      expect(logs.some((line) => line["event"] === "page-report-limits-invalid" && line["field"] === "maxPlaces")).toBe(true);
      expect(logs.some((line) => line["event"] === "token-agent-limits-updated" && line["maxModelRoutes"] === 40)).toBe(true);
      expect(logs.some((line) => line["event"] === "page-report-peer-state-failed")).toBe(true);
      expect(logs.some((line) => line["event"] === "page-report-routes-exceed-peer-limit")).toBe(true);
      expect(page.reports.items[0]?.contractVersion).toBe("1.8.0");
      page.replies.push(() => ({ status: 400, body: Buffer.from(JSON.stringify({ success: false, error: "version-mismatch", acceptedReportVersions: ["1.2.0"] })) }));
      skew += 20_000;
      await source.report(() => ({ listening: false, agents: [] }));
      expect(logs.some((line) => line["event"] === "token-agent-limits-updated" && line["maxReportBodyBytes"] === 256 * 1024)).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it("nudges an already-admitted seat after a tombstone read failure so its removal retries on the next sweep", async () => {
    const page = fakePage();
    page.put("alpha", 1);
    page.put("beta", 1);
    page.put("gamma", 1);
    let failGamma = false;
    const multiBindings = parseRegistry({
      agents: [alpha, beta, gamma].map((bot) => ({
        agent: { agentId: bot.username.replace("-bot", ""), userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: hostTeam.name } },
        tokenFile: `/run/secrets/${bot.username}`,
      })),
    });
    const reads = { ...createPageReadBudget({ readsPerMinute: 100_000, log }), pace: { claimsMs: 3_600_000, sweepMs: 20 } };
    const source = pageRegistrySource({
      bindings: multiBindings, client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
      refusal: () => undefined, log, reads,
      places: places({
        isRetired: (agentId) => {
          if (failGamma && agentId === "gamma") { failGamma = false; return Promise.resolve("unavailable" as const); }
          return Promise.resolve(false);
        },
      }),
    });
    await source.initial();
    page.put("gamma", 2, removing(1, 1));
    failGamma = true;
    await source.request();
    expect(logs.filter((line) => line["agentId"] === "gamma" && line["reason"] === "retired-store-unavailable")).toHaveLength(1);
    const fetched: string[] = [];
    for (const id of ["alpha", "beta", "gamma"]) page.onHead.set(id, () => { fetched.push(id); });
    const stop = new AbortController();
    let retiringResolve: (() => void) | undefined;
    const retired = new Promise<void>((resolve) => { retiringResolve = resolve; });
    const watched = source.watch((next, detail) => {
      if (detail.retire?.has("gamma") === true) retiringResolve?.();
      return Promise.resolve({ outcome: "applied", version: next?.version ?? 1, started: 0, stopped: 0, updated: 0 });
    }, stop.signal);
    await retired;
    stop.abort();
    await watched;
    // Gamma jumped ahead of alpha and beta on the first sweep tick.
    expect(fetched[0]).toBe("gamma");
  });

  it("bounds and deduplicates refusedClaims across failing reports and skips queueing below 1.8.0", async () => {
    const tokens = fakeTokenPage(engineId, claimKeys.publicKey);
    const page = fakePage(tokens);
    page.put("alpha", 1);
    const seatA = { id: "bot-seata-1", username: "seata-bot", token: "synthetic-seata-token-0123456789" };
    const seatB = { id: "bot-seatb-1", username: "seatb-bot", token: "synthetic-seatb-token-0123456789" };
    tokens.mint("seat-a", seatA);
    tokens.mint("seat-b", seatB);
    const dir = mkdtempSync(join(tmpdir(), "places-refusals-"));
    try {
      const store = places({});
      const gate = createClaimGate(store);
      const reads = createPageReadBudget({ readsPerMinute: 100_000, log });
      const claims = tokenClaims({
        workspaceUrl: "https://page.invalid", engineId, execute: page.execute, key: claimKeys.privateKey,
        rcUrl: "http://rc.invalid", fetch: () => Promise.resolve(Response.json({ status: "error" }, { status: 500 })),
        dir, team: hostTeam.name, rooms: ["chan-listed"], host: bindings.host, reads, log, gate,
      });
      const source = pageRegistrySource({
        bindings, client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
        refusal: () => undefined, log, reads, claims, places: store, gate, operatorMaxPlaces: 1, peer: legacyPeer(["1.8.0"]),
      });
      const realNow = Date.now.bind(Date);
      let skew = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
      try {
        await source.initial();
        for (let i = 0; i < 4; i += 1) {
          page.replies.push(() => ({ status: 503, body: Buffer.from("{}") }));
          await source.report(() => ({ listening: false, agents: [] }));
          await source.request();
          skew += 20_000;
        }
        // Repeated claim cycles between failing reports keep one entry per active refused claim.
        expect(gate.peekRefusals().map((one) => `${one.seatId}:${one.reason}`)).toEqual(["seat-a:capacity-full", "seat-b:capacity-full"]);
        // Dropping seat-a from the claims listing prunes its refusal immediately.
        tokens.seats.delete("seat-a");
        await source.request();
        expect(gate.peekRefusals().map((one) => `${one.seatId}:${one.reason}`)).toEqual(["seat-b:capacity-full"]);
        // A peer below 1.8.0 stops queueing refusals and clears any stale entries.
        const below = () => ({ status: 200, body: Buffer.from(JSON.stringify({ success: true, acceptedReportVersions: ["1.2.0", "1.7.0"] })) });
        page.replies.push(below, below);
        await source.report(() => ({ listening: false, agents: [] }));
        await source.request();
        expect(gate.peekRefusals()).toEqual([]);
      } finally { clock.mockRestore(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reloads roomCeiling on SIGHUP and POST /reload, fails closed on unchanged heads when shrunk, and refuses invalid reloads whole", async () => {
    const tokens = fakeTokenPage(engineId, claimKeys.publicKey);
    const page = fakePage(tokens);
    // Delta initially requests chan-added which is outside the initial ["chan-listed"] ceiling.
    tokens.mint("delta", delta);
    page.put("delta", 1, { chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-added"] } });
    const dir = mkdtempSync(join(tmpdir(), "places-room-reload-"));
    try {
      const rc = fakeRocketChat([alpha, delta]);
      const rawBindings = (version: number, roomCeiling: string[], extra: Record<string, unknown> = {}) => ({
        version,
        agents: [{
          agent: {
            agentId: "alpha", userId: alpha.id, username: alpha.username, ownerUserId: "owner-1",
            status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] },
            askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: hostTeam.name },
          },
          tokenFile: "/run/secrets/alpha-bot",
        }],
        roomCeiling,
        host: { dailyBudgetUsd: "5" },
        ...extra,
      });
      let onDisk: () => unknown = () => rawBindings(1, ["chan-listed"]);
      const initialBindings = parseRegistry(onDisk(), ["chan-listed"]);
      const reads = createPageReadBudget({ readsPerMinute: 100_000, log });
      const claims = tokenClaims({
        workspaceUrl: "https://page.invalid", engineId, execute: page.execute, key: claimKeys.privateKey,
        rcUrl: "http://rc.invalid", fetch: rc.fetch, dir, team: hostTeam.name, rooms: ["chan-listed"],
        host: initialBindings.host, reads, log,
      });
      const appliedRegistries: Registry[] = [];
      const source = pageRegistrySource({
        bindings: initialBindings, client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam,
        githubMode: "token", modelRoutes: ["openrouter/synthetic"], refusal: () => undefined, log, reads, claims,
        dynamicPlaces: true, envRooms: ["chan-listed"], readBindings: () => onDisk(), peer: legacyPeer(["1.8.0"]),
      });
      page.put("alpha", 1, { chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-listed"] } });
      const realNow = Date.now.bind(Date);
      let skew = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
      try {
        const started = await source.initial();
        expect(started.agents.find((e) => e.agent.agentId === "delta")?.agent.status).toBe("disabled");
        const stop = new AbortController();
        const watched = source.watch((next) => {
          if (next !== undefined) appliedRegistries.push(next);
          return Promise.resolve({ outcome: "applied", version: next?.version ?? 1, started: 0, stopped: 0, updated: 0 });
        }, stop.signal);
        try {
          await source.report(() => ({
            listening: true,
            agents: [
              { agentId: "alpha", listening: true, tokenState: "present" },
              { agentId: "delta", listening: true, tokenState: "present" },
            ],
          }));
          const firstReport = page.reports.items.at(-1);
          expect(firstReport?.capacity?.roomCeiling).toEqual({ mode: "rooms", rooms: ["chan-listed"], locked: true });
          expect(seatOf(firstReport!, "delta")?.["reason"]).toBe("room-not-allowed");

          // 1. Expand via SIGHUP hook: delta starts working without restart and 1.10.0 report shows chan-added.
          onDisk = () => rawBindings(2, ["chan-listed", "chan-added"]);
          skew += 20_000;
          const expanded = await source.reloadFromSignal();
          expect(expanded?.outcome).toBe("applied");
          expect(appliedRegistries.at(-1)?.agents.find((e) => e.agent.agentId === "delta")?.agent.status).toBe("active");
          const expandedReport = await page.reported((r) => (r.capacity?.roomCeiling?.rooms.includes("chan-added") ?? false));
          expect(seatOf(expandedReport, "delta")).not.toHaveProperty("allowedRooms");
          expect(seatOf(expandedReport, "delta")?.["availability"]).toBe("available");

          // 2. Invalid JSON, regressed version, changed host, team mismatch, identity/scope changes,
          //    and added/removed static agents or freeSeats are all refused whole.
          const beforeRefusals = appliedRegistries.length;
          onDisk = () => { throw new SyntaxError("bad json"); };
          expect(await source.request()).toEqual({ outcome: "refused", reason: "invalid" });
          onDisk = () => rawBindings(1, ["chan-listed"]);
          expect(await source.request()).toEqual({ outcome: "refused", version: 1, reason: "version-regressed" });
          onDisk = () => rawBindings(3, ["chan-listed"], { host: { dailyBudgetUsd: "9" } });
          expect(await source.request()).toEqual({ outcome: "refused", version: 3, reason: "host-settings-changed" });
          onDisk = () => ({
            ...rawBindings(3, ["chan-listed"]),
            agents: [{
              agent: {
                agentId: "alpha", userId: alpha.id, username: alpha.username, ownerUserId: "owner-1",
                status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] },
                askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "other-team" },
              },
              tokenFile: "/run/secrets/alpha-bot",
            }],
          });
          expect(await source.request()).toEqual({ outcome: "refused", version: 3, reason: "team-mismatch" });
          onDisk = () => ({
            ...rawBindings(3, ["chan-listed"]),
            agents: [{
              agent: {
                agentId: "alpha", userId: "bot-imposter-1", username: alpha.username, ownerUserId: "owner-1",
                status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] },
                askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: hostTeam.name },
              },
              tokenFile: "/run/secrets/alpha-bot",
            }],
          });
          expect(await source.request()).toEqual({ outcome: "refused", version: 3, reason: "identity-changed" });
          // P1-1: adding (or removing) a static agent or freeSeat is refused whole and cannot bypass operator ceilings.
          onDisk = () => ({
            ...rawBindings(3, ["chan-listed"]),
            agents: [
              ...rawBindings(3, ["chan-listed"]).agents,
              {
                agent: {
                  agentId: "beta", userId: beta.id, username: beta.username, ownerUserId: "owner-1",
                  status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] },
                  askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: hostTeam.name },
                },
                tokenFile: "/run/secrets/beta-bot",
              },
            ],
          });
          expect(await source.request()).toEqual({ outcome: "refused", version: 3, reason: "identity-changed" });
          onDisk = () => ({ ...rawBindings(3, ["chan-listed"]), agents: [] });
          expect(await source.request()).toEqual({ outcome: "refused", version: 3, reason: "identity-changed" });
          onDisk = () => ({
            ...rawBindings(3, ["chan-listed"]),
            freeSeats: [{ seatId: "free-1", botUserId: "bot-free-1", credentialGroups: [] }],
          });
          expect(await source.request()).toEqual({ outcome: "refused", version: 3, reason: "identity-changed" });
          // P1-2: narrowing askerScope or changing roomScope.mode / credentialGroups on an existing static binding is refused whole.
          onDisk = () => ({
            ...rawBindings(3, ["chan-listed"]),
            agents: [{
              agent: {
                agentId: "alpha", userId: alpha.id, username: alpha.username, ownerUserId: "owner-1",
                status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] },
                askerScope: { mode: "selected_users", userIds: ["user-1"] }, behaviour: { team: hostTeam.name },
              },
              tokenFile: "/run/secrets/alpha-bot",
            }],
          });
          expect(await source.request()).toEqual({ outcome: "refused", version: 3, reason: "identity-changed" });
          onDisk = () => ({
            ...rawBindings(3, ["chan-listed"]),
            agents: [{
              agent: {
                agentId: "alpha", userId: alpha.id, username: alpha.username, ownerUserId: "owner-1",
                status: "draft", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-listed"] },
                askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: hostTeam.name },
              },
              tokenFile: "/run/secrets/alpha-bot",
            }],
          });
          expect(await source.request()).toEqual({ outcome: "refused", version: 3, reason: "identity-changed" });
          onDisk = () => ({
            ...rawBindings(3, ["chan-listed"]),
            agents: [{
              agent: {
                agentId: "alpha", userId: alpha.id, username: alpha.username, ownerUserId: "owner-1",
                status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] },
                askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: hostTeam.name },
              },
              credentialGroups: ["github"],
              tokenFile: "/run/secrets/alpha-bot",
            }],
          });
          expect(await source.request()).toEqual({ outcome: "refused", version: 3, reason: "identity-changed" });
          // None of the refused reloads touched running agents.
          expect(appliedRegistries.length).toBe(beforeRefusals);

          // 3. Shrink via POST /reload on an UNCHANGED bodyless head (head-body-unavailable): fail closed immediately!
          page.heads.set("delta", { version: 1 });
          onDisk = () => rawBindings(3, ["chan-listed"]);
          skew += 20_000;
          const shrunk = await source.request();
          expect(shrunk.outcome).toBe("applied");
          expect(appliedRegistries.at(-1)?.agents.find((e) => e.agent.agentId === "delta")?.agent.status).toBe("disabled");
          const shrunkReport = await page.reported((r) => seatOf(r, "delta")?.["reason"] === "room-not-allowed" && (r.capacity?.roomCeiling?.rooms.length === 1));
          expect(shrunkReport.capacity?.roomCeiling?.rooms).toEqual(["chan-listed"]);
          expect(seatOf(shrunkReport, "delta")).not.toHaveProperty("allowedRooms");

          // 4. Pass the new file list to the host so it can hold just this entry and resume it later.
          page.heads.set("alpha", { version: 1 });
          const outside = {
            ...rawBindings(4, ["chan-listed"]),
            agents: [{
              agent: {
                agentId: "alpha", userId: alpha.id, username: alpha.username, ownerUserId: "owner-1",
                status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-other"] },
                askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: hostTeam.name },
              },
              tokenFile: "/run/secrets/alpha-bot",
            }],
          };
          onDisk = () => outside;
          skew += 20_000;
          const staticShrunk = await source.request();
          expect(staticShrunk.outcome).toBe("applied");
          expect(source.fileRooms("alpha")).toEqual(["chan-other"]);
          const beforeWiden = appliedRegistries.length;
          onDisk = () => ({ ...outside, roomCeiling: ["chan-listed", "chan-other"] });
          expect((await source.request()).outcome).toBe("applied");
          expect(appliedRegistries.length).toBeGreaterThan(beforeWiden);

          // Reload logs use fixed fields only and never leak room ids.
          const reloadLogs = logs.filter((line) => line["event"] === "token-agent-reload");
          expect(reloadLogs.length).toBeGreaterThanOrEqual(14);
          expect(JSON.stringify(reloadLogs)).not.toContain("chan-added");
          expect(JSON.stringify(reloadLogs)).not.toContain("chan-listed");
          expect(JSON.stringify(reloadLogs)).not.toContain("chan-other");
        } finally {
          stop.abort();
          await watched;
        }
        // P3-3: once shutdown aborts the watch signal, queued reloads refuse with stopping and apply nothing.
        const afterStopCount = appliedRegistries.length;
        onDisk = () => rawBindings(5, ["chan-listed", "chan-added"]);
        expect(await source.reloadFromSignal()).toEqual({ outcome: "refused", reason: "stopping" });
        expect(appliedRegistries.length).toBe(afterStopCount);
      } finally { clock.mockRestore(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("maps record.memory.retentionDays onto HostEntry.memoryRetentionDays on initial read and reload", async () => {
    const page = fakePage();
    page.put("alpha", 1, { memory: { retentionDays: 0 } });
    const source = pageRegistrySource({
      bindings, client: page.client, engineId, workspaceId: "workspace-1", team: hostTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
      refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 180, log }),
    });
    const initial = await source.initial();
    expect(initial.agents.find((entry) => entry.agent.agentId === "alpha")?.memoryRetentionDays).toBe(0);

    const updatedEntries: (number | undefined)[] = [];
    const stop = new AbortController();
    const watched = source.watch((next) => {
      updatedEntries.push(next?.agents.find((entry) => entry.agent.agentId === "alpha")?.memoryRetentionDays);
      return Promise.resolve({ outcome: "applied", version: next?.version ?? 2, started: 0, stopped: 0, updated: 1 });
    }, stop.signal);
    page.put("alpha", 2, { memory: { retentionDays: 14 } });
    await source.request();
    stop.abort();
    await watched;
    expect(updatedEntries).toEqual([14]);
  });
});
