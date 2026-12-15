import { chmodSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, modelConfig } from "../config.ts";
import { routerModel, watchRouteStatus } from "../consumers/model.ts";
import type { SpendBook } from "./accounting.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { usageReport, usageStatus, type UsageSettings } from "../usage.ts";
import { hostHealth } from "./host.ts";
import { keyCeiling, openRouterKeyRead } from "./key-ceiling.ts";
import { parseRegistry } from "./model.ts";
import { pageReport, reportPoster, type Seen } from "./page-report.ts";
import type { SeatReportContractVersion } from "./page-report-contract.ts";
import type { Presence } from "./presence.ts";
import { probeBackoffMs, routeHealth, routeKeyFile, routeKeyRefresh, routeStatus, type RouteStatus } from "./route-health.ts";
import { routeGatedSpend, routeProbe, setupModelRoute } from "./routes.ts";

// The model route's key health (R2): a 401 from a model call makes the route unavailable at once, a 403 only when the
// unpaid probe agrees, a 402 or 429 never; new turns then hear the agent is unavailable; the probe runs on a backoff
// and a 200 brings the route back, spending no model call; a rotated key file is read before the next probe; /healthz
// shows the route. Every request goes to a fake transport and every key is synthetic.

const dir = mkdtempSync(join(tmpdir(), "route-health-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const keyPath = join(dir, "groq_api_key");
writeFileSync(keyPath, "synthetic-groq-route-value-0001", { mode: 0o600 });
const config = loadConfig({
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
  AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-120b", AGENT_CORE_MODEL_API_KEY_FILE: keyPath, AGENT_CORE_MODEL_DATA_POLICY: "provider-attested",
  AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100",
});
const route = modelConfig(config);

/** A route health whose probe answers each scripted status in turn, with its log lines and change count. */
function tracked(answers: number[]) {
  const logs: Record<string, unknown>[] = [];
  let probes = 0;
  let changes = 0;
  const health = routeHealth({
    routeId: route.id, provider: "groq", log: (line) => { logs.push(line); }, changed: () => { changes += 1; },
    probe: () => { probes += 1; return Promise.resolve(answers.shift() ?? 500); },
  });
  return { health, logs, probes: () => probes, changes: () => changes };
}

describe("a model route's key health", () => {
  it("sends a Groq model call to Groq's fixed address with the route's key alone, and hears its 401", async () => {
    const seen: { url: string; authorization: string | null; referer: string | null; body: string }[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: input instanceof Request ? input.url : String(input), authorization: headers.get("authorization"), referer: headers.get("http-referer"), body: typeof init?.body === "string" ? init.body : "" });
      return Promise.resolve(Response.json({ error: { message: "synthetic", type: "invalid_request_error" } }, { status: 401 }));
    });
    const statuses: number[] = [];
    const unwatch = watchRouteStatus(route.credential!, (status) => { statuses.push(status); });
    const model = routerModel(route) as unknown as { doGenerate(options: unknown): Promise<unknown> };
    await expect(model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "synthetic" }] }] })).rejects.toThrow();
    unwatch();
    expect(statuses).toEqual([401]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url.startsWith("https://api.groq.com/openai/v1/")).toBe(true);
    expect(seen[0]?.authorization).toBe("Bearer synthetic-groq-route-value-0001");
    expect(seen[0]?.referer).toBeNull();
    expect(seen[0]?.body).not.toContain("data_collection");
  });

  it("goes unavailable at once on a 401, ignores 402 and 429, refuses new turns, and comes back on the probe's 200 after its backoff", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const t = tracked([500, 200]);
    t.health.observe(402);
    t.health.observe(429);
    expect(t.health.available()).toBe(true);
    t.health.observe(401);
    expect(t.health.status()).toEqual({ routeId: "groq/openai/gpt-oss-120b", provider: "groq", state: "unavailable", reason: "route-auth-failed" });
    expect(t.logs).toEqual([{ event: "token-agent-model-route-unavailable", routeId: "groq/openai/gpt-oss-120b", provider: "groq", reason: "route-auth-failed", statusClass: "status-401" }]);
    const book: SpendBook = { reserve: () => Promise.resolve({ release: () => Promise.resolve(), keep: () => Promise.resolve() }), charge: () => Promise.resolve() };
    expect(await routeGatedSpend(book, t.health).reserve("alpha-agent", undefined, 1)).toBe("spend-unavailable");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(t.probes()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.probes()).toBe(1);
    expect(t.health.available()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.probes()).toBe(2);
    expect(t.health.available()).toBe(true);
    expect(t.logs[1]).toEqual({ event: "token-agent-model-route-recovered", routeId: "groq/openai/gpt-oss-120b", provider: "groq", reason: "probe-ok", downSeconds: 90 });
    expect(t.changes()).toBe(2);
    expect(typeof await routeGatedSpend(book, t.health).reserve("alpha-agent", undefined, 1)).toBe("object");
    t.health.stop();
  });

  it("marks a 403 only when the unpaid probe also refuses the key, and a reload probes at once", async () => {
    const t = tracked([200, 403, 200]);
    t.health.observe(403);
    await vi.waitFor(() => { expect(t.probes()).toBe(1); });
    // Let the refused 403's probe settle before the next one.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(t.health.available()).toBe(true);
    t.health.observe(403);
    await vi.waitFor(() => { expect(t.health.available()).toBe(false); });
    expect(t.logs[0]).toMatchObject({ event: "token-agent-model-route-unavailable", statusClass: "status-403" });
    t.health.poke();
    await vi.waitFor(() => { expect(t.health.available()).toBe(true); });
    expect(t.logs[1]).toMatchObject({ event: "token-agent-model-route-recovered", reason: "reload" });
    t.health.stop();
  });

  it("reads a rotated key file before the next probe, and probes Groq's models list with no model call", async () => {
    const seen: { url: string; method: string; authorization: string | null }[] = [];
    const transport = ((input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: input instanceof Request ? input.url : input.toString(), method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("authorization") });
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch;
    const credential = config.model.credential;
    const stamp = config.model.keyFile;
    if (credential === undefined || stamp === undefined) throw new Error("no key file read");
    const file = routeKeyFile(route.id, keyPath, credential, stamp);
    const probe = routeProbe(config.model, route, {}, transport);
    await probe?.();
    file.refresh();
    await probe?.();
    unlinkSync(keyPath);
    writeFileSync(keyPath, "synthetic-groq-route-value-0002", { mode: 0o600 });
    file.refresh();
    await probe?.();
    file.release();
    expect(seen).toEqual([
      { url: "https://api.groq.com/openai/v1/models", method: "GET", authorization: "Bearer synthetic-groq-route-value-0001" },
      { url: "https://api.groq.com/openai/v1/models", method: "GET", authorization: "Bearer synthetic-groq-route-value-0001" },
      { url: "https://api.groq.com/openai/v1/models", method: "GET", authorization: "Bearer synthetic-groq-route-value-0002" },
    ]);
  });

  it("shows each route on /healthz: 200 while one is available, 503 with ok false when every route is unavailable", () => {
    const presences = new Map([["alpha-agent", { state: { listening: true, tokenState: "present" }, current: () => ({ userId: "bot-alpha-1" }) } as unknown as Presence]]);
    const roles = { health: () => ({ roleSource: "relay" as const }) };
    const up: RouteStatus = { routeId: "groq/openai/gpt-oss-120b", provider: "groq", state: "available" };
    const down: RouteStatus = { routeId: "openai/fixture-model", provider: "openai", state: "unavailable", reason: "route-auth-failed" };
    expect(hostHealth(presences, roles, [up, down], () => undefined, undefined, false)).toMatchObject({ status: 200, body: { ok: true, routes: [up, down] } });
    expect(hostHealth(presences, roles, [down], () => undefined, undefined, false)).toMatchObject({ status: 503, body: { ok: false, listening: true, routes: [down] } });
  });
});

