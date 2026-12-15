import { InMemoryStore } from "@mastra/core/storage";
import { ModelRouterLanguageModel } from "@mastra/core/llm";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { describe, expect, it, vi } from "vitest";
import { createAgent } from "./agent.ts";
import { loadConfig, modelConfig, modelProviderOptions } from "./config.ts";
import { connectionProbes } from "./health.ts";
import { answer } from "./run.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { scriptedModel } from "./test/fake-model.ts";
import { countedModel } from "./usage-model.ts";
import { usageRecorder, type UsageCall } from "./usage.ts";
import { usageSettings } from "./usage-config.ts";

type Model = Parameters<typeof countedModel>[0];
const team = loadTeam(teamsDir, "default-seat");
const config = () => loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-model-value" });

describe("paid model call accounting", () => {
  it("counts the actual provider response through Mastra's router and preserves the configured data policy", async () => {
    const calls: UsageCall[] = [];
    const recorder = usageRecorder({ write: (call) => { calls.push(call); return Promise.resolve(); }, sweep: () => Promise.resolve(0) }, () => undefined);
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
      const chunks = [{ delta: { role: "assistant", content: "A synthetic reply." }, finish_reason: null }, { delta: {}, finish_reason: "stop" }].map((choice) => ({ id: "usage-response", object: "chat.completion.chunk", created: 0, model: "synthetic", choices: [{ index: 0, ...choice }], ...(choice.finish_reason === null ? {} : { usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens: 5, total_tokens: 15 } }) }));
      return Promise.resolve(new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }));
    });
    try {
      const settings = config();
      const route = modelConfig(settings);
      const model = countedModel(new ModelRouterLanguageModel(route), recorder, "answer", route.id);
      const agent = createAgent({ team, model, providerOptions: modelProviderOptions(settings.model), storage: new InMemoryStore(), tools: {}, maxSteps: 1 });
      expect(await (await agent.stream("Synthetic question")).text).toBe("A synthetic reply.");
      await recorder.flush();
      expect(calls).toEqual([expect.objectContaining({ inputTokens: 10, cachedInputTokens: 3, outputTokens: 5, unreported: false })]);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.["provider"]).toMatchObject({ data_collection: "deny", zdr: true });
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps the completed call when a later model step fails, and counts the failing attempt once", async () => {
    const calls: UsageCall[] = [];
    const recorder = usageRecorder({ write: (call) => { calls.push(call); return Promise.resolve(); }, sweep: () => Promise.resolve(0) }, () => undefined);
    const scripted = scriptedModel([{ toolCalls: [{ name: "lookup", input: {} }] }, { error: "synthetic failure after paid work" }]);
    const lookup = createTool({ id: "lookup", description: "A synthetic read", inputSchema: z.object({}), execute: () => Promise.resolve({ count: 1 }) });
    const agent = createAgent({ team, model: countedModel(scripted.model as unknown as Model, recorder, "answer", "synthetic/main"), storage: new InMemoryStore(), tools: { lookup }, maxSteps: 2 });
    const logs: Record<string, unknown>[] = [];
    await answer({ agent, appUrl: "http://app.invalid", secret: "synthetic-app-value", fetch: () => Promise.resolve(Response.json({ ok: true })), maxSteps: 2, deadlineMs: 10_000, log: (line) => { logs.push(line); }, flushMs: 0, retryDelaysMs: [], linkHosts: new Set() }, { replyId: "usage-failure", roomId: "room1", threadId: "usage-failure", question: "Read the count", user: { id: "user1", username: "jade" } });
    await recorder.flush();
    expect(logs.some((line) => line["event"] === "failed")).toBe(true);
    expect(scripted.calls()).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ inputTokens: 10, outputTokens: 5, unreported: false });
  });

  it("delivers an answer while its count write is still unresolved, and logs a rejected write without its message", async () => {
    let rejectWrite: (error: Error) => void = () => undefined;
    const waiting = new Promise<void>((_resolve, reject) => { rejectWrite = reject; });
    const logs: Record<string, unknown>[] = [];
    let writes = 0;
    const recorder = usageRecorder({ write: () => { writes += 1; return waiting; }, sweep: () => Promise.resolve(0) }, (line) => { logs.push(line); });
    const scripted = scriptedModel([{ text: "Synthetic answer." }]);
    const agent = createAgent({ team, model: countedModel(scripted.model as unknown as Model, recorder, "answer", "synthetic/main"), storage: new InMemoryStore(), tools: {}, maxSteps: 1 });
    const replies: Record<string, unknown>[] = [];
    try {
      await answer({ agent, appUrl: "http://app.invalid", secret: "synthetic-app-value", fetch: (_input, init) => { replies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>); return Promise.resolve(Response.json({ ok: true })); }, maxSteps: 1, deadlineMs: 10_000, log: (line) => { logs.push(line); }, flushMs: 0, retryDelaysMs: [], linkHosts: new Set() }, { replyId: "usage-pending", roomId: "room1", threadId: "usage-pending", question: "A question", user: { id: "user1", username: "jade" } });
      expect(replies.some((reply) => reply["done"] === true)).toBe(true);
      expect(writes).toBe(1);
    } finally { rejectWrite(new Error("synthetic upstream body must stay private")); await recorder.flush(); }
    expect(logs.filter((line) => line["event"] === "usage-write-failed")).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain("synthetic upstream body");
  });

  it("sends no paid completion on health checks and records zero health-check usage calls", async () => {
    const calls: UsageCall[] = [];
    const urls: string[] = [];
    const recorder = usageRecorder({ write: (call) => { calls.push(call); return Promise.resolve(); }, sweep: () => Promise.resolve(0) }, () => undefined);
    const probes = connectionProbes(
      config(),
      (input) => {
        const url = input instanceof Request ? input.url : input.toString();
        urls.push(url);
        return Promise.resolve(Response.json({ data: { limit_remaining: 100 } }));
      },
      { oneOrNone: () => Promise.resolve({}) },
      team,
      recorder,
    );
    expect(await probes["model"]?.()).toMatchObject({ status: "ok" });
    await recorder.flush();
    expect(urls).toEqual(["https://openrouter.ai/api/v1/key"]);
    expect(calls).toHaveLength(0);
  });
});

