import { packSkill } from "../admin-client/skill-package.ts";
import { skillUnion } from "../team.ts";
import { unpackCaps } from "../tools/files.ts";
import { giveSlot, takeSlot } from "../tools/heavy-slot.ts";
import { skillDocuments } from "./skill-documents.ts";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { agentFields, completeAgent } from "../admin-client/agent-fields.ts";
import { agentsApi } from "../admin-client/agents.ts";
import { adminClient } from "../admin-client/client.ts";
import type { InternetCeiling } from "../workspace/config.ts";
import { loadConfig } from "../config.ts";
import { adminAppKey, bearerDigest } from "../consumers/admin-token.ts";
import { parseModelRoutes, readRouteKey } from "../model-catalogue.ts";
import { createPageReadBudget } from "../seats/read-budget.ts";
import { createSeatRecordClient } from "../seats/transport.ts";
import { pageRegistrySource } from "../token-agent/page-source.ts";
import { reveal } from "../secrets/reveal.ts";
import { seal } from "../secrets/types.ts";
import { skillsSource } from "../test/skills-source.ts";
import { fakeRocketChat, tokenTestTeam, until } from "../test/token-agent.ts";
import { agentIds } from "../token-agent/agent-ids.ts";
import { agentState } from "../token-agent/agent-state.ts";
import { parseRegistry, type Registry } from "../token-agent/model.ts";
import { modelRouteSet } from "../token-agent/model-routes.ts";
import { postgresPlaceStore } from "../token-agent/place-store.ts";
import { type ClaimView, createClaimGate, type PlaceAdmission, placeAdmission } from "../token-agent/places.ts";
import type { ReloadOutcome } from "../token-agent/host.ts";
import { fileRegistrySource, joinAdminAgents } from "../token-agent/registry-source.ts";
import type { Queryable } from "../token-agent/state.ts";
import type { RelayRoles } from "../token-agent/relay-roles.ts";
import { type Retirement, settleRetirement } from "../token-agent/retire.ts";
import { parseSelfCheckArgs } from "../token-agent/self-check.ts";
import { tokenEquality, sameToken } from "../consumers/rocketchat-token.ts";
import { readyDoctor } from "../test/internet-offer.ts";
import { agentOffer } from "../token-agent/page-report.ts";
import * as wire from "../token-agent/wire.ts";
import { type AgentCaller, adminAgents, type AdminAgents } from "./agent-documents.ts";
import { agentTokens, agentTokensDir } from "./agent-token.ts";
import { adminCoordinator } from "./coordinator.ts";
import { createAdminApp, defaultAdminLimits, listenAdmin } from "./http.ts";
import { type AdminReservation, type FileHoldReason, type OtherOwners, otherOwners, withAdminOwners } from "./owners.ts";
import { adminKeys } from "./secrets.ts";
import { checkAdminState } from "./self-check-admin.ts";
import { adminDdl, mintToken, narrowAdminChecks, postgresAdminStore } from "./store.ts";
import { tokenCache } from "./tokens.ts";
import { agentDetails } from "../admin-client/agent-state.ts";
import { agentDetail } from "../admin-client/agent-views.ts";
import type { RunnerDoctor } from "../sandbox-runner/protocol.ts";
import { workspaceFilesTool } from "../tools/catalogue.ts";
import type { BrowserState } from "../workspace/browser-state.ts";

// Agents as admin documents (ADR 0079 amendment), driven at the signed admin route with real Postgres
// (AGENT_CORE_TEST_DATABASE_URL, a schema per case) and the fake Rocket.Chat answering `/me` and users.info. The host
// is stood in for by the registry the admin agents join (what it would run); its own start and stop are covered by
// boot.test.ts. Every id, bot, token and key is synthetic.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 6 });
const schemas: string[] = [];
const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers) await close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  if (pool === undefined) return;
  for (const schema of schemas) await pool.query(`drop schema if exists "${schema}" cascade`);
  await pool.end();
});

const scratch = (): string => { const dir = mkdtempSync(join(tmpdir(), "agent-docs-")); dirs.push(dir); return dir; };
const put = (dir: string, name: string, text: string): string => { const path = join(dir, name); writeFileSync(path, text, { mode: 0o600 }); return path; };
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });
const bots = [
  { id: "bot-a", username: "a-bot", token: "synthetic-token-a-0001", type: "bot" },
  { id: "bot-b", username: "b-bot", token: "synthetic-token-b-0002", type: "bot" },
  { id: "bot-c", username: "c-bot", token: "synthetic-token-c-0003", type: "bot" },
];
const tokenOf = (botId: string): string => bots.find((one) => one.id === botId)?.token ?? "";
const root = randomBytes(32).toString("base64url");
const appSecret = randomBytes(32).toString("hex");
const anAdmin: RelayRoles = { ok: true, found: true, roles: ["user", "admin"], type: "user", active: true, federated: false };