describe("the probe's backoff and a 403's confirmation", () => {
  it("backs off 30, 60, 120, 240 and then every 300 seconds, each wait within 10 percent either way", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random");
    expect(probeBackoffMs).toEqual([30_000, 60_000, 120_000, 240_000, 300_000]);
    const steps = [30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000];
    // The shortest each wait can be: nine tenths of its step, and no probe a millisecond before.
    random.mockReturnValue(0);
    const shortest = tracked([]);
    shortest.health.observe(401);
    for (const [index, step] of steps.entries()) {
      await vi.advanceTimersByTimeAsync(Math.round(step * 0.9) - 1);
      expect(shortest.probes()).toBe(index);
      await vi.advanceTimersByTimeAsync(1);
      expect(shortest.probes()).toBe(index + 1);
    }
    shortest.health.stop();
    // The longest: eleven tenths of its step, and none before.
    random.mockReturnValue(0.999_999);
    const longest = tracked([]);
    longest.health.observe(401);
    for (const [index, step] of steps.entries()) {
      await vi.advanceTimersByTimeAsync(Math.round(step * 1.1) - 1_000);
      expect(longest.probes()).toBe(index);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(longest.probes()).toBe(index + 1);
    }
    longest.health.stop();
  });

  it("confirms a 403 with a probe sent through the wrapped fetch: the probe runs outside the model call's send", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      seen.push(url);
      return Promise.resolve(url.endsWith("/models") ? new Response("{}", { status: 401 }) : Response.json({ error: { message: "synthetic", type: "forbidden" } }, { status: 403 }));
    });
    const health = routeHealth({
      routeId: route.id, provider: "groq", log: () => undefined, changed: () => undefined,
      // The global fetch at the time of the probe: the model consumer's own wrapper once a model call has installed it.
      probe: () => routeProbe(config.model, route, {}, (input, init) => globalThis.fetch(input, init))?.() ?? Promise.resolve(0),
    });
    const unwatch = watchRouteStatus(route.credential!, (status) => { health.observe(status); });
    const model = routerModel(route) as unknown as { doGenerate(options: unknown): Promise<unknown> };
    await expect(model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "synthetic" }] }] })).rejects.toThrow();
    await vi.waitFor(() => { expect(health.available()).toBe(false); });
    unwatch();
    health.stop();
    expect(seen.filter((url) => url === "https://api.groq.com/openai/v1/models")).toHaveLength(1);
  });
});

