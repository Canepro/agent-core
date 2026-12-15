import { skillDocuments } from "./skill-documents.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import ts from "typescript";
import { afterAll, describe, expect, it, vi } from "vitest";
import { routeList } from "../admin-client/agent-views.ts";
import { adminAppKey, bearerDigest } from "../consumers/admin-token.ts";
import { sealAdminSecret, slotFingerprint } from "../consumers/admin-secret.ts";
import { observeLog, outputSafe, writeLog } from "../log-line.ts";
import type { LessonsStore } from "../lessons.ts";
import { parseKeyring } from "../secrets/envelope.ts";
import { seal } from "../secrets/types.ts";
import type { RelayRoles } from "../token-agent/relay-roles.ts";
import { postgresQualityStore, qualitySweeper } from "../token-agent/quality-store.ts";
import type { Queryable } from "../token-agent/state.ts";
import * as wire from "../token-agent/wire.ts";
import { postgresVoteTriageStore } from "../vote-triage.ts";
import { postgresVoteLog } from "../votes.ts";
import { adminCoordinator, type ChangeCaller, type ChangeRequest, type Coordinator, type PublishOutcome, type RecordRequest } from "./coordinator.ts";
import { adminRouteSettings, admitAdminRoutes, checkAdminRoutes, joinAdminRoutes } from "./admin-routes.ts";
import { modelLists } from "./model-list.ts";
import { destinationDigest, type KeyRead, loadProviderKeys, readProviderKey, ROUTES_ADMIN_DOCUMENT, routesAdminDocumentSpec, sealProviderKey, slotIdOf } from "./providers.ts";
import { importVotesRetention, votesRetentionDocumentSpec } from "./engine-documents.ts";
import type { AdminAgents } from "./agent-documents.ts";
import { type AdminAppDeps, adminBinding, adminRoutes, class2Rule, createAdminApp, defaultAdminLimits, listenAdmin, routeClassified } from "./http.ts";
import { reconcileRooms, roomCeilingSpec } from "./room-ceiling.ts";
import { type AdminStore, postgresAdminStore, readEntry } from "./store.ts";
import { tokenCache } from "./tokens.ts";

// The admin listener's boundary (ADR 0079, design S1), driven over a real socket: when it opens, who gets past
// sign-in, scope and the relay app's allowlist before any handler, and what a token's mint, replay and revoke leave
// behind. Postgres cases run on AGENT_CORE_TEST_DATABASE_URL, each in its own schema.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 4 });
const schemas: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers) await close();
  if (pool === undefined) return;
  for (const schema of schemas) await pool.query(`drop schema if exists "${schema}" cascade`);
  await pool.end();
});

const root = randomBytes(32).toString("base64url");
const appSecret = randomBytes(32).toString("hex");
const sha = (text: string | Uint8Array): string => createHash("sha256").update(text).digest("hex");

/** A relay app request signed as the design's `v1-admin` string says, built here apart from the code under test. */
function signed(method: string, path: string, options: { surface?: string; body?: string; bodyEncoding?: string; seal?: boolean; nonce?: string; timestamp?: number; secret?: string; ifMatch?: string; query?: string } = {}): RequestInit {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const nonce = options.nonce ?? randomUUID();
  const actor = "user_1";
  const secret = options.secret ?? appSecret;
  const query = options.query ?? "";
  const encoding = options.seal === true ? wire.adminSealedBodyVersion : options.bodyEncoding;
  const wireBody = options.seal === true && options.body !== undefined
    ? wire.sealAdminBody(secret, { method, pathname: path, query, ifMatch: options.ifMatch ?? "", surface: options.surface === "rc-slash" || options.surface === "rc-modal" ? options.surface : "api", timestamp, nonce, actor }, Buffer.from(options.body, "utf8"))
    : options.body;
  const text = ["v1-admin", timestamp, nonce, actor, method, path, query, options.ifMatch ?? "",
    ...(options.surface === undefined ? [] : [options.surface]),
    ...(encoding === undefined ? [] : [`body-encoding:${encoding}`]),
    sha(wireBody ?? "")].join("\n");
  const signature = `v1=${createHmac("sha256", secret).update(text).digest("hex")}`;
  const headers: Record<string, string> = { "x-agent-core-timestamp": timestamp, "x-agent-core-nonce": nonce, "x-agent-core-actor": actor, "x-agent-core-signature": signature };
  if (options.surface !== undefined) headers["x-agent-core-interface"] = options.surface;
  if (encoding !== undefined) headers[wire.adminBodyEncodingHeader] = encoding;
  if (options.ifMatch !== undefined) headers["if-match"] = options.ifMatch;
  return { method, headers, ...(wireBody === undefined ? {} : { body: wireBody }) };
}
const bearer = (token: string, init: RequestInit = {}): RequestInit => ({ ...init, headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${token}` } });

async function serveApp(store: AdminStore, db: Queryable, log: Record<string, unknown>[], limits = defaultAdminLimits, cache: Parameters<typeof tokenCache>[2] = {}, more: Partial<AdminAppDeps> = {}) {
  const tokens = tokenCache(store, db, cache);
  await tokens.refresh();
  const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(root), appKey: adminAppKey(seal(appSecret)), tokens, store, db, log: (line) => { log.push(line); }, limits, ...more });
  const listener = await listenAdmin(app, { host: "127.0.0.1", port: 0 }, () => undefined);
  closers.push(() => listener.close());
  const base = `http://127.0.0.1:${listener.port}`;
  /** A GET from a chosen local address, so two loopback addresses act as two sources. */
  const from = (localAddress: string, path: string, token: string): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port: listener.port, path, localAddress, headers: { authorization: `Bearer ${token}` } }, (response) => {
      let body = "";
      response.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      response.on("end", () => { resolve({ status: response.statusCode ?? 0, body }); });
    }).on("error", reject).end();
  });
  return { app, from, call: (path: string, init: RequestInit = {}) => fetch(base + path, init) };
}

describe("admin listener binding", () => {
  it("stays closed unless an admin mode and a port are set, and binds loopback or private unless public binding is allowed", () => {
    const refused = (env: NodeJS.ProcessEnv, mode: "file-only" | "hybrid"): string => { try { return JSON.stringify(adminBinding(env, mode)); } catch (error) { return (error as Error).message; } };
    expect(adminBinding({}, "file-only")).toBeUndefined();
    expect(refused({ TOKEN_AGENT_ADMIN_PORT: "8091" }, "file-only")).toBe("setting-invalid: TOKEN_AGENT_ADMIN_PORT");
    expect(refused({}, "hybrid")).toBe("setting-missing: TOKEN_AGENT_ADMIN_PORT");
    expect(refused({ TOKEN_AGENT_ADMIN_PORT: "8090" }, "hybrid")).toBe("setting-invalid: TOKEN_AGENT_ADMIN_PORT");
    expect(adminBinding({ TOKEN_AGENT_ADMIN_PORT: "8091" }, "hybrid")).toEqual({ host: "127.0.0.1", port: 8091 });
    expect(adminBinding({ TOKEN_AGENT_ADMIN_PORT: "8091", TOKEN_AGENT_ADMIN_HOST: "10.1.2.3" }, "hybrid")?.host).toBe("10.1.2.3");
    expect(adminBinding({ TOKEN_AGENT_ADMIN_PORT: "8091", TOKEN_AGENT_ADMIN_HOST: "100.64.12.7" }, "hybrid")?.host).toBe("100.64.12.7");
    for (const host of ["0.0.0.0", "::", "8.8.8.8", "100.128.0.1", "admin.example.com"]) expect(refused({ TOKEN_AGENT_ADMIN_PORT: "8091", TOKEN_AGENT_ADMIN_HOST: host }, "hybrid")).toBe("setting-invalid: TOKEN_AGENT_ADMIN_HOST");
    expect(adminBinding({ TOKEN_AGENT_ADMIN_PORT: "8091", TOKEN_AGENT_ADMIN_HOST: "0.0.0.0", TOKEN_AGENT_ADMIN_PUBLIC_BIND: "true" }, "hybrid")?.host).toBe("0.0.0.0");
  });
});