describe("operator model usage settings", () => {
  it("defaults to tokens only and 400 days, and requires complete operator prices and one currency", () => {
    expect(usageSettings({}, { main: "synthetic/main" })).toEqual({ prices: {}, retentionDays: 400, warningPercent: "80" });
    const prices = { AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION: "2", AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION: "0.5", AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION: "4", AGENT_CORE_USAGE_CURRENCY: "USD", AGENT_CORE_USAGE_MONTHLY_BUDGET: "10" };
    expect(usageSettings(prices, { main: "synthetic/main" })).toMatchObject({ prices: { "synthetic/main": { input: "2", cachedInput: "0.5", output: "4" } }, monthlyBudget: "10" });
    for (const patch of [{ AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION: "-1" }, { AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION: "0.0000000001" }, { AGENT_CORE_USAGE_CURRENCY: "" }, { AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION: "" }, { AGENT_CORE_USAGE_MONTHLY_BUDGET: "0" }, { AGENT_CORE_USAGE_WARNING_PERCENT: "101" }, { AGENT_CORE_USAGE_RETENTION_DAYS: "30" }]) expect(() => usageSettings({ ...prices, ...patch }, { main: "synthetic/main" })).toThrow(/AGENT_CORE_/);
    expect(() => usageSettings({ AGENT_CORE_USAGE_CURRENCY: "USD", AGENT_CORE_USAGE_MONTHLY_BUDGET: "10" }, { main: "synthetic/main" })).toThrow(/every configured model/);
    expect(config().usage.retentionDays).toBe(400);
  });
});