describe("a route's key kept current without a model call", () => {
  const routerKey = { refused: "synthetic-router-refused-0001", accepted: "synthetic-router-accepted-0002" };
  /** OpenRouter's GET /api/v1/key: a daily limit within the ceiling for the accepted key, 401 for any other; every other address 500. */
  function openRouter() {
    const sent: { url: string; authorization: string | null }[] = [];
    const transport = ((input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      const authorization = new Headers(init?.headers).get("authorization");
      sent.push({ url, authorization });
      if (url !== "https://openrouter.ai/api/v1/key") return Promise.resolve(new Response(null, { status: 500 }));
      return Promise.resolve(authorization === `Bearer ${routerKey.accepted}` ? Response.json({ data: { limit: 1, limit_reset: "daily", limit_remaining: 1, usage: 0 } }) : new Response("{}", { status: 401 }));
    }) as typeof fetch;
    return { sent, transport };
  }

  for (const via of ["poll", "reload"] as const) {
    it(`resumes a paused OpenRouter key on its ${via} once its file holds a good key, with no model call and no restart`, async () => {
      const path = join(mkdtempSync(join(dir, `router-${via}-`)), "openrouter_api_key");
      writeFileSync(path, routerKey.refused, { mode: 0o600 });
      const router = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_MODEL_PROVIDER: "openrouter", AGENT_CORE_MODEL: "openai/gpt-6-luna", AGENT_CORE_MODEL_API_KEY_FILE: path });
      const routerRoute = modelConfig(router);
      const { credential, keyFile: stamp } = router.model;
      if (credential === undefined || stamp === undefined) throw new Error("no key file read");
      const { sent, transport } = openRouter();
      let changes = 0;
      const file = routeKeyFile(routerRoute.id, path, credential, stamp);
      const key = keyCeiling({ hostCeilingNano: 5_000_000_000n, read: openRouterKeyRead(routerRoute, transport), log: () => undefined, changed: () => { changes += 1; } });
      const probe = routeProbe(router.model, routerRoute, {}, transport);
      if (probe === undefined) throw new Error("no probe");
      const health = routeHealth({ routeId: routerRoute.id, provider: "openrouter", probe, refreshKey: file.refresh, log: () => undefined, changed: () => undefined });
      const refresh = routeKeyRefresh({ keyFile: file, health, key });
      const state = () => routeStatus(routerRoute.id, "openrouter", health, key);
      try {
        await key.refresh();
        expect(state()).toEqual({ routeId: routerRoute.id, provider: "openrouter", state: "unavailable", reason: "model-route-unavailable" });
        // Replaced as a tool does, written beside it and renamed over it, but readable by others: the reader refuses
        // it and the refused key stays in use.
        writeFileSync(`${path}.next`, routerKey.accepted, { mode: 0o644 });
        chmodSync(`${path}.next`, 0o644);
        renameSync(`${path}.next`, path);
        await refresh[via]();
        expect(state().state).toBe("unavailable");
        chmodSync(path, 0o600);
        await refresh[via]();
        expect(state()).toEqual({ routeId: routerRoute.id, provider: "openrouter", state: "available" });
        expect(changes).toBe(1);
        // Only OpenRouter's key read went out: no model call.
        expect(sent).toEqual([
          { url: "https://openrouter.ai/api/v1/key", authorization: `Bearer ${routerKey.refused}` },
          { url: "https://openrouter.ai/api/v1/key", authorization: `Bearer ${routerKey.refused}` },
          { url: "https://openrouter.ai/api/v1/key", authorization: `Bearer ${routerKey.accepted}` },
        ]);
      } finally { health.stop(); file.release(); }
    });
  }
});

