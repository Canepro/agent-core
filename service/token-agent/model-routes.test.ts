import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogueUsage, parseModelRoutes, readRouteKey } from "../model-catalogue.ts";
import { dispatches } from "../model-route.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { usageRecorder } from "../usage.ts";
import { chargingUsage, type RouteCalls, sentCost, type SpendBook } from "./accounting.ts";
import { parseRegistry } from "./model.ts";
import { KEY_FILE_CHECK_MS, modelRouteSet, routePlans } from "./model-routes.ts";
import { pageReport } from "./page-report.ts";
import { routeProbe } from "./routes.ts";

// The token host's model routes at their boundary (model-routes.ts): each route served alone by its own key file,
// health and cap, so an unreadable key, a refused key or a turned-off route stops only that route's agents and never
// sends one of them to another route (Requirement 4, R2); a rotated or restored key file installed on the key file
// check with no signal and nothing sent (P3-6); a reload applied whole or refused whole, naming only the routes it
// changed; and the Agents page shown each seat's own route. The providers are loopback stand-ins and every key, price
// and id is synthetic.

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A provider at a loopback address: the key each request carried, answering every request with `status`. */
async function provider() {
  const seen: { path: string; key: string }[] = [];
  const state = { status: 401 };
  const server: Server = createServer((request, response) => {
    seen.push({ path: request.url ?? "", key: request.headers.authorization ?? "" });
    request.resume();
    response.writeHead(state.status, { "content-type": "application/json" }).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no stand-in port");
  return { url: `http://127.0.0.1:${String(address.port)}/v1`, seen, state };
}

/** Each key in its own owner-only file, as a Kubernetes Secret or an operator lays them out. */
function keyFiles() {
  const dir = mkdtempSync(join(tmpdir(), "route-set-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, "keys"));
  const path = (name: string) => join(dir, "keys", name);
  // Written beside the file, then renamed over it: a new file, as kubelet swaps a projected Secret.
  const write = (name: string, value: string) => { writeFileSync(`${path(name)}.next`, value, { mode: 0o600 }); renameSync(`${path(name)}.next`, path(name)); };
  return { path, write };
}

function book() {
  const calls: string[] = [];
  const hold = { release: () => Promise.resolve(), keep: () => Promise.resolve() };
  const spend: SpendBook & RouteCalls = {
    reserve: (agentId, _budget, _amount, cap) => { calls.push(`reserve:${agentId}:${cap?.id ?? "none"}`); return Promise.resolve(hold); },
    charge: () => Promise.resolve(),
    reserveCall: (routeId) => { calls.push(`call:${routeId}`); return Promise.resolve({ end: () => Promise.resolve(), release: () => Promise.resolve() }); },
    reserveCalls: (rows) => { for (const one of rows) calls.push(`call:${one.row.replace(/^_route_calls:/, "")}`); return Promise.resolve({ end: () => Promise.resolve(), release: () => Promise.resolve() }); },
  };
  return { spend, calls };
}

const groqChoice = { provider: "groq", id: "openai/gpt-oss-20b" };
const localChoice = { provider: "openai", id: "local-model" };
const pricedChoice = { provider: "openai", id: "gpt-6-luna" };
const prompt = { prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "check" }] }] };