/** A relay app request, signed as the design's `v1-admin` string says, built apart from the code under test. */
function signed(method: string, path: string, body?: unknown, ifMatch?: string, surface?: string): RequestInit {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomUUID();
  const seal = text !== undefined && (method === "POST" || method === "PATCH");
  const encoding = seal ? wire.adminSealedBodyVersion : undefined;
  const wireText = seal
    ? wire.sealAdminBody(appSecret, { method, pathname: path, query: "", ifMatch: ifMatch ?? "", surface: surface === "rc-slash" || surface === "rc-modal" ? surface : "api", timestamp, nonce, actor: "user_1" }, Buffer.from(text, "utf8"))
    : text;
  const line = ["v1-admin", timestamp, nonce, "user_1", method, path, "", ifMatch ?? "",
    ...(surface === undefined ? [] : [surface]),
    ...(encoding === undefined ? [] : [`body-encoding:${encoding}`]),
    sha(wireText ?? "")].join("\n");
  const headers: Record<string, string> = { "x-agent-core-timestamp": timestamp, "x-agent-core-nonce": nonce, "x-agent-core-actor": "user_1", "x-agent-core-signature": `v1=${createHmac("sha256", appSecret).update(line).digest("hex")}` };
  if (surface !== undefined) headers["x-agent-core-interface"] = surface;
  if (encoding !== undefined) headers[wire.adminBodyEncodingHeader] = encoding;
  if (ifMatch !== undefined) headers["if-match"] = ifMatch;
  return { method, headers, ...(wireText === undefined ? {} : { body: wireText }) };
}
const bearer = (token: string, method: string, body?: unknown, ifMatch?: string): RequestInit => ({
  method, headers: { authorization: `Bearer ${token}`, ...(ifMatch === undefined ? {} : { "if-match": ifMatch }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

/** A registry entry body as an admin create takes it: no `tokenFile`, the token beside it. */
const agentBody = (agentId: string, userId: string, more: Record<string, unknown> = {}) => ({
  agent: { agentId, userId, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", roomScope: { mode: "channels_only", roomIds: ["room-1", "room-2"] },
    askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
  profile: { tools: ["docs_search"] }, ...more,
});
const sealed = (botId: string) => ({ custody: "sealed-db", value: tokenOf(botId) });
/** A file registry entry, for the file's side of the owners and of the ceiling. */
const fileEntry = (agentId: string, userId: string, more: Record<string, unknown> = {}) => ({ agent: { agentId, userId, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present",
  roomScope: { mode: "channels_only", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } }, tokenFile: `/run/secrets/${agentId}`, ...more });
const freeSeat = (seatId: string, botUserId: string) => ({ seatId, botUserId });

interface Options {
  readonly packagesDir?: string;
  readonly internet?: InternetCeiling;
  readonly runnerReporting?: true | (() => RunnerDoctor | undefined);
  readonly beforeRecovery?: () => Promise<void>;
  readonly runtime?: Parameters<AdminAgents["connect"]>[0]["runtime"];
  readonly owners?: () => OtherOwners;
  /**
   * With `host`, the admin agents join a file with no entry through the joined source, as main.ts wires them, and the
   * host stand-in settles each retirement it is handed as `host` says.
   */
  readonly host?: (agentId: string) => Retirement;
  /** The operator's ceiling shared with a page claim gate, and a wait each create's commit makes first. */
  readonly admission?: PlaceAdmission; readonly beforeCommit?: () => Promise<void>;
  /** Awaited each time the engine has read the seats the page recorded, before the read returns. */
  readonly afterRecordedRead?: () => Promise<void> | void;
  /** Called as each change joins the coordinator's queue, with its action. */
  readonly onChange?: (action: string) => void;
  /** The operator's `pageComputer` on a host that runs commands; absent, the host runs none. */
  readonly computer?: "off" | "ask" | "allow";
  readonly browserAvailable?: () => boolean;
  readonly failErase?: boolean; readonly maxAgents?: number; readonly kek?: boolean; readonly team?: Awaited<ReturnType<typeof skillsSource>>["team"]; readonly schema?: string; readonly tokensDir?: string; readonly refuse?: (registry: Registry) => string | undefined }

/** One engine's admin side: the store, the coordinator, the agents, the signed listener; `joined` is what the host would run. */
async function engine(options: Options = {}) {
  const db = pool!;
  const schema = options.schema ?? `agents_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  if (options.schema === undefined) { schemas.push(schema); await db.query(`create schema "${schema}"`); }
  const dir = scratch();
  const kekEnv = { TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_TOKEN_FILE: put(dir, "admin-token", randomBytes(32).toString("hex")),
    ...(options.kek === false
      ? { TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE: put(dir, "fingerprint", randomBytes(32).toString("hex")) }
      : { TOKEN_AGENT_ADMIN_KEK_FILE: put(dir, "kek", JSON.stringify({ activeKeyId: "k1", keys: { k1: keyBytes } })) }) };
  const keys = adminKeys(kekEnv, undefined);
  // The database as the engine meets it: with failErase, the first statement that erases a token slot fails once, as a
  // dropped connection would, wherever the engine sends it.
  let failErase = options.failErase === true;
  const flaky = (q: Queryable): Queryable => ({ query: (text, values) => {
    if (failErase && /delete from .*admin_secrets/su.test(text)) { failErase = false; return Promise.reject(new Error("synthetic dropped connection")); }
    return q.query(text, values);
  } });
  const flakyPool = { query: (text: string, values?: unknown[]) => db.query(text, values), connect: async () => {
    const client = await db.connect();
    const through = flaky(client);
    return { query: (text: string, values?: unknown[]) => through.query(text, values), release: (error?: Error) => { client.release(error); } };
  } } as unknown as pg.Pool;
  const store = postgresAdminStore(flakyPool, schema);
  await store.init();
  const places = postgresPlaceStore(db, schema);
  await places.init();
  const ids = agentIds(db, schema, agentState(db, schema, {}));
  const rc = fakeRocketChat(bots);
  const team = options.team ?? tokenTestTeam();
  const doctor = options.runnerReporting === true ? () => readyDoctor : options.runnerReporting;
  const runner = options.computer !== undefined || options.browserAvailable !== undefined;
  const browserRunner = runner || doctor !== undefined ? { reachable: () => true, ready: () => true, sessions: () => true, doctor: doctor ?? (() => undefined) } : undefined;
  const packages = skillDocuments(options.packagesDir, skillUnion(team.skills), false);
  const specs = await packages.load(db, schema);
  const settings = { team, config, packages, internet: options.internet, filesEnabled: runner, commandsEnabled: runner, browserRunner };
  const log: Record<string, unknown>[] = [];
  const file = new Map<string, string>();
  const page = new Map<string, string>();
  const held = new Map<string, "identity-held-by-admin-agent">();
  /** The operator's file as main.ts last read it, whole: its entries and free seats. */
  const declared = { now: parseRegistry({ agents: [] }) };
  // The owners as main.ts builds them from the whole file (owners.ts otherOwners); an engine without it saw only the
  // running entries `file` and `page` stand for.
  const whole = otherOwners as typeof otherOwners | undefined;
  /** The names another owner's agents answer to, by agent id, as main.ts builds them (owners.ts otherOwners). */
  const names = new Map<string, readonly string[]>();
  // The ceiling as main.ts shares it; an engine before the shared admission read `maxAgents`.
  const admission = options.admission ?? (placeAdmission as typeof placeAdmission | undefined)?.(options.maxAgents ?? 50);
  const wait = options.beforeCommit;
  const offer = () => agentOffer({
    bindings: parseRegistry({ agents: [], ...options.computer === undefined ? {} : { pageComputer: options.computer }, ...options.browserAvailable === undefined ? {} : { pageBrowser: "allow" } }),
    team, githubMode: "token", internet: options.internet, filesEnabled: settings.filesEnabled,
    commandsEnabled: runner,
    browserAvailable: options.browserAvailable,
    browserRunner: settings.browserRunner,
  });
  const agents: AdminAgents = adminAgents({
    browserEnabled: () => options.browserAvailable !== undefined, commandsAllowed: () => options.computer !== undefined && options.computer !== "off",
    db: flaky(db), store, settings, places, log: (line) => { log.push(line); }, sharesToken: () => false,
    ids: { ...ids, ...(wait === undefined ? {} : { admit: async (...args: Parameters<typeof ids.admit>) => { await wait(); return ids.admit(...args); } }),
      ...(options.afterRecordedRead === undefined ? {} : { recorded: async (...args: Parameters<typeof ids.recorded>) => { const read = await ids.recorded(...args); await options.afterRecordedRead?.(); return read; } }) },
    tokens: agentTokens({ schema, keys, dir: options.tokensDir, rcUrl: "https://rc.test.invalid", fetch: rc.fetch, allowedBotRoles: ["bot"] }),
    owners: options.owners ?? (() => {
      const all = whole?.({ declared: declared.now, running: [], held: new Map(), fromFile: () => true });
      return { file: new Map([...all?.file ?? [], ...file]), page, held, names: new Map([...all?.names ?? [], ...names]) };
    }),
    ...({ admission, maxAgents: options.maxAgents ?? 50 } as { admission: PlaceAdmission }), roomCeiling: () => declared.now.roomCeiling, freeSeats: () => declared.now.freeSeats ?? [], offer,
  });
  await agents.load();
  let joined: Registry = parseRegistry({ agents: [] });
  const viaJoin = options.host === undefined ? undefined : joinAdminAgents(fileRegistrySource(() => ({ agents: [] }), { allowEmpty: true }), agents);
  if (viaJoin !== undefined) joined = await viaJoin.initial();
  const coordinator = adminCoordinator({ store, db, documents: [...specs, ...agents.specs()], log: (line) => { log.push(line); } });
  /** What the host stand-in was handed at each apply: the agents to run and the retirements to settle. */
  const handed: { run: string[]; retire: string[] }[] = [];
  /** The registry the file and the page give the join; `reload` applies it again, as a page publication does. */
  const source = { now: parseRegistry({ agents: [] }) };
  const reload = async (): Promise<{ outcome: "applied" } | { outcome: "refused"; reason: string }> => {
    await agents.refresh();
    const next = agents.join(source.now).registry;
    const reason = options.refuse?.(next);
    if (reason !== undefined) return { outcome: "refused", reason };
    joined = next;
    return { outcome: "applied" };
  };
  const queue = options.onChange === undefined ? coordinator : { ...coordinator, change: (request: Parameters<typeof coordinator.change>[0]) => { options.onChange?.(request.action); return coordinator.change(request); } };
  agents.connect({ coordinator: queue, runtime: options.runtime, rejoin: viaJoin !== undefined ? (restart) => viaJoin.rejoin(restart) : reload });
  await options.beforeRecovery?.();
  await coordinator.start();
  const settle = options.host;
  if (viaJoin !== undefined && settle !== undefined) {
    const watching = new AbortController();
    closers.push(() => { watching.abort(); return Promise.resolve(); });
    void viaJoin.watch((next, { retire, settled }): Promise<ReloadOutcome> => {
      if (next === undefined) return Promise.resolve({ outcome: "refused", reason: "invalid" });
      joined = next;
      handed.push({ run: next.agents.map((entry) => entry.agent.agentId), retire: [...retire ?? []] });
      for (const agentId of retire ?? []) settled?.(settle(agentId));
      return Promise.resolve({ outcome: "applied", version: next.version, started: 0, stopped: 0, updated: 0 });
    }, watching.signal);
    // Retirements pending from before this start are tried again now, as main.ts does.
    await viaJoin.rejoin();
  }
  const tokens = tokenCache(store, db, {});
  const mint = async (scopes: string[]): Promise<string> => {
    const minted = await mintToken(db, schema, { label: "ops", scopes, actorId: "root", auditId: randomUUID() });
    if (minted.replayed) throw new Error("replayed");
    return reveal(minted.token);
  };
  const workspace = await mint(["write:workspace"]);
  const operator = await mint(["operator:admin"]);
  const readToken = async () => { const reader = await mint(["read:ops"]); await tokens.refresh(); return reader; };
  await tokens.refresh();
  const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(root), appKey: adminAppKey(seal(appSecret)), tokens, store, db, log: () => undefined,
    skills: () => ({ settings, entries: joined.agents, healthy: true }), skillPackages: packages,
    limits: defaultAdminLimits, coordinator: () => coordinator, actorRoles: () => () => Promise.resolve(anAdmin), offer, agents: () => agents });
  const listener = await listenAdmin(app, { host: "127.0.0.1", port: 0 }, () => undefined);
  closers.push(() => listener.close());
  const origin = `http://127.0.0.1:${String(listener.port)}`;
  const call = async (path: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> => {
    const response = await fetch(`${origin}/v1/admin${path}`, init);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const audit = async (key: string, namespace = "agent"): Promise<string[]> => ((await db.query(`select action, outcome, coalesce(reason_code, '') as reason from "${schema}".admin_audit_events
    where target_namespace = $1 and target_key = $2 order by at`, [namespace, key])).rows as { action: string; outcome: string; reason: string }[]).map((row) => `${row.action}:${row.outcome}:${row.reason}`);
  const running = (): string[] => joined.agents.map((entry) => entry.agent.agentId);
  return { origin, workspaceId: tokens.lookup(sha(workspace))?.tokenId, schema, kekEnv, agents, ids, rc, call, audit, running, joined: () => joined, source, reload, file, page, held, declared, names, handed, readToken, workspace, operator, log, revision: async (id: string) => `"rev-${String((await call(`/agents/${id}`, bearer(root, "GET"))).body["revision"])}"` };
}
const keyBytes = randomBytes(32).toString("base64");

describe.skipIf(pool === undefined)("agents on the admin API", () => {
  it("installs only on apply, pins the exact package without granting tools, and unpins it across restart", async () => {
    const folder = join(scratch(), "guide"), packagesDir = scratch();
    mkdirSync(folder);
    put(folder, "SKILL.md", "---\nname: guide\ndescription: Check the index.\nmetadata:\n  needs: unknown-example\n---\n\nRead the index.\n");
    const { bytes } = packSkill(folder);
    const upload = (token: string) => ({ ...bearer(token, "POST"), body: new Uint8Array(bytes) });
    const disabled = await engine();
    expect(await disabled.call("/skills", upload(root))).toMatchObject({ status: 409, body: { error: "skills-add-disabled" } });
    const e = await engine({ packagesDir });
    expect((await e.call("/skills", upload(await e.readToken()))).status).toBe(403);
    expect((await e.call("/skills", { ...upload(root), body: new Uint8Array((2 << 20) + 1) })).status).toBe(413);
    expect((await e.call("/skills?dryRun=true", upload(e.workspace))).body).toMatchObject({ applied: false, skill: { name: "guide" } });
    expect(readdirSync(packagesDir)).toEqual([]);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const pin = { name: "guide", sha256 };
    expect(await e.call("/skills", upload(e.workspace))).toMatchObject({ status: 201, body: { revision: 1, skill: pin } });
    expect(await e.call("/skills", upload(e.workspace))).toMatchObject({ status: 409, body: { error: "already-exists" } });
    const base = { ...agentBody("helper", "bot-a"), token: sealed("bot-a") };
    expect(await e.call("/agents", bearer(root, "POST", { ...base, addedSkills: [{ ...pin, sha256: "0".repeat(64) }] })))
      .toMatchObject({ status: 409, body: { error: "skill-not-pinned" } });
    expect(await e.call("/agents", bearer(root, "POST", { ...base, addedSkills: [pin] }))).toMatchObject({
      status: 201, body: { skills: [{ skill: "guide", state: "greyed" }] },
    });
    const next = await engine({ packagesDir, schema: e.schema });
    expect((await next.call("/skills", bearer(root, "GET"))).body).toMatchObject({
      names: [], added: [{ ...pin, agents: [{ id: "helper", selected: true, state: "greyed" }] }],
    });
    const remove = bearer(next.workspace, "DELETE", undefined, '"rev-1"');
    expect((await next.call("/skills/guide?dryRun=true", remove)).body).toMatchObject({ affected: ["helper"], applied: false });
    expect(next.joined().agents[0]).toMatchObject({ addedSkills: [pin], profile: { tools: ["docs_search"] } });
    expect((await next.call("/skills/guide", remove)).body).toMatchObject({ affected: ["helper"], applied: true });
    expect(next.joined().agents[0]).toMatchObject({ addedSkills: [], profile: { tools: ["docs_search"] } });
    expect(await next.audit("helper")).toContain("agent-set:applied:");
    expect((await next.call("/skills", upload(root))).body).toMatchObject({ revision: 3 });
    expect(await next.call("/skills/guide", remove)).toMatchObject({ status: 409, body: { error: "revision-conflict" } });
    expect((await next.call("/skills", bearer(root, "GET"))).body).toMatchObject({ added: [{ agents: [{ selected: false }] }] });
  });

  it("returns retryable 503 without bad-package audit on worker load or storage failure, and refuses held agent withdrawals", async () => {
    const folder = join(scratch(), "guide"), packagesDir = scratch();
    mkdirSync(folder);
    put(folder, "SKILL.md", "---\nname: guide\ndescription: Check the index.\n---\n\nRead the index.\n");
    const { bytes } = packSkill(folder);
    const upload = (body: Uint8Array = bytes) => ({ ...bearer(root, "POST"), body: new Uint8Array(body) });
    const e = await engine({ packagesDir });

    // Worker load (heavy slot full) returns retryable 503 skill-check-unavailable with no refused audit row.
    expect(await takeSlot()).toBe(true);
    const waiting = Array.from({ length: unpackCaps.queued }, () => takeSlot());
    try {
      expect(await e.call("/skills", upload())).toEqual({ status: 503, body: { error: "skill-check-unavailable" } });
    } finally {
      for (let turn = 0; turn <= unpackCaps.queued; turn += 1) giveSlot();
      await Promise.all(waiting);
    }
    expect(await e.audit("_archive", "skill")).toEqual([]);

    // Permanent bad-package refusal returns 400 and records a refused audit row.
    expect(await e.call("/skills", upload(Buffer.from("not-a-zip")))).toEqual({ status: 400, body: { error: "skill-archive-refused" } });
    expect(await e.audit("_archive", "skill")).toEqual(["skill-add:refused:skill-archive-refused"]);

    // Storage failure during stage returns retryable 503 skill-storage-unavailable and logs admin-mutation.
    const blocker = join(packagesDir, "guide");
    writeFileSync(blocker, "occupied");
    try {
      expect(await e.call("/skills", upload())).toEqual({ status: 503, body: { error: "skill-storage-unavailable" } });
    } finally {
      rmSync(blocker, { force: true });
    }
    expect(e.log).toContainEqual({ event: "admin-mutation", document: "skill:guide", outcome: "refused", code: "skill-storage-unavailable", actorKind: "root" });

    // Removing a skill refused when an affected agent is held leaves both intact, and succeeds once resolved.
    const heldEngine = await engine({
      packagesDir: scratch(),
      refuse: (registry) => registry.agents.some((entry) => entry.agent.agentId === "helper" && entry.agent.roomScope.roomIds.includes("room-3")) ? "spec-refused" : undefined,
    });
    const pin = { name: "guide", sha256: createHash("sha256").update(bytes).digest("hex") };
    expect(await heldEngine.call("/skills", upload())).toMatchObject({ status: 201, body: { revision: 1, skill: pin } });
    expect(await heldEngine.call("/agents", bearer(root, "POST", { ...agentBody("helper", "bot-a"), token: sealed("bot-a"), addedSkills: [pin] }))).toMatchObject({ status: 201 });
    expect(await heldEngine.call("/agents", bearer(root, "POST", { ...agentBody("other", "bot-b"), token: sealed("bot-b"), addedSkills: [pin] }))).toMatchObject({ status: 201 });
    expect(await heldEngine.call("/agents/helper", bearer(root, "PATCH", { agent: { roomScope: { mode: "channels_only", roomIds: ["room-1", "room-2", "room-3"] } } }, '"rev-1"'))).toMatchObject({ status: 503, body: { error: "admin-publish-failed" } });
    const remove = bearer(heldEngine.workspace, "DELETE", undefined, '"rev-1"');
    expect(await heldEngine.call("/skills/guide?dryRun=true", remove)).toEqual({ status: 409, body: { error: "admin-change-held" } });
    expect(await heldEngine.call("/skills/guide", remove)).toEqual({ status: 409, body: { error: "admin-change-held" } });
    expect(heldEngine.log).toContainEqual({ event: "admin-mutation", document: "skill:guide", outcome: "refused", code: "admin-change-held", actorKind: "token", tokenId: heldEngine.workspaceId });
    expect(await heldEngine.call("/state/resolve", bearer(root, "POST", { document: "agent:helper", action: "keep-good", heldRevision: 2 }))).toMatchObject({ status: 200, body: { ok: true } });
    const preview = await heldEngine.call("/skills/guide?dryRun=true", remove);
    expect(preview).toMatchObject({ status: 200, body: { applied: false } });
    expect((preview.body["affected"] as string[]).slice().sort()).toEqual(["helper", "other"]);
  });

  const sites = { mode: "allow-list" as const, hosts: ["docs.example.com"], revision: "1".repeat(64) };
  const online = (internet: string, allowList: string[] = []) => ({ mode: "asker", approverUserIds: [], internet, allowList });
  const createOnline = (e: Awaited<ReturnType<typeof engine>>, policy: ReturnType<typeof online>) => {
    const body = agentBody("web", "bot-a");
    return e.call("/agents", bearer(root, "POST", { ...body, agent: { ...body.agent, approvalPolicy: policy }, token: sealed("bot-a") }));
  };

  it("names the operator when a save would add a room outside the host limit", async () => {
    const e = await engine();
    e.declared.now = parseRegistry({ agents: [], roomCeiling: ["room-1"] });
    const body = { ...agentBody("guide", "bot-a"), token: sealed("bot-a") };
    expect(await e.call("/agents", bearer(root, "POST", body))).toMatchObject({
      status: 409, body: { error: "room-not-allowed", advice: expect.stringContaining("operator") as unknown },
    });
    body.agent.roomScope.roomIds = ["room-1"];
    expect((await e.call("/agents", bearer(root, "POST", body))).status).toBe(201);
  });

  it("refuses a new Internet grant outside the host offer before reserving an agent or storing its token", async () => {
    const e = await engine({ internet: sites });
    // Even an in-policy request from chat needs a current runner report.
    expect((await e.call("/agents/offer", signed("GET", "/v1/admin/agents/offer"))).body["internet"]).toStrictEqual({ mode: "none" });
    const base = agentBody("web", "bot-a");
    const within = { ...base, agent: { ...base.agent, approvalPolicy: online("allow-list", sites.hosts) }, token: sealed("bot-a") };
    expect(await e.call("/agents", signed("POST", "/v1/admin/agents", within))).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["internet"] } });
    expect(await createOnline(e, online("full"))).toMatchObject({ status: 409, body: { error: "internet-above-ceiling" } });
    expect(await e.call("/agents/web", bearer(root, "GET"))).toMatchObject({ status: 404 });
    expect(await e.ids.check("web", "page", "bot-b")).toBe("ok");
    expect((await pool!.query(`select 1 from "${e.schema}".admin_secrets where slot_kind = 'agent_token' and slot_id = 'web'`)).rows).toEqual([]);
  });

  it("rejects an edit adding a site outside the offer without advancing the revision", async () => {
    const e = await engine({ internet: sites, runnerReporting: true });
    expect((await createOnline(e, online("allow-list", sites.hosts))).status).toBe(201);
    const before = await e.revision("web");
    const approvalPolicy = online("allow-list", [...sites.hosts, "other.example.com"]);
    expect(await e.call("/agents/web", bearer(root, "PATCH", { agent: { approvalPolicy } }, before))).toMatchObject({ status: 409, body: { error: "internet-host-outside-ceiling" } });
    expect(await e.revision("web")).toBe(before);
  });

  it("bounds operator and Class 1 Internet grants by the live signed runner report and offline mode in dry run and writes", async () => {
    const hosts = ["docs.example.com", "api.example.com"];
    const fullEngine = { mode: "full" as const, hosts, revision: "2".repeat(64) };
    let doctor: RunnerDoctor | undefined;
    const e = await engine({ internet: fullEngine, computer: "ask", runnerReporting: () => doctor });
    const req = (id: string, bot: string, approvalPolicy: Record<string, unknown>) => {
      const base = agentBody(id, bot);
      return { ...base, agent: { ...base.agent, approvalPolicy }, token: sealed(bot) };
    };
    const allowed = req("web", "bot-a", { ...online("allow-list", hosts), computer: "ask" });

    // Missing signed runner report refuses operator and Class 1 grants in dry run and writes, while engine refusals still take precedence.
    expect((await e.call("/agents/offer", bearer(e.operator, "GET"))).body["internet"]).toStrictEqual({ mode: "none" });
    for (const token of [e.operator, e.workspace]) {
      for (const path of ["/agents?dryRun=true", "/agents"]) {
        expect(await e.call(path, bearer(token, "POST", allowed))).toMatchObject({ status: 409, body: { error: "internet-not-available" } });
      }
    }
    const outsideEngine = req("web", "bot-a", { ...online("allow-list", ["other.example.com"]), computer: "ask" });
    expect(await e.call("/agents?dryRun=true", bearer(e.operator, "POST", outsideEngine))).toMatchObject({ status: 409, body: { error: "internet-host-outside-ceiling" } });
    expect(await e.call("/agents/web", bearer(root, "GET"))).toMatchObject({ status: 404 });
    expect(await e.ids.check("web", "page", "bot-b")).toBe("ok");
    expect((await pool!.query(`select 1 from "${e.schema}".admin_secrets where slot_kind = 'agent_token' and slot_id = 'web'`)).rows).toEqual([]);

    // A lower signed runner ceiling refuses full in dry run and writes, while admitting allow-list within it.
    doctor = { ...readyDoctor, internetCeiling: "allow-list" };
    expect((await e.call("/agents/offer", bearer(e.operator, "GET"))).body["internet"]).toStrictEqual({ mode: "allow-list", hosts });
    const fullReq = req("web", "bot-a", { ...online("full"), computer: "ask" });
    for (const token of [e.operator, e.workspace]) {
      for (const path of ["/agents?dryRun=true", "/agents"]) {
        expect(await e.call(path, bearer(token, "POST", fullReq))).toMatchObject({ status: 409, body: { error: "internet-above-ceiling" } });
      }
    }
    expect(await e.call("/agents?dryRun=true", bearer(e.workspace, "POST", allowed))).toMatchObject({ status: 200, body: { ok: true, applied: false, dryRun: true } });
    expect(await e.call("/agents", bearer(e.workspace, "POST", allowed))).toMatchObject({ status: 201, body: { ok: true, applied: true, revision: 1 } });
    const rev1 = await e.revision("web");
    for (const token of [e.operator, e.workspace]) {
      for (const path of ["/agents/web?dryRun=true", "/agents/web"]) {
        expect(await e.call(path, bearer(token, "PATCH", { agent: { approvalPolicy: { ...online("full"), computer: "ask" } } }, rev1)))
          .toMatchObject({ status: 409, body: { error: "internet-above-ceiling" } });
      }
    }
    expect(await e.revision("web")).toBe(rev1);

    // Losing the runner report keeps unchanged/reordered edits and genuine whole-change narrowing working, while refusing widening and mixed edits.
    doctor = undefined;
    const reordered = { ...online("allow-list", ["api.example.com", "docs.example.com"]), computer: "ask" };
    expect(await e.call("/agents/web", bearer(e.workspace, "PATCH", { agent: { approvalPolicy: reordered }, slashAlias: "web-kept" }, rev1)))
      .toMatchObject({ status: 200, body: { applied: true } });
    const rev2 = await e.revision("web");
    const mixedOutage = { agent: { approvalPolicy: { ...online("allow-list", hosts.slice(0, 1)), computer: "ask" }, roomScope: { mode: "channels_only", roomIds: ["room-1", "room-2", "room-3"] } } };
    expect(await e.call("/agents/web", bearer(e.operator, "PATCH", mixedOutage, rev2))).toMatchObject({ status: 409, body: { error: "internet-not-available" } });
    expect(await e.revision("web")).toBe(rev2);
    expect(await e.call("/agents/web", bearer(e.workspace, "PATCH", { agent: { approvalPolicy: { ...online("allow-list", hosts.slice(0, 1)), computer: "ask" } } }, rev2)))
      .toMatchObject({ status: 200, body: { applied: true, change: "narrows" } });
    const rev3 = await e.revision("web");
    for (const token of [e.operator, e.workspace]) {
      for (const path of ["/agents/web?dryRun=true", "/agents/web"]) {
        expect(await e.call(path, bearer(token, "PATCH", { agent: { approvalPolicy: { ...online("allow-list", hosts), computer: "ask" } } }, rev3)))
          .toMatchObject({ status: 409, body: { error: "internet-not-available" } });
      }
    }
    expect(await e.revision("web")).toBe(rev3);

    // A full signed runner report admits full; switching back to none still succeeds during an outage even when computer: "allow" classifies it as widening.
    doctor = readyDoctor;
    expect(await e.call("/agents/web", bearer(e.operator, "PATCH", { agent: { approvalPolicy: { ...online("full", hosts.slice(0, 1)), computer: "allow" } } }, rev3)))
      .toMatchObject({ status: 200, body: { applied: true } });
    const rev4 = await e.revision("web");
    doctor = undefined;
    expect(await e.call("/agents/web", bearer(e.operator, "PATCH", { agent: { approvalPolicy: { ...online("none", hosts.slice(0, 1)), computer: "allow" } } }, rev4)))
      .toMatchObject({ status: 200, body: { applied: true, change: "widens" } });
    expect((await e.call("/agents/web", bearer(root, "GET"))).body["agent"]).toMatchObject({
      slashAlias: "web-kept", agent: { approvalPolicy: { computer: "allow", internet: "none", allowList: hosts.slice(0, 1) } },
    });

    // Operator offline mode refuses new grants in dry run and writes even when the runner reports ready, while keeping offline creates working.
    const off = await engine({ internet: fullEngine, team: { ...tokenTestTeam(), offlineHeld: [] }, runnerReporting: true });
    expect((await off.call("/agents/offer", bearer(off.operator, "GET"))).body["internet"]).toStrictEqual({ mode: "none" });
    for (const token of [off.operator, off.workspace]) {
      for (const path of ["/agents?dryRun=true", "/agents"]) {
        expect(await off.call(path, bearer(token, "POST", req("web-off", "bot-b", online("allow-list", hosts)))))
          .toMatchObject({ status: 409, body: { error: "internet-not-available" } });
      }
    }
    expect(await off.call("/agents/web-off", bearer(root, "GET"))).toMatchObject({ status: 404 });
    expect(await off.call("/agents", bearer(off.workspace, "POST", req("local-off", "bot-b", online("none"))))).toMatchObject({ status: 201, body: { applied: true } });
  });

  it("allows removing an approved site without a runner report but refuses to add it back", async () => {
    const hosts = ["docs.example.com", "api.example.com"];
    let doctor: RunnerDoctor | undefined = readyDoctor;
    const e = await engine({ internet: { ...sites, hosts }, runnerReporting: () => doctor });
    expect((await createOnline(e, online("allow-list", hosts))).status).toBe(201);
    doctor = undefined;
    const edit = async (list: string[]) => e.call("/agents/web", signed("PATCH", "/v1/admin/agents/web",
      { agent: { approvalPolicy: online("allow-list", list) } }, await e.revision("web")));
    // Removing a site does not exempt the edit if the same PATCH adds a room.
    const mixed = { agent: { approvalPolicy: online("allow-list", hosts.slice(0, 1)), roomScope: { mode: "channels_only", roomIds: ["room-1", "room-2", "room-3"] } } };
    expect(await e.call("/agents/web", signed("PATCH", "/v1/admin/agents/web", mixed, await e.revision("web"))))
      .toMatchObject({ status: 403, body: { error: "over-offer", fields: ["internet"] } });
    expect((await edit(hosts.slice(0, 1))).status).toBe(200);
    expect(await edit(hosts)).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["internet"] } });
    expect((await e.call("/agents/web", bearer(root, "GET"))).body).toMatchObject({
      revision: 2, agent: { agent: { approvalPolicy: { internet: "allow-list", allowList: hosts.slice(0, 1) } } },
    });
  });

  it("recovers a narrowing from the durable good Internet choice when the loaded copy is older", async () => {
    const first = await engine({ internet: { mode: "full", revision: "2".repeat(64) }, runnerReporting: true });
    expect((await createOnline(first, online("none"))).status).toBe(201);
    const e = await engine({ schema: first.schema, internet: sites, beforeRecovery: async () => {
      const approvalPolicy = online("full", sites.hosts);
      expect((await first.call("/agents/web", bearer(root, "PATCH", { agent: { approvalPolicy } }, await first.revision("web")))).status).toBe(200);
      // A narrowing committed before shutdown but not yet marked good.
      await pool!.query(`update "${first.schema}".admin_config_entries set revision = revision + 1,
        payload_json = jsonb_set(payload_json, '{agent,status}', '"disabled"') where namespace = 'agent' and entry_key = 'web'`);
    } });
    expect(e.joined().agents[0]?.agent.status).toBe("disabled");
  });

  it("keeps a saved Internet choice through unrelated edits after a lower limit, and still refuses grants beyond it", async () => {
    const savedHosts = ["api.example.com", "docs.example.com"];
    const saved = { ...online("full", savedHosts), computer: "ask" };
    const first = await engine({ internet: { mode: "full", revision: "2".repeat(64) }, computer: "ask", runnerReporting: true });
    expect((await createOnline(first, saved)).status).toBe(201);
    const heldBase = agentBody("held-sub", "bot-b");
    expect((await first.call("/agents", bearer(root, "POST", {
      ...heldBase, agent: { ...heldBase.agent, approvalPolicy: { ...saved, fullInternetCommandApproval: "conversation" } }, token: sealed("bot-b"),
    }))).status).toBe(201);

    const e = await engine({ schema: first.schema, internet: sites, computer: "ask", runnerReporting: true });
    // Signed Class 2 rename and Class 1 workspace unrelated edit (including reordered allowList) save and preserve stored Internet values.
    expect(await e.call("/agents/web", signed("PATCH", "/v1/admin/agents/web", { profile: { name: "Web Renamed" } }, await e.revision("web")))).toMatchObject({ status: 200, body: { applied: true } });
    const reordered = { ...saved, allowList: ["docs.example.com", "api.example.com"] };
    expect(await e.call("/agents/web", bearer(e.workspace, "PATCH", { agent: { approvalPolicy: reordered }, slashAlias: "web-renamed" }, await e.revision("web")))).toMatchObject({ status: 200, body: { applied: true } });
    expect((await e.call("/agents/web", bearer(root, "GET"))).body["agent"]).toMatchObject({
      slashAlias: "web-renamed", profile: { name: "Web Renamed" },
      agent: { approvalPolicy: { computer: "ask", internet: "full", allowList: reordered.allowList } },
    });
    expect(e.joined().agents.find((one) => one.agent.agentId === "web")).toMatchObject({
      slashAlias: "web-renamed", profile: { name: "Web Renamed" }, agent: { approvalPolicy: { computer: "ask", internet: "full", allowList: reordered.allowList } },
    });

    // Prohibited wider Internet, over-offer capability, operator-only sub-setting and mixed over-offer edits remain refused without advancing revision.
    const rev = await e.revision("web");
    const widerInternet = { agent: { approvalPolicy: { ...reordered, allowList: [...reordered.allowList, "extra.example.com"] } } };
    expect(await e.call("/agents/web", signed("PATCH", "/v1/admin/agents/web", widerInternet, rev))).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["internet"] } });
    expect(await e.call("/agents/web", bearer(e.workspace, "PATCH", widerInternet, rev))).toMatchObject({ status: 409, body: { error: "internet-above-ceiling" } });
    const widerComputer = { agent: { approvalPolicy: { ...reordered, computer: "allow" } } };
    expect(await e.call("/agents/web", signed("PATCH", "/v1/admin/agents/web", widerComputer, rev))).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["computer"] } });
    expect(await e.call("/agents/web", bearer(e.workspace, "PATCH", widerComputer, rev))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    const operatorSub = { agent: { approvalPolicy: { ...reordered, fullInternetCommandApproval: "conversation" } } };
    expect(await e.call("/agents/web", signed("PATCH", "/v1/admin/agents/web", operatorSub, rev))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    expect(await e.call("/agents/web", bearer(e.workspace, "PATCH", operatorSub, rev))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    const mixed = { agent: { ...widerInternet.agent, roomScope: { mode: "channels_only", roomIds: ["room-1"] } } };
    expect(await e.call("/agents/web", signed("PATCH", "/v1/admin/agents/web", mixed, rev))).toMatchObject({ status: 403, body: { error: "over-offer" } });
    expect(await e.revision("web")).toBe(rev);

    // The field order lowers Internet access, but with commands on, approved sites skip the site card.
    // The proposed restriction would also widen access, so the room removal must not commit.
    const withinOffer = { agent: { approvalPolicy: { ...reordered, internet: "allow-list", allowList: sites.hosts } } };
    const unsplittable = { agent: { ...withinOffer.agent, roomScope: mixed.agent.roomScope } };
    expect(await e.call("/agents/web", signed("PATCH", "/v1/admin/agents/web", unsplittable, rev))).toMatchObject({ status: 409, body: { error: "mixed-change" } });
    expect(await e.revision("web")).toBe(rev);

    // The Internet change alone is within the lowered offer.
    expect(await e.call("/agents/web", signed("PATCH", "/v1/admin/agents/web", withinOffer, rev))).toMatchObject({ status: 200, body: { applied: true } });
    expect((await e.call("/agents/web", bearer(root, "GET"))).body["agent"]).toMatchObject({
      slashAlias: "web-renamed", profile: { name: "Web Renamed" },
      agent: { approvalPolicy: { computer: "ask", internet: "allow-list", allowList: sites.hosts } },
    });

    // Operator-only sub-settings remain operator-held under a lowered ceiling: non-operators may only narrow.
    const heldRev = await e.revision("held-sub");
    expect(await e.call("/agents/held-sub", signed("PATCH", "/v1/admin/agents/held-sub", { slashAlias: "held-renamed" }, heldRev))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    expect(await e.call("/agents/held-sub", bearer(e.workspace, "PATCH", { slashAlias: "held-renamed" }, heldRev))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    expect(await e.revision("held-sub")).toBe(heldRev);
    expect(await e.call("/agents/held-sub", signed("PATCH", "/v1/admin/agents/held-sub", { agent: { status: "disabled" } }, heldRev))).toMatchObject({ status: 200, body: { applied: true, change: "narrows" } });
    expect((await e.call("/agents/held-sub", bearer(root, "GET"))).body["agent"]).toMatchObject({
      agent: { status: "disabled", approvalPolicy: { internet: "full", allowList: savedHosts, fullInternetCommandApproval: "conversation" } },
    });
  });

  it("enforces Internet and Browser Ask offer boundaries across operator, workspace and relay callers without mutating state", async () => {
    const e = await engine({ internet: sites, computer: "ask", runnerReporting: true });
    expect((await e.call("/agents/offer", signed("GET", "/v1/admin/agents/offer"))).body["internet"]).toEqual({ mode: "allow-list", hosts: sites.hosts });
    const req = (id: string, bot: string, approvalPolicy: Record<string, unknown>) => {
      const base = agentBody(id, bot);
      return { ...base, agent: { ...base.agent, approvalPolicy }, token: sealed(bot) };
    };
    const overFull = req("over", "bot-a", { ...online("full"), computer: "ask" });
    expect(await e.call("/agents", signed("POST", "/v1/admin/agents", overFull))).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["internet"] } });
    expect(await e.call("/agents", bearer(e.workspace, "POST", overFull))).toMatchObject({ status: 409, body: { error: "internet-above-ceiling" } });
    expect(await e.call("/agents", bearer(e.operator, "POST", overFull))).toMatchObject({ status: 409, body: { error: "internet-above-ceiling" } });
    expect(await e.call("/agents/over", bearer(root, "GET"))).toMatchObject({ status: 404 });
    expect(await e.ids.check("over", "page", "bot-b")).toBe("ok");
    expect((await pool!.query(`select 1 from "${e.schema}".admin_secrets where slot_kind = 'agent_token' and slot_id = 'over'`)).rows).toEqual([]);

    const askBrowser = req("bask", "bot-a", { mode: "asker", approverUserIds: [], browser: "ask" });
    expect(await e.call("/agents", signed("POST", "/v1/admin/agents", askBrowser))).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["browser"] } });
    expect(await e.call("/agents", bearer(e.workspace, "POST", askBrowser))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });

    for (const sub of [{ fullInternetCommandApproval: "conversation" }, { networkedCommandFiles: "conversation" }]) {
      const relaxed = req("relaxed", "bot-a", { ...online("allow-list", sites.hosts), computer: "ask", ...sub });
      expect(await e.call("/agents", signed("POST", "/v1/admin/agents", relaxed))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
      expect(await e.call("/agents", bearer(e.workspace, "POST", relaxed))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    }
    expect(await e.call("/agents", signed("POST", "/v1/admin/agents", req("empty", "bot-a", online("allow-list", []))))).toMatchObject({ status: 409, body: { error: "internet-allow-list-empty" } });
    expect(await e.call("/agents", signed("POST", "/v1/admin/agents", req("badhost", "bot-a", online("allow-list", ["other.example.com"]))))).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["internet"] } });

    // Commands-only agent within offer succeeds; editing a site past offer refuses without advancing revision.
    expect((await e.call("/agents", signed("POST", "/v1/admin/agents", req("cmd-web", "bot-a", { ...online("allow-list", sites.hosts), computer: "ask" })))).status).toBe(201);
    const rev = await e.revision("cmd-web");
    const badPatch = { agent: { approvalPolicy: { ...online("allow-list", [...sites.hosts, "other.example.com"]), computer: "ask" } } };
    expect(await e.call("/agents/cmd-web", signed("PATCH", "/v1/admin/agents/cmd-web", badPatch, rev))).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["internet"] } });
    expect(await e.call("/agents/cmd-web", bearer(e.workspace, "PATCH", badPatch, rev))).toMatchObject({ status: 409, body: { error: "internet-host-outside-ceiling" } });
    expect(await e.revision("cmd-web")).toBe(rev);

    // Browser-only agent with Browser Ask keeps browser: "ask" through Internet-only transitions (allow-list <-> full <-> none).
    const browserOnly = await engine({ internet: { mode: "full", revision: "2".repeat(64) }, browserAvailable: () => true, runnerReporting: true });
    const bReq = req("browse-web", "bot-a", { ...online("allow-list", sites.hosts), browser: "ask" });
    expect((await browserOnly.call("/agents", signed("POST", "/v1/admin/agents", bReq))).status).toBe(201);
    for (const next of [{ ...online("full"), browser: "ask" }, { ...online("allow-list", sites.hosts), browser: "ask" }, { ...online("none"), browser: "ask" }]) {
      expect(await browserOnly.call("/agents/browse-web", signed("PATCH", "/v1/admin/agents/browse-web", { agent: { approvalPolicy: next } }, await browserOnly.revision("browse-web")))).toMatchObject({ status: 200, body: { applied: true } });
    }
    expect(browserOnly.joined().agents[0]?.agent.approvalPolicy).toMatchObject({ computer: "off", browser: "ask", internet: "none" });

    // Offline host ceiling refuses Class 2 as 403 over-offer and operator as 409 internet-not-available.
    const offlineHost = await engine();
    const wantNet = req("want", "bot-a", online("allow-list", sites.hosts));
    expect(await offlineHost.call("/agents", signed("POST", "/v1/admin/agents", wantNet))).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["internet"] } });
    expect(await offlineHost.call("/agents", bearer(root, "POST", wantNet))).toMatchObject({ status: 409, body: { error: "internet-not-available" } });
  });

  it("enforces whole-change Internet and Browser Ask narrowing on operator-held agents while preserving operator-only fields", async () => {
    const e = await engine({ internet: { mode: "full", revision: "2".repeat(64) }, computer: "allow", browserAvailable: () => true, runnerReporting: true });
    const basePolicy = {
      mode: "asker", approverUserIds: [], computer: "allow", browser: "allow", internet: "full",
      allowList: ["docs.example.com", "api.example.com"], fullInternetCommandApproval: "conversation", networkedCommandFiles: "conversation",
    };
    const base = agentBody("held-web", "bot-a", {
      profile: { tools: ["docs_search", "workspace_files"] },
      credentialGroups: ["jira"], turnReserveNanoUsd: 100_000_000, dailyBudgetNanoUsd: 5_000_000_000,
    });
    expect((await e.call("/agents", bearer(e.operator, "POST", { ...base, agent: { ...base.agent, approvalPolicy: basePolicy }, token: sealed("bot-a") }))).status).toBe(201);
    const rev0 = await e.revision("held-web");
    const patchAs = (who: "app" | "ws", body: unknown, rev: string) =>
      e.call("/agents/held-web", who === "app" ? signed("PATCH", "/v1/admin/agents/held-web", body, rev) : bearer(e.workspace, "PATCH", body, rev));

    // Widening site list, uncertain command-widening downgrades, dropping operator sub-settings, or mixed room widening all refuse.
    const refusedBodies: Record<string, unknown>[] = [
      { agent: { approvalPolicy: { ...basePolicy, allowList: ["docs.example.com", "api.example.com", "extra.example.com"] } } },
      { agent: { approvalPolicy: { ...basePolicy, internet: "none" } } },
      { agent: { approvalPolicy: { ...basePolicy, internet: "allow-list" } } },
      { agent: { approvalPolicy: { mode: "asker", approverUserIds: [], computer: "allow", browser: "allow", internet: "full", allowList: ["docs.example.com"] } } },
      { agent: { approvalPolicy: { ...basePolicy, allowList: ["docs.example.com"] }, roomScope: { mode: "channels_only", roomIds: ["room-1", "room-2", "room-3"] } } },
    ];
    for (const body of refusedBodies) {
      expect(await patchAs("app", body, rev0)).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
      expect(await patchAs("ws", body, rev0)).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    }
    expect(await e.revision("held-web")).toBe(rev0);

    // Pure narrowing steps succeed and preserve every unrelated operator-only field.
    const step1 = { ...basePolicy, allowList: ["docs.example.com"] };
    expect(await patchAs("app", { agent: { approvalPolicy: step1 } }, await e.revision("held-web"))).toMatchObject({ status: 200, body: { applied: true, change: "narrows" } });
    const step2 = { ...step1, browser: "ask" };
    expect(await patchAs("ws", { agent: { approvalPolicy: step2 } }, await e.revision("held-web"))).toMatchObject({ status: 200, body: { applied: true, change: "narrows" } });
    expect(await patchAs("app", { agent: { approvalPolicy: { ...step2, browser: "allow" } } }, await e.revision("held-web"))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    const browserOnly = { ...step2, computer: "off" };
    expect(await patchAs("app", { agent: { approvalPolicy: browserOnly } }, await e.revision("held-web"))).toMatchObject({ status: 200 });
    const browserRev = await e.revision("held-web");
    const listed = { ...browserOnly, internet: "allow-list" };
    for (const who of ["app", "ws"] as const) {
      expect(await patchAs(who, { agent: { approvalPolicy: listed } }, browserRev)).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    }
    expect(await e.revision("held-web")).toBe(browserRev);
    const step3 = { ...listed, browser: "off" };
    expect(await patchAs("app", { agent: { approvalPolicy: step3 } }, await e.revision("held-web"))).toMatchObject({ status: 200, body: { applied: true, change: "narrows" } });
    const step4 = { ...step3, internet: "none" };
    expect(await patchAs("app", { agent: { approvalPolicy: step4 } }, await e.revision("held-web"))).toMatchObject({ status: 200, body: { applied: true, change: "narrows" } });

    const shown = (await e.call("/agents/held-web", bearer(root, "GET"))).body;
    expect(shown["agent"]).toMatchObject({
      credentialGroups: ["jira"], turnReserveNanoUsd: 100_000_000, dailyBudgetNanoUsd: 5_000_000_000,
      agent: { approvalPolicy: { computer: "off", browser: "off", internet: "none", allowList: ["docs.example.com"], fullInternetCommandApproval: "conversation", networkedCommandFiles: "conversation" } },
    });
  });

  it("shows effective Internet policy from internetState in list and show without leaking host names", async () => {
    const { routes } = modelRoutes();
    const first = await engine({ internet: { mode: "full", revision: "2".repeat(64) }, runnerReporting: true });
    expect((await createOnline(first, online("full", ["docs.example.com", "other.example.com"]))).status).toBe(201);
    const offBody = agentBody("offline", "bot-b");
    expect((await first.call("/agents", bearer(root, "POST", { ...offBody, token: sealed("bot-b") }))).status).toBe(201);
    let entries: Registry["agents"] = [], doctor: RunnerDoctor | undefined, pending = false;
    let block: "connector-unverified" | "connector-attached" | undefined;
    const presences = new Map([["web", { state: { listening: true } }], ["offline", { state: { listening: true } }], ["filed", { state: { listening: true } }]]);
    const e = await engine({
      schema: first.schema, internet: sites,
      runtime: { entries: () => entries, presences, routeStateOf: routes.routeStateOf, fromFile: (entry) => entry.agent.agentId === "filed",
        connectorAccess: (id) => id === "web" && block ? { connectors: true, connectorSandbox: false, connectorBlock: block } : undefined,
        internetDoctor: () => doctor, internetPending: (id) => pending && id === "web" },
    });
    const filedEntry = fileEntry("filed", "bot-c");
    entries = e.agents.join(parseRegistry({
      agents: [{ ...filedEntry, agent: { ...filedEntry.agent, approvalPolicy: { mode: "asker", approverUserIds: [], internet: "allow-list", allowList: ["docs.example.com"] } } }],
    })).registry.agents;
    e.file.set("filed", "bot-c");
    const reader = await e.readToken();
    const read = async (id: string) => (await e.call(`/agents/${id}`, bearer(reader, "GET"))).body;
    const listItem = async (id: string) => ((await e.call("/agents", signed("GET", "/v1/admin/agents"))).body["items"] as Record<string, unknown>[]).find((one) => one["id"] === id);

    expect.soft((await read("web"))["internet"], "no runner doctor").toEqual({ setting: "full", effective: "none", reason: "runner-egress-unavailable", sites: 0 });
    expect.soft((await read("offline"))["internet"], "setting off").toEqual({ setting: "none", effective: "none", reason: "internet-off", sites: 0 });

    const readyDoctor: RunnerDoctor = {
      isolation: "container", docker: true, runsc: false, kvm: false, seccomp: true, ready: true, diagnosis: "synthetic", browser: false,
      egress: true, internetCeiling: "none", commandImage: `sha256:${"a".repeat(64)}`, runnerRevision: "b".repeat(64), incarnation: "incarnation-01234567",
    };
    doctor = readyDoctor;
    expect.soft((await read("web"))["internet"], "runner ceiling none").toEqual({ setting: "full", effective: "none", reason: "host-internet-off", sites: 0 });

    doctor = { ...readyDoctor, internetCeiling: "full" };
    const expected = { setting: "full", effective: "allow-list", reason: "host-internet-limited", sites: 1 };
    expect.soft((await read("web"))["internet"], "admin details").toEqual(expected);
    expect.soft((await listItem("web"))?.["internet"], "list matches show").toEqual(expected);
    const filedShown = await read("filed");
    expect.soft(filedShown["internet"], "file agent within ceiling").toEqual({ setting: "allow-list", effective: "allow-list", sites: 1 });
    expect(JSON.stringify(filedShown)).not.toContain("docs.example.com");

    for (block of ["connector-unverified", "connector-attached"] as const) {
      expect((await read("web"))["internet"]).toEqual({ setting: "full", effective: "none", reason: block, sites: 0 });
    }
    presences.set("web", { state: { listening: false } });
    expect((await read("web"))["internet"]).toMatchObject({ effective: "none", reason: "agent-stopped" });

    pending = true;
    expect.soft((await read("web"))["internet"], "revoke pending").toEqual({ setting: "full", effective: "none", reason: "internet-revoke-pending", sites: 0 });
  });

  function modelRoutes() {
    const key = put(scratch(), "model", "synthetic-model-value-0001");
    const route = (modelId: string, enabled: boolean, apiKeyFile: string) => ({
      id: `openrouter/${modelId}`, provider: "openrouter", modelId, enabled, class: "unmetered", dailyCallCap: 100, apiKeyFile,
    });
    const catalogue = (version: number, enabled?: boolean) => parseModelRoutes({ version, routes: [
      route("down", true, `${key}.missing`), ...enabled === undefined ? [] : [route("primary", enabled, key)],
    ] }, "TOKEN_AGENT_MODEL_ROUTES");
    const routes = modelRouteSet({ catalogue: catalogue(1, true), usage: config.usage, team: "token-test", hostCredentials: [],
      keys: new Map([["openrouter/primary", readRouteKey(key)]]), hostBudget: undefined,
      keySeconds: undefined, keyGraceSeconds: 0, env: {}, log: () => undefined, changed: () => undefined,
      fetch: () => { throw new Error("unexpected request"); }, book: () => { throw new Error("unexpected spend"); } });
    closers.push(() => { routes.stop(); return Promise.resolve(); });
    return { catalogue, routes };
  }

  it("keeps list and show in sync as the listener changes and its route is disabled, enabled and removed", async () => {
    const { catalogue, routes } = modelRoutes();
    const profile = (id: string) => ({ profile: { tools: ["docs_search"], model: { provider: "openrouter", id } } });
    const presences = new Map<string, { state: { listening: boolean; tokenState?: "needs-token" } }>([["filed", { state: { listening: false } }], ["mine", { state: { listening: true } }]]);
    let entries: Registry["agents"] = [];
    const e = await engine({ runtime: { entries: () => entries, presences, routeStateOf: routes.routeStateOf, fromFile: (entry) => entry.agent.agentId !== "paged" } });
    expect((await e.call("/agents", bearer(root, "POST", { ...agentBody("mine", "bot-a", profile("primary")), token: sealed("bot-a") }))).status).toBe(201);
    const reader = await e.readToken();
    const show = async (id: string) => (await e.call(`/agents/${id}`, bearer(reader, "GET"))).body;
    const list = async () => (await e.call("/agents", signed("GET", "/v1/admin/agents"))).body["items"];
    const configured = await show("mine");
    expect(configured).toMatchObject({ id: "mine", source: "admin", revision: 1, token: "set" });
    for (const field of ["listening", "routeState", "ready", "healthy"]) expect(configured).not.toHaveProperty(field);
    expect(await list()).toEqual([configured]);

    entries = e.agents.join(parseRegistry({ agents: [
      fileEntry("filed", "bot-b", profile("primary")), fileEntry("paged", "bot-c", profile("down")),
    ] })).registry.agents;
    e.file.set("filed", "bot-b").set("mine", "bot-d");
    e.page.set("paged", "bot-c");
    const filed = { id: "filed", source: "file", name: "filed-bot", botUsername: "filed-bot", listening: false, routeState: "available" };
    const paged = { id: "paged", source: "page", name: "paged-bot", botUsername: "paged-bot", routeState: "unavailable",
      summary: { rooms: 1, onlyListedRooms: true, roomMode: "channels_only", askerMode: "all_users", model: "openrouter/down", toolCount: 1 } };
    const wrongOwner = { id: "mine", source: "file" };
    const mine = { ...configured, listening: true, routeState: "available" };
    expect.soft(await show("filed"), "stopped listener").toEqual(filed);
    expect.soft(await show("paged"), "unknown listener").toEqual(paged);
    expect.soft(await show("mine"), "live listener").toEqual(mine);
    expect.soft(await list(), "owner and listener").toEqual([mine, filed, wrongOwner, paged]);

    e.held.set("filed", "identity-held-by-admin-agent");
    const held = { id: "filed", source: "file", held: "identity-held-by-admin-agent" };
    expect(await show("filed")).toEqual(held);
    const check = async (phase: string, state: Record<string, unknown>) => {
      const expected = { ...configured, ...state };
      expect.soft(await show("mine"), `${phase} show`).toEqual(expected);
      expect.soft(await list(), `${phase} list`).toEqual([expected, held, wrongOwner, paged]);
    };
    presences.delete("mine");
    expect((await routes.reload(catalogue(2, false))).outcome).toBe("applied");
    await check("disabled", { routeState: "disabled" });
    presences.set("mine", { state: { listening: false } });
    expect((await routes.reload(catalogue(3, true))).outcome).toBe("applied");
    await check("enabled", { listening: false, routeState: "available" });
    expect((await routes.reload(catalogue(4))).outcome).toBe("applied");
    await check("removed", { listening: false });
    presences.set("mine", { state: { listening: false, tokenState: "needs-token" } });
    await check("revoked", { token: "unreadable" });
  });

  // D1601: the view carries browser-state.ts's reduced shape and prints its sentence; setting, open sessions and cards stay off it.
  it("shows a preview-only host's and a sessions-ready host's browser state in the agent view", async () => {
    const { routes } = modelRoutes();
    const presences = new Map([["mine", { state: { listening: true } }]]);
    let entries: Registry["agents"] = [], browser: BrowserState | undefined;
    const e = await engine({ runtime: { entries: () => entries, presences, routeStateOf: routes.routeStateOf, fromFile: () => false, browserState: () => browser } });
    const profile = { profile: { tools: ["docs_search"], model: { provider: "openrouter", id: "primary" } } };
    expect((await e.call("/agents", bearer(root, "POST", { ...agentBody("mine", "bot-a", profile), token: sealed("bot-a") }))).status).toBe(201);
    entries = e.agents.join(parseRegistry({ agents: [] })).registry.agents;
    const reader = await e.readToken();
    const read = async () => {
      const body = (await e.call("/agents/mine", bearer(reader, "GET"))).body;
      return { browser: body["browser"], line: agentDetails(agentDetail(body, "mine")).filter((one) => one.startsWith("browser ")) };
    };
    expect(await read(), "no browser on this host").toEqual({ browser: undefined, line: [] });
    browser = { setting: "ask", preview: { available: true }, sessions: { available: false, reason: "sessions-unsupported", open: 0, cards: ["click", "type", "select"] } };
    expect.soft(await read(), "preview-only host").toEqual({ browser: { preview: { available: true }, sessions: { available: false, reason: "sessions-unsupported" } },
      line: ["browser preview available, sessions sessions-unsupported"] });
    browser = { setting: "allow", preview: { available: true }, sessions: { available: true, open: 2 } };
    expect.soft(await read(), "sessions-ready host").toEqual({ browser: { preview: { available: true }, sessions: { available: true } },
      line: ["browser preview available, sessions available"] });
    expect.soft((await e.call("/agents", signed("GET", "/v1/admin/agents"))).body["items"], "list").toMatchObject([{ id: "mine", browser: { sessions: { available: true } } }]);
  });

  it("distinguishes a page agent refused by the engine from a draft or an owner-disabled agent on the same route", async () => {
    const { catalogue, routes } = modelRoutes();
    expect((await routes.reload(catalogue(2, false))).outcome).toBe("applied");
    const engineId = "engine-test";
    const ids = ["disabled", "draft", "published", "down", "malformed"];
    const bindings = parseRegistry({ agents: ids.map((id) => fileEntry(id, `bot-${id}`)) });
    const client = createSeatRecordClient({ workspaceUrl: "https://page.invalid", boundWorkspaceOrigin: "https://page.invalid", engineId,
      execute: async (req) => {
        if (req.method === "POST") return { status: 200, body: Buffer.from(JSON.stringify({ acceptedReportVersions: ["1.10.0"] })) };
        const id = new URL(req.url).searchParams.get("seat");
        const bytes = id === "malformed" ? "{}" : JSON.stringify({
          contractVersion: "1.1.0", id, version: 1, updatedAt: "2026-12-01T00:00:00.000Z", name: "Example", instructions: "Answer briefly.",
          model: { provider: "openrouter", id: id === "down" ? "down" : "primary" }, tools: ["docs_search"], skills: { commit: "c".repeat(40), ids: [] },
          memory: { retentionDays: 30 }, limits: { perPersonHour: 50, perPersonDay: 200, dailySpendUsd: 5 },
          status: id === "down" ? "published" : id, chat: { claim: randomUUID(), rooms: ["room-1"] },
        });
        return { status: 200, body: Buffer.from(JSON.stringify({ contractVersion: "1.1.0", requestId: req.headers["x-request-id"], engineId,
          seatId: id, seatState: "claimed", kind: "head", headVersion: 1, version: 1, digest: sha(bytes), bytes })) };
      } });
    const log = () => undefined;
    const page = pageRegistrySource({ bindings, client, engineId, workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token",
      modelRoutes: routes.ids, refusal: (entry) => routes.refusal(entry.profile?.model), log, reads: createPageReadBudget({ readsPerMinute: 180, log }) });
    const registry = await page.initial();
    const presences = new Map([["disabled", { state: { listening: false } }]]);
    const e = await engine({ runtime: { entries: () => registry.agents, fromFile: () => false, presences, routeStateOf: routes.routeStateOf, pageStatus: page.pageStatus } });
    for (const id of ids) e.page.set(id, `bot-${id}`);
    const pageRow = (id: string, model = "primary") => ({
      id, source: "page", name: "Example", botUsername: `${id}-bot`,
      summary: { rooms: 1, onlyListedRooms: true, roomMode: "channels_only", askerMode: "all_users", model: `openrouter/${model}`, toolCount: 1 },
    });
    const rows = [
      pageRow("disabled"), pageRow("draft"),
      { ...pageRow("published"), listening: false, routeState: "disabled" },
      { ...pageRow("down", "down"), listening: false, routeState: "unavailable" },
      { id: "malformed", source: "page", name: "malformed-bot", botUsername: "malformed-bot", listening: false, routeState: "unknown" },
    ];
    expect.soft((await e.call("/agents", signed("GET", "/v1/admin/agents"))).body["items"], "page refusal list").toEqual(rows);
    for (const row of rows) expect.soft((await e.call(`/agents/${row.id}`, bearer(root, "GET"))).body, `page ${row.id} show`).toEqual(row);
  });

  it("lists and shows a page-claimed free seat once under page while keeping unclaimed seats, collisions, and mutations unchanged", async () => {
    const { routes } = modelRoutes();
    const profile = { profile: { tools: ["docs_search"], model: { provider: "openrouter", id: "primary" } } };
    const declared = parseRegistry({
      agents: [
        fileEntry("file-only", "bot-f1", profile),
        fileEntry("file-collide", "bot-fc", profile),
        fileEntry("file-unheld", "bot-fu", profile),
      ],
      freeSeats: [
        freeSeat("seat-claimed", "bot-b"),
        freeSeat("seat-free", "bot-s2"),
        freeSeat("seat-mismatch", "bot-s3"),
      ],
    });
    const entries = parseRegistry({
      agents: [
        fileEntry("file-only", "bot-f1", profile),
        fileEntry("seat-claimed", "bot-b", profile),
        fileEntry("page-dynamic", "bot-p1", profile),
        fileEntry("seat-mismatch", "bot-s3-other", profile),
        fileEntry("file-collide", "bot-fc", profile),
        fileEntry("file-unheld", "bot-fu", profile),
      ],
    }).agents;
    const fromFile = (entry: Registry["agents"][number]): boolean => entry.agent.agentId === "file-only";
    const heldMap = new Map<string, { reason: FileHoldReason; entry: Registry["agents"][number] }>([
      ["file-collide", { reason: "agent-id-retired", entry: declared.agents[1]! }],
    ]);
    const presences = new Map<string, { state: { listening: boolean } }>(entries.map((entry) => [entry.agent.agentId, { state: { listening: true } }]));
    const lastRefusal = { at: "2026-12-01T00:00:00Z", reason: "workspace-files-disabled", advice: "Ask the operator to enable files." };
    const e = await engine({
      owners: () => otherOwners({ declared, running: entries, held: heldMap, fromFile }),
      runtime: { entries: () => entries, presences, routeStateOf: routes.routeStateOf, fromFile,
        pageStatus: (id) => id === "file-only" ? { entry: entries[0], refused: false, lastRefusal } : undefined },
    });
    e.declared.now = declared;
    const reader = await e.readToken();

    const identity = (id: string) => ({ id, name: `${id}-bot`, botUsername: `${id}-bot` });
    const pageRow = (id: string) => ({
      ...identity(id), source: "page", listening: true, routeState: "available",
      summary: { rooms: 1, onlyListedRooms: true, roomMode: "channels_only", askerMode: "all_users", model: "openrouter/primary", toolCount: 1 },
    });
    const files = [
      { ...identity("file-only"), source: "file", listening: true, routeState: "available", lastRefusal },
      { ...identity("file-collide"), source: "file", held: "agent-id-retired" },
      { ...identity("file-unheld"), source: "file" },
      { id: "seat-free", source: "file" },
      { id: "seat-mismatch", source: "file" },
    ];
    const claimed = pageRow("seat-claimed");
    const dynamic = pageRow("page-dynamic");
    const listed = (await e.call("/agents", signed("GET", "/v1/admin/agents"))).body["items"];
    expect(listed).toEqual([...files, claimed, dynamic, pageRow("seat-mismatch"), pageRow("file-collide"), pageRow("file-unheld")]);
    for (const row of [...files, claimed, dynamic]) {
      expect.soft((await e.call(`/agents/${row.id}`, signed("GET", `/v1/admin/agents/${row.id}`))).body, `${row.id} signed show`).toEqual(row);
    }
    expect.soft((await e.call("/agents/seat-claimed", bearer(reader, "GET"))).body, "claimed free seat bearer show").toEqual(claimed);

    // Mutation and admission ownership semantics remain unchanged for the claimed free seat.
    expect.soft(await e.call("/agents/seat-claimed", signed("PATCH", "/v1/admin/agents/seat-claimed", { agent: { status: "disabled" } })), "patch refusal").toMatchObject({ status: 409, body: { error: "agent-owned-by-file" } });
    expect.soft(await e.call("/agents", bearer(root, "POST", { ...agentBody("seat-claimed", "bot-a"), token: sealed("bot-a") })), "create id refusal").toMatchObject({ status: 409, body: { error: "agent-id-taken" } });
    expect.soft(await e.call("/agents", bearer(root, "POST", { ...agentBody("taker", "bot-b"), token: sealed("bot-b") })), "create bot refusal").toMatchObject({ status: 409, body: { error: "identity-taken" } });
  });

  // An admin-only host refusing the registry its last agent's retirement leaves would never stop that agent, and a
  // restart refusing a retirement-only registry would never settle it.
  it("stops and settles the sole admin agent's retirement on a host with no file agent, and recovers it after a restart", async () => {
    let proven = false;
    const host = (agentId: string): Retirement => (proven ? { agentId, outcome: "released", token: "revoked" } : { agentId, outcome: "pending", reason: "revoke-unconfirmed" });
    const created = await engine();
    expect((await created.call("/agents", bearer(root, "POST", { ...agentBody("solo", "bot-a"), token: sealed("bot-a") }))).status).toBe(201);
    // The admin-only host, started on its one admin agent.
    const e = await engine({ schema: created.schema, host });
    expect(e.running()).toEqual(["solo"]);
    expect(await e.call("/agents/solo", bearer(root, "DELETE", undefined, await e.revision("solo")))).toMatchObject({ status: 200, body: { applied: true } });
    expect([e.running(), e.handed.at(-1)]).toEqual([[], { run: [], retire: ["solo"] }]);
    await until(async () => (await e.call("/agents/solo", bearer(root, "GET"))).body["held"] === "revoke-unconfirmed", "the retirement pending");
    // The next start has only that pending retirement: it starts, hands it to the host again, and it settles.
    proven = true;
    const again = await engine({ schema: e.schema, host });
    expect(again.handed.at(-1)).toEqual({ run: [], retire: ["solo"] });
    // The release lands before the slot erase (the next test stops between them): wait for both.
    await until(async () => { const body = (await again.call("/agents/solo", bearer(root, "GET"))).body; return body["held"] === "retired" && body["token"] === "missing"; }, "the retirement released and its slot erased");
    expect((await again.call("/agents/solo", bearer(root, "GET"))).body).toMatchObject({ token: "missing", held: "retired" });
  });

  // A completed retirement whose token slot stayed would keep a dead bot's credential at rest for good, shown as set.
  it("erases a retired agent's token slot after a failed erase, and after a stop between release and erase", async () => {
    const e = await engine({ failErase: true });
    for (const [id, bot] of [["gone-a", "bot-a"], ["gone-b", "bot-b"]] as const) {
      expect((await e.call("/agents", bearer(root, "POST", { ...agentBody(id, bot), token: sealed(bot) }))).status).toBe(201);
      expect((await e.call(`/agents/${id}`, bearer(root, "DELETE", undefined, await e.revision(id)))).status).toBe(200);
    }
    // The host proved gone-a's token dead; the erase that follows fails once, and the next apply's refresh erases it.
    await e.agents.settled({ agentId: "gone-a", outcome: "released", token: "revoked" });
    await e.agents.refresh();
    expect((await e.call("/agents/gone-a", bearer(root, "GET"))).body).toMatchObject({ token: "missing", held: "retired" });
    // gone-b's retirement was recorded released, then the engine stopped before its erase: the next start erases it.
    await pool!.query(`update "${e.schema}".token_agent_retired set released_at = now() where agent_id = 'gone-b'`);
    const again = await engine({ schema: e.schema });
    expect((await again.call("/agents/gone-b", bearer(root, "GET"))).body).toMatchObject({ token: "missing", held: "retired" });
  });

  it("records agent creates and refusals under the verified actor and interface", async () => {
    const e = await engine(), path = "/v1/admin/agents", header = "x-agent-core-interface";
    expect((await e.call("/agents/offer", signed("GET", "/v1/admin/agents/offer"))).body["sealedBody"]).toEqual(["aes-256-gcm-v1"]);
    const api = agentsApi(adminClient({ url: e.origin, token: seal(e.workspace) }));
    const relay = (body: unknown, surface = "rc-modal") => signed("POST", path, body, undefined, surface);
    const claimed = (init: RequestInit, surface: string) => {
      const headers = new Headers(init.headers);
      headers.set(header, surface);
      return { ...init, headers };
    };
    const create = async (id: string, bot: string) => {
      const { body } = await agentFields(id, true, { "bot-user": bot, rooms: ["room-1"] }, {}, api);
      return { ...body, token: sealed(bot) };
    };
    const first = await create("first", "bot-a"), request = relay(first);
    expect((await e.call("/agents", claimed(request, "rc-slash"))).status).toBe(401);
    const invalid = await e.call("/agents", relay(first, "cli"));
    expect([invalid.status, invalid.body["error"]]).toEqual([400, "invalid-interface"]);
    expect(await e.audit("first")).toEqual([]);
    expect((await e.call("/agents", request)).status).toBe(201);
    const workspace = (body: unknown) => claimed(bearer(e.workspace, "POST", body), "rc-modal");
    const second = await create("second", "bot-b");
    expect((await api.create(second, true)).applied).toBe(false);
    expect((await e.call("/agents", workspace(second))).status).toBe(201);
    // The offer bounds the relay. Granting a credential group requires an operator on both surfaces.
    const grant = { ...await create("grant", "bot-c"), credentialGroups: ["jira"] };
    for (const init of [relay(grant), workspace(grant)]) {
      const refused = await e.call("/agents", init);
      expect([refused.status, refused.body["error"]]).toEqual([403, "operator-token-required"]);
    }
    const app = adminAppKey(seal(appSecret)).actorKey("user_1");
    const { rows } = await pool!.query<{ target_key: string; outcome: string; actor_id: string; surface: string }>(`select target_key, outcome, actor_id, surface from "${e.schema}".admin_audit_events
      where action = 'agent-create' order by target_key, surface`);
    expect(rows.map((row) => [row.target_key, row.outcome, row.surface, row.actor_id === (row.surface === "api" ? e.workspaceId : app)])).toEqual([
      ["first", "applied", "rc-modal", true], ["grant", "refused", "api", true], ["grant", "refused", "rc-modal", true], ["second", "applied", "api", true],
    ]);
    const current = await api.edit("second");
    const patch = await agentFields("second", false, { rooms: ["room-1", "room-2"] }, {}, api);
    const changed = await api.set("second", completeAgent(patch.body, current.agent), current.view.revision, false);
    expect(changed.applied).toBe(true);
    expect((await api.remove("second", changed.revision, false)).applied).toBe(true);
  });

  // The offer binds the relay app; a workspace token is held to the operator's command and browser ceilings instead (ADR
  // 0079 section 2), so it cannot give an agent unasked shell the operator kept to "ask".
  it("keeps a workspace token's commands within the operator's ceiling, the relay app within the offer, and lets an operator past both", async () => {
    const e = await engine({ computer: "ask" });
    const body = (agentId: string, bot: string, computer: string) => {
      const one = agentBody(agentId, bot);
      return { ...one, agent: { ...one.agent, approvalPolicy: { mode: "asker", approverUserIds: [], computer } }, token: sealed(bot) };
    };
    expect(await e.call("/agents", signed("POST", "/v1/admin/agents", body("unasked", "bot-a", "allow")))).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["computer"] } });
    expect(await e.call("/agents", bearer(e.workspace, "POST", body("unasked", "bot-a", "allow")))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    expect(await e.audit("unasked")).toEqual(["agent-create:refused:over-offer", "agent-create:refused:operator-token-required"]);
    const browsing = agentBody("browsing", "bot-a");
    const browser = { ...browsing, agent: { ...browsing.agent, approvalPolicy: { mode: "asker", approverUserIds: [], browser: "allow" } }, token: sealed("bot-a") };
    expect(await e.call("/agents", bearer(e.workspace, "POST", browser))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    expect(await e.audit("browsing")).toEqual(["agent-create:refused:operator-token-required"]);
    expect(await e.call("/agents", bearer(e.workspace, "POST", body("asking", "bot-a", "ask")))).toMatchObject({ status: 201 });
    expect(await e.call("/agents", bearer(e.operator, "POST", body("unasked", "bot-b", "allow")))).toMatchObject({ status: 201 });
  });

  // A relay app that could widen past the offer, or a relay app or workspace token that could touch an operator's grant,
  // would hand a chat administrator the operator's credentials and tools.
  it("keeps a relay app inside the offer, keeps it and a workspace token off an operator's fields, and lets any of them narrow", async () => {
    const e = await engine();
    const inOffer = await e.call("/agents", signed("POST", "/v1/admin/agents", { ...agentBody("helper", "bot-a"), token: sealed("bot-a") }));
    expect(inOffer).toMatchObject({ status: 201, body: { ok: true, applied: true } });
    expect(e.running()).toEqual(["helper"]);
    // Commands are past the offer on a host without a command runner, judged on the whole result.
    const asks = agentBody("wider", "bot-b");
    const past = await e.call("/agents", signed("POST", "/v1/admin/agents", { ...asks, agent: { ...asks.agent, approvalPolicy: { mode: "asker", approverUserIds: [], computer: "ask" } }, token: sealed("bot-b") }));
    expect(past).toMatchObject({ status: 403, body: { error: "over-offer", fields: ["computer"] } });
    // An env: or any other host reference is not a shape the route takes; only `file:<id>.token` is ever stored.
    expect((await e.call("/agents", bearer(root, "POST", { ...agentBody("refd", "bot-b"), token: { custody: "host-ref", ref: "file:other.token" } }))).status).toBe(400);

    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("granted", "bot-b", { credentialGroups: ["jira"] }), token: sealed("bot-b") }))).toMatchObject({ status: 201 });
    const rooms = (n: number) => ({ agent: { roomScope: { mode: "channels_only", roomIds: ["room-1", "room-2", "room-3", "room-4"].slice(0, n) } } });
    const wider = (change: string) => change === "rooms" ? rooms(3) : { profile: { tools: ["docs_search"], instructions: "Answer in one line." } };
    for (const change of ["instructions", "rooms"]) {
      for (const as of [(body: unknown, rev: string) => signed("PATCH", "/v1/admin/agents/granted", body, rev), (body: unknown, rev: string) => bearer(e.workspace, "PATCH", body, rev)]) {
        expect(await e.call("/agents/granted", as(wider(change), await e.revision("granted")))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
      }
    }
    for (const as of [(body: unknown, rev: string) => signed("PATCH", "/v1/admin/agents/granted", body, rev), (body: unknown, rev: string) => bearer(e.workspace, "PATCH", body, rev)]) {
      expect(await e.call("/agents/granted", as({ token: sealed("bot-b") }, await e.revision("granted")))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    }
    expect(await e.call("/agents/granted", bearer(e.operator, "PATCH", rooms(4), await e.revision("granted")))).toMatchObject({ status: 200, body: { applied: true } });
    for (const [i, as] of [(body: unknown, rev: string) => signed("PATCH", "/v1/admin/agents/granted", body, rev), (body: unknown, rev: string) => bearer(e.workspace, "PATCH", body, rev), (body: unknown, rev: string) => bearer(e.operator, "PATCH", body, rev)].entries()) {
      expect(await e.call("/agents/granted", as(rooms(3 - i), await e.revision("granted")))).toMatchObject({ status: 200, body: { applied: true } });
    }
    // Each refusal wrote one refused row and nothing else: the document's revision moved only for the four that applied.
    expect(await e.audit("granted")).toEqual(["agent-create:applied:", ...Array<string>(6).fill("agent-set:refused:operator-token-required"), ...Array<string>(4).fill("agent-set:applied:")]);
    expect(await e.audit("wider")).toEqual(["agent-create:refused:over-offer"]);
    expect((await e.call("/agents/granted", bearer(root, "GET"))).body).toMatchObject({ id: "granted", source: "admin", revision: 5, token: "set", custody: "sealed-db" });
    expect(JSON.stringify((await e.call("/agents", signed("GET", "/v1/admin/agents"))).body)).not.toContain(tokenOf("bot-b"));
  });

  // An id that ran before, or a bot another agent holds, would inherit that agent's grants, memory and approvals.
  it("uses an id once and a bot once, and refuses a token that is not the agent's bot", async () => {
    const e = await engine();
    const [first, second] = await Promise.all([
      e.call("/agents", bearer(root, "POST", { ...agentBody("one", "bot-a"), token: sealed("bot-a") })),
      e.call("/agents", bearer(root, "POST", { ...agentBody("two", "bot-a"), token: sealed("bot-a") })),
    ]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    expect([first, second].find((one) => one.status === 409)?.body).toEqual({ error: "identity-taken" });
    const created = first.status === 201 ? "one" : "two";
    expect(await e.call(`/agents/${created}`, bearer(root, "PATCH", { token: sealed("bot-b") }, await e.revision(created)))).toMatchObject({ status: 409, body: { error: "identity-mismatch" } });
    e.file.set("filed", "bot-c");
    // A file agent reads by its owner, and a write to it needs no revision: the owner's code comes first.
    expect((await e.call("/agents/filed", bearer(root, "GET"))).body).toEqual({ id: "filed", source: "file" });
    expect(await e.call("/agents/filed", bearer(root, "PATCH", { agent: { status: "disabled" } }))).toMatchObject({ status: 409, body: { error: "agent-owned-by-file" } });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("filed", "bot-b"), token: sealed("bot-b") }))).toMatchObject({ status: 409, body: { error: "agent-id-taken" } });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("other", "bot-c"), token: sealed("bot-c") }))).toMatchObject({ status: 409, body: { error: "identity-taken" } });

    expect(await e.call(`/agents/${created}`, bearer(root, "DELETE", undefined, await e.revision(created)))).toMatchObject({ status: 200, body: { applied: true } });
    expect(e.running()).toEqual([]);
    // The retired agent keeps its bot until its retirement is released (its token proven dead).
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("three", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 409, body: { error: "identity-taken" } });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody(created, "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 409, body: { error: "agent-id-retired" } });
    // After a restart, from the stored documents alone; and an id only other agent-keyed state names, with no ledger row.
    const again = await engine({ schema: e.schema });
    expect(await again.call("/agents", bearer(root, "POST", { ...agentBody(created, "bot-b"), token: sealed("bot-b") }))).toMatchObject({ status: 409, body: { error: "agent-id-retired" } });
    await pool!.query(`insert into "${e.schema}".token_agent_retired (agent_id, bot_user_id, retired_at, source) values ('gone', 'bot-z', now(), 'page')`);
    expect(await again.call("/agents", bearer(root, "POST", { ...agentBody("gone", "bot-b"), token: sealed("bot-b") }))).toMatchObject({ status: 409, body: { error: "agent-id-retired" } });
  });

  it("keeps a workspace instructions edit within the browser ceiling when the image disappears", async () => {
    let available = true;
    const e = await engine({ computer: "ask", browserAvailable: () => available });
    const one = agentBody("browsing", "bot-a");
    const browser = { ...one, agent: { ...one.agent, approvalPolicy: { mode: "asker", approverUserIds: [], browser: "allow" } }, token: sealed("bot-a") };
    expect(await e.call("/agents", bearer(e.workspace, "POST", browser))).toMatchObject({ status: 201 });
    available = false;
    const edit = { profile: { instructions: "Answer briefly." } };
    expect(await e.call("/agents/browsing", bearer(e.workspace, "PATCH", edit, await e.revision("browsing")))).toMatchObject({ status: 200 });
    expect(e.joined().agents[0]).toMatchObject({ ...edit, agent: { approvalPolicy: { browser: "allow" } } });
  });

  it("publishes an unavailable skill without granting its tool and keeps it on a later edit", async () => {
    const { team, dir } = await skillsSource(tokenTestTeam(), { "browser-skill": ["needs: browser"], "commands-skill": ["needs: commands"], "optional-skill": ["needs-better-with: commands"] });
    dirs.push(dir);
    const e = await engine({ team, computer: "off" });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("skilled", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 201 });
    const skills = { commit: team.skills?.commit, ids: ["browser-skill", "commands-skill", "optional-skill"] };
    const patch = async (body: object) => e.call("/agents/skilled", bearer(root, "PATCH", body, await e.revision("skilled")));
    expect(await patch({ profile: { tools: ["docs_search"], skills } })).toMatchObject({ status: 200, body: { skills: [
      { skill: "browser-skill", state: "greyed", reason: "Needs an interactive browser: an operator enables Browser for the Agents page." },
      { skill: "commands-skill", state: "greyed", reason: "Needs Commands: an operator allows Commands for agents on this engine." },
      { skill: "optional-skill", state: "ready-partial" },
    ] } });
    expect(await patch({ profile: { instructions: "Answer briefly." } })).toMatchObject({ status: 200 });
    const saved = e.joined().agents[0];
    expect(saved?.profile).toMatchObject({ tools: ["docs_search"], skills, instructions: "Answer briefly." });
    expect(saved?.agent.approvalPolicy.computer).toBe("off");
    expect((await e.call("/agents/skilled", bearer(root, "GET"))).body).toMatchObject({ revision: 3, agent: { profile: { skills } } });
  });

  it("reflects browser cleanup holds in save replies without inheriting unrelated old runtime limitations on policy edits", async () => {
    const { team, dir } = await skillsSource(tokenTestTeam(), {
      "files-guide": ["needs: files"],
      "preview-guide": ["needs: browser-preview"],
      "session-guide": ["needs: browser"],
    });
    dirs.push(dir);
    const { routes } = modelRoutes();
    const presences = new Map<string, { state: { listening: boolean } }>([["held", { state: { listening: true } }], ["upgrade", { state: { listening: true } }]]);
    const browsers = new Map<string, BrowserState>();
    let entries: Registry["agents"] = [];
    const e = await engine({
      team, computer: "ask", browserAvailable: () => true,
      runtime: { entries: () => entries, presences, routeStateOf: routes.routeStateOf, fromFile: () => false, browserState: (id) => browsers.get(id) },
    });
    const ids = ["files-guide", "preview-guide", "session-guide"];
    const skills = { commit: team.skills?.commit, ids };
    const stateMap = (body: Record<string, unknown>) =>
      Object.fromEntries(((body["skills"] as { skill: string; state: string }[] | undefined) ?? []).map((one) => [one.skill, one.state]));

    // 1. Agent with browser + files: ready before hold, then interactive sessions greyed while preview/files stay ready under consent-cleanup.
    const heldBase = agentBody("held", "bot-a", { profile: { tools: ["docs_search", workspaceFilesTool], skills } });
    const createdHeld = await e.call("/agents", bearer(root, "POST", {
      ...heldBase, agent: { ...heldBase.agent, approvalPolicy: { mode: "asker", approverUserIds: [], browser: "ask" } }, token: sealed("bot-a"),
    }));
    expect(createdHeld.status).toBe(201);
    expect.soft(stateMap(createdHeld.body)).toEqual({ "files-guide": "ready", "preview-guide": "ready", "session-guide": "ready" });
    entries = e.agents.join(parseRegistry({ agents: [] })).registry.agents;
    browsers.set("held", { setting: "ask", preview: { available: true }, sessions: { available: false, reason: "consent-cleanup", open: 0, cards: ["click", "type", "select"] } });
    const patchedHeld = await e.call("/agents/held", bearer(root, "PATCH", { profile: { instructions: "Answer briefly." } }, await e.revision("held")));
    expect(patchedHeld.status).toBe(200);
    expect.soft(stateMap(patchedHeld.body)).toEqual({ "files-guide": "ready", "preview-guide": "ready", "session-guide": "greyed" });
    const sameHeld = await e.call("/agents/held", bearer(root, "PATCH", { profile: { instructions: "Answer briefly." } }, await e.revision("held")));
    expect(sameHeld.status).toBe(200);
    expect.soft(stateMap(sameHeld.body)).toEqual({ "files-guide": "ready", "preview-guide": "ready", "session-guide": "greyed" });

    // 2. Brand-new dry-run create never inherits another agent's hold.
    const freshBase = agentBody("fresh", "bot-c", { profile: { tools: ["docs_search", workspaceFilesTool], skills } });
    const dryCreate = await e.call("/agents?dryRun=true", bearer(root, "POST", {
      ...freshBase, agent: { ...freshBase.agent, approvalPolicy: { mode: "asker", approverUserIds: [], browser: "allow" } }, token: sealed("bot-c"),
    }));
    expect(dryCreate.status).toBe(200);
    expect.soft(stateMap(dryCreate.body)).toEqual({ "files-guide": "ready", "preview-guide": "ready", "session-guide": "ready" });

    // 3. Policy edit enabling browser + files never inherits old browser-off / files-off runtime limitations.
    const upgradeBase = agentBody("upgrade", "bot-b", { profile: { tools: ["docs_search"], skills } });
    const createdUpgrade = await e.call("/agents", bearer(root, "POST", {
      ...upgradeBase, agent: { ...upgradeBase.agent, approvalPolicy: { mode: "asker", approverUserIds: [], browser: "off" } }, token: sealed("bot-b"),
    }));
    expect(createdUpgrade.status).toBe(201);
    expect.soft(stateMap(createdUpgrade.body)).toEqual({ "files-guide": "greyed", "preview-guide": "greyed", "session-guide": "greyed" });
    entries = e.agents.join(parseRegistry({ agents: [] })).registry.agents;
    browsers.set("upgrade", { setting: "off", preview: { available: false, reason: "browser-off" }, sessions: { available: false, reason: "browser-off", open: 0 } });
    const enablePatch = {
      agent: { approvalPolicy: { mode: "asker", approverUserIds: [], browser: "allow" } },
      profile: { tools: ["docs_search", workspaceFilesTool], skills },
    };
    const dryUpgrade = await e.call("/agents/upgrade?dryRun=true", bearer(root, "PATCH", enablePatch, await e.revision("upgrade")));
    expect(dryUpgrade.status).toBe(200);
    expect.soft(stateMap(dryUpgrade.body)).toEqual({ "files-guide": "ready", "preview-guide": "ready", "session-guide": "ready" });
    browsers.set("upgrade", { setting: "allow", preview: { available: false, reason: "files-off" }, sessions: { available: false, reason: "files-off", open: 0 } });
    const savedUpgrade = await e.call("/agents/upgrade", bearer(root, "PATCH", enablePatch, await e.revision("upgrade")));
    expect(savedUpgrade.status).toBe(200);
    expect.soft(stateMap(savedUpgrade.body)).toEqual({ "files-guide": "ready", "preview-guide": "ready", "session-guide": "ready" });
  });

  // A KEK taken away must not stop every agent, nor show where a token lives.
  it("holds only the agent whose sealed token cannot open, and shows it unreadable", async () => {
    const tokensDir = scratch();
    put(tokensDir, "filed.token", tokenOf("bot-b"));
    const e = await engine({ tokensDir });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("pasted", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 201 });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("filed", "bot-b"), token: { custody: "host-ref", ref: "file:filed.token" } }))).toMatchObject({ status: 201 });
    const without = await engine({ schema: e.schema, kek: false, tokensDir });
    expect(await without.call("/agents", bearer(root, "POST", { ...agentBody("late", "bot-c"), token: sealed("bot-c") }))).toMatchObject({ status: 409, body: { error: "sealed-secrets-disabled" } });
    expect(without.agents.join(parseRegistry({ agents: [] })).registry.agents.map((entry) => entry.agent.agentId)).toEqual(["filed"]);
    expect(without.agents.health().held).toEqual([{ agentId: "pasted", reason: "token-unreadable" }]);
    const shown = await without.call("/agents/pasted", bearer(root, "GET"));
    expect(shown.body).toMatchObject({ token: "unreadable", custody: "sealed-db", held: "token-unreadable" });
    expect(JSON.stringify(shown.body)).not.toMatch(/file:|k1|fingerprint/);
  });

  // One agent's failed publish must not stop the others' edits.
  it("holds the one agent whose publish is refused while another agent's edit applies", async () => {
    const e = await engine({ refuse: (registry) => registry.agents.some((entry) => entry.agent.agentId === "left" && !entry.agent.roomScope.roomIds.includes("room-2")) ? "spec-refused" : undefined });
    for (const [id, bot] of [["left", "bot-a"], ["right", "bot-b"]] as const) expect(await e.call("/agents", bearer(root, "POST", { ...agentBody(id, bot), token: sealed(bot) }))).toMatchObject({ status: 201 });
    expect(await e.call("/agents/left", bearer(root, "PATCH", { agent: { roomScope: { mode: "channels_only", roomIds: ["room-1"] } } }, await e.revision("left")))).toMatchObject({ status: 503, body: { error: "admin-publish-failed" } });
    expect(await e.call("/agents/right", bearer(root, "PATCH", { agent: { roomScope: { mode: "channels_only", roomIds: ["room-1"] } } }, await e.revision("right")))).toMatchObject({ status: 200, body: { applied: true } });
    expect(e.running().sort()).toEqual(["left", "right"]);
    expect(e.agents.join(parseRegistry({ agents: [] })).registry.agents.find((entry) => entry.agent.agentId === "left")?.agent.roomScope.roomIds).toEqual(["room-1", "room-2"]);
    // A budget the agent leaves unset runs at the host's per-agent ceiling, as a file agent's does.
    expect(e.agents.join(parseRegistry({ host: { maxAgentDailyBudgetNanoUsd: 7 }, agents: [] })).registry.agents.map((entry) => entry.dailyBudgetNanoUsd)).toEqual([7, 7]);
  });

  // A Class 2 caller who set the per-turn hold to almost nothing would let every turn spend past the host's and routes' day caps.
  it("lets only an operator set an agent's turn reserve, and anyone else only raise it", async () => {
    const e = await engine();
    const low = { ...agentBody("cheap", "bot-a", { turnReserveNanoUsd: 1 }), token: sealed("bot-a") };
    for (const init of [signed("POST", "/v1/admin/agents", low), bearer(e.workspace, "POST", low)]) expect(await e.call("/agents", init)).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
    expect(await e.call("/agents", bearer(e.operator, "POST", low))).toMatchObject({ status: 201 });
    expect(await e.call("/agents/cheap", bearer(e.workspace, "PATCH", { turnReserveNanoUsd: 60_000_000 }, await e.revision("cheap")))).toMatchObject({ status: 200, body: { applied: true } });
    expect(await e.call("/agents/cheap", bearer(e.workspace, "PATCH", { turnReserveNanoUsd: 1 }, await e.revision("cheap")))).toMatchObject({ status: 403, body: { error: "operator-token-required" } });
  });

  it("agrees between dry run and create for a finite budget and above-default turn reserve, then applies a mixed edit in two revisions", async () => {
    const e = await engine();
    const capped = { ...agentBody("capped", "bot-a", { dailyBudgetNanoUsd: 5_000_000_000, turnReserveNanoUsd: 100_000_000 }), token: sealed("bot-a") };
    expect(await e.call("/agents?dryRun=true", bearer(e.operator, "POST", capped))).toMatchObject({ status: 200, body: { ok: true, applied: false, dryRun: true, revision: 0, change: "widens" } });
    expect(await e.call("/agents", bearer(e.operator, "POST", capped))).toMatchObject({ status: 201, body: { ok: true, applied: true, revision: 1, change: "widens" } });
    expect((await e.call("/agents/capped", bearer(e.operator, "GET"))).body).toMatchObject({ revision: 1, agent: { dailyBudgetNanoUsd: 5_000_000_000, turnReserveNanoUsd: 100_000_000 } });
    const rev = await e.revision("capped");
    const patch = { dailyBudgetNanoUsd: 2_000_000_000, turnReserveNanoUsd: 60_000_000 };
    expect(await e.call("/agents/capped?dryRun=true", bearer(e.operator, "PATCH", patch, rev))).toMatchObject({
      status: 200, body: { applied: false, revision: 1, change: "mixed" },
    });
    expect(await e.call("/agents/capped", bearer(e.operator, "PATCH", patch, rev))).toMatchObject({
      status: 200, body: { applied: true, revision: 3, change: "mixed" },
    });
    expect((await e.call("/agents/capped", bearer(root, "GET"))).body["agent"]).toMatchObject(patch);
  });

  it.each([false, true])("restricts rooms before adding a tool (second publish refused: %s)", async (fail) => {
    const e = await engine({ refuse: (registry) => fail && registry.agents.some((one) => one.profile?.tools?.includes("docs_search")) ? "spec-refused" : undefined });
    const body = agentBody("guide", "bot-a", { profile: { tools: [] } });
    expect((await e.call("/agents", signed("POST", "/v1/admin/agents", { ...body, token: sealed("bot-a") }))).status).toBe(201);
    const patch = { agent: { roomScope: { mode: "channels_only", onlyListedRooms: true, roomIds: ["room-1"] } }, profile: { tools: ["docs_search"] } };
    const rev = await e.revision("guide");
    expect(await e.call("/agents/guide", signed("PATCH", "/v1/admin/agents/guide", patch, rev))).toMatchObject(fail
      ? { status: 503, body: { error: "agent-partly-applied", revision: 2 } }
      : { status: 200, body: { applied: true, change: "mixed", revision: 3 } });
    expect(e.joined().agents[0]).toMatchObject({ agent: patch.agent, profile: { tools: fail ? [] : ["docs_search"] } });
    expect((await e.call("/agents/guide", signed("PATCH", "/v1/admin/agents/guide", patch, rev))).body["error"]).toBe("revision-conflict");
  });

  // An operator's free seat, or a seat the page recorded, taken by an admin agent would lose its page claim for good.
  it("refuses a create on a free seat's id or bot or a recorded page seat's bot, and the seat can still be claimed", async () => {
    const e = await engine();
    e.declared.now = parseRegistry({ agents: [fileEntry("listed", "bot-d", { slashAlias: "listing" })], freeSeats: [freeSeat("seat-1", "bot-b")] });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("seat-1", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 409, body: { error: "agent-id-taken" } });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("taker", "bot-b"), token: sealed("bot-b") }))).toMatchObject({ status: 409, body: { error: "identity-taken" } });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("listing", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 409, body: { error: "name-taken" } });
    expect(await e.ids.check("seat-1", "page", "bot-b")).toBe("ok");
    expect(await e.ids.admit("seat-2", "page", "bot-c")).toBe("ok");
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("late", "bot-c"), token: sealed("bot-c") }))).toMatchObject({ status: 409, body: { error: "identity-taken" } });
  });

  // A free or recorded page seat answers to its id once it runs: an admin alias on that id would give the joined registry
  // two agents on one name, and the host would refuse every reload.
  it("refuses an admin alias equal to a free seat's or a recorded page seat's id", async () => {
    const e = await engine();
    e.declared.now = parseRegistry({ agents: [], freeSeats: [freeSeat("s1", "bot-b")] });
    expect(await e.ids.admit("s2", "page", "bot-c")).toBe("ok");
    for (const alias of ["s1", "s2"]) {
      expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("helper", "bot-a", { slashAlias: alias }), token: sealed("bot-a") }))).toMatchObject({ status: 409, body: { error: "name-taken" } });
    }
  });

  // A rename waits its turn behind another admin write; a seat the page records meanwhile is judged when that turn comes.
  it("refuses a rename onto a page seat recorded while the rename waited in the queue", async () => {
    let entered!: () => void;
    let open!: () => void;
    const inQueue = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let holding = false;
    // The rename's first step: a read of the recorded seats before its turn (the code before this fix), or joining the queue.
    let first: ((step: "read" | "queued") => void) | undefined;
    const e = await engine({ beforeCommit: () => { if (!holding) return Promise.resolve(); entered(); return gate; },
      afterRecordedRead: () => { first?.("read"); }, onChange: (action) => { if (action === "agent-set") first?.("queued"); } });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("plain", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 201 });
    holding = true;
    const blocker = e.call("/agents", bearer(root, "POST", { ...agentBody("blocker", "bot-b"), token: sealed("bot-b") }));
    await inQueue;
    const revision = await e.revision("plain");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const step = new Promise<"read" | "queued">((resolve, reject) => {
      first = resolve;
      timer = setTimeout(() => { reject(new Error("setup: the rename neither read the recorded seats nor joined the queue")); }, 10_000);
    });
    const rename = e.call("/agents/plain", bearer(root, "PATCH", { slashAlias: "s3" }, revision));
    expect(["read", "queued"]).toContain(await step);
    clearTimeout(timer);
    first = undefined;
    // After that first step, the page records the seat: after an early read, or while the rename waits its turn.
    expect(await e.ids.admit("s3", "page", "bot-c")).toBe("ok");
    open();
    expect(await blocker).toMatchObject({ status: 201 });
    expect(await rename).toMatchObject({ status: 409, body: { error: "name-taken" } });
  });

  // A failed read in a rename's turn writes nothing, and the changes queued behind it still run.
  it("answers 503 when a rename cannot read the recorded seats in its turn, keeps the document and token, and runs the next change", async () => {
    let fail = false;
    const e = await engine({ afterRecordedRead: () => { if (fail) { fail = false; throw new Error("synthetic read failure"); } } });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("plain", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 201 });
    const revision = await e.revision("plain");
    const slot = async () => (await pool!.query(`select custody_mode, generation, ciphertext_b64 from "${e.schema}".admin_secrets where slot_kind = 'agent_token' and slot_id = 'plain'`)).rows as Record<string, unknown>[];
    const before = await slot();
    expect(before).toHaveLength(1);
    fail = true;
    expect(await e.call("/agents/plain", bearer(root, "PATCH", { slashAlias: "renamed", token: sealed("bot-a") }, revision))).toMatchObject({ status: 503, body: { error: "agent-ids-unavailable" } });
    expect(await e.revision("plain")).toBe(revision);
    expect(await slot()).toEqual(before);
    expect(await e.call("/agents/plain", bearer(root, "PATCH", { slashAlias: "renamed" }, revision))).toMatchObject({ status: 200, body: { applied: true } });
  });

  // A page claim can land while a rename waits for its commit, or an alias was stored before the name rule: the joined
  // registry still applies, the page agent runs, and the admin agent waits until it is renamed.
  it("holds an admin agent as name-taken when a page seat takes its new name during the rename, and the page agent runs", async () => {
    let pause: (() => Promise<void>) | undefined;
    const e = await engine({ afterRecordedRead: () => pause?.() });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("plain", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 201 });
    const revision = await e.revision("plain");
    // Paused after the rename's read in its turn, the page records seat s3; then the rename commits and publishes.
    pause = async () => { pause = undefined; expect(await e.ids.admit("s3", "page", "bot-c")).toBe("ok"); };
    expect(await e.call("/agents/plain", bearer(root, "PATCH", { slashAlias: "s3" }, revision))).toMatchObject({ status: 200, body: { applied: true } });
    expect(pause).toBeUndefined();
    // The page then publishes its agent on s3.
    e.source.now = parseRegistry({ agents: [fileEntry("s3", "bot-c")] });
    expect(await e.reload()).toEqual({ outcome: "applied" });
    expect(e.running()).toEqual(["s3"]);
    expect((await e.call("/agents/plain", bearer(root, "GET"))).body).toMatchObject({ held: "name-taken" });
    await vi.waitFor(async () => { expect(await e.audit("plain")).toContain("agent-held:refused:name-taken"); });
  });

  // Only what the joined registry refuses holds an admin agent: a shared page name is one ambiguous typed name.
  it("keeps an admin agent running when a page agent's name slugs to its alias, and both run", async () => {
    const e = await engine();
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("plain", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 201 });
    e.source.now = parseRegistry({ agents: [fileEntry("s4", "bot-c", { profile: { tools: ["docs_search"], name: "Plain" } })] });
    expect(await e.reload()).toEqual({ outcome: "applied" });
    expect([...e.running()].sort()).toEqual(["plain", "s4"]);
    expect((await e.call("/agents/plain", bearer(root, "GET"))).body).not.toHaveProperty("held");
  });

  // `/agent support` reaching an admin agent named `support` would hand the file agent's door to whoever made it.
  it("refuses a name another owner's agent answers to, and takes the bot's username from Rocket.Chat", async () => {
    const e = await engine();
    e.file.set("helpdesk", "bot-z");
    e.names.set("helpdesk", ["helpdesk", "support", "helpdesk-bot", ""]);
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("support", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 409, body: { error: "name-taken" } });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("aside", "bot-a", { slashAlias: "helpdesk" }), token: sealed("bot-a") }))).toMatchObject({ status: 409, body: { error: "name-taken" } });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("plain", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 201 });
    expect((await e.call("/agents/plain", bearer(root, "GET"))).body).toMatchObject({ agent: { agent: { username: "a-bot" } } });
    expect(await e.call("/agents/plain", bearer(root, "PATCH", { slashAlias: "support" }, await e.revision("plain")))).toMatchObject({ status: 409, body: { error: "name-taken" } });
    expect(await e.call("/agents/plain", bearer(root, "PATCH", { profile: { tools: ["docs_search"], name: "Support" } }, await e.revision("plain")))).toMatchObject({ status: 409, body: { error: "name-taken" } });
    expect(await e.call("/agents/plain", bearer(root, "PATCH", { agent: { username: "support" } }, await e.revision("plain")))).toMatchObject({ status: 409, body: { error: "identity-mismatch" } });
  });

  // Two renames checked before either published would both land, and `/agent shared` would reach neither agent.
  it("admits one of two concurrent renames to the same name and refuses the other in the queue", async () => {
    const e = await engine();
    for (const [id, bot] of [["alpha", "bot-a"], ["beta", "bot-b"]] as const) expect(await e.call("/agents", bearer(root, "POST", { ...agentBody(id, bot), token: sealed(bot) }))).toMatchObject({ status: 201 });
    const operator: AgentCaller = { handoff: { caller: { class: 1, by: { kind: "operator-token", id: "root" }, surface: "api" }, condition: undefined }, operator: true };
    const rename = (id: string) => e.agents.patch(id, { profile: { tools: ["docs_search"], name: "Shared" } }, undefined, operator, 1, false);
    const results = await Promise.all([rename("alpha"), rename("beta")]);
    expect(results.map((one) => one.ok)).toEqual([true, false]);
    expect(results[1]).toMatchObject({ status: 409, code: "name-taken" });
    expect(await e.audit("beta")).toEqual(["agent-create:applied:", "agent-set:refused:name-taken"]);
  });

  // A file entry pointing its tokenFile at an admin agent's slot would carry that agent's token out of the admin side.
  it("hands an admin agent's token only to its own entry", async () => {
    const e = await engine();
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("victim", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 201 });
    expect(e.agents.token("admin-agent:victim", "victim", "bot-a")).toBeDefined();
    expect([e.agents.token("admin-agent:victim", "thief", "bot-c"), e.agents.token("admin-agent:victim", "victim", "bot-c")]).toEqual([undefined, undefined]);
  });

  // A refused token change that still replaced the stored token would start the agent on it at the next restart.
  it("keeps the stored token when a token change's publish is refused", async () => {
    let refusing = false;
    const e = await engine({ refuse: () => (refusing ? "spec-refused" : undefined) });
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("kept", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 201 });
    const slot = async () => (await pool!.query(`select custody_mode, generation, ciphertext_b64 from "${e.schema}".admin_secrets where slot_kind = 'agent_token' and slot_id = 'kept'`)).rows as Record<string, unknown>[];
    const before = await slot();
    refusing = true;
    expect(await e.call("/agents/kept", bearer(root, "PATCH", { token: sealed("bot-a") }, await e.revision("kept")))).toMatchObject({ status: 503, body: { error: "admin-publish-failed" } });
    expect(await slot()).toEqual(before);
  });

  // A takeover attempt or a token left at rest that leaves no trace cannot be found afterwards.
  it("audits a write aimed at another owner's agent, and logs a failed token erase", async () => {
    const e = await engine({ failErase: true });
    e.file.set("filed", "bot-c");
    expect(await e.call("/agents/filed", bearer(e.workspace, "PATCH", { agent: { status: "disabled" } }))).toMatchObject({ status: 409, body: { error: "agent-owned-by-file" } });
    expect(await e.call("/agents/filed", bearer(e.workspace, "DELETE"))).toMatchObject({ status: 409, body: { error: "agent-owned-by-file" } });
    expect(await e.audit("filed")).toEqual(["agent-set:refused:agent-owned-by-file", "agent-remove:refused:agent-owned-by-file"]);
    expect((await e.call("/agents", bearer(root, "POST", { ...agentBody("gone", "bot-a"), token: sealed("bot-a") }))).status).toBe(201);
    expect((await e.call("/agents/gone", bearer(root, "DELETE", undefined, await e.revision("gone")))).status).toBe(200);
    await e.agents.settled({ agentId: "gone", outcome: "released", token: "revoked" });
    expect(e.log).toContainEqual({ event: "admin-publish-failed", document: "agent:gone", reason: "slot-erase-failed" });
  });

  // Admin agents past the operator's ceiling would run more presences than the operator allowed; a place counted twice
  // would refuse an agent there is room for.
  it("counts each reserved place once against the operator's agent ceiling, on create and on rebuild", async () => {
    const e = await engine({ maxAgents: 2 });
    // The file's free seat s1, which the page has claimed: one place, though the file and the page both name it.
    e.declared.now = parseRegistry({ agents: [], freeSeats: [freeSeat("s1", "bot-z")] });
    e.file.set("s1", "bot-z");
    e.page.set("s1", "bot-z");
    const claimed = parseRegistry({ agents: [fileEntry("s1", "bot-z")] });
    e.agents.join(claimed);
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("first", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 201 });
    // A free seat the file adds brings the places to the ceiling: the rebuild holds the admin agent, as a create is refused.
    e.declared.now = parseRegistry({ agents: [], freeSeats: [freeSeat("s1", "bot-z"), freeSeat("s2", "bot-y")] });
    expect(e.agents.join(claimed).registry.agents.map((entry) => entry.agent.agentId)).toEqual(["s1"]);
    expect(e.agents.health().held).toEqual([{ agentId: "first", reason: "agent-limit-reached" }]);
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("second", "bot-b"), token: sealed("bot-b") }))).toMatchObject({ status: 409, body: { error: "agent-limit-reached" } });
  });

  // A page claim and an admin create run on two paths of one engine: if one admitted between the other's check and its
  // publish, the page entry would take the admin agent's place and hold it as agent-limit-reached.
  it("admits one new identity when a page claim and an admin create race for the last place", async () => {
    const pageNow = parseRegistry({ agents: [fileEntry("p1", "bot-p")] });
    const race = async () => {
      const admission = (placeAdmission as typeof placeAdmission | undefined)?.(2);
      let commit: Promise<void> | undefined;
      let committing = false;
      const e = await engine({ maxAgents: 2, ...(admission === undefined ? {} : { admission }), beforeCommit: () => { committing = true; return commit ?? Promise.resolve(); } });
      const page = new Set(["p1"]);
      admission?.count(() => page);
      e.agents.join(pageNow);
      const gate = createClaimGate({ isRetired: () => Promise.resolve(false) }, undefined, admission);
      // The page cycle's snapshot, taken before its listing: `operator` is what an engine before the shared admission counted.
      gate.prepare({ activeBound: 1, retiringKept: 0, unclaimedFree: 0, maxPlaces: 2, bots: new Map([["p1", "bot-p"]]), bound: new Set(["p1"]), declaredFree: new Set<string>(), operator: { reserved: 1, max: 2 } } as ClaimView);
      const create = () => e.call("/agents", bearer(root, "POST", { ...agentBody("first", "bot-a"), token: sealed("bot-a") }));
      const claim = () => gate.decide({ seatId: "fresh", botUserId: "bot-f", claimId: "claim-1" }, 0);
      const pause = (): (() => void) => { let resume = (): void => undefined; commit = new Promise((done) => { resume = done; }); return resume; };
      return { e, gate, page, create, claim, pause, committing: () => committing };
    };
    // The listing waits while a create is admitted; the claim then finds no place, and the admin agent runs.
    const listing = await race();
    expect([(await listing.create()).status, await listing.claim()]).toEqual([201, "capacity-full"]);
    expect(listing.e.agents.join(pageNow).registry.agents.map((entry) => entry.agent.agentId)).toEqual(["p1", "first"]);
    // A create waits in its commit while a claim arrives: the create's hold already counts.
    const commit = await race();
    const resume = commit.pause();
    const creating = commit.create();
    await until(commit.committing, "the create's commit");
    const claimed = await commit.claim();
    resume();
    expect([claimed, (await creating).status]).toEqual(["capacity-full", 201]);
    // A claim admitted while its token transfer waits: the create is refused until the page publishes it.
    const transfer = await race();
    expect(await transfer.claim()).toBeUndefined();
    expect(await transfer.create()).toMatchObject({ status: 409, body: { error: "agent-limit-reached" } });
    transfer.page.add("fresh");
    transfer.gate.settle();
    expect(transfer.e.agents.health().held).toEqual([]);
  });

  // A client knows the agent, its bot, its rooms and the token: a create that needs more cannot succeed from any client.
  it("creates an agent from only the fields an admin can know, and refuses one that names another team", async () => {
    const e = await engine();
    const known = { agent: { agentId: "plain", userId: "bot-a", roomScope: { mode: "channels_only", roomIds: ["room-1"] } }, token: sealed("bot-a") };
    expect(await e.call("/agents", bearer(root, "POST", known))).toMatchObject({ status: 201 });
    const other = { agent: { ...agentBody("other", "bot-b").agent, behaviour: { team: "another-team" } }, token: sealed("bot-b") };
    expect(await e.call("/agents", bearer(root, "POST", other))).toMatchObject({ status: 409, body: { error: "team-mismatch" } });
  });

  // GET /agents/offer is matched before GET /agents/:id, so an agent named `offer` could not be read on its own.
  it("refuses to create an agent whose id is a fixed admin route under /agents, writing nothing", async () => {
    const e = await engine();
    expect(await e.call("/agents", bearer(root, "POST", { ...agentBody("offer", "bot-a"), token: sealed("bot-a") }))).toMatchObject({ status: 409, body: { error: "agent-id-reserved" } });
    expect(await e.audit("offer")).toEqual([]);
    expect(((await e.call("/agents", bearer(root, "GET"))).body["items"] as { id: string }[]).map((one) => one.id)).not.toContain("offer");
  });
});