describe("admin sign-in", () => {
  it("refuses unsigned, ambiguous, wrong-scope and replayed requests before any handler or database read, and limits the body before the signature", async () => {
    const readOnly = randomBytes(32).toString("base64url");
    const operator = randomBytes(32).toString("base64url");
    const expired = randomBytes(32).toString("base64url");
    const row = (token: string, scopes: string[], expiresAt: Date | null) => ({ token_id: randomUUID(), token_hash: sha(token), scopes, expires_at: expiresAt });
    const rows = [row(readOnly, ["read:ops"], null), row(operator, ["operator:admin"], null), row(expired, ["operator:admin"], new Date(Date.now() + 200))];
    let queries = 0;
    const db: Queryable = { query: (text) => { if (!text.trimStart().startsWith("update")) queries += 1; return Promise.resolve({ rows, rowCount: rows.length }); } };
    // Every query but the coalesced last_used_at update counts: an unsigned or refused request makes none.
    const store: AdminStore = { schema: "agent_memory", init: () => Promise.resolve(), withFence: (work) => work(db) };
    const log: Record<string, unknown>[] = [];
    const { call } = await serveApp(store, db, log);
    await new Promise((resolve) => setTimeout(resolve, 250));
    queries = 0;
    const replayed = signed("GET", "/v1/admin/overview");
    const big = "x".repeat(17 * 1024);
    const preview = "/v1/admin/connectors/zone-preview";
    const cases: [string, Promise<Response>, number, string | undefined][] = [
      ["no credentials", call("/v1/admin/tokens"), 401, "unauthorized"],
      ["unknown path, no credentials", call("/v1/admin/nothing-here"), 401, "unauthorized"],
      ["wrong bearer", call("/v1/admin/tokens", bearer("not-a-token-but-long-enough-to-try")), 401, "unauthorized"],
      ["expired token", call("/v1/admin/tokens", bearer(expired)), 401, "unauthorized"],
      ["bearer and signature", call("/v1/admin/overview", bearer(root, signed("GET", "/v1/admin/overview"))), 401, "ambiguous-credentials"],
      ["control byte in If-Match", call("/v1/admin/tokens", bearer(root, { headers: { "if-match": "\"rev\t1\"" } })), 400, "invalid-header"],
      ["read scope on tokens", call("/v1/admin/tokens", bearer(readOnly)), 403, "scope-required"],
      ["minted token minting", call("/v1/admin/tokens", bearer(operator, { method: "POST", body: "{}" })), 403, "root-token-required"],
      ["app on preview", call(preview, signed("POST", preview, { body: "{}" })), 403, "operator-token-required"],
      ["read scope on preview", call(preview, bearer(readOnly, { method: "POST", body: "{}" })), 403, "scope-required"],
      ["operator before host startup", call(preview, bearer(operator, { method: "POST", body: JSON.stringify({ name: "test", connectors: ["catalog"], groups: [], publicTools: false, memory: false }) })), 503, "zone-preview-unavailable"],
      ["app on tokens", call("/v1/admin/tokens", signed("GET", "/v1/admin/tokens")), 403, "operator-token-required"],
      ["app with a wrong secret", call("/v1/admin/overview", signed("GET", "/v1/admin/overview", { secret: "wrong" })), 401, "unauthorized"],
      ["app with a stale timestamp", call("/v1/admin/overview", signed("GET", "/v1/admin/overview", { timestamp: Math.floor(Date.now() / 1000) - 301 })), 401, "unauthorized"],
      ["oversized body, no credentials", call("/v1/admin/tokens", { method: "POST", body: big }), 413, "body-too-large"],
      ["oversized streamed body, signed", call("/v1/admin/tokens", { ...signed("POST", "/v1/admin/tokens", { body: big }), body: new Blob([big]).stream(), duplex: "half" } as RequestInit), 413, "body-too-large"],
      ["root on a path that does not exist", call("/v1/admin/nothing-here", bearer(root)), 404, "not-found"],
      ["app reads the overview", call("/v1/admin/overview", replayed), 200, undefined],
    ];
    for (const [name, pending, status, error] of cases) {
      const response = await pending;
      const body = await response.json() as Record<string, unknown>;
      expect({ name, status: response.status, error: body["error"], cache: response.headers.get("cache-control") }).toEqual({ name, status, error, cache: "no-store" });
    }
    const again = await call("/v1/admin/overview", replayed);
    expect([again.status, await again.json()]).toEqual([409, { error: "replay" }]);
    expect(queries).toBe(0);
    expect(JSON.stringify(log)).not.toMatch(new RegExp(`${root}|${readOnly}|${operator}|${expired}|user_1`));
    expect(log.filter((line) => line["event"] === "admin-auth-refused").length).toBeGreaterThan(5);
  });

  it("throttles failed sign-ins from one source while a valid bearer from it, and another source, still sign in", async () => {
    const db: Queryable = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };
    const store: AdminStore = { schema: "agent_memory", init: () => Promise.resolve(), withFence: () => Promise.reject(new Error("unused")) };
    const log: Record<string, unknown>[] = [];
    const { from } = await serveApp(store, db, log, { ...defaultAdminLimits, failedSigninsPerMinute: 3 });
    const guess = "a-wrong-token-that-is-long-enough";
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await from("127.0.0.1", "/v1/admin/overview", guess)).status);
    const valid = await from("127.0.0.1", "/v1/admin/overview", root);
    const again = await from("127.0.0.1", "/v1/admin/overview", guess);
    const other = await from("127.0.0.2", "/v1/admin/overview", guess);
    expect([statuses, valid.status, again.status, JSON.parse(again.body), other.status]).toEqual([[401, 401, 401, 429], 200, 429, { error: "signin-throttled" }, 401]);
    expect(JSON.stringify(log)).not.toContain(guess);
  });
});

describe("admin token cache", () => {
  it("writes last_used_at through the fence once per window, however often the token is used", async () => {
    const token = randomBytes(32).toString("base64url");
    const rows = [{ token_id: randomUUID(), token_hash: sha(token), scopes: ["read:ops"], expires_at: null }];
    const db: Queryable = { query: () => Promise.resolve({ rows, rowCount: 1 }) };
    const updates: string[] = [];
    const store: AdminStore = { schema: "agent_memory", init: () => Promise.resolve(),
      withFence: (work) => work({ query: (text) => { updates.push(text.trim().split(" ")[0] ?? ""); return Promise.resolve({ rows: [], rowCount: 1 }); } }) };
    let clock = Date.now();
    const { call } = await serveApp(store, db, [], defaultAdminLimits, { now: () => clock, touchMs: 60_000 });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    for (let i = 0; i < 3; i += 1) expect((await call("/v1/admin/overview", bearer(token))).status).toBe(200);
    await settle();
    const inside = updates.length;
    clock += 60_001;
    expect((await call("/v1/admin/overview", bearer(token))).status).toBe(200);
    await settle();
    expect([inside, updates]).toEqual([1, ["update", "update"]]);
  });

  it("keeps a token minted while an older refresh was reading, even when a newer refresh is asked for and answered first", async () => {
    const releases: ((rows: Record<string, unknown>[]) => void)[] = [];
    const db: Queryable = { query: () => new Promise((resolve) => { releases.push((rows) => { resolve({ rows, rowCount: rows.length }); }); }) };
    const store: AdminStore = { schema: "agent_memory", init: () => Promise.resolve(), withFence: () => Promise.reject(new Error("unused")) };
    const cache = tokenCache(store, db);
    const minted = { tokenId: randomUUID(), tokenHash: sha("minted"), scopes: ["operator:admin"], expiresAt: undefined };
    const older = cache.refresh();
    cache.add(minted);
    const newer = cache.refresh();
    // The newer read, had it run, sees the committed mint and finishes first; the older one finishes last without it.
    releases[1]?.([{ token_id: minted.tokenId, token_hash: minted.tokenHash, scopes: minted.scopes, expires_at: null }]);
    releases[0]?.([]);
    await Promise.all([older, newer]);
    expect([releases.length, cache.lookup(minted.tokenHash)?.tokenId]).toEqual([1, minted.tokenId]);
  });
});

describe("admin route table", () => {
  it("lists every served route for the relay app or for operator bearers only, and serves only routes with a scope", async () => {
    const store: AdminStore = { schema: "agent_memory", init: () => Promise.resolve(), withFence: () => Promise.reject(new Error("unused")) };
    const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(root), tokens: tokenCache(store, { query: () => Promise.resolve({ rows: [], rowCount: 0 }) }), store, db: { query: () => Promise.reject(new Error("unused")) }, log: () => undefined });
    const served = app.routes.filter((route) => route.method !== "ALL").map((route) => `${route.method} ${route.path}`);
    expect(served.filter((one) => { const [method = "", path = ""] = one.split(" "); return !routeClassified(method, path); })).toEqual([]);
    expect(served.sort()).toEqual(adminRoutes.map((route) => `${route.method} ${route.path}`).sort());
    expect([class2Rule("PUT", "/v1/admin/host/ceilings"), class2Rule("POST", "/v1/admin/state/rekey"), class2Rule("DELETE", "/v1/admin/tokens/x")]).toEqual([undefined, undefined, undefined]);
    expect(class2Rule("PUT", "/v1/admin/host/budgets")?.condition).toBe("ceiling");
  });
});

