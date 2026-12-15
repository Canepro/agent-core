import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { bearerDigest } from "../consumers/admin-token.ts";
import { modelRoutesSource, parseModelRoutes, readRouteKey } from "../model-catalogue.ts";
import { until } from "../test/until.ts";
import type { RouteCalls, SpendBook } from "../token-agent/accounting.ts";
import { modelRouteSet, routesReloader } from "../token-agent/model-routes.ts";
import { adminCoordinator } from "./coordinator.ts";
import { ROUTES_DOCUMENT, routesDocumentSpec, routesThroughCoordinator, withAdminHealth } from "./engine-documents.ts";
import { createAdminApp, listenAdmin } from "./http.ts";
import { postgresAdminStore, readEntry } from "./store.ts";
import { tokenCache } from "./tokens.ts";

// The engine's routes document through the admin-change coordinator (decision 602), as main.ts wires it: the real routes
// set and reloader that SIGHUP and POST /reload call, a routes file on disk, the coordinator on a real Postgres schema,
// and the admin listener's POST /state/resolve over a socket. Postgres cases run on AGENT_CORE_TEST_DATABASE_URL, each
// in its own schema. Every key, route and id is synthetic.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 4 });
const database = (): pg.Pool => { if (pool === undefined) throw new Error("no database"); return pool; };
const cleanups: (() => void | Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await pool?.end();
});

const spend: SpendBook & RouteCalls = {
  reserve: () => Promise.resolve({ release: () => Promise.resolve(), keep: () => Promise.resolve() }),
  charge: () => Promise.resolve(),
  reserveCall: () => Promise.resolve({ end: () => Promise.resolve(), release: () => Promise.resolve() }),
  reserveCalls: () => Promise.resolve({ end: () => Promise.resolve(), release: () => Promise.resolve() }),
};

/**
 * An engine's routes, reloader and coordinator over one routes file, started as main.ts starts them; `again` restarts
 * one over the same schema and files, and `faults.apply` makes that many of the reload's agent applies throw.
 * `keyRead` puts the routes on OpenRouter instead, with each key's limit read through it every 60 seconds.
 */