// A file entry on an admin agent's id or bot would run a second agent on the same identity; the admin agent must win.
it("holds a file entry on an admin agent's id or bot, audits its hold and release, and frees the bot once the retirement is released", async () => {
  const admin: AdminReservation[] = [{ agentId: "x", botUserId: "bot-x", released: false }];
  const seen: string[] = [];
  const ids = { admitFile: (entries: readonly { agent: { agentId: string } }[]) => Promise.resolve({ kept: [...entries], held: new Map<string, "agent-id-retired">() }) };
  const owned = withAdminOwners(ids as never, () => admin, (id, reason) => { seen.push(`${id}:${reason ?? "released"}`); });
  const entry = (agentId: string, userId: string) => parseRegistry({ agents: [{ agent: { agentId, userId, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present",
    roomScope: { mode: "channels_only", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } }, tokenFile: `/run/secrets/${agentId}` }] }).agents[0];
  const kept = async (...entries: ReturnType<typeof entry>[]) => (await owned.admitFile(entries.filter((one): one is NonNullable<typeof one> => one !== undefined))).kept.map((one) => one.agent.agentId);
  expect(await kept(entry("x", "bot-1"), entry("y", "bot-x"))).toEqual([]);
  expect([...owned.heldNow()].map(([id, one]) => `${id}:${one.reason}`)).toEqual(["x:id-held-by-admin-agent", "y:identity-held-by-admin-agent"]);
  expect(await kept(entry("z", "bot-1"), entry("y", "bot-x"))).toEqual(["z"]);
  admin[0] = { agentId: "x", botUserId: "bot-x", released: true };
  expect(await kept(entry("z", "bot-1"), entry("y", "bot-x"))).toEqual(["z", "y"]);
  expect(seen).toEqual(["x:id-held-by-admin-agent", "y:identity-held-by-admin-agent", "x:released", "y:released"]);
});