describe("what the Agents page hears while the route is down", () => {
  const raw = {
    agent: { agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
    tokenFile: "/run/secrets/alpha",
  };
  const bindings = parseRegistry({ agents: [raw] });
  const entry = bindings.agents[0];
  if (entry === undefined) throw new Error("no entry");
  const seen = new Map<string, Seen>([["alpha", { kind: "live", entry, version: 1 }]]);
  const snapshot = { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }] };

  /** The reports the host posts at each version, as the page receives them: the catalogue's routes, the seat, and the route's Engine Setup cap. */
  function page(status: () => RouteStatus) {
    const posted: { catalogue: { modelRoutes: string[] }; seats: { availability: string; reason: string }[]; setup?: { modelRoutes?: { capLabel?: string }[] } }[] = [];
    const options = {
      bindings, engineId: "engine-1", workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token" as const, modelRoutes: [route.id],
      modelRouteStatus: () => [status()],
      modelRouteSetup: () => { const row = setupModelRoute(config.model, route.id, false, undefined, status()); return row === undefined ? [] : [row]; },
    };
    const client = {
      postReport: (report: unknown) => { posted.push(report as (typeof posted)[number]); return Promise.resolve({ headHints: [] }); },
      postConnectorDefinitionsChunk: () => Promise.reject(new Error("no connectors here")),
    };
    const post = reportPoster(options, client, () => undefined, () => false);
    return async (contract: SeatReportContractVersion) => {
      await post(seen, snapshot, contract);
      const report = posted.at(-1);
      return { routes: report?.catalogue.modelRoutes, seat: [report?.seats[0]?.availability, report?.seats[0]?.reason], cap: report?.setup?.modelRoutes?.[0]?.capLabel };
    };
  }

  it("takes a route whose key is refused out of the catalogue and leaves no seat ready, at every version, until it recovers", async () => {
    const t = tracked([200]);
    const view = page(() => routeStatus(route.id, "groq", t.health, undefined));
    const ready = { routes: [route.id], seat: ["available", "ready"] };
    expect(await view("1.5.0")).toEqual({ ...ready, cap: "100 calls/day" });
    expect(await view("1.3.0")).toEqual({ ...ready, cap: undefined });
    t.health.observe(401);
    const down = { routes: [], seat: ["unavailable", "route-auth-failed"] };
    expect(await view("1.5.0")).toEqual({ ...down, cap: "unavailable" });
    expect(await view("1.4.0")).toEqual({ ...down, cap: "unavailable" });
    expect(await view("1.3.0")).toEqual({ ...down, cap: undefined });
    expect(await view("1.2.0")).toEqual({ ...down, cap: undefined });
    t.health.poke();
    await vi.waitFor(() => { expect(t.health.available()).toBe(true); });
    expect(await view("1.5.0")).toEqual({ ...ready, cap: "100 calls/day" });
    expect(await view("1.2.0")).toEqual({ ...ready, cap: undefined });
    // Each change asked for a report at once: down, then up.
    expect(t.changes()).toBe(2);
    t.health.stop();
  });

  it("reports a paused key ceiling as model-route-unavailable on the page and /healthz", async () => {
    const key = keyCeiling({ hostCeilingNano: 5_000_000_000n, read: () => Promise.resolve({ kind: "failed", outcome: "status-401" }), log: () => undefined });
    await key.refresh();
    const status = () => routeStatus(route.id, "groq", undefined, key);
    const view = page(status);
    expect(await view("1.5.0")).toEqual({ routes: [], seat: ["unavailable", "model-route-unavailable"], cap: "unavailable" });
    expect(await view("1.3.0")).toEqual({ routes: [], seat: ["unavailable", "model-route-unavailable"], cap: undefined });
    const presences = new Map([["alpha", { state: { listening: true, tokenState: "present" }, current: () => ({ userId: "bot-alpha-1" }) } as unknown as Presence]]);
    expect(hostHealth(presences, { health: () => ({ roleSource: "relay" as const }) }, [status()], () => undefined, undefined, false)).toMatchObject({ status: 503, body: { ok: false, routes: [{ state: "unavailable", reason: "model-route-unavailable" }] } });
  });
});

