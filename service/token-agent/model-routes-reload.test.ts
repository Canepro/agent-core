import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { relayVerifier } from "../consumers/rocketchat-token.ts";
import { modelRoutesSource, parseModelRoutes, readRouteKey, type RouteCatalogue } from "../model-catalogue.ts";
import { seal } from "../secrets/types.ts";
import { signedHeaders } from "../signing.ts";
import { until } from "../test/until.ts";
import { usageRecorder } from "../usage.ts";
import { chargingUsage, type RouteCalls, sentCost, type SpendBook } from "./accounting.ts";
import { type HostParts, type ReloadOutcome, tokenHost } from "./host.ts";
import { registryRequest, reloadIngress, routesThenRegistry } from "./ingress.ts";
import { KEY_FILE_CHECK_MS, type ModelRouteSet, modelRouteSet, routesReloader } from "./model-routes.ts";
import { fileRegistrySource } from "./registry-source.ts";

// The token host's model routes across a reload (model-routes.ts, review B-SOL-01 to 04, 06, 09 and 11): a call already
// sent is charged on the route generation that sent it; an OpenRouter key's ceiling, with its open holds, belongs to the
// key and survives every reload of the routes that share it; a reload publishes nothing until its key reads are in, and a
// stop during them leaves the routes as they were; a stop is final; POST /reload answers a refused routes document as
// refused and leaves the running routes as they were, a failure after the routes were published as unavailable with
// the routes published, and a stop after they were published as the registry's own stopping, whichever source the
// registry comes from; and a key file whose mode alone is repaired brings its route back on the next check. The
// providers are loopback stand-ins or fake fetches, and every key, price and id is synthetic.

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function keyFiles() {
  const dir = mkdtempSync(join(tmpdir(), "route-reload-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, "keys"));
  const path = (name: string) => join(dir, "keys", name);
  const write = (name: string, value: string, mode = 0o600) => { writeFileSync(`${path(name)}.next`, value, { mode }); chmodSync(`${path(name)}.next`, mode); renameSync(`${path(name)}.next`, path(name)); };
  return { dir, path, write };
}

/** The day spend's rows as a list: each hold (by its cap's class), its settlement, each charge and each call taken. */
function ledger() {
  const events: string[] = [];
  const charges: { agentId: string; amount: number; cap: string | undefined }[] = [];
  const spend: SpendBook & RouteCalls = {
    reserve: (_agentId, _budget, _amount, cap) => {
      events.push(`reserve:${cap?.class ?? "none"}`);
      return Promise.resolve({ release: () => { events.push("release"); return Promise.resolve(); }, keep: () => { events.push("keep"); return Promise.resolve(); } });
    },
    charge: (agentId, _at, amount, cap) => { charges.push({ agentId, amount, cap: cap?.class }); return Promise.resolve(); },
    reserveCall: (routeId) => { events.push(`call:${routeId}`); return Promise.resolve({ end: () => Promise.resolve(), release: () => Promise.resolve() }); },
    reserveCalls: (rows) => { for (const one of rows) events.push(`call:${one.row.replace(/^_route_calls:/, "")}`); return Promise.resolve({ end: () => Promise.resolve(), release: () => Promise.resolve() }); },
  };
  return { spend, events, charges };
}

const usage = { prices: {}, warningPercent: "80", retentionDays: 400 };
const keysOf = (catalogue: RouteCatalogue) => new Map(catalogue.routes.flatMap((route) => route.keyFile === undefined ? [] : [[route.id, readRouteKey(route.keyFile)]]));
const prices = { input: "1", cachedInput: "1", output: "1" };

describe("the token host's model routes across a reload", () => {
  it("charges a call on the route generation that sent it when a reload makes that route unmetered while the answer is on its way", async () => {
    // A provider that holds its answer until released: one million input tokens, one US dollar at the first prices.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    const server: Server = createServer((request, response) => {
      asked += 1;
      request.resume();
      // A streamed chat completion in the OpenAI-compatible shape, usage on its last chunk.
      void held.then(() => {
        const chunks = [{ delta: { role: "assistant", content: "A synthetic answer." }, finish_reason: null }, { delta: {}, finish_reason: "stop" }].map((choice) => ({
          id: "held-1", object: "chat.completion.chunk", created: 0, model: "held-model", choices: [{ index: 0, ...choice }],
          ...(choice.finish_reason === null ? {} : { usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 } }),
        }));
        response.writeHead(200, { "content-type": "text/event-stream" }).end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no stand-in port");
    const files = keyFiles();
    files.write("model_key", "synthetic-held-route-value-0001");
    const priced = { id: "openai/held-model", provider: "openai", modelId: "held-model", url: `http://127.0.0.1:${String(address.port)}/v1`, apiKeyFile: files.path("model_key"), class: "priced", prices, dailyCapUsd: "5", dataPolicy: { class: "provider-attested" } };
    const free = { id: priced.id, provider: priced.provider, modelId: priced.modelId, url: priced.url, apiKeyFile: priced.apiKeyFile, dataPolicy: priced.dataPolicy };
    const document = (version: number, route: Record<string, unknown>) => parseModelRoutes({ version, routes: [route] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const rows = ledger();
    const catalogue = document(1, priced);
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch, book: () => rows.spend, log: () => undefined, changed: () => undefined });
    cleanups.push(() => { set.stop(); });
    await set.start();
    const choice = { provider: "openai", id: "held-model" };
    // The turn's hold, then its model call, as the host takes them (host.ts): charged through chargingUsage.
    const hold = await set.spend.reserve("alpha-agent", undefined, 2_000_000_000, set.capOf(choice));
    const recorder = usageRecorder(chargingUsage({ write: () => Promise.resolve(), sweep: () => Promise.resolve(0) }, set.spend, "alpha-agent", (call) => sentCost(call, (one) => set.cost(one)) ?? 0, (call) => set.capOfModel(call.model)), () => undefined);
    const model = set.modelParts(recorder, choice).model as unknown as { doStream(options: unknown): Promise<{ stream: ReadableStream }> };
    const answering = (async () => {
      const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "check" }] }] });
      const reader = stream.getReader();
      for (;;) if ((await reader.read()).done) return;
    })();
    await until(() => asked === 1);
    expect(await set.reload(document(2, { ...free, class: "unmetered", dailyCallCap: 10 }))).toEqual({ outcome: "applied", version: 2, affected: new Set(["openai/held-model"]) });
    release();
    await answering;
    await recorder.flush();
    if (typeof hold === "object") await hold.release();
    // The call went out priced, so it is charged priced, on the priced cap; the hold settles as it was taken.
    expect(rows.charges).toEqual([{ agentId: "alpha-agent", amount: 1_000_000_000, cap: "priced" }]);
    expect(rows.events).toEqual(["reserve:priced", "release"]);
    // A call sent now is the new generation's: it costs nothing in dollars.
    expect(set.cost({ model: "openai/held-model", purpose: "answer", inputTokens: 1_000_000 })).toBe(0);
  });

  it("keeps an OpenRouter key's ceiling and its open hold across a timeout-only reload, a new route on the key and a reorder", async () => {
    const files = keyFiles();
    files.write("openrouter_key", "synthetic-openrouter-shared-value-0001");
    const route = (modelId: string, extra: Record<string, unknown> = {}) => ({ id: `openrouter/${modelId}`, provider: "openrouter", modelId, apiKeyFile: files.path("openrouter_key"), class: "priced", prices, dailyCapUsd: "5", ...extra });
    // A total-limit key with one US dollar left: its room is all a hold may take, whichever route takes it.
    let reads = 0;
    const keyRead = (): Promise<Response> => { reads += 1; return Promise.resolve(Response.json({ data: { limit: 10, limit_reset: null, limit_remaining: 1, usage: 9, usage_daily: 0 } }, { headers: { date: new Date().toUTCString() } })); };
    const document = (version: number, routes: Record<string, unknown>[]) => parseModelRoutes({ version, routes }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const a = route("openai/gpt-6-luna");
    const b = route("openai/gpt-6-mini");
    const c = route("openai/gpt-6-nano");
    const catalogue = document(1, [a, b]);
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: 60, keyGraceSeconds: 0, env: {}, fetch: keyRead, book: () => ledger().spend, log: () => undefined, changed: () => undefined });
    cleanups.push(() => { set.stop(); });
    await set.start();
    const cap = (modelId: string) => set.capOf({ provider: "openrouter", id: modelId });
    const hold = await set.spend.reserve("alpha-agent", undefined, 1_000_000_000, cap("openai/gpt-6-luna"));
    expect(typeof hold).toBe("object");
    const roomless = () => set.spend.reserve("beta-agent", undefined, 1, cap("openai/gpt-6-mini"));
    expect(await roomless()).toBeUndefined();
    // (a) Only one route's first-content time changes: the key's ceiling, and the hold on it, stay.
    expect(await set.reload(document(2, [route("openai/gpt-6-luna", { firstContentSeconds: 30 }), b]))).toMatchObject({ outcome: "applied", affected: new Set(["openrouter/openai/gpt-6-luna"]) });
    expect(await roomless()).toBeUndefined();
    // (b) A third route joins the key, which raises its day ceiling: still one ceiling, the hold still on it.
    expect(await set.reload(document(3, [route("openai/gpt-6-luna", { firstContentSeconds: 30 }), b, c]))).toMatchObject({ outcome: "applied", affected: new Set(["openrouter/openai/gpt-6-nano"]) });
    expect(await set.spend.reserve("gamma-agent", undefined, 1, cap("openai/gpt-6-nano"))).toBeUndefined();
    // (c) The same routes in another order change nothing.
    expect(await set.reload(document(4, [c, b, route("openai/gpt-6-luna", { firstContentSeconds: 30 })]))).toEqual({ outcome: "applied", version: 4, affected: new Set() });
    expect(await roomless()).toBeUndefined();
    // The hold given back, the room is the key's again.
    if (typeof hold === "object") await hold.release();
    expect(typeof await roomless()).toBe("object");
    expect(reads).toBeGreaterThan(1);
  });

  it("starts nothing once stopped: a reload waiting on a key read when the stop comes ends refused, with no timer or read after it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const files = keyFiles();
    files.write("first_key", "synthetic-openrouter-first-value-0001");
    files.write("second_key", "synthetic-openrouter-second-value-0001");
    const route = (modelId: string, key: string) => ({ id: `openrouter/${modelId}`, provider: "openrouter", modelId, apiKeyFile: files.path(key), class: "priced", prices, dailyCapUsd: "5" });
    let holding = false;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const keyRead = async (): Promise<Response> => {
      reads += 1;
      if (holding) await held;
      return Response.json({ data: { limit: 1, limit_reset: "daily", limit_remaining: 1, usage: 0, usage_daily: 0 } }, { headers: { date: new Date().toUTCString() } });
    };
    const document = (version: number, routes: Record<string, unknown>[]) => parseModelRoutes({ version, routes }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const catalogue = document(1, [route("openai/gpt-6-luna", "first_key")]);
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: 60, keyGraceSeconds: 0, env: {}, fetch: keyRead, book: () => ledger().spend, log: () => undefined, changed: () => undefined });
    cleanups.push(() => { set.stop(); });
    await set.start();
    holding = true;
    const before = reads;
    const reloading = set.reload(document(2, [route("openai/gpt-6-luna", "first_key"), route("openai/gpt-6-mini", "second_key")]));
    await until(() => reads > before);
    set.stop();
    const after = reads;
    release();
    expect(await reloading).toEqual({ outcome: "refused", reason: "stopping" });
    // Nothing of the refused reload was published: the catalogue is still version 1, with its one route.
    expect([set.version(), set.ids()]).toEqual([1, ["openrouter/openai/gpt-6-luna"]]);
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(reads).toBe(after);
    expect(vi.getTimerCount()).toBe(0);
    expect(await set.reload(document(3, [route("openai/gpt-6-luna", "first_key")]))).toEqual({ outcome: "refused", reason: "stopping" });
    // The host's reloader refuses as well, and never applies a reload to the agents once closing.
    let applied = 0;
    const reloader = routesReloader({ offline: false, routes: set, source: undefined, apply: () => { applied += 1; return Promise.resolve(); }, closing: () => true, log: () => undefined });
    expect(await reloader.reload("signal")).toEqual({ outcome: "refused", reason: "stopping" });
    expect(applied).toBe(0);
  });

  it("publishes a routes reload only once its key reads are in, and answers a stop during them as stopping with the routes as they were", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const files = keyFiles();
    files.write("first_key", "synthetic-openrouter-first-value-0002");
    files.write("second_key", "synthetic-openrouter-second-value-0002");
    const route = (modelId: string, key: string, extra: Record<string, unknown> = {}) => ({ id: `openrouter/${modelId}`, provider: "openrouter", modelId, apiKeyFile: files.path(key), class: "priced", prices, dailyCapUsd: "5", ...extra });
    // OpenRouter's key read, held while `gate` is set until the test lets it go.
    let gate: Promise<void> | undefined;
    let open = (): void => undefined;
    const holdReads = () => { gate = new Promise<void>((resolve) => { open = () => { gate = undefined; resolve(); }; }); };
    let reads = 0;
    const keyRead = async (): Promise<Response> => {
      reads += 1;
      if (gate !== undefined) await gate;
      return Response.json({ data: { limit: 1, limit_reset: "daily", limit_remaining: 1, usage: 0, usage_daily: 0 } }, { headers: { date: new Date().toUTCString() } });
    };
    const routesFile = join(files.dir, "routes.json");
    const write = (version: number, routes: Record<string, unknown>[]) => { writeFileSync(routesFile, JSON.stringify({ version, routes })); };
    write(1, [route("openai/gpt-6-luna", "first_key")]);
    const source = modelRoutesSource({ TOKEN_AGENT_MODEL_ROUTES_FILE: routesFile });
    if (source === undefined) throw new Error("no routes source");
    const catalogue = parseModelRoutes(source.read(), source.setting);
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: 60, keyGraceSeconds: 0, env: {}, fetch: keyRead, book: () => ledger().spend, log: () => undefined, changed: () => undefined });
    cleanups.push(() => { set.stop(); });
    await set.start();
    // The host's stop, as main.ts makes it: closing first, then the routes stopped, in one step.
    let closing = false;
    let registryReads = 0;
    const registry = () => { registryReads += 1; return Promise.resolve({ outcome: "applied" as const, version: 7, started: 0, stopped: 0, updated: 1 }); };
    const reloader = routesReloader({ offline: false, routes: set, source, apply: () => Promise.resolve(), closing: () => closing, log: () => undefined });
    const secret = "synthetic-synthetic-synthetic-synthetic";
    const door = reloadIngress({ verify: relayVerifier(seal(secret)), log: () => undefined, reload: () => routesThenRegistry(() => reloader.reload("request"), registry) });
    const post = async (): Promise<[number, unknown]> => {
      const body = JSON.stringify({ kind: "reload", nonce: randomUUID() });
      const response = await door(new Request("http://host.invalid/reload", { method: "POST", headers: signedHeaders(secret, body), body }));
      return [response.status, await response.json()];
    };
    const luna = { provider: "openrouter", id: "openai/gpt-6-luna" };
    const mini = { provider: "openrouter", id: "openai/gpt-6-mini" };
    const running = set.capOf(luna);
    // (a) A reload that changes luna and adds mini, its first key read held: until the reads are in, every hold, model
    // and status sees version 1 alone, and a hold under the running cap is taken as before.
    write(2, [route("openai/gpt-6-luna", "first_key", { firstContentSeconds: 30 }), route("openai/gpt-6-mini", "second_key")]);
    holdReads();
    let before = reads;
    const applying = post();
    await until(() => reads > before);
    expect([set.version(), set.ids(), set.capOf(luna) === running, set.capOf(mini), set.refusal(mini)]).toEqual([1, ["openrouter/openai/gpt-6-luna"], true, undefined, "model-route-unavailable"]);
    const hold = await set.spend.reserve("alpha-agent", undefined, 1, running);
    expect(typeof hold).toBe("object");
    if (typeof hold === "object") await hold.release();
    open();
    expect(await applying).toEqual([200, { outcome: "applied", version: 7, started: 0, stopped: 0, updated: 1, routes: { version: 2, changed: 2 } }]);
    // Published whole: both routes run, luna on a new cap, and a hold under the cap it replaced is no longer taken.
    expect([set.version(), set.ids(), set.capOf(luna) === running, set.refusal(mini)]).toEqual([2, ["openrouter/openai/gpt-6-luna", "openrouter/openai/gpt-6-mini"], false, undefined]);
    expect(await set.spend.reserve("alpha-agent", undefined, 1, running)).toBe("spend-unavailable");
    // (b) Another reload, stopped while its first key read is held: answered as stopping, nothing of it published, the
    // registry never read, and no read or timer after the stop.
    write(3, [route("openai/gpt-6-luna", "first_key", { firstContentSeconds: 30 }), route("openai/gpt-6-mini", "second_key"), route("openai/gpt-6-nano", "first_key")]);
    holdReads();
    before = reads;
    const stopping = post();
    await until(() => reads > before);
    closing = true;
    set.stop();
    const after = reads;
    open();
    expect(await stopping).toEqual([409, { outcome: "refused", scope: "routes", reason: "stopping" }]);
    expect([set.version(), set.ids(), set.stopped(), registryReads]).toEqual([2, ["openrouter/openai/gpt-6-luna", "openrouter/openai/gpt-6-mini"], true, 1]);
    await new Promise((resolve) => { setImmediate(resolve); });
    expect([reads, vi.getTimerCount()]).toEqual([after, 0]);
  });

  it("answers POST /reload with a refused routes document as refused, leaving the running routes and the registry as they were", async () => {
    const files = keyFiles();
    const groqValue = "synthetic-groq-door-value-0001";
    files.write("groq_key", groqValue);
    const routesFile = join(files.dir, "routes.json");
    const groq = { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: files.path("groq_key"), class: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } };
    const write = (text: string) => { writeFileSync(routesFile, text); };
    write(JSON.stringify({ version: 1, routes: [groq] }));
    const source = modelRoutesSource({ TOKEN_AGENT_MODEL_ROUTES_FILE: routesFile });
    if (source === undefined) throw new Error("no routes source");
    const catalogue = parseModelRoutes(source.read(), source.setting);
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch, book: () => ledger().spend, log: () => undefined, changed: () => undefined });
    cleanups.push(() => { set.stop(); });
    await set.start();
    let registryReads = 0;
    const registry = () => { registryReads += 1; return Promise.resolve({ outcome: "applied" as const, version: 7, started: 0, stopped: 0, updated: 1 }); };
    const logs: Record<string, unknown>[] = [];
    const reloader = routesReloader({ offline: false, routes: set, source, apply: () => Promise.resolve(), closing: () => false, log: (line) => { logs.push(line); } });
    const secret = "synthetic-synthetic-synthetic-synthetic";
    const door = reloadIngress({ verify: relayVerifier(seal(secret)), log: () => undefined, reload: () => routesThenRegistry(() => reloader.reload("request"), registry) });
    const post = async (): Promise<[number, unknown]> => {
      const body = JSON.stringify({ kind: "reload", nonce: randomUUID() });
      const response = await door(new Request("http://host.invalid/reload", { method: "POST", headers: signedHeaders(secret, body), body }));
      return [response.status, await response.json()];
    };
    write(JSON.stringify({ version: 2, routes: [groq] }));
    expect(await post()).toEqual([200, { outcome: "applied", version: 7, started: 0, stopped: 0, updated: 1, routes: { version: 2, changed: 0 } }]);
    const running = set.status();
    const refusals: [string, string][] = [
      ["{ not json", "invalid"],
      [JSON.stringify({ version: 1, routes: [groq] }), "version-regressed"],
      // A priced route with no day cap of its own on a host with no day budget.
      [JSON.stringify({ version: 3, routes: [groq, { id: "openai/gpt-6-luna", provider: "openai", modelId: "gpt-6-luna", apiKeyFile: files.path("groq_key"), class: "priced", prices, dataPolicy: { class: "provider-attested" } }] }), "model-route-cap-required"],
      // A route whose address is another known provider's own origin: the Groq key would go to OpenAI.
      [JSON.stringify({ version: 4, routes: [{ ...groq, url: "https://api.openai.com/v1" }] }), "model-url-provider-mismatch"],
      // A key pasted as a route's model id: the route never runs, so no line names it.
      [JSON.stringify({ version: 5, routes: [{ ...groq, id: `groq/sk-or-v1-${"0".repeat(32)}`, modelId: `sk-or-v1-${"0".repeat(32)}` }] }), "model-route-key-shaped"],
      // The route's own key, of no known shape, as its model id: refused against the key itself, before anything runs.
      [JSON.stringify({ version: 6, routes: [{ ...groq, id: `groq/${groqValue}`, modelId: groqValue }] }), "model-route-key-shaped"],
      // The running route's key in another route's model id, whose own key file is not there.
      [JSON.stringify({ version: 7, routes: [groq, { ...groq, id: `openai/${groqValue}`, provider: "openai", modelId: groqValue, apiKeyFile: files.path("missing_key") }] }), "model-route-key-shaped"],
    ];
    for (const [text, reason] of refusals) {
      write(text);
      expect(await post()).toEqual([409, { outcome: "refused", scope: "routes", reason }]);
    }
    // Nothing changed: the routes running are those of version 2, and the registry was never read for a refusal.
    expect([set.version(), set.status(), registryReads]).toEqual([2, running, 1]);
    expect(logs.map((line) => [line["outcome"], line["reason"] ?? line["version"]])).toEqual([["applied", 2], ["refused", "invalid"], ["refused", "version-regressed"], ["refused", "model-route-cap-required"], ["refused", "model-url-provider-mismatch"], ["refused", "model-route-key-shaped"], ["refused", "model-route-key-shaped"], ["refused", "model-route-key-shaped"]]);
    expect(JSON.stringify(logs)).not.toContain(groqValue);
    // A failure after the routes were published (applying them to the agents here) answers unavailable: the routes are
    // not rolled back, they run as the new document says, and the registry is not read.
    const failing = routesReloader({ offline: false, routes: set, source, apply: () => Promise.reject(new Error("synthetic apply failure")), closing: () => false, log: (line) => { logs.push(line); } });
    const broken = reloadIngress({ verify: relayVerifier(seal(secret)), log: () => undefined, reload: () => routesThenRegistry(() => failing.reload("request"), registry) });
    write(JSON.stringify({ version: 3, routes: [{ ...groq, dailyCallCap: 50 }] }));
    const body = JSON.stringify({ kind: "reload", nonce: randomUUID() });
    const response = await broken(new Request("http://host.invalid/reload", { method: "POST", headers: signedHeaders(secret, body), body }));
    expect([response.status, await response.json()]).toEqual([409, { outcome: "refused", scope: "routes", reason: "unavailable" }]);
    expect([set.version(), set.capOf({ provider: "groq", id: "openai/gpt-oss-20b" }), registryReads]).toEqual([3, { id: "groq/openai/gpt-oss-20b", class: "unmetered", dailyCallCap: 50 }, 1]);
    expect(logs.at(-1)).toEqual({ event: "token-agent-model-routes-reload", via: "request", outcome: "applied", version: 3, changed: 1 });
  });

  it("answers a stop after the routes were published as the registry's stopping, with the operator file's watch already ended", async () => {
    const files = keyFiles();
    files.write("groq_key", "synthetic-groq-stop-value-0001");
    const routesFile = join(files.dir, "routes.json");
    const groq = { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: files.path("groq_key"), class: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } };
    writeFileSync(routesFile, JSON.stringify({ version: 1, routes: [groq] }));
    const routesDocument = modelRoutesSource({ TOKEN_AGENT_MODEL_ROUTES_FILE: routesFile });
    if (routesDocument === undefined) throw new Error("no routes source");
    const catalogue = parseModelRoutes(routesDocument.read(), routesDocument.setting);
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch, book: () => ledger().spend, log: () => undefined, changed: () => undefined });
    cleanups.push(() => { set.stop(); });
    await set.start();
    // The operator's registry file, read by the real file source, and a host that runs it; no agent is built.
    const registryFile = join(files.dir, "registry.json");
    const agent = { agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } };
    writeFileSync(registryFile, JSON.stringify({ version: 4, agents: [{ agent, tokenFile: "/run/secrets/alpha" }] }));
    const source = fileRegistrySource(() => JSON.parse(readFileSync(registryFile, "utf8")) as unknown);
    const logs: Record<string, unknown>[] = [];
    const log = (line: Record<string, unknown>): void => { logs.push(line); };
    const host = tokenHost({ log } as unknown as HostParts, await source.initial(), () => { throw new Error("no token is read"); });
    const watching = new AbortController();
    const watched = source.watch((next, { via, retire, settled }) => host.reload(next, via, retire, settled), watching.signal);
    // Applying the published routes to the agents waits, as the host's rebuild of a draining agent may.
    let applying = false;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let closing = false;
    const reloader = routesReloader({ offline: false, routes: set, source: routesDocument, apply: async () => { applying = true; await held; }, closing: () => closing, log });
    const secret = "synthetic-synthetic-synthetic-synthetic";
    const door = reloadIngress({ verify: relayVerifier(seal(secret)), log, reload: () => routesThenRegistry(() => reloader.reload("request"), registryRequest({ closing: () => closing, host, source })) });
    // The routes document gains a lower call cap; the reload publishes it, then waits on the agents.
    writeFileSync(routesFile, JSON.stringify({ version: 2, routes: [{ ...groq, dailyCallCap: 50 }] }));
    const body = JSON.stringify({ kind: "reload", nonce: randomUUID() });
    const answering = door(new Request("http://host.invalid/reload", { method: "POST", headers: signedHeaders(secret, body), body }));
    await until(() => applying);
    // The host's stop, as main.ts makes it: closing first, the registry's watch ended, the routes and the host stopped.
    closing = true;
    watching.abort();
    set.stop();
    host.stop("signal");
    await watched;
    release();
    const response = await answering;
    expect([response.status, await response.json()]).toEqual([409, { outcome: "refused", version: 4, reason: "stopping" }]);
    // The routes stay published as the new document says; the refusal is logged as this request's registry reload.
    expect([set.version(), set.capOf({ provider: "groq", id: "openai/gpt-oss-20b" })]).toEqual([2, { id: "groq/openai/gpt-oss-20b", class: "unmetered", dailyCallCap: 50 }]);
    expect(logs).toEqual([
      { event: "token-agent-model-routes-reload", via: "request", outcome: "applied", version: 2, changed: 1 },
      { event: "token-agent-reload", via: "request", outcome: "refused", version: 4, reason: "stopping" },
    ]);
    // The Agents page's source is not asked either: closing, the host answers whatever a source would.
    let asked = 0;
    const page = { request: (): Promise<ReloadOutcome> => { asked += 1; return Promise.resolve({ outcome: "applied", version: 9, started: 0, stopped: 0, updated: 0 }); } };
    expect([await registryRequest({ closing: () => closing, host, source: page })(), asked]).toEqual([{ outcome: "refused", version: 4, reason: "stopping" }, 0]);
  });

  it("brings back a route whose key file had unsafe permissions on the next check after only its mode is fixed", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const files = keyFiles();
    files.write("groq_key", "synthetic-groq-mode-value-0001", 0o644);
    const catalogue = parseModelRoutes({ version: 1, routes: [{ id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: files.path("groq_key"), class: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } }] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    expect(readRouteKey(files.path("groq_key"))).toEqual({ refusal: "model-key-file-open" });
    const changes: string[][] = [];
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch, book: () => ledger().spend, log: () => undefined, changed: (affected) => { changes.push([...affected]); } });
    cleanups.push(() => { set.stop(); });
    await set.start();
    const choice = { provider: "groq", id: "openai/gpt-oss-20b" };
    vi.advanceTimersByTime(KEY_FILE_CHECK_MS);
    expect(set.refusal(choice)).toBe("model-route-key-unavailable");
    // chmod alone: the file's device, inode and modification time stay as they were.
    chmodSync(files.path("groq_key"), 0o600);
    vi.advanceTimersByTime(KEY_FILE_CHECK_MS);
    await until(() => changes.length > 0);
    expect(set.refusal(choice)).toBeUndefined();
    expect(set.status()).toEqual([{ routeId: "groq/openai/gpt-oss-20b", provider: "groq", state: "available" }]);
    expect(changes).toEqual([["groq/openai/gpt-oss-20b"]]);
  });

  it("keeps a down route down when its repaired key file holds a value a route's name holds, on a reload and on the check", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const groq = { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", class: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } };
    // The value the down route's key file will hold once repaired, of no known shape: in its own name, or another's.
    const value = "synthetic-openai-repaired-value-0005";
    for (const named of ["own", "other"] as const) {
      const files = keyFiles();
      files.write("groq_key", "synthetic-groq-ready-value-0005");
      const downModel = named === "own" ? value : "gpt-6-luna";
      const down = { ...groq, id: `openai/${downModel}`, provider: "openai", modelId: downModel, apiKeyFile: files.path("openai_key") };
      const routes = [{ ...groq, apiKeyFile: files.path("groq_key") }, down, ...named === "other" ? [{ ...groq, id: `groq/${value}`, modelId: value, apiKeyFile: files.path("groq_key") }] : []];
      const document = (version: number) => parseModelRoutes({ version, routes }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
      const catalogue = document(1);
      let calls = 0;
      const counted = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => { calls += 1; return fetch(input, init); }) as typeof fetch;
      const changes: string[][] = [];
      const logs: Record<string, unknown>[] = [];
      const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch: counted, book: () => ledger().spend, log: (line) => { logs.push(line); }, changed: (affected) => { changes.push([...affected]); } });
      cleanups.push(() => { set.stop(); });
      await set.start();
      const before = set.status();
      expect(before.find((route) => route.routeId === down.id)?.state).toBe("unavailable");
      const sent = calls;
      const logged = logs.length;
      // The file is repaired: the route's key now reads, and that value is a route's provider or model id.
      files.write("openai_key", value);
      expect(await set.reload(document(2))).toEqual({ outcome: "refused", reason: "model-route-key-shaped" });
      expect([set.version(), set.status(), calls, changes]).toEqual([1, before, sent, []]);
      // The key file check admits the read as the start would: the route stays down and nothing names it.
      vi.advanceTimersByTime(KEY_FILE_CHECK_MS);
      await new Promise((resolve) => { setImmediate(resolve); });
      expect([set.version(), set.status(), calls, changes]).toEqual([1, before, sent, []]);
      expect(JSON.stringify(logs.slice(logged))).not.toContain(value);
      // One line says why, naming the route only when its own name does not hold the key.
      const held = { event: "token-agent-model-route-unavailable", reason: "model-route-name-holds-key" };
      expect(logs.slice(logged).filter((line) => line["reason"] === held.reason)).toEqual([named === "own" ? held : { ...held, routeId: down.id, provider: "openai" }]);
      vi.advanceTimersByTime(KEY_FILE_CHECK_MS);
      expect(logs.slice(logged).filter((line) => line["reason"] === held.reason)).toHaveLength(1);
    }
  });

  it("compares a reload with the key a route sends now, after its key file was rotated, not the key it started with", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const files = keyFiles();
    files.write("groq_key", "synthetic-groq-first-value-0006");
    const groq = { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: files.path("groq_key"), class: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } };
    const catalogue = parseModelRoutes({ version: 1, routes: [groq] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch, book: () => ledger().spend, log: () => undefined, changed: () => undefined });
    cleanups.push(() => { set.stop(); });
    await set.start();
    const running = set.status();
    // The key file is rotated and the check installs the new key in place.
    const rotated = "synthetic-groq-rotated-value-0006";
    files.write("groq_key", rotated);
    vi.advanceTimersByTime(KEY_FILE_CHECK_MS);
    // A new route names the rotated key; its own key file is not there, so only the running key can match it.
    const named = { ...groq, id: `openai/${rotated}`, provider: "openai", modelId: rotated, apiKeyFile: files.path("missing_key") };
    expect(await set.reload(parseModelRoutes({ version: 2, routes: [groq, named] }, "TOKEN_AGENT_MODEL_ROUTES_FILE"))).toEqual({ outcome: "refused", reason: "model-route-key-shaped" });
    expect([set.version(), set.status()]).toEqual([1, running]);
  });

  it("refuses a reload whose new route names the key an unchanged route's file was just rotated to, before the check installs it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const files = keyFiles();
    files.write("groq_key", "synthetic-groq-before-value-0007");
    const groq = { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: files.path("groq_key"), class: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } };
    const catalogue = parseModelRoutes({ version: 1, routes: [groq] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    let calls = 0;
    const counted = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => { calls += 1; return fetch(input, init); }) as typeof fetch;
    const changes: string[][] = [];
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch: counted, book: () => ledger().spend, log: () => undefined, changed: (affected) => { changes.push([...affected]); } });
    cleanups.push(() => { set.stop(); });
    await set.start();
    const running = set.status();
    const sent = calls;
    // The file is rotated and the reload comes at once, with no key file check between them.
    const rotated = "synthetic-groq-rotated-value-0007";
    files.write("groq_key", rotated);
    const named = { ...groq, id: `openai/${rotated}`, provider: "openai", modelId: rotated, apiKeyFile: files.path("missing_key") };
    expect(await set.reload(parseModelRoutes({ version: 2, routes: [groq, named] }, "TOKEN_AGENT_MODEL_ROUTES_FILE"))).toEqual({ outcome: "refused", reason: "model-route-key-shaped" });
    expect([set.version(), set.status(), calls, changes]).toEqual([1, running, sent, []]);
  });

  it("refuses a reload at publication when the key ceiling's timer installs a rotated key while the reload reads key limits", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const files = keyFiles();
    files.write("openrouter_key", "synthetic-openrouter-before-value-0008");
    const route = { id: "openrouter/openai/gpt-6-luna", provider: "openrouter", modelId: "openai/gpt-6-luna", apiKeyFile: files.path("openrouter_key"), class: "priced", prices, dailyCapUsd: "5" };
    // OpenRouter's key read answers at once, except the one the reload makes, held until the test lets it go.
    let hold = false;
    let release = (): void => undefined;
    const keyRead = (): Promise<Response> => {
      const answer = () => Response.json({ data: { limit: 10, limit_reset: null, limit_remaining: 5, usage: 5, usage_daily: 0 } }, { headers: { date: new Date().toUTCString() } });
      if (!hold) return Promise.resolve(answer());
      hold = false;
      return new Promise((resolve) => { release = () => { resolve(answer()); }; });
    };
    const catalogue = parseModelRoutes({ version: 1, routes: [route] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage, catalogue, keys: keysOf(catalogue), hostBudget: undefined, keySeconds: 60, keyGraceSeconds: 0, env: {}, fetch: keyRead, book: () => ledger().spend, log: () => undefined, changed: () => undefined });
    cleanups.push(() => { set.stop(); });
    await set.start();
    const running = set.status();
    // The reload adds a route named by a value no key holds yet, and waits on the key's limit.
    const rotated = "synthetic-openrouter-rotated-value-0008";
    const named = { ...route, id: `openrouter/${rotated}`, modelId: rotated, apiKeyFile: files.path("missing_key") };
    hold = true;
    const pending = set.reload(parseModelRoutes({ version: 2, routes: [route, named] }, "TOKEN_AGENT_MODEL_ROUTES_FILE"));
    await until(() => !hold);
    // Meanwhile the file is rotated to that value and the ceiling's timer installs it.
    files.write("openrouter_key", rotated);
    vi.advanceTimersByTime(60_000);
    release();
    expect(await pending).toEqual({ outcome: "refused", reason: "model-route-key-shaped" });
    expect([set.version(), set.status()]).toEqual([1, running]);
  });

  it("refuses a reload above the peer route cap, and an out-of-range maxRoutes falls back to 32", async () => {
    const route = (index: number) => ({
      id: `openrouter/model-${String(index)}`, provider: "openrouter", modelId: `model-${String(index)}`,
      apiKeyFile: "/run/secrets/synthetic-route-key", class: "priced" as const,
      prices: { input: "1", cachedInput: "1", output: "1" }, dailyCapUsd: "1",
    });
    const document = (count: number) => ({ version: 1, routes: Array.from({ length: count }, (_, index) => route(index)) });
    expect(parseModelRoutes(document(1), "TOKEN_AGENT_MODEL_ROUTES", 0).routes).toHaveLength(1);
    expect(() => parseModelRoutes(document(33), "TOKEN_AGENT_MODEL_ROUTES", 999)).toThrow(/1 to 32/);
    expect(parseModelRoutes(document(33), "TOKEN_AGENT_MODEL_ROUTES", 40).routes).toHaveLength(33);
    const logs: Record<string, unknown>[] = [];
    let reloaded = false;
    const reloader = routesReloader({
      offline: false,
      routes: {
        stopped: () => false,
        refresh: () => Promise.resolve(),
        reload: () => { reloaded = true; return Promise.resolve({ outcome: "applied" as const, version: 1, affected: new Set<string>() }); },
      } as unknown as ModelRouteSet,
      source: { setting: "TOKEN_AGENT_MODEL_ROUTES", read: () => document(2) },
      peerRouteCap: () => 1,
      apply: () => Promise.resolve(),
      closing: () => false,
      log: (line) => { logs.push(line); },
    });
    expect(await reloader.reload("request")).toEqual({ outcome: "refused", reason: "peer-route-cap" });
    expect(reloaded).toBe(false);
    expect(logs).toEqual([{ event: "token-agent-model-routes-reload", via: "request", outcome: "refused", reason: "peer-route-cap" }]);
  });

  it("refuses a public route on an offline engine from every reload path, keeping the running routes, and applies a local one", async () => {
    // The public route is switched off: the offline profile refuses it anyway, so turning it on later needs no reload.
    const local = { id: "openai/local-model", provider: "openai", modelId: "local-model", apiKeyFile: "/run/secrets/model-keys/local_key", class: "local", url: "http://10.0.0.7:8000/v1", plainHttp: "http://10.0.0.7:8000/v1", dataPolicy: { class: "operator-local" } };
    const groq = { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: "/run/secrets/model-keys/groq_key", class: "unmetered", dailyCallCap: 5, dataPolicy: { class: "provider-attested" }, enabled: false };
    let read: unknown = { version: 2, routes: [local, groq] };
    const published: number[] = [];
    const reloader = routesReloader({
      offline: true,
      routes: {
        stopped: () => false,
        refresh: () => Promise.resolve(),
        admits: () => true,
        reload: (next: { version: number }) => { published.push(next.version); return Promise.resolve({ outcome: "applied" as const, version: next.version, affected: new Set<string>() }); },
      } as unknown as ModelRouteSet,
      source: { setting: "TOKEN_AGENT_MODEL_ROUTES", read: () => read },
      apply: () => Promise.resolve(),
      closing: () => false,
      log: () => undefined,
    });
    expect(await reloader.reload("signal")).toEqual({ outcome: "refused", reason: "invalid" });
    expect(await reloader.reloadDocument({ version: 3, routes: [local, groq] }, "request")).toEqual({ outcome: "refused", reason: "invalid" });
    expect(reloader.admission({ version: 4, routes: [local, groq] }, "request")).toBe("invalid");
    read = { version: 5, routes: [local] };
    expect(await reloader.reload("signal")).toEqual({ outcome: "applied", version: 5, changed: 0 });
    expect(published).toEqual([5]);
  });

  it("rebuilds only the affected route when promptCaching is toggled on reload", async () => {
    const files = keyFiles();
    files.write("openai_key", "synthetic-openai-route-value-0001");
    files.write("openrouter_key", "synthetic-openrouter-route-value-0002");
    const openaiRoute = (promptCaching?: "off" | "auto") => ({
      id: "openai/gpt-6-luna", provider: "openai", modelId: "gpt-6-luna",
      apiKeyFile: files.path("openai_key"), class: "priced" as const, prices, dailyCapUsd: "5",
      dataPolicy: { class: "provider-attested" as const },
      ...(promptCaching === undefined ? {} : { promptCaching }),
    });
    const openrouterRoute = (promptCaching?: "off" | "ephemeral") => ({
      id: "openrouter/anthropic/claude-sonnet-4-5", provider: "openrouter", modelId: "anthropic/claude-sonnet-4-5",
      apiKeyFile: files.path("openrouter_key"), class: "priced" as const, prices, dailyCapUsd: "5",
      ...(promptCaching === undefined ? {} : { promptCaching }),
    });
    const doc = (version: number, routes: Record<string, unknown>[]) => parseModelRoutes({ version, routes }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const initial = doc(1, [openaiRoute(), openrouterRoute()]);
    const set = modelRouteSet({ hostCredentials: [],
      team: "token-test", usage, catalogue: initial, keys: keysOf(initial),
      hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0,
      env: {}, fetch, book: () => ledger().spend, log: () => undefined, changed: () => undefined,
    });
    cleanups.push(() => { set.stop(); });
    await set.start();
    const dummyUsage = usageRecorder({ write: () => Promise.resolve(), sweep: () => Promise.resolve(0) }, () => undefined);
    expect(set.modelParts(dummyUsage, { provider: "openai", id: "gpt-6-luna" }).promptCaching).toBe("off");
    expect(set.modelParts(dummyUsage, { provider: "openrouter", id: "anthropic/claude-sonnet-4-5" }).promptCaching).toBe("off");

    // Toggle promptCaching on the OpenAI route only: affected contains ONLY openai/gpt-6-luna.
    const reloaded = await set.reload(doc(2, [openaiRoute("auto"), openrouterRoute()]));
    expect(reloaded).toEqual({ outcome: "applied", version: 2, affected: new Set(["openai/gpt-6-luna"]) });
    expect(set.modelParts(dummyUsage, { provider: "openai", id: "gpt-6-luna" }).promptCaching).toBe("auto");
    expect(set.modelParts(dummyUsage, { provider: "openrouter", id: "anthropic/claude-sonnet-4-5" }).promptCaching).toBe("off");

    // Toggle promptCaching on the OpenRouter Anthropic route only: affected contains ONLY that route.
    const reloaded2 = await set.reload(doc(3, [openaiRoute("auto"), openrouterRoute("ephemeral")]));
    expect(reloaded2).toEqual({ outcome: "applied", version: 3, affected: new Set(["openrouter/anthropic/claude-sonnet-4-5"]) });
    expect(set.modelParts(dummyUsage, { provider: "openrouter", id: "anthropic/claude-sonnet-4-5" }).promptCaching).toBe("ephemeral");
  });
});