describe.skipIf(pool === undefined)("admin tokens on Postgres", () => {
  it("mints once with its audit row, keeps only the hash, delivers the token once, and revokes it at once", async () => {
    if (pool === undefined) return;
    const schema = `admin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    schemas.push(schema);
    await pool.query(`create schema "${schema}"`);
    const store = postgresAdminStore(pool, schema);
    await store.init();
    const log: Record<string, unknown>[] = [];
    const { call } = await serveApp(store, pool, log);
    const mintBody = JSON.stringify({ label: "ci-reader", scopes: ["operator:admin"], idempotencyId: randomUUID() });

    const first = await call("/v1/admin/tokens", bearer(root, { method: "POST", body: mintBody }));
    expect([first.status, first.headers.get("cache-control")]).toEqual([201, "no-store"]);
    const minted = await first.json() as { token: string; tokenId: string; auditId: string };
    expect(minted.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // The new token works at once, and cannot mint.
    const listed = await call("/v1/admin/tokens", bearer(minted.token));
    const listing = await listed.text();
    expect(listed.status).toBe(200);
    // Its use is recorded, without waiting on the request.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await pool.query(`select last_used_at is not null as used from "${schema}".admin_tokens`)).rows).toEqual([{ used: true }]);
    expect((await call("/v1/admin/tokens", bearer(minted.token, { method: "POST", body: mintBody }))).status).toBe(403);

    // A retry with the same idempotency id, on a fresh listener as after a restart, gets the receipt and no token.
    const restarted = await serveApp(store, pool, log);
    const replay = await restarted.call("/v1/admin/tokens", bearer(root, { method: "POST", body: mintBody }));
    const receipt = await replay.text();
    expect([replay.status, JSON.parse(receipt)]).toEqual([200, { ok: true, replayed: true, tokenDelivered: false, tokenId: minted.tokenId, auditId: minted.auditId }]);

    const revoked = await call(`/v1/admin/tokens/${minted.tokenId}`, bearer(root, { method: "DELETE" }));
    expect(revoked.status).toBe(200);
    expect((await call("/v1/admin/tokens", bearer(minted.token))).status).toBe(401);

    const tokens = await pool.query(`select token_hash, created_audit_id::text as audit from "${schema}".admin_tokens`);
    expect(tokens.rows).toEqual([{ token_hash: sha(minted.token), audit: minted.auditId }]);
    const audits = await pool.query(`select action, target_key, actor_id from "${schema}".admin_audit_events order by at`);
    expect(audits.rows).toEqual([{ action: "token-mint", target_key: minted.tokenId, actor_id: "root" }, { action: "token-revoke", target_key: minted.tokenId, actor_id: "root" }]);
    const stored = JSON.stringify((await pool.query(`select * from "${schema}".admin_tokens`)).rows) + JSON.stringify(audits.rows);
    for (const text of [listing, receipt, stored, JSON.stringify(log)]) expect(text).not.toContain(minted.token);
    expect(listing).not.toContain(sha(minted.token));

    // The audit row shares the mint's transaction: when it cannot be written, no token is stored and none is sent.
    const failing: AdminStore = { ...store, withFence: (work) => store.withFence((tx) => work({ query: (text, values) => text.includes("admin_audit_events") ? Promise.reject(new Error("audit-down")) : tx.query(text, values) })) };
    const broken = await serveApp(failing, pool, log);
    const refused = await broken.call("/v1/admin/tokens", bearer(root, { method: "POST", body: JSON.stringify({ label: "second", scopes: ["read:ops"] }) }));
    expect([refused.status, await refused.json()]).toEqual([500, { error: "internal" }]);
    expect((await pool.query(`select count(*)::int as n from "${schema}".admin_tokens`)).rows).toEqual([{ n: 1 }]);
  });
});

// ---- The quality routes (ADR 0078, design S3) ----

const quietStore = (db: Queryable): AdminStore => ({ schema: "agent_memory", init: () => Promise.resolve(), withFence: (work) => work(db) });
const anAdmin: Extract<RelayRoles, { found: true }> = { ok: true, found: true, roles: ["user", "admin"], type: "user", active: true, federated: false };
const triageBody = JSON.stringify({ agentId: "agent-a", replyId: "reply-1", status: "wontfix" });

/** A coordinator that only records what each write handed it, answering every change and record as applied. */
function spyCoordinator() {
  const seen: { what: string; condition: unknown; caller: ChangeCaller }[] = [];
  const coordinator = {
    change: (request: ChangeRequest) => { seen.push({ what: request.document, condition: request.condition, caller: request.caller }); return Promise.resolve({ ok: true, applied: true, revision: 2, change: "widens", auditId: randomUUID() }); },
    record: (request: RecordRequest<unknown>) => { seen.push({ what: request.target, condition: request.condition, caller: request.caller }); return Promise.resolve({ ok: true, revision: 1, auditId: randomUUID(), value: {} }); },
    // A sequence is one write: its first part is what the route handed over.
    changeSequence: (requests: readonly ChangeRequest[]) => {
      const [first] = requests;
      if (first !== undefined) seen.push({ what: first.document, condition: first.condition, caller: first.caller });
      return Promise.resolve(requests.map(() => ({ ok: true, applied: true, revision: 2, change: "widens", auditId: randomUUID() })));
    },
    health: () => ({ held: [] }),
    current: (document: string) => document === "host.room_ceiling" ? undefined : { days: 90 },
  } as unknown as Coordinator;
  return { seen, coordinator };
}

describe("quality routes for the relay app", () => {
  it("checks the actor live before a write: 503 when the relay cannot say whether the account is federated, 403 for a non-administrator, and 403 off the allowlist before any lookup", async () => {
    let queries = 0;
    const db: Queryable = { query: () => { queries += 1; return Promise.resolve({ rows: [], rowCount: 0 }); } };
    const answers: RelayRoles[] = [];
    const lookups: string[] = [];
    const { coordinator, seen } = spyCoordinator();
    const { call } = await serveApp(quietStore(db), db, [], defaultAdminLimits, {}, {
      coordinator: () => coordinator,
      actorRoles: () => (userId) => { lookups.push(userId); return Promise.resolve(answers.shift() ?? anAdmin); },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    queries = 0;
    const triage = () => call("/v1/admin/quality/triage", signed("POST", "/v1/admin/quality/triage", { body: triageBody }));
    // A relay before 0.2.0 answers four keys, without `federated`.
    answers.push({ ok: true, found: true, roles: ["admin"], type: "user", active: true });
    const legacy = await triage();
    answers.push({ ok: false, reason: "timeout" });
    const down = await triage();
    answers.push({ ...anAdmin, roles: ["user"] });
    const plain = await triage();
    answers.push({ ...anAdmin, federated: true });
    const federated = await triage();
    const offList = await call("/v1/admin/state/resolve", signed("POST", "/v1/admin/state/resolve", { body: "{}" }));
    expect([legacy.status, await legacy.json(), down.status, plain.status, await plain.json(), federated.status, offList.status, await offList.json()])
      .toEqual([503, { error: "role-lookup-unavailable" }, 503, 403, { error: "admin-role-required" }, 403, 403, { error: "operator-token-required" }]);
    // The actor was looked up once per triage write, live, and nothing reached the database or the coordinator.
    expect([lookups, queries, seen]).toEqual([["user_1", "user_1", "user_1", "user_1"], 0, []]);
  });

  it("hands the coordinator each relay app write's allowlist condition, never one a route chose", async () => {
    const db: Queryable = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };
    const { coordinator, seen } = spyCoordinator();
    // The agent routes hand their caller to agent-documents.ts, which spreads it into its change unchanged; this stub
    // records what each route handed over (agent-documents.test.ts drives the real module through the coordinator).
    const handed = (caller: { handoff: { caller: ChangeCaller; condition?: unknown } }) => {
      seen.push({ what: "agent", condition: caller.handoff.condition, caller: caller.handoff.caller });
      return Promise.resolve({ ok: true as const, applied: true, revision: 2, change: "widens" as const, auditId: randomUUID() });
    };
    const agents = { create: (_body: unknown, _token: unknown, caller: Parameters<typeof handed>[0]) => handed(caller),
      patch: (_id: unknown, _body: unknown, _token: unknown, caller: Parameters<typeof handed>[0]) => handed(caller),
      remove: (_id: unknown, caller: Parameters<typeof handed>[0]) => handed(caller) } as unknown as AdminAgents;
    const custody = { schema: "agent_memory", ring: parseKeyring(JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(32).toString("base64") } })), fingerprint: randomBytes(32) };
    const routes = { settings: adminRouteSettings({}), maxRoutes: 32, fileRoutes: () => 1, agents: () => [], rejoin: () => Promise.resolve() };
    const providers = { custody, fence: { privateRanges: [], denyRanges: [], env: {}, log: () => undefined }, lists: modelLists({ bases: {}, log: () => undefined, key: () => Promise.resolve({ state: "missing" as const }) }), routes };
    const { app, call } = await serveApp(quietStore(db), db, [], defaultAdminLimits, {}, {
      providers, coordinator: () => coordinator, actorRoles: () => () => Promise.resolve(anAdmin), agents: () => agents,
      lessons: {} as LessonsStore,
      skills: () => ({ settings: { team: tokenTestTeam() }, entries: [], healthy: true }),
      skillPackages: {
        ...skillDocuments("synthetic", [], false),
        add: (_coordinator, _store, handoff) => handed({ handoff }),
        remove: async (_coordinator, handoff) => ({ ...await handed({ handoff }), affected: [] }),
      },
    });
    const agentBody = JSON.stringify({ agent: { agentId: "helper", userId: "bot-1" }, token: { custody: "sealed-db", value: "synthetic-token-0001" } });
    const bodies: Record<string, { body: string; ifMatch?: string; path?: string; surface?: string; seal?: boolean }> = {
      "PUT /v1/admin/host/room-ceiling": { body: JSON.stringify({ mode: "none" }), ifMatch: '"rev-1"' },
      "POST /v1/admin/quality/triage": { body: triageBody },
      "PUT /v1/admin/quality/retention": { body: JSON.stringify({ days: 30 }), ifMatch: "\"rev-1\"" },
      "POST /v1/admin/skills": { body: "synthetic package" },
      "DELETE /v1/admin/skills/:name": { body: "", ifMatch: '"rev-1"', path: "/v1/admin/skills/guide" },
      "POST /v1/admin/agents": { body: agentBody, surface: "rc-modal", seal: true },
      "PATCH /v1/admin/agents/:id": { body: JSON.stringify({ agent: { status: "disabled" } }), ifMatch: "\"rev-1\"", path: "/v1/admin/agents/helper" },
      "DELETE /v1/admin/agents/:id": { body: "", ifMatch: "\"rev-1\"", path: "/v1/admin/agents/helper" },
      "POST /v1/admin/agents/:id/lessons": { body: JSON.stringify({ text: "Keep summaries concise and plain." }), path: "/v1/admin/agents/helper/lessons" },
      "PATCH /v1/admin/agents/:id/lessons/:lessonId": { body: JSON.stringify({ text: "Keep summaries concise and plain." }), ifMatch: "\"rev-1\"", path: "/v1/admin/agents/helper/lessons/00000000-0000-4000-8000-000000000001" },
      "POST /v1/admin/agents/:id/lessons/:lessonId/promote": { body: "", ifMatch: "\"rev-1\"", path: "/v1/admin/agents/helper/lessons/00000000-0000-4000-8000-000000000001/promote" },
      "DELETE /v1/admin/agents/:id/lessons/:lessonId": { body: "", ifMatch: "\"rev-1\"", path: "/v1/admin/agents/helper/lessons/00000000-0000-4000-8000-000000000001" },
      "PUT /v1/admin/providers/:id": { body: JSON.stringify({ provider: "other", url: "https://1.1.1.1/v1", dataPolicy: { class: "provider-attested" } }), ifMatch: "\"rev-1\"", path: "/v1/admin/providers/p" },
      "PUT /v1/admin/providers/:id/key": { body: JSON.stringify({ key: "synthetic-provider-key-0005", destination: "0".repeat(32) }), path: "/v1/admin/providers/p/key", seal: true },
      "DELETE /v1/admin/providers/:id": { body: "", ifMatch: "\"rev-1\"", path: "/v1/admin/providers/p" },
      "PUT /v1/admin/providers/:id/selection": { body: JSON.stringify({ models: [{ modelId: "synthetic-model" }] }), path: "/v1/admin/providers/p/selection" },
    };
    // A relay can submit a key with a provider or replace it separately. Both must use the sealed wire format.
    for (const suffix of ["", "/key"]) {
      const path = "/v1/admin/providers/p" + suffix;
      const fields = suffix ? { destination: "0".repeat(32) } : { provider: "openai", dataPolicy: { class: "provider-attested" } };
      const body = JSON.stringify({ ...fields, key: "synthetic-provider-key-0005" });
      const plain = await call(path, signed("PUT", path, { body }));
      expect([plain.status, await plain.json()]).toEqual([400, { error: "sealed-body-required" }]);
    }
    expect(seen).toEqual([]);
    const writes = app.routes.filter((route) => route.method !== "ALL" && route.method !== "GET" && class2Rule(route.method, route.path) !== undefined);
    // Every relay app write route is driven here: a new one without a sample body fails this line.
    expect(writes.map((route) => `${route.method} ${route.path}`).sort()).toEqual(Object.keys(bodies).sort());
    for (const route of writes) {
      const sample = bodies[`${route.method} ${route.path}`];
      if (sample === undefined) continue;
      const path = sample.path ?? route.path;
      const { body, ...bodiless } = sample;
      const response = await call(path, signed(route.method, path, body === "" ? bodiless : sample));
      expect([route.path, response.status < 300]).toEqual([route.path, true]);
      const handed = seen.at(-1);
      expect([route.path, handed?.caller.class, handed?.condition]).toEqual([route.path, 2, class2Rule(route.method, route.path)?.condition ?? "allowlisted"]);
    }
    expect(seen).toHaveLength(writes.length);
    const path = "/v1/admin/providers/p";
    const body = JSON.stringify({ provider: "openai", dataPolicy: { class: "provider-attested" }, key: "synthetic-provider-key-0005" });
    expect((await call(path, signed("PUT", path, { body, seal: true }))).status).toBe(200);
    expect(seen).toHaveLength(writes.length + 1);
  });

  it("lets no admin module name a coordinator condition except the allowlist itself, set once in the scope step (decision 622)", () => {
    // A structural fence for contributors, not a proof: it catches a `condition` written as an object key (computed or
    // not), a property assignment, a `.set("condition")` call or a spread of an allowlist rule, in any admin module.
    const dir = import.meta.dirname;
    const found: string[] = [];
    const exempt = new Set(["http.ts:class2Allowlist", "http.ts:asked"]);
    const declared = new Map<string, number>();
    const literal = (node: ts.Node): string | undefined => ts.isStringLiteralLike(node) ? node.text : undefined;
    const named = (name: ts.Node): string | undefined => ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text
      : ts.isComputedPropertyName(name) ? literal(name.expression) ?? "<computed>" : undefined;
    for (const name of readdirSync(dir).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))) {
      const file = ts.createSourceFile(name, readFileSync(join(dir, name), "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node, owner: string | undefined): void => {
        const declaring = ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) ? `${name}:${node.name.text}` : undefined;
        if (declaring !== undefined && exempt.has(declaring)) declared.set(declaring, (declared.get(declaring) ?? 0) + 1);
        const here = declaring ?? owner;
        const key = ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) ? named(node.name) : undefined;
        if ((key === "condition" || key === "<computed>") && (here === undefined || !exempt.has(here))) found.push(`${name}: ${key}`);
        if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
          const target = node.left;
          if ((ts.isPropertyAccessExpression(target) && target.name.text === "condition")
            || (ts.isElementAccessExpression(target) && literal(target.argumentExpression) === "condition")) found.push(`${name}: assigned`);
        }
        if (ts.isSpreadAssignment(node) && ts.isCallExpression(node.expression) && ts.isIdentifier(node.expression.expression)
          && node.expression.expression.text === "class2Rule") found.push(`${name}: spread rule`);
        const [first] = ts.isCallExpression(node) ? node.arguments : [];
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "set"
          && first !== undefined && literal(first) === "condition") found.push(`${name}: set`);
        ts.forEachChild(node, (child) => { visit(child, here); });
      };
      visit(file, undefined);
    }
    expect([found, [...declared.entries()].sort()]).toEqual([["http.ts: set"], [["http.ts:asked", 1], ["http.ts:class2Allowlist", 1]]]);
  });

  it("answers the vote queue from its fixed projection, so no column a table may carry, question text included, reaches the caller", async () => {
    const leak = "synthetic-question-text-sentinel";
    const at = new Date(Date.now() - 3_600_000);
    const row = {
      agent_id: "agent-a", reply_id: "reply-1", room_id: "GENERAL", thread_id: "thread-1", down_count: 1, up_count: 0, first_down_at: at, last_down_at: at,
      triage_status: null, triage_category: null, triage_ref: null, triaged_at: null, triage_revision: null,
      asked_id: "msg-1", claimed_at: at, subject_kind: "file", tool_name: "workspace_read", decision: "approved", outcome: "ok", cnt: 1,
      run_id: "token-agent-a-rc-thread-1/reply-1", tool: "jira_search", system: "jira", status: 200,
      question: leak, text: leak, msg: leak, user_key: leak, user_id: leak, username: leak, target_path: leak, command_line: leak,
    };
    const db: Queryable = { query: () => Promise.resolve({ rows: [row], rowCount: 1 }) };
    const { call } = await serveApp(quietStore(db), db, []);
    const response = await call("/v1/admin/quality/votes?details=true&all=true", bearer(root));
    const text = await response.text();
    expect([response.status, text.includes(leak)]).toEqual([200, false]);
    const [item] = (JSON.parse(text) as { items: Record<string, unknown>[] }).items;
    expect(Object.keys(item ?? {}).sort()).toEqual(["agentId", "details", "downCount", "firstDownAt", "lastDownAt", "replyId", "roomId", "threadId", "triageCategory", "triageRef", "triageRevision", "triageStatus", "triagedAt", "upCount"]);
  });
});

describe.skipIf(pool === undefined)("host and quality routes on Postgres", () => {
  it("reconciles the file lock for both callers and lets a chat admin widen and clear an unlocked limit", async () => {
    if (!pool) return;
    const schema = `admin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    schemas.push(schema);
    await pool.query(`create schema "${schema}"`);
    const store = postgresAdminStore(pool, schema);
    await store.init();
    let rooms: readonly string[] | undefined;
    const events: Record<string, unknown>[] = [];
    const coordinator = adminCoordinator({ store, db: pool, log: (line) => { events.push(line); }, documents: [roomCeilingSpec((next) => { rooms = next; })] });
    await coordinator.start();
    const warning = { code: "room-limit-advised" as const, agentId: "agent-a", groups: ["github"] };
    const { call } = await serveApp(store, pool, [], defaultAdminLimits, {}, {
      coordinator: () => coordinator, actorRoles: () => () => Promise.resolve(anAdmin), engineId: "engine-a", roomWarnings: () => rooms ? [] : [warning],
    });
    const host = "/v1/admin/host";
    const path = host + "/room-ceiling";
    const read = () => call(host, signed("GET", host));
    const put = async (list?: string[], operator = false): Promise<[number, unknown]> => {
      const ifMatch = (await read()).headers.get("etag") ?? "";
      const body = JSON.stringify(list ? { mode: "listed", rooms: list } : { mode: "none" });
      const response = await call(path, operator ? bearer(root, { method: "PUT", body, headers: { "if-match": ifMatch } }) : signed("PUT", path, { body, ifMatch }));
      return [response.status, await response.json()];
    };
    expect(await reconcileRooms(coordinator, ["one"])).toBe(true);
    expect(await reconcileRooms(coordinator, ["two"])).toBe(true);
    expect((await readEntry(pool, schema, "host", "room_ceiling"))?.source).toBe("gitops-locked");
    expect(await (await read()).json()).toMatchObject({ engineId: "engine-a", roomCeiling: { mode: "listed", rooms: ["two"], locked: true }, warnings: [] });
    for (const operator of [true, false]) expect(await put(undefined, operator)).toEqual([409, { error: "setting-locked" }]);
    expect(events.filter((line) => line["event"] === "admin-mutation" && line["code"] === "setting-locked")).toHaveLength(2);
    expect(await reconcileRooms(coordinator, undefined)).toBe(true);
    expect(await (await read()).json()).toMatchObject({ roomCeiling: { mode: "listed", rooms: ["two"], locked: false } });
    expect((await put())[0]).toBe(200);
    expect((await put(["one"]))[0]).toBe(200);
    expect(await reconcileRooms(coordinator, undefined)).toBe(true);
    expect(rooms).toEqual(["one"]);
    expect((await put(["one", "two"]))[0]).toBe(200);
    expect((await put())[0]).toBe(200);
    expect(await (await read()).json()).toMatchObject({ roomCeiling: { mode: "none", rooms: [], locked: false }, warnings: [warning] });
  });

  /** A fresh schema with the admin store, a coordinator holding the imported retention, and the listener over both. */
  async function quality(imported: number) {
    if (pool === undefined || url === undefined) throw new Error("no database");
    const schema = `admin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    schemas.push(schema);
    await pool.query(`create schema "${schema}"`);
    const store = postgresAdminStore(pool, schema);
    await store.init();
    const retention = { days: imported };
    const coordinator = adminCoordinator({ store, db: pool, log: () => undefined, documents: [votesRetentionDocumentSpec((days) => { retention.days = days; })] });
    await coordinator.start();
    await importVotesRetention(coordinator, imported);
    const storage = new PostgresStore({ id: "admin-s3", connectionString: url, schemaName: schema, disableInit: true });
    closers.push(() => storage.close());
    const { call } = await serveApp(store, pool, [], defaultAdminLimits, {}, { coordinator: () => coordinator, actorRoles: () => () => Promise.resolve(anAdmin) });
    return { schema, retention, storage, call };
  }

  it("sets the vote retention through the coordinator, and both running sweepers then remove what is older than the new retention", async () => {
    if (pool === undefined) return;
    const { schema, retention, storage, call } = await quality(90);
    const votes = await postgresVoteLog(storage.db, schema, () => retention.days, "agent-a");
    await votes.record({ replyId: "reply-old", roomId: "GENERAL", threadId: "thread-1", vote: "down", userKey: "k-synthetic" });
    await pool.query(`update "${schema}".agent_core_votes set voted_at = now() - interval '40 days'`);
    const qualityStore = postgresQualityStore(pool, schema);
    await qualityStore.init();
    await postgresVoteTriageStore(pool, schema).init();
    await pool.query(`insert into "${schema}".agent_core_vote_triage (agent_id, reply_id, status, triaged_at) values ('agent-a', 'reply-old', 'wontfix', now() - interval '40 days')`);
    // The quality sweeper runs before the change, as in the engine, and reads the retention again on its next tick.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const swept: Record<string, unknown>[] = [];
    const sweeper = qualitySweeper({ store: qualityStore, triageRetentionDays: () => retention.days + 7, log: (line) => { swept.push(line); } });
    try {
      while (swept.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await votes.sweep()).toBe(0);

      const before = await (await call("/v1/admin/quality/retention", bearer(root))).json() as { days: number; revision: number };
      const put = (ifMatch: string) => call("/v1/admin/quality/retention", bearer(root, { method: "PUT", body: JSON.stringify({ days: 30 }), headers: { "if-match": ifMatch } }));
      const stale = await put(`"rev-${String(before.revision + 1)}"`);
      const applied = await put(`"rev-${String(before.revision)}"`);
      expect([before.days, stale.status, applied.status, retention.days]).toEqual([90, 409, 200, 30]);
      expect(await votes.sweep()).toBe(1);
      vi.advanceTimersByTime(3_600_000);
      await sweeper.stop();
      expect(swept.map((line) => [line["deletedTriage"], line["triageRetentionDays"]])).toEqual([[0, 97], [1, 37]]);
    } finally {
      vi.useRealTimers();
      await sweeper.stop();
    }
    const audits = await pool.query(`select action, target_key from "${schema}".admin_audit_events where action = 'votes-retention-put'`);
    expect(audits.rows).toEqual([{ action: "votes-retention-put", target_key: "votes_retention" }]);
  });

  it("lets a chat admin shorten the vote retention to the operator's floor and raise it to the ceiling, never past either, and never move them", async () => {
    const { call } = await quality(90);
    let revision = 1;
    const put = async (body: Record<string, unknown>, by: "app" | "operator" = "app"): Promise<[number, unknown]> => {
      const text = JSON.stringify(body);
      const ifMatch = `"rev-${String(revision)}"`;
      const response = await call("/v1/admin/quality/retention", by === "app" ? signed("PUT", "/v1/admin/quality/retention", { body: text, ifMatch })
        : bearer(root, { method: "PUT", body: text, headers: { "if-match": ifMatch } }));
      if (response.status === 200) revision += 1;
      return [response.status, response.status === 200 ? undefined : await response.json()];
    };
    // The ceiling starts at the imported 90 days, and there is no floor.
    expect(await put({ days: 1 })).toEqual([200, undefined]);
    expect(await put({ days: 90 })).toEqual([200, undefined]);
    expect(await put({ days: 91 })).toEqual([403, { error: "ceiling-exceeded" }]);
    expect(await put({ days: 90, maxDays: 365 })).toEqual([403, { error: "operator-token-required" }]);
    expect(await put({ days: 30, maxDays: 365 })).toEqual([403, { error: "operator-token-required" }]);
    expect(await put({ days: 30, maxDays: 365 }, "operator")).toEqual([409, { error: "mixed-change" }]);
    expect(await put({ days: 90, minDays: 60 }, "operator")).toEqual([200, undefined]);
    expect(await put({ days: 59 })).toEqual([403, { error: "below-floor" }]);
    expect(await put({ days: 90, minDays: null })).toEqual([403, { error: "operator-token-required" }]);
    expect(await put({ days: 60 })).toEqual([200, undefined]);
    expect(await (await call("/v1/admin/quality/retention", bearer(root))).json()).toEqual({ days: 60, maxDays: 90, minDays: 60, revision: 5 });
  });

  it("attributes only signed interfaces to relay actors and ignores a workspace bearer's claim", async () => {
    if (pool === undefined) return;
    const { schema, retention, storage, call } = await quality(90);
    const votes = await postgresVoteLog(storage.db, schema, () => retention.days, "agent-a");
    await votes.record({ replyId: "reply-1", roomId: "GENERAL", threadId: "thread-1", vote: "down", userKey: "k-synthetic" });
    await postgresVoteTriageStore(pool, schema).init();
    const mint = await call("/v1/admin/tokens", bearer(root, { method: "POST", body: JSON.stringify({ label: "editor", scopes: ["write:workspace"] }) }));
    expect(mint.status).toBe(201);
    const { token, tokenId } = await mint.json() as { token: string; tokenId: string };
    const path = "/v1/admin/quality/triage", body = triageBody, header = "x-agent-core-interface";
    expect((await call(path, bearer(token, { method: "POST", body, headers: { [header]: "rc-modal" } }))).status).toBe(201);
    const update = { body: body.replace("wontfix", "open"), ifMatch: '"rev-1"', surface: "rc-modal" };
    const request = signed("POST", path, update);
    const changedHeaders = new Headers(request.headers);
    changedHeaders.set(header, "rc-slash");
    const changed = await call(path, { ...request, headers: changedHeaders });
    const invalid = await call(path, signed("POST", path, { ...update, surface: "cli" }));
    const applied = await call(path, request);
    expect([changed.status, invalid.status, (await invalid.json() as { error: string }).error, applied.status]).toEqual([401, 400, "invalid-interface", 200]);
    const rows = await pool.query(`select surface, actor_id from "${schema}".admin_audit_events where target_key = 'agent-a/reply-1' order by to_revision`);
    expect(rows.rows).toEqual([{ surface: "api", actor_id: tokenId }, { surface: "rc-modal", actor_id: adminAppKey(seal(appSecret)).actorKey("user_1") }]);
  });

  it("records a vote's first triage, refuses a second first triage and a stale update, and audits each write in its transaction", async () => {
    if (pool === undefined) return;
    const { schema, retention, storage, call } = await quality(90);
    const votes = await postgresVoteLog(storage.db, schema, () => retention.days, "agent-a");
    await votes.record({ replyId: "reply-1", roomId: "GENERAL", threadId: "thread-1", vote: "down", userKey: "k-synthetic" });
    await postgresVoteTriageStore(pool, schema).init();
    const triage = async (status: string, ifMatch?: string): Promise<[number, unknown]> => {
      const response = await call("/v1/admin/quality/triage", bearer(root, { method: "POST", body: JSON.stringify({ agentId: "agent-a", replyId: "reply-1", status }),
        headers: ifMatch === undefined ? {} : { "if-match": ifMatch } }));
      const body = await response.json() as Record<string, unknown>;
      return [response.status, "error" in body ? body : body["revision"]];
    };
    expect(await triage("open")).toEqual([201, 1]);
    expect(await triage("wontfix")).toEqual([409, { error: "already-exists", revision: 1 }]);
    expect(await triage("skill-pr", "\"rev-1\"")).toEqual([200, 2]);
    expect(await triage("wontfix", "\"rev-1\"")).toEqual([409, { error: "revision-conflict", revision: 2 }]);
    const rows = await pool.query(`select status, revision::int from "${schema}".agent_core_vote_triage`);
    const audits = await pool.query(`select action, to_revision::int from "${schema}".admin_audit_events where target_key = 'agent-a/reply-1' order by at`);
    expect([rows.rows, audits.rows]).toEqual([[{ status: "skill-pr", revision: 2 }], [{ action: "triage-create", to_revision: 1 }, { action: "triage-update", to_revision: 2 }]]);
  });
});

describe("sealed admin request bodies", () => {
  it("derives a distinct HKDF body key, keeps canonicalAdminString unchanged when omitted, and authenticates every AAD and envelope field", () => {
    const base = { timestamp: "1734000000", nonce: randomUUID(), actor: "user_1", method: "POST", pathname: "/v1/admin/agents", query: "", ifMatch: "", body: Buffer.from("{}", "utf8") };
    const legacy = ["v1-admin", base.timestamp, base.nonce, base.actor, base.method, base.pathname, base.query, base.ifMatch, sha(base.body)].join("\n");
    expect(wire.canonicalAdminString(base)).toBe(legacy);
    const withSurface = wire.canonicalAdminString({ ...base, surface: "rc-modal" });
    const withEncoding = wire.canonicalAdminString({ ...base, surface: "rc-modal", bodyEncoding: wire.adminSealedBodyVersion });
    const withOther = wire.canonicalAdminString({ ...base, surface: "rc-modal", bodyEncoding: "other-v1" });
    expect(withEncoding).not.toBe(withSurface);
    expect(withEncoding).not.toBe(withOther);
    expect(withEncoding.endsWith(`\nrc-modal\nbody-encoding:${wire.adminSealedBodyVersion}\n${sha(base.body)}`)).toBe(true);

    const key = wire.deriveAdminBodyKey(appSecret);
    expect(key.length).toBe(32);
    expect(key.equals(Buffer.from(appSecret, "hex"))).toBe(false);
    expect(key.equals(createHash("sha256").update(appSecret, "utf8").digest())).toBe(false);

    const aad: wire.AdminBodyAad = { method: "POST", pathname: "/v1/admin/agents", query: "dryRun=true", ifMatch: "\"rev-1\"", surface: "rc-modal", timestamp: base.timestamp, nonce: base.nonce, actor: base.actor };
    const sample = JSON.stringify({ token: { custody: "sealed-db", value: 'pat_"q"\\slash%20&amp' }, note: "utf8-\u00e9" });
    const sealed = wire.sealAdminBody(appSecret, aad, Buffer.from(sample, "utf8"));
    expect(sealed).not.toContain("pat_");
    const opened = wire.openAdminBodyWithKey(key, aad, Buffer.from(sealed, "utf8"), 64 * 1024);
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(opened.plain.toString("utf8")).toBe(sample);
    expect(wire.openAdminBodyWithKey(wire.deriveAdminBodyKey("wrong-secret-value-0123456789abcdef"), aad, Buffer.from(sealed, "utf8"), 64 * 1024)).toEqual({ ok: false, reason: "invalid" });

    // Every AAD field is authenticated.
    const aadTampers: Partial<wire.AdminBodyAad>[] = [
      { method: "PATCH" }, { pathname: "/v1/admin/agents/other" }, { query: "" }, { ifMatch: "\"rev-2\"" },
      { surface: "api" }, { timestamp: "1734000001" }, { nonce: randomUUID() }, { actor: "user_2" },
    ];
    for (const change of aadTampers) {
      expect(wire.openAdminBodyWithKey(key, { ...aad, ...change }, Buffer.from(sealed, "utf8"), 64 * 1024)).toEqual({ ok: false, reason: "invalid" });
    }

    // Envelope tampering: IV, tag, non-canonical base64, extra key, and oversized plaintext.
    const env = JSON.parse(sealed) as { v: number; alg: string; iv: string; ct: string; tag: string };
    const flipHex = (hex: string) => (hex.startsWith("0") ? "1" : "0") + hex.slice(1);
    for (const bad of [
      JSON.stringify({ ...env, iv: flipHex(env.iv) }),
      JSON.stringify({ ...env, tag: flipHex(env.tag) }),
      JSON.stringify({ ...env, ct: `${env.ct} ` }),
      JSON.stringify({ ...env, extra: 1 }),
      "[]",
    ]) {
      expect(wire.openAdminBodyWithKey(key, aad, Buffer.from(bad, "utf8"), 64 * 1024)).toEqual({ ok: false, reason: "invalid" });
    }
    const oversized = wire.sealAdminBody(appSecret, aad, Buffer.alloc(64 * 1024 + 1, 0x61));
    expect(wire.openAdminBodyWithKey(key, aad, Buffer.from(oversized, "utf8"), 64 * 1024)).toEqual({ ok: false, reason: "too-large" });
  });

  it("enforces sealed bodies on Class 2 agent creates, modal edits and token patches while preserving Class 1 bearer and non-token API patches", async () => {
    const operator = randomBytes(32).toString("base64url");
    const rows = [{ token_id: randomUUID(), token_hash: sha(operator), scopes: ["operator:admin"], expires_at: null }];
    const db: Queryable = { query: () => Promise.resolve({ rows, rowCount: rows.length }) };
    const seen: { op: string; body: unknown }[] = [];
    const ok = { ok: true as const, applied: true, revision: 2, change: "widens" as const, auditId: randomUUID() };
    const agents = {
      create: (body: unknown) => { seen.push({ op: "create", body }); return Promise.resolve(ok); },
      patch: (_id: string, body: unknown) => { seen.push({ op: "patch", body }); return Promise.resolve(ok); },
      remove: () => Promise.resolve(ok),
    } as unknown as AdminAgents;
    const log: Record<string, unknown>[] = [];
    const { call } = await serveApp(quietStore(db), db, log, defaultAdminLimits, {}, {
      actorRoles: () => () => Promise.resolve(anAdmin), agents: () => agents,
    });
    const createPayload = JSON.stringify({ agent: { agentId: "helper", userId: "bot-1" }, token: { custody: "sealed-db", value: "synthetic-token-0001" } });
    const tokenPatch = JSON.stringify({ token: { custody: "sealed-db", value: "synthetic-token-0002" } });
    const plainPatch = JSON.stringify({ agent: { status: "disabled" } });

    // Unsealed Class 2 POST /agents, rc-modal PATCH, and non-modal PATCH with token are refused fail-closed.
    const unsealedPost = await call("/v1/admin/agents", signed("POST", "/v1/admin/agents", { surface: "rc-modal", body: createPayload }));
    const unsealedModalPatch = await call("/v1/admin/agents/helper", signed("PATCH", "/v1/admin/agents/helper", { surface: "rc-modal", body: plainPatch, ifMatch: "\"rev-1\"" }));
    const unsealedTokenPatch = await call("/v1/admin/agents/helper", signed("PATCH", "/v1/admin/agents/helper", { body: tokenPatch, ifMatch: "\"rev-1\"" }));
    expect([unsealedPost.status, await unsealedPost.json()]).toEqual([400, { error: "sealed-body-required" }]);
    expect([unsealedModalPatch.status, await unsealedModalPatch.json()]).toEqual([400, { error: "sealed-body-required" }]);
    expect([unsealedTokenPatch.status, await unsealedTokenPatch.json()]).toEqual([400, { error: "sealed-body-required" }]);
    expect(seen).toEqual([]);

    // Unsealed non-modal Class 2 PATCH without token still works.
    expect((await call("/v1/admin/agents/helper", signed("PATCH", "/v1/admin/agents/helper", { body: plainPatch, ifMatch: "\"rev-1\"" }))).status).toBe(200);

    // Class 1 bearers (root and minted operator) reject the encoding header and keep unsealed POST/PATCH working.
    for (const tok of [root, operator]) {
      const badHdr = await call("/v1/admin/agents", bearer(tok, { method: "POST", body: createPayload, headers: { [wire.adminBodyEncodingHeader]: wire.adminSealedBodyVersion } }));
      expect([badHdr.status, await badHdr.json()]).toEqual([400, { error: "invalid-body-encoding" }]);
      expect((await call("/v1/admin/agents", bearer(tok, { method: "POST", body: createPayload }))).status).toBe(201);
      expect((await call("/v1/admin/agents/helper", bearer(tok, { method: "PATCH", body: tokenPatch, headers: { "if-match": "\"rev-1\"" } }))).status).toBe(200);
    }

    // Unknown encoding header, sealed GET/DELETE, tampered ciphertext, and re-targeted ciphertext are refused.
    const unknownEnc = await call("/v1/admin/agents", signed("POST", "/v1/admin/agents", { surface: "rc-modal", body: createPayload, bodyEncoding: "rot13" }));
    const sealedGet = await call("/v1/admin/overview", signed("GET", "/v1/admin/overview", { bodyEncoding: wire.adminSealedBodyVersion }));
    const sealedDel = await call("/v1/admin/agents/helper", signed("DELETE", "/v1/admin/agents/helper", { surface: "rc-modal", ifMatch: "\"rev-1\"", bodyEncoding: wire.adminSealedBodyVersion }));
    const tampered = await call("/v1/admin/agents", signed("POST", "/v1/admin/agents", { surface: "rc-modal", body: "{\"v\":1}", bodyEncoding: wire.adminSealedBodyVersion }));
    const ts = Math.floor(Date.now() / 1000), nonce = randomUUID();
    const otherCipher = wire.sealAdminBody(appSecret, { method: "PATCH", pathname: "/v1/admin/agents/other", query: "", ifMatch: "\"rev-1\"", surface: "rc-modal", timestamp: String(ts), nonce, actor: "user_1" }, Buffer.from(plainPatch, "utf8"));
    const retargeted = await call("/v1/admin/agents/helper", signed("PATCH", "/v1/admin/agents/helper", { surface: "rc-modal", ifMatch: "\"rev-1\"", timestamp: ts, nonce, body: otherCipher, bodyEncoding: wire.adminSealedBodyVersion }));
    expect([unknownEnc.status, await unknownEnc.json()]).toEqual([400, { error: "invalid-body-encoding" }]);
    expect([sealedGet.status, await sealedGet.json()]).toEqual([400, { error: "invalid-sealed-body" }]);
    expect([sealedDel.status, await sealedDel.json()]).toEqual([400, { error: "invalid-sealed-body" }]);
    expect([tampered.status, await tampered.json()]).toEqual([400, { error: "invalid-sealed-body" }]);
    expect([retargeted.status, await retargeted.json()]).toEqual([400, { error: "invalid-sealed-body" }]);

    // Plaintext > 64 KiB inside <= 96 KiB sealed wire frame is rejected 413; ~60 KiB plaintext (> 64 KiB on wire) succeeds.
    const overPlain = JSON.stringify({ agent: { agentId: "helper", userId: "bot-1" }, pad: "a".repeat(65 * 1024), token: { custody: "sealed-db", value: "synthetic-token-0001" } });
    const overInit = signed("POST", "/v1/admin/agents", { surface: "rc-modal", body: overPlain, seal: true });
    const overWire = typeof overInit.body === "string" ? overInit.body : "";
    expect(Buffer.byteLength(overWire)).toBeGreaterThan(64 * 1024);
    expect(Buffer.byteLength(overWire)).toBeLessThanOrEqual(96 * 1024);
    const overRes = await call("/v1/admin/agents", overInit);
    expect([overRes.status, await overRes.json()]).toEqual([413, { error: "body-too-large" }]);

    const nearPlain = JSON.stringify({ agent: { agentId: "helper", userId: "bot-1" }, pad: "b".repeat(60 * 1024), token: { custody: "sealed-db", value: "synthetic-token-0001" } });
    const nearInit = signed("POST", "/v1/admin/agents", { surface: "rc-modal", body: nearPlain, seal: true });
    const nearWire = typeof nearInit.body === "string" ? nearInit.body : "";
    expect(Buffer.byteLength(nearWire)).toBeGreaterThan(64 * 1024);
    expect(Buffer.byteLength(nearWire)).toBeLessThanOrEqual(96 * 1024);
    expect((await call("/v1/admin/agents", nearInit)).status).toBe(201);
  });
});

describe.skipIf(pool === undefined)("model providers on Postgres", () => {
  it("seals a key only, for the destination the caller saw, erases it when the provider moves, and sends it nowhere else", async () => {
    if (pool === undefined) return;
    const schema = `admin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    schemas.push(schema);
    await pool.query(`create schema "${schema}"`);
    const store = postgresAdminStore(pool, schema);
    await store.init();
    const custody = { schema, ring: parseKeyring(JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(32).toString("base64") } })), fingerprint: randomBytes(32) };
    let sent = 0;
    // The fake lists one model named for the key it was sent, so a list kept from another key shows.
    const fake = createServer((request, response) => { sent += 1; response.end(JSON.stringify({ data: [{ id: `model-${(request.headers.authorization ?? "").slice(-4)}` }] })); });
    await new Promise<void>((done) => fake.listen(0, "127.0.0.1", done));
    closers.push(() => new Promise((done) => { fake.close(() => { done(); }); }));
    const log: Record<string, unknown>[] = [];
    const start = async () => {
      const coordinator = adminCoordinator({ store, db: pool, log: () => undefined, documents: [routesAdminDocumentSpec()] });
      await coordinator.start();
      return coordinator;
    };
    const coordinator = await start();
    const app = async (withKek: boolean) => (await serveApp(store, pool, log, defaultAdminLimits, {}, { coordinator: () => coordinator, providers: {
      custody: withKek ? custody : undefined, fence: { privateRanges: [], denyRanges: [], env: {}, log: () => undefined },
      lists: modelLists({ bases: { openai: `http://127.0.0.1:${String((fake.address() as AddressInfo).port)}/v1` }, log: () => undefined, key: (entry) => readProviderKey(pool, custody, entry) }),
    } })).call;
    const call = await app(true);
    const send = async (method: string, path: string, body?: unknown): Promise<[number, Record<string, unknown>]> => {
      const response = await call(`/v1/admin/providers${path}`, bearer(root, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
      return [response.status, await response.json() as Record<string, unknown>];
    };
    const slots = async (): Promise<string[]> => (await pool.query(`select slot_id from "${schema}".admin_secrets where slot_kind = 'model_route' order by slot_id`)).rows.map((row: { slot_id: string }) => row.slot_id);
    const other = (url: string) => ({ provider: "other", url, dataPolicy: { class: "provider-attested" } });

    // Both forms saw an empty provider document. Only the first may create it.
    const firstSave = (url: string) => call("/v1/admin/providers/p", bearer(root, {
      method: "PUT", headers: { "if-match": '"rev-0"' }, body: JSON.stringify(other(url)),
    }));
    const created = await firstSave("https://1.1.1.1/v1");
    expect(created.status).toBe(200);
    const added = await created.json() as Record<string, unknown>;
    const stale = await firstSave("https://1.0.0.1/v1");
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "revision-conflict" });
    expect((await send("GET", ""))[1]).toMatchObject({ items: [{ id: "p", url: "https://1.1.1.1/v1" }] });
    const seen = added["destination"];
    expect([await send("PUT", "/p/key", { key: "file:model.key", destination: seen }), await send("PUT", "/p/key", { apiKeyFile: "/keys/model.key", destination: seen })].map(([status, body]) => [status, body["error"]]))
      .toEqual([[400, "route-key-file-host-only"], [400, "route-key-file-host-only"]]);
    expect(await send("PUT", "/p/key", { key: "synthetic-provider-key-0002" })).toEqual([400, { error: "provider-destination-required" }]);
    const noKek = await app(false);
    expect((await noKek("/v1/admin/providers/p/key", bearer(root, { method: "PUT", body: JSON.stringify({ key: "synthetic-provider-key-0002", destination: seen }) }))).status).toBe(409);
    expect(await slots()).toEqual([]);
    // The race: the form read `p` at `seen`, another caller moves it, then the key arrives for the old destination.
    expect((await send("PUT", "/p", other("https://1.0.0.1/v1")))[0]).toBe(200);
    expect(await send("PUT", "/p/key", { key: "synthetic-provider-key-0002", destination: seen })).toEqual([409, { error: "provider-destination-changed" }]);
    expect(await slots()).toEqual([]);
    // A key set for the live destination, then the provider moved: the move erases it in the same commit.
    const [, listed] = await send("GET", "");
    expect((await send("PUT", "/p/key", { key: "synthetic-provider-key-0002", destination: (listed["items"] as Record<string, unknown>[])[0]?.["destination"] }))[0]).toBe(200);
    expect(await send("GET", "/p/models")).toEqual([200, { listed: false, routes: [] }]);
    expect((await send("PUT", "/p", other("https://1.1.1.1/v1")))[0]).toBe(200);
    expect(await slots()).toEqual([]);
    // An entry and its key in one change seal under the new entry's digest; removing the provider erases the slot.
    expect((await send("PUT", "/p", { ...other("https://1.0.0.1/v1"), key: "synthetic-provider-key-0003" }))[1]["key"]).toBe("set");
    expect(await slots()).toEqual([slotIdOf({ id: "p", provider: "other", url: "https://1.0.0.1/v1", dataPolicy: {} })]);
    expect((await send("DELETE", "/p"))[0]).toBe(200);
    expect(await slots()).toEqual([]);
    // A slot sealed for another destination opens for nothing: unreadable, and the list read sends no request.
    const q = { id: "q", provider: "openai", dataPolicy: { class: "provider-attested" as const } };
    await send("PUT", "/q", q);
    // The same entry again changes nothing: no new revision.
    expect((await send("PUT", "/q", q))[1]["applied"]).toBe(false);
    await store.withFence((tx) => sealProviderKey(tx, custody, { ...q, api: "chat" }, seal("synthetic-provider-key-0004")));
    expect([(await send("GET", ""))[1]["items"], await send("GET", "/q/models"), sent]).toEqual([[{ ...q, destination: destinationDigest(q), key: "unreadable", routes: [] }], [409, { error: "provider-key-destination-changed" }], 0]);
    // Destination fields on a route, and a provider id shaped like a key, are refused; the id reaches no log line.
    const routed = await coordinator.change({ document: ROUTES_ADMIN_DOCUMENT, next: () => ({ providers: [q], routes: [{ id: "@q/m", providerId: "q", modelId: "m", url: "https://1.1.1.1/v1" }] }), caller: { class: 1, by: { kind: "operator-token", id: "root" }, surface: "api" }, action: "route-add" });
    expect(routed).toMatchObject({ ok: false, status: 400, code: "route-destination-from-provider" });
    const shaped = "sk-proj-abcdefghijklmnop0123";
    expect(await send("PUT", `/${shaped}`, { ...q, id: shaped })).toEqual([400, { error: "model-route-key-shaped" }]);
    expect(JSON.stringify(log)).not.toContain(shaped);
    // Those refusals, and the host file references above, are audited by fixed code alone, never the id or reference.
    const audits = (await pool.query(`select * from "${schema}".admin_audit_events where outcome = 'refused'`)).rows as Record<string, unknown>[];
    expect(audits.map((row) => `${String(row["action"])} ${String(row["reason_code"])}`).sort()).toEqual(
      ["provider-key-set route-key-file-host-only", "provider-key-set route-key-file-host-only", "provider-set model-route-key-shaped"]);
    for (const text of [shaped, "model.key"]) expect(JSON.stringify(audits)).not.toContain(text);

    // A list is kept for one key: removed and added again with another key, or moved away and back with another key,
    // the provider lists with the key it holds now.
    const r = { provider: "openai", dataPolicy: { class: "provider-attested" } };
    const listedNow = async (): Promise<unknown> => ((await send("GET", "/r/models"))[1]["models"] as { id: string }[] | undefined)?.map((one) => one.id);
    await send("PUT", "/r", { ...r, key: "synthetic-provider-key-000A" });
    const first = await listedNow();
    expect((await send("DELETE", "/r"))[0]).toBe(200);
    await send("PUT", "/r", { ...r, key: "synthetic-provider-key-000B" });
    const recreated = await listedNow();
    await send("PUT", "/r", { ...r, api: "chat" });
    await send("PUT", "/r", { ...r, key: "synthetic-provider-key-000C" });
    expect([first, recreated, await listedNow()]).toEqual([["model-000A"], ["model-000B"], ["model-000C"]]);

    // Offline (AGENT_CORE_OFFLINE), a provider with no url of its own is refused and audited, and the list kept for `r`
    // before the switch is not shown: no request leaves.
    vi.stubEnv("AGENT_CORE_OFFLINE", "true");
    const before = sent;
    // A key for `r`, added before the switch, is refused too: the key write checks the live entry inside its commit.
    const offlineAnswers = [await send("PUT", "/o", { ...r, key: "synthetic-provider-key-000D" }), await send("PUT", "/a", { provider: "anthropic", dataPolicy: { class: "provider-attested" } }), await send("GET", "/r/models"),
      await send("PUT", "/r/key", { key: "synthetic-provider-key-000E", destination: destinationDigest({ provider: "openai" }) })];
    vi.unstubAllEnvs();
    expect([offlineAnswers.map(([status, body]) => [status, body["error"]]), sent - before, (await slots()).filter((id) => /^[oa]:/.test(id))]).toEqual([
      [[400, "offline-public-destination"], [400, "offline-public-destination"], [409, "offline-public-destination"], [409, "offline-public-destination"]], 0, []]);
    expect(await listedNow()).toEqual(["model-000C"]);
    expect((await pool.query(`select action, reason_code from "${schema}".admin_audit_events where reason_code = 'offline-public-destination'`)).rows)
      .toEqual([{ action: "provider-set", reason_code: "offline-public-destination" }, { action: "provider-set", reason_code: "offline-public-destination" }]);

    // After a restart (a new coordinator on the same database), a stored key is registered before anything can log it.
    const restartKey = "synthetic-provider-key-restart-0005";
    const at = { schema, slotKind: "model_route", slotId: slotIdOf(q), registrationId: null, generation: 9 };
    const sealed = sealAdminSecret(custody.ring, at, seal(restartKey));
    await pool.query(`delete from "${schema}".admin_secrets`);
    await pool.query(`insert into "${schema}".admin_secrets (slot_kind, slot_id, custody_mode, key_id, nonce_hex, ciphertext_b64, tag_hex, fingerprint_hmac, generation) values ('model_route', $1, 'sealed-db', $2, $3, $4, $5, $6, 9)`,
      [at.slotId, sealed.keyId, sealed.nonceHex, sealed.ciphertextB64, sealed.tagHex, slotFingerprint(custody.fingerprint, at, seal(restartKey))]);
    expect(outputSafe(restartKey)).toBe(true);
    await loadProviderKeys(pool, custody, (await start()).current(ROUTES_ADMIN_DOCUMENT));
    const observed: Record<string, unknown>[] = [];
    const stop = observeLog((fields) => { observed.push(fields); });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    writeLog({ event: "token-agent-model-route", detail: restartKey });
    stop();
    vi.restoreAllMocks();
    expect(observed[0]?.["detail"]).toBe("withheld");
  });
});