async function engine(db: pg.Pool, options: { second?: boolean; again?: { schema: string; dir: string }; keyRead?: typeof fetch } = {}) {
  const schema = options.again?.schema ?? `admin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const dir = options.again?.dir ?? mkdtempSync(join(tmpdir(), "admin-routes-"));
  if (options.again === undefined) {
    await db.query(`create schema "${schema}"`);
    cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }); await db.query(`drop schema if exists "${schema}" cascade`); });
  }
  const keyFile = join(dir, options.keyRead === undefined ? "groq_key" : "openrouter_key");
  /** The key file replaced whole, as an operator's rotation does. */
  const rotate = (value: string): void => { writeFileSync(`${keyFile}.next`, value, { mode: 0o600 }); chmodSync(`${keyFile}.next`, 0o600); renameSync(`${keyFile}.next`, keyFile); };
  if (options.again === undefined) rotate(options.keyRead === undefined ? "synthetic-groq-admin-value-0001" : "synthetic-openrouter-admin-value-0001");
  const routesFile = join(dir, "routes.json");
  const route = options.keyRead === undefined
    ? { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: keyFile, class: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } }
    : { id: "openrouter/openai/gpt-6-luna", provider: "openrouter", modelId: "openai/gpt-6-luna", apiKeyFile: keyFile, class: "priced", prices: { input: "1", cachedInput: "1", output: "1" }, dailyCapUsd: "5" };
  const other = { ...route, id: "groq/openai/gpt-oss-120b", modelId: "openai/gpt-oss-120b" };
  const added = { ...route, id: "groq/openai/gpt-oss-safeguard-20b", modelId: "openai/gpt-oss-safeguard-20b" };
  const write = (document: unknown): void => { writeFileSync(routesFile, JSON.stringify(document)); };
  if (options.again === undefined) write({ version: 1, routes: options.second === true ? [route, other] : [route] });
  const faults = { apply: 0 };
  const source = modelRoutesSource({ TOKEN_AGENT_MODEL_ROUTES_FILE: routesFile });
  if (source === undefined) throw new Error("no routes source");
  const raw = source.read();
  const catalogue = parseModelRoutes(raw, source.setting);
  const keys = new Map(catalogue.routes.flatMap((one) => one.keyFile === undefined ? [] : [[one.id, readRouteKey(one.keyFile)]]));
  const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage: { prices: {}, warningPercent: "80", retentionDays: 400 }, catalogue, keys, hostBudget: undefined, keySeconds: options.keyRead === undefined ? undefined : 60, keyGraceSeconds: 0, env: {}, fetch: options.keyRead ?? fetch, book: () => spend, log: () => undefined, changed: () => undefined });
  cleanups.push(() => { set.stop(); });
  await set.start();
  const reloads = routesReloader({ offline: false, routes: set, source, closing: () => false, log: () => undefined, apply: () => {
    if (faults.apply === 0) return Promise.resolve();
    faults.apply -= 1;
    return Promise.reject(new Error("synthetic-apply-fault"));
  } });
  const store = postgresAdminStore(db, schema);
  await store.init();
  const log: Record<string, unknown>[] = [];
  const coordinator = adminCoordinator({ store, db, log: (line) => { log.push(line); }, documents: [routesDocumentSpec(reloads, raw)] });
  await coordinator.start();
  const routes = routesThroughCoordinator(coordinator, () => source.read(), reloads);
  await routes.reload("signal", "routes-reconcile-start");
  /** A priced route with no day cap of its own on a host with no day budget: valid JSON the routes reload refuses. */
  const bad = { version: 2, routes: [route, { id: "openai/gpt-6-luna", provider: "openai", modelId: "gpt-6-luna", apiKeyFile: keyFile, class: "priced", prices: { input: "1", cachedInput: "1", output: "1" }, dataPolicy: { class: "provider-attested" } }] };
  /** Each route's state as the running route set reports it: a disabled route is `unavailable` for `model-route-unavailable`. */
  const states = (): Record<string, string> => Object.fromEntries(set.status().map((one) => [one.routeId, `${one.state}:${one.reason ?? "-"}`]));
  /** A route whose model id holds the routes' model key, a value no name may carry. */
  const keyed = { ...route, id: "groq/synthetic-groq-admin-value-0001", modelId: "synthetic-groq-admin-value-0001" };
  return { schema, dir, set, store, coordinator, routes, write, rotate, route, other, added, bad, keyed, log, faults, states };
}

type Engine = Awaited<ReturnType<typeof engine>>;

/** The routes document's audit rows as action, outcome and reason code, in no set order. */
async function audits(db: pg.Pool, schema: string): Promise<string[]> {
  const { rows } = await db.query(`select action, outcome, reason_code from "${schema}".admin_audit_events where target_namespace = 'route'`);
  return rows.map((row: { action: string; outcome: string; reason_code: string | null }) => `${row.action}:${row.outcome}:${row.reason_code ?? "-"}`);
}

/** Whether any stored settings row, of any revision, holds the value. */
async function stored(db: pg.Pool, schema: string, value: string): Promise<boolean> {
  const { rows } = await db.query(`select payload_json::text as payload from "${schema}".admin_config_entries`);
  return rows.some((row: { payload: string }) => row.payload.includes(value));
}

describe.skipIf(pool === undefined)("the routes document through the admin-change coordinator", () => {
  const operator = { class: 1, by: { kind: "operator-token", id: "root" }, surface: "cli" } as const;

  it.each([
    ["a route name holding a model key", (one: Engine) => ({ name: one.keyed.modelId, routes: [one.route, one.keyed], reason: "model-route-key-shaped" })],
    ["a model id shaped like a key", (one: Engine) => {
      const pasted = `sk-or-v1-${"0123456789abcdef".repeat(4)}`;
      return { name: pasted, routes: [one.route, { ...one.route, id: `groq/${pasted}`, modelId: pasted }], reason: "model-route-key-shaped" };
    }],
    ["a key-named route beside an unrelated parse error", (one: Engine) => ({ name: one.keyed.modelId, routes: [one.route, one.keyed, { ...one.other, dailyCallCap: -1 }], reason: "invalid" })],
  ])("refuses %s before the commit: no revision, hold or stored name, an audited refusal on /healthz until the file is fixed", async (_case, make) => {
    const db = database();
    const one = await engine(db);
    const { name, routes, reason } = make(one);
    one.write({ version: 2, routes });
    expect(await one.routes.reload("signal")).toEqual({ outcome: "refused", reason });
    expect(one.coordinator.health().held).toEqual([]);
    expect([one.set.version(), Object.keys(one.states())]).toEqual([1, [one.route.id]]);
    expect((await readEntry(db, one.schema, "route", "document"))?.revision).toBe(1);
    expect(await readEntry(db, one.schema, "route", "document@held")).toBeUndefined();
    expect(await stored(db, one.schema, name)).toBe(false);
    expect(await audits(db, one.schema)).toContain(`routes-reload-signal:refused:${reason}`);
    expect(withAdminHealth({ status: 200, body: { status: "ok" } }, one.coordinator.health(), one.routes.refusals())).toEqual({ status: 200, body: { status: "degraded", admin: { held: [], refused: [{ document: "routes", reason }] } } });
    one.write({ version: 3, routes: [{ ...one.route, dailyCallCap: 50 }] });
    expect(await one.routes.reload("signal")).toMatchObject({ outcome: "applied", version: 3 });
    expect(one.routes.refusals()).toEqual([]);
  });

  it("refuses at its final admission a reload whose new route a key names once rotated during its key-limit read, and never publishes it", async () => {
    // OpenRouter's key read answers at once, except the one the reload makes, held until the test lets it go.
    let hold = false;
    let release = (): void => undefined;
    const keyRead = (() => {
      const answer = () => Response.json({ data: { limit: 10, limit_reset: null, limit_remaining: 5, usage: 5, usage_daily: 0 } }, { headers: { date: new Date().toUTCString() } });
      if (!hold) return Promise.resolve(answer());
      hold = false;
      return new Promise<Response>((resolve) => { release = () => { resolve(answer()); }; });
    }) as typeof fetch;
    const db = database();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const first = await engine(db, { keyRead }).catch((error: unknown) => { vi.useRealTimers(); throw error; });
    try {
      const running = first.set.status();
      // A new route named by a value no key holds yet passes the builder and is committed; its reload waits on the key's limit.
      const rotated = "synthetic-openrouter-rotated-value-0010";
      first.write({ version: 2, routes: [first.route, { ...first.route, id: `openrouter/${rotated}`, modelId: rotated, apiKeyFile: join(first.dir, "missing_key") }] });
      hold = true;
      const pending = first.routes.reload("signal");
      await until(() => !hold, "the reload's key-limit read", 5000);
      expect((await readEntry(db, first.schema, "route", "document"))?.revision).toBe(2);
      // Meanwhile the running route's file is rotated to that value and the key ceiling's timer installs it.
      first.rotate(rotated);
      vi.advanceTimersByTime(60_000);
      release();
      expect(await pending).toEqual({ outcome: "refused", reason: "model-route-key-shaped" });
      expect([first.set.version(), first.set.status()]).toEqual([1, running]);
      expect(first.coordinator.health().held).toEqual([{ document: "routes", revision: 2, reason: "publish-refused", stopped: false }]);
      expect((await readEntry(db, first.schema, "route", "document@good"))?.payload).toMatchObject({ revision: 1 });
      // A retry runs the reload and both its admissions again.
      expect(await first.coordinator.resolve("routes", "retry", 2, operator)).toMatchObject({ ok: false });
      expect([first.set.version(), first.set.status()]).toEqual([1, running]);
      first.set.stop();
    } finally { vi.useRealTimers(); }
    // A restart on the operator's reverted file puts the good routes back, never the held revision, and the next good
    // change replaces the stored row that held the name.
    first.write({ version: 1, routes: [first.route] });
    const second = await engine(db, { again: { schema: first.schema, dir: first.dir }, keyRead });
    expect([second.set.version(), Object.keys(second.states()), second.coordinator.health().held]).toEqual([1, [first.route.id], []]);
    expect((await readEntry(db, first.schema, "route", "document@good"))?.payload).not.toMatchObject({ revision: 2 });
    expect(await stored(db, first.schema, "synthetic-openrouter-rotated-value-0010")).toBe(false);
  });

  it("holds a SIGHUP's bad value, keeps serving the last good routes, says so on /healthz, and takes the fixed file", async () => {
    const db = database();
    const { schema, set, coordinator, routes, write, route, bad } = await engine(db);
    write(bad);
    expect(await routes.reload("signal")).toEqual({ outcome: "refused", reason: "model-route-cap-required" });
    expect(set.version()).toBe(1);
    expect(coordinator.current(ROUTES_DOCUMENT)).toEqual({ version: 1, routes: [route] });
    expect(coordinator.health().held).toEqual([{ document: "routes", revision: 2, reason: "publish-refused", stopped: false }]);
    expect((await readEntry(db, schema, "route", "document@good"))?.payload).toMatchObject({ revision: 1 });
    expect(withAdminHealth({ status: 200, body: { status: "ok" } }, coordinator.health())).toEqual({ status: 200, body: { status: "degraded", admin: { held: [{ document: "routes", reason: "publish-refused" }] } } });
    // The same bad file again changes nothing; the operator's fixed file supersedes the hold.
    expect(await routes.reload("signal")).toEqual({ outcome: "refused", reason: "admin-change-held" });
    write({ version: 3, routes: [{ ...route, dailyCallCap: 50 }] });
    expect(await routes.reload("signal")).toMatchObject({ outcome: "applied", version: 3 });
    expect([set.version(), coordinator.health().held]).toEqual([3, []]);
  });

  it("puts the good routes back for real when a reload throws after the new routes went live", async () => {
    const db = database();
    const { set, coordinator, routes, write, route, faults } = await engine(db);
    write({ version: 2, routes: [{ ...route, dailyCallCap: 500 }] });
    faults.apply = 1;
    expect(await routes.reload("signal")).toEqual({ outcome: "refused", reason: "unavailable" });
    // The raise was published to the route set before its agents' apply threw; the good version 1 runs again.
    expect(set.version()).toBe(1);
    expect(coordinator.health().held).toEqual([{ document: "routes", revision: 2, reason: "publish-threw", stopped: false }]);
    expect(await coordinator.resolve("routes", "keep-good", 2, { class: 1, by: { kind: "operator-token", id: "root" }, surface: "cli" })).toMatchObject({ ok: true, applied: true });
    expect([set.version(), coordinator.health().held]).toEqual([1, []]);
  });

  it("keeps a route the operator disabled off after its apply fails and the engine restarts, never falling back to the wider routes", async () => {
    const db = database();
    const first = await engine(db, { second: true });
    // A version-bumped disable is a narrowing; its agents' apply throws after the route set went live.
    first.write({ version: 2, routes: [first.route, { ...first.other, enabled: false }] });
    first.faults.apply = 1;
    await first.routes.reload("signal");
    expect(first.states()[first.other.id]).toBe("unavailable:model-route-unavailable");
    expect(first.coordinator.health().held).toEqual([{ document: "routes", revision: 2, reason: "publish-threw", stopped: true }]);
    first.set.stop();
    const second = await engine(db, { again: { schema: first.schema, dir: first.dir } });
    expect(second.states()[first.other.id]).toBe("unavailable:model-route-unavailable");
    expect(second.coordinator.health().held).toEqual([]);
    expect((await readEntry(db, first.schema, "route", "document@good"))?.payload).toMatchObject({ revision: 2 });
    expect(await readEntry(db, first.schema, "route", "document@held")).toBeUndefined();
  });

  it("keeps the disable half of a file edit that also adds a route when its publish fails, and holds the rest", async () => {
    const db = database();
    const { set, coordinator, routes, write, route, other, added, faults, states } = await engine(db, { second: true });
    // One edit disables a route and adds another; its agents' apply throws after the route set went live.
    write({ version: 2, routes: [route, { ...other, enabled: false }, added] });
    faults.apply = 1;
    expect(await routes.reload("signal")).toEqual({ outcome: "refused", reason: "unavailable" });
    expect(states()[other.id]).toBe("unavailable:model-route-unavailable");
    expect(Object.hasOwn(states(), added.id)).toBe(false);
    expect(coordinator.current(ROUTES_DOCUMENT)).toEqual({ version: 2, routes: [route, { ...other, enabled: false }] });
    expect([set.version(), coordinator.health().held]).toEqual([2, [{ document: "routes", revision: 2, reason: "publish-threw", stopped: false }]]);
  });

  it("clears a hold through POST /state/resolve for the operator, from exactly the held revision", async () => {
    const db = database();
    const { schema, set, store, coordinator, routes, write, bad } = await engine(db);
    write(bad);
    await routes.reload("request");
    const root = randomBytes(32).toString("base64url");
    const tokens = tokenCache(store, db);
    await tokens.refresh();
    const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(root), tokens, store, db, log: () => undefined, coordinator: () => coordinator });
    const listener = await listenAdmin(app, { host: "127.0.0.1", port: 0 }, () => undefined);
    cleanups.push(() => listener.close());
    const resolve = async (body: unknown): Promise<[number, unknown]> => {
      const response = await fetch(`http://127.0.0.1:${String(listener.port)}/v1/admin/state/resolve`, { method: "POST", headers: { authorization: `Bearer ${root}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      return [response.status, await response.json()];
    };
    expect(await resolve({ document: "routes", action: "keep-good", heldRevision: 1 })).toEqual([409, { error: "revision-conflict", revision: 2 }]);
    const [status, receipt] = await resolve({ document: "routes", action: "keep-good", heldRevision: 2 });
    expect([status, receipt]).toEqual([200, { ok: true, applied: true, auditId: expect.any(String) as string, revision: 3 }]);
    expect([coordinator.health().held, set.version()]).toEqual([[], 1]);
    expect(await readEntry(db, schema, "route", "document")).toMatchObject({ revision: 3, payload: { version: 1 } });
    // Cleared where a restart reads it too, not only in this process.
    expect(await readEntry(db, schema, "route", "document@held")).toBeUndefined();
    expect(await resolve({ document: "routes", action: "keep-good", heldRevision: 3 })).toEqual([409, { error: "not-held" }]);
  });
});