async function routes() {
  const groq = await provider();
  const local = await provider();
  const files = keyFiles();
  files.write("groq_api_key", "synthetic-groq-route-value-0001");
  files.write("local_key", "synthetic-local-route-value-0001");
  const document = (version: number, extra: Record<string, unknown>[] = [], local1: Record<string, unknown> = {}) => parseModelRoutes({ version, routes: [
    { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", url: groq.url, apiKeyFile: files.path("groq_api_key"), class: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } },
    { id: "openai/local-model", provider: "openai", modelId: "local-model", url: local.url, apiKeyFile: files.path("local_key"), class: "local", dataPolicy: { class: "operator-local" }, ...local1 },
    // Its key file is not there yet: the route starts unavailable and the others serve.
    { id: "openai/gpt-6-luna", provider: "openai", modelId: "gpt-6-luna", apiKeyFile: files.path("openai_api_key"), class: "priced", prices: { input: "1", cachedInput: "0.5", output: "2" }, dataPolicy: { class: "provider-attested" } },
    ...extra,
  ] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
  const catalogue = document(1);
  const logs: Record<string, unknown>[] = [];
  const changes: string[][] = [];
  const spending = book();
  const set = modelRouteSet({ hostCredentials: [],
    team: "token-test", usage: { prices: {}, warningPercent: "80", retentionDays: 400 }, catalogue,
    keys: new Map(catalogue.routes.flatMap((route) => route.keyFile === undefined ? [] : [[route.id, readRouteKey(route.keyFile)]])),
    hostBudget: 2_000_000_000, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch, book: () => spending.spend,
    log: (line) => { logs.push(line); }, changed: (affected) => { changes.push([...affected].sort()); },
  });
  cleanups.push(() => { set.stop(); });
  const recorder = usageRecorder({ write: () => Promise.resolve(), sweep: () => Promise.resolve(0) }, () => undefined);
  const send = (choice: typeof groqChoice) => (set.modelParts(recorder, choice).model as unknown as { doGenerate(options: typeof prompt): Promise<unknown> }).doGenerate(prompt).catch(() => undefined);
  return { set, groq, local, files, document, logs, changes, spending, send };
}

const settle = () => new Promise((resolve) => { setImmediate(resolve); });

describe("the token host's model routes", () => {
  it("serves each route alone: an unreadable key or a refused key stops only its own route, with no call sent elsewhere", async () => {
    const r = await routes();
    await r.set.start();
    expect(r.set.status()).toEqual([
      { routeId: "groq/openai/gpt-oss-20b", provider: "groq", state: "available" },
      { routeId: "openai/local-model", provider: "openai", state: "available" },
      { routeId: "openai/gpt-6-luna", provider: "openai", state: "unavailable", reason: "route-key-unreadable" },
    ]);
    // An agent names its route; one naming none, or an unkeyed one, is refused rather than moved to another route.
    expect([r.set.refusal(groqChoice), r.set.refusal(pricedChoice), r.set.refusal(undefined), r.set.refusal({ provider: "openai", id: "another-model" })]).toEqual([undefined, "model-route-key-unavailable", "model-route-unavailable", "model-route-unavailable"]);
    expect(await r.set.spend.reserve("gamma-agent", undefined, 1, r.set.capOf(pricedChoice))).toBe("spend-unavailable");
    // The Groq route's call takes its own call under the day call cap, carries only its own key, and its 401 makes
    // only that route unavailable (R2); the local route never hears of it.
    await r.send(groqChoice);
    expect(r.spending.calls).toEqual(["call:groq/openai/gpt-oss-20b"]);
    expect(r.groq.seen).toEqual([{ path: "/v1/chat/completions", key: "Bearer synthetic-groq-route-value-0001" }]);
    expect(r.local.seen).toEqual([]);
    expect(r.set.status().map((route) => [route.routeId, route.state, route.reason])).toEqual([
      ["groq/openai/gpt-oss-20b", "unavailable", "route-auth-failed"],
      ["openai/local-model", "available", undefined],
      ["openai/gpt-6-luna", "unavailable", "route-key-unreadable"],
    ]);
    expect(await r.set.spend.reserve("alpha-agent", undefined, 1, r.set.capOf(groqChoice))).toBe("spend-unavailable");
    expect(typeof await r.set.spend.reserve("beta-agent", undefined, 1, r.set.capOf(localChoice))).toBe("object");
    expect(r.logs.filter((line) => line["event"] === "token-agent-model-route-unavailable")).toEqual([
      { event: "token-agent-model-route-unavailable", routeId: "groq/openai/gpt-oss-20b", provider: "groq", reason: "route-auth-failed", statusClass: "status-401" },
    ]);
  });

  it("installs a rotated key and brings back an unreadable one on the key file check, with no signal and nothing sent (P3-6)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const r = await routes();
    await r.set.start();
    r.groq.state.status = 200;
    await r.send(groqChoice);
    // ExternalSecret refreshes the projected file with no reload signal: the next check installs the new key.
    r.files.write("groq_api_key", "synthetic-groq-route-value-0002");
    r.files.write("openai_api_key", "synthetic-openai-route-value-0001");
    vi.advanceTimersByTime(KEY_FILE_CHECK_MS);
    await settle();
    // The check reads files only: neither stand-in heard anything from it.
    expect(r.groq.seen).toHaveLength(1);
    await r.send(groqChoice);
    expect(r.groq.seen.map((one) => one.key)).toEqual(["Bearer synthetic-groq-route-value-0001", "Bearer synthetic-groq-route-value-0002"]);
    expect(r.set.status().find((route) => route.routeId === "openai/gpt-6-luna")).toEqual({ routeId: "openai/gpt-6-luna", provider: "openai", state: "available" });
    expect(r.set.refusal(pricedChoice)).toBeUndefined();
    // Only the revived route's agents are started; the rotation changes no agent.
    expect(r.changes).toEqual([["openai/gpt-6-luna"]]);
    expect(r.logs.filter((line) => line["event"] === "token-agent-model-route-recovered")).toEqual([expect.objectContaining({ routeId: "openai/gpt-6-luna", reason: "key-file" })]);
  });

  it("applies a routes reload whole or refuses it whole, and names only the routes it changed", async () => {
    const r = await routes();
    await r.set.start();
    // The same document again changes nothing; a lower version is refused and leaves every route as it was.
    expect(await r.set.reload(r.document(1))).toEqual({ outcome: "applied", version: 1, affected: new Set() });
    expect(await r.set.reload(r.document(2))).toEqual({ outcome: "applied", version: 2, affected: new Set() });
    const before = r.set.status();
    expect(await r.set.reload(r.document(1, [], { enabled: false }))).toEqual({ outcome: "refused", reason: "version-regressed" });
    expect(r.set.status()).toEqual(before);
    // The local route turned off and a new route added: only those two change, and the Groq route is kept as it is.
    const added = { id: "groq/llama-synthetic", provider: "groq", modelId: "llama-synthetic", apiKeyFile: r.files.path("groq_api_key"), class: "unmetered", dailyCallCap: 10, dataPolicy: { class: "provider-attested" } };
    expect(await r.set.reload(r.document(3, [added], { enabled: false }))).toEqual({ outcome: "applied", version: 3, affected: new Set(["openai/local-model", "groq/llama-synthetic"]) });
    expect(r.set.refusal(localChoice)).toBe("model-route-unavailable");
    expect(r.set.status().map((route) => [route.routeId, route.state, route.reason])).toEqual([
      ["groq/openai/gpt-oss-20b", "available", undefined],
      ["openai/local-model", "unavailable", "model-route-unavailable"],
      ["openai/gpt-6-luna", "unavailable", "route-key-unreadable"],
      ["groq/llama-synthetic", "available", undefined],
    ]);
    // Removed from the document: its agents are refused, never moved to another route.
    expect(await r.set.reload(r.document(4))).toEqual({ outcome: "applied", version: 4, affected: new Set(["openai/local-model", "groq/llama-synthetic"]) });
    expect(r.set.refusal({ provider: "groq", id: "llama-synthetic" })).toBe("model-route-unavailable");
  });

  it("sends and probes a native Anthropic route at Anthropic's own address with its own key, and charges the route the tokens Anthropic reports", async () => {
    const files = keyFiles();
    files.write("anthropic_api_key", "synthetic-anthropic-route-value-0001");
    // An ambient key and address the engine must never use: the route's key goes on every request, to Anthropic's address.
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-ambient-value-0001");
    cleanups.push(() => { vi.unstubAllEnvs(); });
    const seen: { url: string; key: string | null; bearer: string | null; version: string | null }[] = [];
    const events = [
      { type: "message_start", message: { id: "msg_synthetic", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "A synthetic answer." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 200 } },
      { type: "message_stop" },
    ];
    const anthropic = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      seen.push({ url: input instanceof Request ? input.url : input.toString(), key: headers.get("x-api-key"), bearer: headers.get("authorization"), version: headers.get("anthropic-version") });
      if (seen.at(-1)?.url.endsWith("/models") === true) return Promise.resolve(Response.json({ data: [] }));
      return Promise.resolve(new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }));
    };
    vi.stubGlobal("fetch", anthropic);
    cleanups.push(() => { vi.unstubAllGlobals(); });
    const catalogue = parseModelRoutes({ version: 1, routes: [
      { id: "anthropic/claude-haiku-5-5", provider: "anthropic", modelId: "claude-haiku-5-5", apiKeyFile: files.path("anthropic_api_key"), class: "priced", prices: { input: "3", cachedInput: "0.3", output: "15" }, dailyCapUsd: "5", dataPolicy: { class: "provider-attested" } },
    ] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const charged: { agentId: string; amount: number; cap: string | undefined }[] = [];
    const spend: SpendBook & RouteCalls = {
      reserve: () => Promise.resolve({ release: () => Promise.resolve(), keep: () => Promise.resolve() }),
      charge: (agentId, _at, amount, cap) => { charged.push({ agentId, amount, cap: cap?.id }); return Promise.resolve(); },
      reserveCall: () => Promise.resolve({ end: () => Promise.resolve(), release: () => Promise.resolve() }),
      reserveCalls: () => Promise.resolve({ end: () => Promise.resolve(), release: () => Promise.resolve() }),
    };
    const set = modelRouteSet({ hostCredentials: [],
      team: "token-test", usage: catalogueUsage({ prices: {}, warningPercent: "80", retentionDays: 400 }, catalogue), catalogue,
      keys: new Map(catalogue.routes.flatMap((route) => route.keyFile === undefined ? [] : [[route.id, readRouteKey(route.keyFile)]])),
      hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch: anthropic, book: () => spend,
      log: () => undefined, changed: () => undefined,
    });
    cleanups.push(() => { set.stop(); });
    await set.start();
    expect(set.status()).toEqual([{ routeId: "anthropic/claude-haiku-5-5", provider: "anthropic", state: "available" }]);
    const recorder = usageRecorder(chargingUsage({ write: () => Promise.resolve(), sweep: () => Promise.resolve(0) }, spend, "alpha-agent", (call) => sentCost(call, () => undefined) ?? -1), () => undefined);
    const model = set.modelParts(recorder, { provider: "anthropic", id: "claude-haiku-5-5" }).model as unknown as { doStream(options: typeof prompt): Promise<{ stream: ReadableStream }> };
    const reader = (await model.doStream(prompt)).stream.getReader();
    while (!(await reader.read()).done) { /* read the answer to its end, where usage arrives */ }
    await recorder.flush();
    // The route's unpaid probe, as route health runs it when a call is refused.
    const [route] = catalogue.routes;
    const key = route?.keyFile === undefined ? undefined : readRouteKey(route.keyFile);
    if (route === undefined || key === undefined || "refusal" in key) throw new Error("no route key");
    expect(await routeProbe(route.model, dispatches({ model: { ...route.model, credential: key.credential } }, "token-test").answer.route, {}, anthropic)?.()).toBe(200);
    // The model call and the probe: Anthropic's own address, its own key header, never a bearer or the ambient key.
    expect(seen).toEqual([
      { url: "https://api.anthropic.com/v1/messages", key: "synthetic-anthropic-route-value-0001", bearer: null, version: "2023-06-01" },
      { url: "https://api.anthropic.com/v1/models", key: "synthetic-anthropic-route-value-0001", bearer: null, version: "2023-06-01" },
    ]);
    // 1000 new input, 4000 read from the cache and 200 output tokens at 3, 0.3 and 15 USD per million, in nano-USD.
    expect(charged).toEqual([{ agentId: "alpha-agent", amount: 3_000_000 + 1_200_000 + 3_000_000, cap: "anthropic/claude-haiku-5-5" }]);
  });

  it("reads each OpenRouter key's own limit once, however many routes share its key file", async () => {
    const files = keyFiles();
    files.write("openrouter_api_key", "synthetic-openrouter-route-value-0001");
    files.write("second_api_key", "synthetic-openrouter-route-value-0002");
    const route = (modelId: string, key: string) => ({ id: `openrouter/${modelId}`, provider: "openrouter", modelId, apiKeyFile: files.path(key), class: "priced", prices: { input: "1", cachedInput: "0.5", output: "2" }, dailyCapUsd: "1" });
    const catalogue = parseModelRoutes({ version: 1, routes: [route("openai/gpt-6-luna", "openrouter_api_key"), route("openai/gpt-6-mini", "openrouter_api_key"), route("openai/gpt-6-nano", "second_api_key")] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    // OpenRouter's key read, answered with a daily limit under the host's day budget; nothing else is reachable.
    const reads: string[] = [];
    const keyRead = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      reads.push(`${input instanceof Request ? input.url : input.toString()} ${new Headers(init?.headers).get("authorization") ?? ""}`);
      return Promise.resolve(Response.json({ data: { limit: 1, limit_reset: "daily", limit_remaining: 1, usage: 0, usage_daily: 0 } }, { headers: { date: new Date().toUTCString() } }));
    };
    const set = modelRouteSet({ hostCredentials: [],
      team: "token-test", usage: { prices: {}, warningPercent: "80", retentionDays: 400 }, catalogue,
      keys: new Map(catalogue.routes.flatMap((one) => one.keyFile === undefined ? [] : [[one.id, readRouteKey(one.keyFile)]])),
      hostBudget: 2_000_000_000, keySeconds: 60, keyGraceSeconds: 0, env: {}, fetch: keyRead, book: () => book().spend, log: () => undefined, changed: () => undefined,
    });
    cleanups.push(() => { set.stop(); });
    await set.start();
    expect(reads.sort()).toEqual([
      "https://openrouter.ai/api/v1/key Bearer synthetic-openrouter-route-value-0001",
      "https://openrouter.ai/api/v1/key Bearer synthetic-openrouter-route-value-0002",
    ]);
    expect(set.status().map((one) => one.state)).toEqual(["available", "available", "available"]);
  });

  // Review BD-NEON-02: an explicit URL on OpenRouter's own origin was taken as another address by the key ceiling.
  it("reads the key's limit of an OpenRouter route whose URL is OpenRouter's own address, unless it opts out, and of no other address", async () => {
    const files = keyFiles();
    files.write("explicit_key", "synthetic-openrouter-route-value-0001");
    files.write("off_key", "synthetic-openrouter-route-value-0002");
    files.write("elsewhere_key", "synthetic-openrouter-route-value-0003");
    const route = (modelId: string, key: string, extra: Record<string, unknown>) => ({ id: `openrouter/${modelId}`, provider: "openrouter", modelId, apiKeyFile: files.path(key), class: "priced", prices: { input: "1", cachedInput: "0.5", output: "2" }, dailyCapUsd: "1", ...extra });
    const catalogue = parseModelRoutes({ version: 1, routes: [
      route("openai/gpt-6-luna", "explicit_key", { url: "https://openrouter.ai/api/v1" }),
      route("openai/gpt-6-mini", "off_key", { url: "https://openrouter.ai/api/v1", openRouterKeyCeiling: false }),
      route("openai/gpt-6-nano", "elsewhere_key", { url: "https://models.example.test/v1", dataPolicy: { class: "provider-attested" } }),
    ] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    expect([...routePlans(catalogue, 2_000_000_000, 60).values()].map((plan) => plan.key)).toEqual([{ kind: "poll", ceilingNano: 2_000_000_000 }, { kind: "off" }, { kind: "skip" }]);
    // Every request the set makes, as method, address and key; nothing else is reachable.
    const sent: string[] = [];
    const recorded = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      sent.push(`${init?.method ?? "GET"} ${input instanceof Request ? input.url : input.toString()} ${new Headers(init?.headers).get("authorization") ?? ""}`);
      return Promise.resolve(Response.json({ data: { limit: 1, limit_reset: "daily", limit_remaining: 1, usage: 0, usage_daily: 0 } }, { headers: { date: new Date().toUTCString() } }));
    };
    const set = modelRouteSet({ hostCredentials: [],
      team: "token-test", usage: { prices: {}, warningPercent: "80", retentionDays: 400 }, catalogue,
      keys: new Map(catalogue.routes.flatMap((one) => one.keyFile === undefined ? [] : [[one.id, readRouteKey(one.keyFile)]])),
      hostBudget: 2_000_000_000, keySeconds: 60, keyGraceSeconds: 0, env: {}, fetch: recorded, book: () => book().spend, log: () => undefined, changed: () => undefined,
    });
    cleanups.push(() => { set.stop(); });
    await set.start();
    expect(sent).toEqual(["GET https://openrouter.ai/api/v1/key Bearer synthetic-openrouter-route-value-0001"]);
    expect(set.status().map((one) => [one.routeId, one.state])).toEqual([["openrouter/openai/gpt-6-luna", "available"], ["openrouter/openai/gpt-6-mini", "available"], ["openrouter/openai/gpt-6-nano", "available"]]);
  });

  it("shows the Agents page each seat on its own route: a seat whose route is down is unavailable, the others ready", async () => {
    const r = await routes();
    await r.set.start();
    await r.send(groqChoice);
    const agent = (agentId: string, userId: string, model: typeof groqChoice) => ({
      agent: { agentId, userId, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 } },
      tokenFile: `/run/secrets/${agentId}`, profile: { model },
    });
    const bindings = parseRegistry({ agents: [agent("alpha", "bot-alpha", groqChoice), agent("beta", "bot-beta", localChoice)] });
    const seen = new Map(bindings.agents.map((entry) => [entry.agent.agentId, { kind: "live" as const, entry, version: 1 }]));
    const report = pageReport({
      bindings, engineId: "engine-1", workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token",
      modelRoutes: r.set.ids, modelRouteStatus: r.set.status, modelRouteSetup: r.set.setup, seatRoute: (entry) => r.set.routeIdOf(entry.profile?.model),
    }, seen, { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }, { agentId: "beta", listening: true, tokenState: "present" }] }, "1.5.0");
    expect(report.seats.map((seat) => [seat.seatId, seat.availability, seat.reason])).toEqual([["alpha", "unavailable", "route-auth-failed"], ["beta", "available", "ready"]]);
    expect(report.catalogue.modelRoutes).toEqual(["openai/local-model"]);
    expect(report.setup?.modelRoutes?.map((route) => [route.id, route.class, route.capLabel])).toEqual([
      ["groq/openai/gpt-oss-20b", "unmetered", "unavailable"],
      ["openai/local-model", "local", "local"],
      ["openai/gpt-6-luna", "priced", "unavailable"],
    ]);
  });

  it("omits disabled routes from routes.metrics() while keeping routes.status() unchanged, and exposes atomic OpenRouter total-key balances on keyMetrics()", async () => {
    const files = keyFiles();
    files.write("openrouter_total", "synthetic-openrouter-total-key-0001");
    files.write("openrouter_daily", "synthetic-openrouter-daily-key-0002");
    const route = (modelId: string, key: string, extra: Record<string, unknown> = {}) => ({
      id: `openrouter/${modelId}`, provider: "openrouter", modelId, apiKeyFile: files.path(key), class: "priced",
      prices: { input: "1", cachedInput: "0.5", output: "2" }, dailyCapUsd: "2", ...extra,
    });
    const catalogue = parseModelRoutes({ version: 1, routes: [
      route("openai/gpt-6-luna", "openrouter_total"),
      route("openai/gpt-6-mini", "openrouter_total"),
      route("openai/gpt-6-nano", "openrouter_daily"),
      route("openai/gpt-6-off", "openrouter_total", { enabled: false }),
      route("openai/gpt-6-missing", "missing_key_file"),
    ] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    let reads = 0;
    const keyRead = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      reads += 1;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const data = auth.includes("daily-key")
        ? { limit: 1, limit_reset: "daily", limit_remaining: 1, usage: 0 }
        : { limit: 100, limit_reset: null, limit_remaining: 25, usage: 75 };
      return Promise.resolve(Response.json({ data }));
    };
    const set = modelRouteSet({ hostCredentials: [],
      team: "token-test", usage: { prices: {}, warningPercent: "80", retentionDays: 400 }, catalogue,
      keys: new Map(catalogue.routes.flatMap((one) => one.keyFile === undefined ? [] : [[one.id, readRouteKey(one.keyFile)]])),
      hostBudget: 2_000_000_000, keySeconds: 60, keyGraceSeconds: 0, env: {}, fetch: keyRead, book: () => book().spend, log: () => undefined, changed: () => undefined,
    });
    cleanups.push(() => { set.stop(); });
    await set.start();
    // status() keeps the intentionally disabled route for /healthz and page-report; metrics() omits it.
    expect(set.status().map((one) => [one.routeId, one.state, one.reason])).toEqual([
      ["openrouter/openai/gpt-6-luna", "available", undefined],
      ["openrouter/openai/gpt-6-mini", "available", undefined],
      ["openrouter/openai/gpt-6-nano", "available", undefined],
      ["openrouter/openai/gpt-6-off", "unavailable", "model-route-unavailable"],
      ["openrouter/openai/gpt-6-missing", "unavailable", "route-key-unreadable"],
    ]);
    expect(set.metrics().map((one) => [one.routeId, one.state, one.cap?.class])).toEqual([
      ["openrouter/openai/gpt-6-luna", "available", "priced"],
      ["openrouter/openai/gpt-6-mini", "available", "priced"],
      ["openrouter/openai/gpt-6-nano", "available", "priced"],
      ["openrouter/openai/gpt-6-missing", "unavailable", "priced"],
    ]);
    const readsBefore = reads;
    // keyMetrics() reads memory only (zero extra HTTP calls), shares the atomic snapshot across both routes on the total key, and omits daily/disabled/key-unavailable routes.
    expect(set.keyMetrics()).toEqual([
      { routeId: "openrouter/openai/gpt-6-luna", provider: "openrouter", remainingNano: 25_000_000_000n, limitNano: 100_000_000_000n },
      { routeId: "openrouter/openai/gpt-6-mini", provider: "openrouter", remainingNano: 25_000_000_000n, limitNano: 100_000_000_000n },
    ]);
    expect(reads).toBe(readsBefore);
  });
});