// A logout of a token another running entry also holds would sign that entry out too.
it("waits as token-shared without a logout while another entry holds the same token, then releases once proven dead", async () => {
  let shared = true;
  let logouts = 0;
  const presence = { stop: () => undefined, finished: Promise.resolve(), state: { running: 0, working: 0 } };
  const one = { presence, shared: () => shared, revoke: () => { logouts += 1; return Promise.resolve("revoked" as const); }, provenDead: () => Promise.resolve(logouts > 0) };
  expect(await settleRetirement("x", one as never)).toEqual({ agentId: "x", outcome: "pending", reason: "token-shared" });
  expect(logouts).toBe(0);
  shared = false;
  expect(await settleRetirement("x", one as never)).toEqual({ agentId: "x", outcome: "released", token: "revoked" });
  expect(sameToken(tokenEquality(seal("same-bytes-0001")), tokenEquality(seal("same-bytes-0001")))).toBe(true);
  expect(sameToken(tokenEquality(seal("same-bytes-0001")), tokenEquality(seal("other-bytes-001")))).toBe(false);
});

// A token folder that meets another secret folder would let a file there pass as a bot token, or the reverse.
it("refuses a token folder that is, holds or sits inside another secret folder, a link included", () => {
  const base = scratch();
  const claims = join(base, "claims");
  const outer = join(base, "tokens");
  for (const dir of [claims, join(outer, "inner")]) mkdirSync(dir, { recursive: true });
  symlinkSync(claims, join(base, "claims-link"));
  const refused = (dir: string, others: string[]) => { try { return agentTokensDir({ TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR: dir }, others) === undefined ? "unset" : "ok"; } catch (error) { return (error as Error).message; } };
  expect(refused(outer, [claims])).toBe("ok");
  const pairs: [string, string][] = [[claims, claims], [outer, join(outer, "inner")], [join(outer, "inner"), outer], [join(base, "claims-link"), claims], ["relative/dir", claims]];
  for (const [dir, other] of pairs) {
    expect(refused(dir, [other])).toBe("setting-invalid: TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR");
  }
});