describe.skipIf(pool === undefined)("an administrator's model selection on Postgres", () => {
  it("dry-runs without writing, refuses a selection past the route limit whole, and keeps a removal live beside a held addition", async () => {
    if (pool === undefined) return;
    const schema = `admin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    schemas.push(schema);
    await pool.query(`create schema "${schema}"`);
    const store = postgresAdminStore(pool, schema);
    await store.init();
    const settings = adminRouteSettings({});
    // One route in the operator's file, three routes in all on this host.
    const engine = { fileRoutes: () => 1, maxRoutes: 3, settings };
    // The engine refuses to publish a document holding `model-c`, as a reload that cannot build a route would.
    const coordinator = adminCoordinator({ store, db: pool, log: () => undefined, documents: [routesAdminDocumentSpec({
      check: checkAdminRoutes,
      admit: (after, how) => admitAdminRoutes(after, how, engine),
      publish: (snapshot) => Promise.resolve<PublishOutcome>(JSON.stringify(snapshot.payload).includes("@acme/model-c") ? { outcome: "refused", code: "synthetic-refusal" } : { outcome: "applied" }),
    })] });
    await coordinator.start();
    const live = (): string[] => ((coordinator.current(ROUTES_ADMIN_DOCUMENT) as { routes?: { id: string }[] } | undefined)?.routes ?? []).map((route) => route.id);
    const { call } = await serveApp(store, pool, [], defaultAdminLimits, {}, { coordinator: () => coordinator, providers: {
      custody: undefined, fence: { privateRanges: [], denyRanges: [], env: {}, log: () => undefined },
      lists: modelLists({ bases: {}, log: () => undefined, key: () => Promise.resolve<KeyRead>({ state: "missing" }) }),
      routes: { ...engine, agents: () => [{ agentId: "helper", routeId: "@acme/model-a", live: live().includes("@acme/model-a") }], rejoin: () => Promise.resolve() },
    } });
    const send = async (path: string, body: unknown): Promise<[number, Record<string, unknown>]> => {
      const response = await call(`/v1/admin/providers${path}`, bearer(root, { method: "PUT", body: JSON.stringify(body) }));
      return [response.status, await response.json() as Record<string, unknown>];
    };
    const models = (...ids: string[]) => ({ models: ids.map((modelId) => ({ modelId })) });
    expect((await send("/acme", { provider: "openai", dataPolicy: { class: "provider-attested" } }))[0]).toBe(200);

    // A priced model's worst day is its $1 default cap and one largest call (128,000 in at $1, 24,000 out at $2 a
    // million: $0.176); an unmetered model with no price has calls but no dollar figure.
    const priced = { modelId: "model-b", prices: { input: "1", cachedInput: "0.5", output: "2" } };
    const [dryStatus, dry] = await send("/acme/selection?dryRun=true", { models: [{ modelId: "model-a" }, priced] });
    expect([dryStatus, dry["added"], dry["removed"], dry["routeCount"], dry["total"], dry["adminDayBound"]]).toEqual([
      200, ["@acme/model-a", "@acme/model-b"], [], { count: 3, limit: 3 },
      { usd: "1.176", routesWithoutUsd: 1, basis: "estimate" }, { calls: 250, usd: "44", basis: "estimate" },
    ]);
    expect(live()).toEqual([]);

    expect(await send("/acme/selection", models("model-a", "model-b"))).toEqual([200, expect.objectContaining({ outcome: "applied", added: ["@acme/model-a", "@acme/model-b"], notApplied: [] })]);
    // Three admin routes and the file's one pass the host's three: the removal of model-b is refused with the rest.
    expect(await send("/acme/selection", models("model-a", "model-c", "model-d"))).toEqual([409, { error: "route-limit", limit: 3, count: 4 }]);
    expect(live()).toEqual(["@acme/model-a", "@acme/model-b"]);

    // The narrowing part publishes; the widening part's publish is refused and held, so the removals stay live.
    const [status, partly] = await send("/acme/selection", models("model-c"));
    expect([status, partly["outcome"], partly["removed"], partly["added"], partly["notApplied"], partly["stoppedAgents"], partly["recovery"]]).toEqual([
      200, "partly-applied", ["@acme/model-a", "@acme/model-b"], [],
      [{ routeId: "@acme/model-c", state: "held", reason: "publish-refused" }],
      [{ agentId: "helper", routeId: "@acme/model-a" }], ["discard-held", "operator-resolve"],
    ]);
    expect(live()).toEqual([]);
    // The discard preview must use the held revision but keep only the live routes.
    const held = await call("/v1/admin/providers", bearer(root));
    expect(held.status).toBe(200);
    expect(await held.json()).toMatchObject({ revision: 4, items: [{ id: "acme", routes: [] }] });
  });

  it("exposes disabled and orphan routes per provider, bounds Class 2 new-route defaults to lower ceilings, and enforces 63-char provider ids", async () => {
    if (pool === undefined) return;
    const schema = `admin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    schemas.push(schema);
    await pool.query(`create schema "${schema}"`);
    const store = postgresAdminStore(pool, schema);
    await store.init();
    const settings = adminRouteSettings({});
    const engine = { fileRoutes: () => 1, maxRoutes: 10, settings };
    const custody = { schema, ring: parseKeyring(JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(32).toString("base64") } })), fingerprint: randomBytes(32) };
    const fake = createServer((_request, response) => {
      response.end(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }));
    });
    await new Promise<void>((done) => fake.listen(0, "127.0.0.1", done));
    closers.push(() => new Promise((done) => { fake.close(() => { done(); }); }));
    let joinedCatalogue: Awaited<ReturnType<typeof joinAdminRoutes>> | undefined;
    const coordinator = adminCoordinator({
      store, db: pool, log: () => undefined,
      documents: [
        { name: "host.ceilings", kind: "host.ceilings", namespace: "host", key: "ceilings", prepare: (payload) => ({ ok: true, payload }), publish: () => Promise.resolve({ outcome: "applied" as const }) },
        routesAdminDocumentSpec({
          check: checkAdminRoutes,
          admit: (after, how) => admitAdminRoutes(after, how, engine),
          publish: async (snapshot) => {
            joinedCatalogue = await joinAdminRoutes(snapshot.payload, (entry) => readProviderKey(pool, custody, entry), settings.adminDayCalls);
            return { outcome: "applied" };
          },
        }),
      ],
    });
    await coordinator.start();
    const { call } = await serveApp(store, pool, [], defaultAdminLimits, {}, {
      coordinator: () => coordinator,
      actorRoles: () => () => Promise.resolve(anAdmin),
      routes: () => ({ setting: "TOKEN_AGENT_MODEL_ROUTES", version: 1, routes: [...(joinedCatalogue?.routes ?? [])] }),
      providers: {
        custody,
        fence: { privateRanges: [], denyRanges: [], env: {}, log: () => undefined },
        // Only `openai` has a base here so `groq` behaves as an unlisted (`listed: false`) provider while remaining routable without a custom url.
        lists: modelLists({ bases: { openai: `http://127.0.0.1:${String((fake.address() as AddressInfo).port)}/v1` }, log: () => undefined, key: (entry) => readProviderKey(pool, custody, entry) }),
        routes: { ...engine, agents: () => [], rejoin: () => Promise.resolve() },
      },
    });
    const op = async (method: string, path: string, body?: unknown): Promise<[number, Record<string, unknown>]> => {
      const res = await call(`/v1/admin${path}`, bearer(root, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
      return [res.status, await res.json() as Record<string, unknown>];
    };
    const appPut = async (path: string, body: unknown, query = ""): Promise<[number, Record<string, unknown>]> => {
      const fullPath = `/v1/admin${path}`;
      const res = await call(`${fullPath}${query === "" ? "" : `?${query}`}`, signed("PUT", fullPath, { surface: "rc-modal", seal: true, query, body: JSON.stringify(body) }));
      return [res.status, await res.json() as Record<string, unknown>];
    };

    // 64-char provider id is refused (so `@<id>` never exceeds 64 chars); 63-char id succeeds and satisfies routeList's 64-char provider contract.
    expect(await op("PUT", `/providers/${"a".repeat(64)}`, { provider: "openai", dataPolicy: { class: "provider-attested" } })).toEqual([400, { error: "invalid-provider-id" }]);
    const longId = "a".repeat(63);
    expect((await op("PUT", `/providers/${longId}`, { provider: "groq", dataPolicy: { class: "provider-attested" } }))[0]).toBe(200);
    expect((await op("PUT", `/providers/${longId}/selection`, { models: [{ modelId: "m-edge" }] }))[0]).toBe(200);
    const [, routesPayload] = await op("GET", "/routes");
    const parsedRoutes = routeList(routesPayload);
    expect(parsedRoutes).toContainEqual(expect.objectContaining({ id: `@${longId}/m-edge`, provider: `@${longId}`, model: "m-edge" }));
    expect((await op("DELETE", `/providers/${longId}`))[0]).toBe(200);

    // Listed provider (`acme`) with an enabled route, a disabled listed route, and a disabled orphan not returned by `/v1/models`; unlisted provider (`typed`) with a disabled route.
    expect((await op("PUT", "/providers/acme", { provider: "openai", dataPolicy: { class: "provider-attested" }, key: "synthetic-provider-key-0099" }))[0]).toBe(200);
    expect((await op("PUT", "/providers/typed", { provider: "groq", dataPolicy: { class: "provider-attested" } }))[0]).toBe(200);
    expect((await op("PUT", "/providers/acme/selection", { models: [{ modelId: "model-a" }, { modelId: "model-b", enabled: false }, { modelId: "model-orphan", enabled: false }] }))[0]).toBe(200);
    expect((await op("PUT", "/providers/typed/selection", { models: [{ modelId: "typed-off", enabled: false }] }))[0]).toBe(200);

    // GET /routes stays enabled-only for agent creation, while GET /providers and GET /providers/:id/models include every configured route with enabled state.
    const [, enabledOnly] = await op("GET", "/routes");
    expect((enabledOnly["items"] as { id: string }[]).map((one) => one.id)).toEqual(["@acme/model-a"]);

    const [, provList] = await op("GET", "/providers");
    const byId = new Map((provList["items"] as { id: string; routes: unknown }[]).map((one) => [one.id, one.routes]));
    expect(byId.get("acme")).toEqual([
      { id: "@acme/model-a", modelId: "model-a", enabled: true },
      { id: "@acme/model-b", modelId: "model-b", enabled: false },
      { id: "@acme/model-orphan", modelId: "model-orphan", enabled: false },
    ]);
    expect(byId.get("typed")).toEqual([{ id: "@typed/typed-off", modelId: "typed-off", enabled: false }]);

    const [, acmeModels] = await op("GET", "/providers/acme/models");
    expect(acmeModels["routes"]).toEqual(byId.get("acme"));
    expect((acmeModels["models"] as Record<string, unknown>[]).map((m) => [m["id"], m["routeId"], m["owner"], m["enabled"]])).toEqual([
      ["model-a", "@acme/model-a", "admin", true],
      ["model-b", "@acme/model-b", "admin", false],
    ]);
    expect(await op("GET", "/providers/typed/models")).toEqual([200, { listed: false, routes: [{ id: "@typed/typed-off", modelId: "typed-off", enabled: false }] }]);

    // Lower operator ceilings below host defaults ($1, 50 calls, 128k context).
    const lowered = await coordinator.change({
      document: "host.ceilings",
      next: () => ({ maxRouteDayCapNanoUsd: 400_000_000, maxRouteDayCalls: 12, maxRouteContextTokens: 16_000 }),
      caller: { class: 1, by: { kind: "operator-token", id: "root" }, surface: "api" },
      action: "ceilings-put",
    });
    expect(lowered.ok).toBe(true);

    // Existing routes are never silently modified by lower ceilings when Class 2 keeps them in a narrowing selection.
    const [narrowStatus, narrowDry] = await appPut("/providers/acme/selection", { models: [{ modelId: "model-a" }] }, "dryRun=true");
    expect(narrowStatus).toBe(200);
    expect((narrowDry["routes"] as Record<string, unknown>[])[0]).toMatchObject({ routeId: "@acme/model-a", dailyCallCap: 50, budget: { contextTokens: 128_000, reservedTokens: 24_000 } });

    // Clear existing routes above ceilings, then Class 2 selects new models with omitted caps/budget: admitted defaults bound to the ceilings.
    expect((await op("PUT", "/providers/acme/selection", { models: [] }))[0]).toBe(200);
    expect((await op("PUT", "/providers/typed/selection", { models: [] }))[0]).toBe(200);
    const prices = { input: "1", cachedInput: "0.5", output: "2" };
    const [dryStatus, dry] = await appPut("/providers/acme/selection", { models: [{ modelId: "model-a" }, { modelId: "model-b", prices }] }, "dryRun=true");
    expect(dryStatus).toBe(200);
    expect(dry["routes"]).toEqual([
      expect.objectContaining({ routeId: "@acme/model-a", class: "unmetered", dailyCallCap: 12, budget: { contextTokens: 16_000, reservedTokens: 14_000 } }),
      expect.objectContaining({ routeId: "@acme/model-b", class: "priced", dailyCapUsd: "0.4", dailyCallCap: 12, budget: { contextTokens: 16_000, reservedTokens: 14_000 } }),
    ]);
    expect((await appPut("/providers/acme/selection", { models: [{ modelId: "model-a" }, { modelId: "model-b", prices }] }))[0]).toBe(200);

    // Explicit values above ceilings on new models are NOT silently lowered; admission still refuses them with 403 over-ceiling.
    expect(await appPut("/providers/acme/selection", { models: [{ modelId: "model-new", dailyCallCap: 20 }] })).toEqual([403, { error: "over-ceiling", fields: ["maxRouteDayCalls"] }]);
    expect(await appPut("/providers/acme/selection", { models: [{ modelId: "model-new", prices, dailyCapUsd: "0.8" }] })).toEqual([403, { error: "over-ceiling", fields: ["maxRouteDayCapUsd"] }]);
    expect(await appPut("/providers/acme/selection", { models: [{ modelId: "model-new", budget: { contextTokens: 32_000, reservedTokens: 8_000 } }] })).toEqual([403, { error: "over-ceiling", fields: ["maxRouteContextTokens"] }]);
  });
});
