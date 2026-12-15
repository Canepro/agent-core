import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryStore } from "@mastra/core/storage";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgent } from "./agent.ts";
import { loadConfig, type ModelRoute } from "./config.ts";
import { connectionProbes } from "./health.ts";
import { agentModelParts, type Dispatch, dispatches } from "./model-route.ts";
import { loadTeam, teamsDir } from "./team.ts";

// T05/T10/T13 on the legacy routes: every model send takes its
// whole dispatch, the address with its path prefix, key, headers, provider
// options, first-content time and usage purpose. The model requests go
// over real HTTP to stand-in OpenAI-compatible servers on loopback through
// Mastra's own router and provider; any other destination is refused, as
// public egress would be. Every key and text is synthetic.

interface Seen { stand: string; path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }
const seen: Seen[] = [];
const servers: Server[] = [];

const sse = (items: unknown[]) => `${items.map((item) => `data: ${JSON.stringify(item)}\n\n`).join("")}data: [DONE]\n\n`;
const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "gen-synthetic", object: "chat.completion.chunk", created: 0, model: "synthetic", choices: [{ index: 0, delta, finish_reason: finish }], ...(finish === null ? {} : { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } }) });

async function standIn(name: string): Promise<string> {
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (part: Buffer) => { raw += part.toString(); });
    request.on("end", () => {
      seen.push({ stand: name, path: request.url ?? "", headers: request.headers, body: JSON.parse(raw === "" ? "{}" : raw) as Record<string, unknown> });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(sse([chunk({ role: "assistant", content: `Answer from ${name}.` }, null), chunk({}, "stop")]));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

const stands: Record<string, string> = {};
beforeAll(async () => {
  stands["answer"] = await standIn("answer");
});
afterAll(async () => { await Promise.all(servers.map((server) => new Promise((resolve) => { server.close(resolve); }))); });

const realFetch = globalThis.fetch;
afterEach(() => { vi.unstubAllGlobals(); seen.length = 0; });
/** Only loopback stand-ins are reachable, as with public egress denied; anything else is refused. */
function egressDenied(): void {
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.hostname !== "127.0.0.1") return Promise.reject(new Error("egress denied"));
    return realFetch(input, init);
  });
}

const base = {
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid/api/apps/public/app-id",
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
};

/** A dispatch for one stand-in, with its own key, path prefix, headers and provider options; the answer's keeps the configured attribution too. */
function standDispatch(of: Dispatch, name: string, extra: Partial<Dispatch> = {}, key = `synthetic-${name}-key`): Dispatch {
  const route: ModelRoute = { ...of.route, url: `${stands[name] ?? ""}/${name}-prefix/v1`, apiKey: key, headers: { ...(name === "answer" ? of.route.headers : {}), "x-stand": name, [`x-only-${name}`]: "1" } };
  return Object.freeze({ ...of, route, ...extra });
}