// A restored schema whose checks were never widened would refuse every agent write after the cutover.
it.skipIf(pool === undefined)("widens a base release's admin checks at start-up, and the self-check counts a schema still narrow", async () => {
  const db = pool!;
  const schema = `agents_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  schemas.push(schema);
  await db.query(`create schema "${schema}"`);
  for (const ddl of adminDdl(schema)) await db.query(ddl.replaceAll(", 'agent', 'skill'", "").replace(", 'agent_token'", ""));
  expect((await narrowAdminChecks(db, schema)).length).toBe(3);
  const dir = scratch();
  const env = { TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_TOKEN_FILE: put(dir, "admin-token", randomBytes(32).toString("hex")), TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE: put(dir, "fingerprint", randomBytes(32).toString("hex")) };
  const check = () => {
    const { mode, skipMounts } = parseSelfCheckArgs(["--mode=post-restore"]);
    return checkAdminState({ env, database: { connectionString: url ?? "" }, schema, mode, registryFile: undefined, secrets: {}, skipMounts, mountDirs: [], deadlineAt: Date.now() + 10_000 });
  };
  expect(await check()).toMatchObject({ status: "fail", reason: "schema-drift", counts: { narrowChecks: 3 } });
  await postgresAdminStore(db, schema).init();
  expect(await narrowAdminChecks(db, schema)).toEqual([]);
  expect(await check()).toMatchObject({ status: "ok", counts: { narrowChecks: 0 } });
});