describe("what the page and the usage command show for the route", () => {
  it("publishes the route's Engine Setup row under report 1.5.0, and none below 1.4.0", () => {
    const row = setupModelRoute(config.model, route.id, true, undefined, undefined);
    const options = { bindings: parseRegistry({ agents: [] }), engineId: "engine-1", workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token" as const, modelRoutes: [route.id], modelRouteSetup: () => row === undefined ? [] : [row] };
    const snapshot = { listening: false, agents: [] };
    expect(pageReport(options, new Map(), snapshot, "1.5.0").setup?.modelRoutes).toEqual([{ id: "groq/openai/gpt-oss-120b", provider: "groq", class: "unmetered", capLabel: "100 calls/day", dataPolicySummary: "The workspace operator, not Rocket.Chat or agent-core, attests that this provider account's contract and settings meet the organization's retention and training rules." }]);
    expect(pageReport(options, new Map(), snapshot, "1.5.0").contractVersion).toBe("1.5.0");
    expect(pageReport(options, new Map(), snapshot, "1.3.0")).not.toHaveProperty("setup");
  });

  it("counts an unmetered route's use as costing nothing, not as a missing price", () => {
    const settings: UsageSettings = { retentionDays: 400, warningPercent: "80", currency: "USD", prices: { "openrouter/priced-model": { input: "1", cachedInput: "0", output: "2" } } };
    const row = (model: string) => ({ model, purpose: "answer" as const, inputTokens: "1000", cachedInputTokens: "0", outputTokens: "500", calls: "2", unreportedCalls: "0" });
    const found = { daily: [{ day: "2026-12-04", ...row("openrouter/priced-model") }, { day: "2026-12-04", ...row("groq/openai/gpt-oss-120b") }], totals: [] };
    const at = new Date("2026-12-04T12:00:00Z");
    expect(usageStatus(usageReport(settings, at, found)).unpriced).toBe(true);
    const declared = usageStatus(usageReport({ ...settings, routeClasses: { "groq/openai/gpt-oss-120b": "unmetered" } }, at, found));
    expect(declared.unpriced).toBeUndefined();
    expect(declared.estimatedCost).toBe("0.002");
  });
});