describe("AGENT_CORE_MODEL_URL", () => {
  const url = (value: string, plain?: string) => loadConfig({ ...base, AGENT_CORE_MODEL_PROVIDER: "openrouter", AGENT_CORE_MODEL: "openai/gpt-6-luna", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100", AGENT_CORE_MODEL_URL: value, ...(plain === undefined ? {} : { AGENT_CORE_MODEL_PLAIN_HTTP: plain }) }).model.url;

  it("keeps the path prefix of an HTTPS or loopback address and drops a trailing slash", () => {
    expect(url("https://models.example.test/gateway/v1/")).toBe("https://models.example.test/gateway/v1");
    expect(url("http://127.0.0.1:8099/v1")).toBe("http://127.0.0.1:8099/v1");
    expect(url("http://[::1]:8099/llm")).toBe("http://[::1]:8099/llm");
    expect(url("http://models.internal.test:8000/v1", "http://models.internal.test:8000/v1")).toBe("http://models.internal.test:8000/v1");
    expect(loadConfig(base).model.url).toBeUndefined();
  });

  it("refuses credentials, a query, a fragment, plain HTTP elsewhere and a mismatched exception, naming no value", () => {
    const cases: [string, string | undefined, RegExp][] = [
      ["https://user:hunter2-secret@models.example.test/v1", undefined, /no credentials, query or fragment/],
      ["https://@models.example.test/v1", undefined, /no credentials, query or fragment/],
      ["https://models.example.test/v1?key=hunter2-secret", undefined, /no credentials, query or fragment/],
      ["https://models.example.test/v1#hunter2-secret", undefined, /no credentials, query or fragment/],
      ["http://models.example.test/v1", undefined, /plain http only to a loopback address/],
      ["http://localhost:8000/v1", undefined, /plain http only to a loopback address/],
      ["http://models.example.test/v1", "http://models.example.test/v2", /plain http only to a loopback address/],
      ["https://models.example.test/v1", "https://models.example.test/v1", /applies only to a plain http/],
      ["ftp://models.example.test/v1", undefined, /must be an http\(s\) URL/],
    ];
    for (const [value, plain, message] of cases) {
      let error: unknown;
      try { url(value, plain); } catch (thrown) { error = thrown; }
      expect(String(error)).toMatch(message);
      expect(String(error)).not.toContain("hunter2");
      expect(String(error)).not.toContain("models.example.test");
    }
    expect(() => loadConfig({ ...base, AGENT_CORE_MODEL_PLAIN_HTTP: "http://models.example.test" })).toThrow(/needs AGENT_CORE_MODEL_URL/);
  });
});

describe("the configured dispatches", () => {
  it("give a model 90 seconds to start sending when nothing is set", () => {
    const { answer } = dispatches(loadConfig(base), "support");
    expect(answer.firstContentMs).toBe(90_000);
    expect(agentModelParts(answer).firstContentMs).toBe(90_000);
  });

  it("put the address, key, headers and options together once per purpose, frozen", () => {
    const config = loadConfig({ ...base, AGENT_CORE_MODEL_PROVIDER: "openrouter", AGENT_CORE_MODEL: "openai/gpt-6-luna", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100", AGENT_CORE_MODEL_URL: "https://models.example.test/gateway/v1", AGENT_CORE_MODEL_FIRST_CONTENT_SECONDS: "45" });
    const { answer } = dispatches(config, "support");
    expect(answer).toMatchObject({ purpose: "answer", modelId: "openai/gpt-6-luna", firstContentMs: 45_000, route: { id: "openrouter/openai/gpt-6-luna", url: "https://models.example.test/gateway/v1", apiKey: "engine-managed", headers: { "X-OpenRouter-Title": "Agent Core" } }, providerOptions: { openrouter: { provider: { data_collection: "deny", zdr: true } } } });
    expect(Object.isFrozen(answer.route.headers)).toBe(true);
    expect(() => { (answer.route as { apiKey: string }).apiKey = "changed"; }).toThrow(TypeError);
    expect(() => { (answer.providerOptions?.openrouter?.provider as Record<string, unknown>)["zdr"] = false; }).toThrow(TypeError);
    expect(answer.promptCaching).toBe("off");
    expect(dispatches(loadConfig(base), "support")).toEqual({ answer: expect.objectContaining({ purpose: "answer", promptCaching: "off" }) as unknown });
  });

  it("carries promptCaching frozen on Dispatch and preserves OpenRouter ZDR alongside ephemeral caching", () => {
    const config = loadConfig({ ...base, AGENT_CORE_MODEL: "anthropic/claude-sonnet-4-5" });
    const { answer } = dispatches({ model: { ...config.model, promptCaching: "ephemeral" } }, "support");
    expect(answer.promptCaching).toBe("ephemeral");
    expect(answer.providerOptions).toEqual({ openrouter: { provider: { data_collection: "deny", zdr: true } } });
    expect(() => { (answer as { promptCaching: string }).promptCaching = "off"; }).toThrow(TypeError);
  });
});

describe("a model send over the dispatch it was given", () => {
  const config = loadConfig(base);
  const configured = dispatches(config, "support");
  const team = loadTeam(teamsDir, "default-seat");

  it("sends the answer's provider options with the answer, on the shipped router's OpenAI-compatible route", async () => {
    egressDenied();
    const agent = createAgent({ team, ...agentModelParts(standDispatch(configured.answer, "answer")), storage: new InMemoryStore(), tools: {}, maxSteps: 1 });
    const stream = await agent.stream("Synthetic question?", { maxSteps: 1, abortSignal: AbortSignal.timeout(15_000) });
    expect(await stream.text).toBe("Answer from answer.");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body).toMatchObject({ model: "openai/gpt-6-luna", provider: { data_collection: "deny", zdr: true } });
    // Default promptCaching "off" emits no cache_control on any message and no prompt_cache_key.
    expect(JSON.stringify(seen[0]?.body)).not.toContain("cache_control");
    expect(seen[0]?.body).not.toHaveProperty("prompt_cache_key");
  });

  it("sends ephemeral cache_control only on the static system message while keeping OpenRouter ZDR intact, and sends scoped prompt_cache_key on OpenAI auto", async () => {
    const captured: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input.toString();
      const raw = typeof init?.body === "string" ? init.body : "";
      captured.push({ url, body: JSON.parse(raw === "" ? "{}" : raw) as Record<string, unknown> });
      return Promise.resolve(new Response(sse([chunk({ role: "assistant", content: "Synthetic ok." }, null), chunk({}, "stop")]), { headers: { "content-type": "text/event-stream" } }));
    });

    const orConfig = loadConfig({ ...base, AGENT_CORE_MODEL: "anthropic/claude-sonnet-4-5" });
    const orDispatch = dispatches({ model: { ...orConfig.model, promptCaching: "ephemeral" } }, "support").answer;
    const orAgent = createAgent({ team, ...agentModelParts(orDispatch), storage: new InMemoryStore(), tools: {}, maxSteps: 1 });
    await (await orAgent.stream("Synthetic question?", { maxSteps: 1, abortSignal: AbortSignal.timeout(15_000) })).text;
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(captured[0]?.body).toMatchObject({ model: "anthropic/claude-sonnet-4-5", provider: { data_collection: "deny", zdr: true } });
    const orMessages = (captured[0]?.body["messages"] ?? []) as { role: string; content: unknown }[];
    const systemMsg = orMessages.find((m) => m.role === "system");
    const userMsg = orMessages.find((m) => m.role === "user");
    expect(JSON.stringify(systemMsg)).toContain("\"cache_control\":{\"type\":\"ephemeral\"}");
    expect(JSON.stringify(userMsg)).not.toContain("cache_control");

    captured.length = 0;
    const oaConfig = loadConfig({
      ...base, AGENT_CORE_MODEL_PROVIDER: "openai", AGENT_CORE_MODEL: "gpt-6-luna",
      AGENT_CORE_MODEL_API_KEY: "synthetic-openai-key", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested",
      AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100",
    });
    const oaDispatch = dispatches({ model: { ...oaConfig.model, promptCaching: "auto" } }, "support").answer;
    const oaAgent = createAgent({ team, ...agentModelParts(oaDispatch), storage: new InMemoryStore(), tools: {}, maxSteps: 1 });
    await oaAgent.generate("Synthetic OpenAI question?", { maxSteps: 1, abortSignal: AbortSignal.timeout(15_000) }).catch(() => undefined);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(captured[0]?.body["prompt_cache_key"]).toMatch(/^agent-core-[0-9a-f]{32}$/);
    expect(JSON.stringify(captured[0]?.body)).not.toContain("cache_control");

    // Direct anthropic routes require an explicit url in agent-core, which Mastra routes over
    // createOpenAICompatible (/chat/completions) without emitting cache_control.
    captured.length = 0;
    const anthConfig = loadConfig({
      ...base, AGENT_CORE_MODEL_PROVIDER: "anthropic", AGENT_CORE_MODEL: "claude-sonnet-4-5",
      AGENT_CORE_MODEL_API_KEY: "synthetic-anthropic-key", AGENT_CORE_MODEL_URL: "https://api.anthropic.com/v1",
      AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered",
      AGENT_CORE_MODEL_DAILY_CALL_CAP: "100",
    });
    const anthDispatch = dispatches({ model: { ...anthConfig.model, promptCaching: "off" } }, "support").answer;
    const anthAgent = createAgent({ team, ...agentModelParts(anthDispatch), storage: new InMemoryStore(), tools: {}, maxSteps: 1 });
    await anthAgent.generate("Synthetic Anthropic question?", { maxSteps: 1, abortSignal: AbortSignal.timeout(15_000) }).catch(() => undefined);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe("https://api.anthropic.com/v1/chat/completions");
    expect(JSON.stringify(captured[0]?.body)).not.toContain("cache_control");

    // Without a url, anthropic goes through Mastra's native client: the Messages API, with the breakpoint on the
    // static system prompt alone.
    captured.length = 0;
    const nativeConfig = loadConfig({ ...base, AGENT_CORE_MODEL_PROVIDER: "anthropic", AGENT_CORE_MODEL: "claude-haiku-5-5", AGENT_CORE_MODEL_API_KEY: "synthetic-anthropic-key", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100" });
    const nativeDispatch = dispatches({ model: { ...nativeConfig.model, promptCaching: "ephemeral" } }, "support").answer;
    const nativeAgent = createAgent({ team, ...agentModelParts(nativeDispatch), storage: new InMemoryStore(), tools: {}, maxSteps: 1 });
    await nativeAgent.generate("Synthetic Anthropic question?", { maxSteps: 1, abortSignal: AbortSignal.timeout(15_000) }).catch(() => undefined);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    const system = captured[0]?.body["system"] as { text: string; cache_control?: unknown }[] | undefined;
    expect(system?.map((block) => block.cache_control)).toEqual([{ type: "ephemeral" }]);
    expect(JSON.stringify(captured[0]?.body["messages"])).not.toContain("cache_control");
  });

  it("builds a model client per dispatch: two keys for one address never share a client", async () => {
    egressDenied();
    for (const key of ["synthetic-first-key", "synthetic-second-key", "synthetic-first-key"]) {
      const agent = createAgent({ team, ...agentModelParts(standDispatch(configured.answer, "answer", {}, key)), storage: new InMemoryStore(), tools: {}, maxSteps: 1 });
      await (await agent.stream("Synthetic question?", { maxSteps: 1, abortSignal: AbortSignal.timeout(15_000) })).text;
    }
    expect(seen.map((request) => request.headers.authorization)).toEqual(["Bearer synthetic-first-key", "Bearer synthetic-second-key", "Bearer synthetic-first-key"]);
  });

  it("is never checked against the provider's public host once the model has its own address", async () => {
    let requests = 0;
    const fetchImpl = () => { requests += 1; return Promise.reject(new Error("no request expected")); };
    const moved = loadConfig({ ...base, AGENT_CORE_MODEL_PROVIDER: "openrouter", AGENT_CORE_MODEL: "openai/gpt-6-luna", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100", AGENT_CORE_MODEL_URL: "https://models.example.test/gateway/v1" });
    const probes = connectionProbes(moved, fetchImpl, { oneOrNone: () => Promise.resolve(undefined) }, { name: "support", tools: [] });
    expect(await probes["model"]?.()).toEqual({ status: "unchecked", detail: "not checked: the model is at the address AGENT_CORE_MODEL_URL sets, which has no check yet" });
    expect(requests).toBe(0);
  });
});
