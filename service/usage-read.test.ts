import { randomUUID } from "node:crypto";
import { InMemoryStore } from "@mastra/core/storage";
import { ModelRouterLanguageModel } from "@mastra/core/llm";
import { PostgresStore } from "@mastra/pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run as command } from "../tools/cli/commands/usage.ts";
import { imageDriver } from "../tools/cli/drivers/image.ts";
import { createAgent } from "./agent.ts";
import { loadConfig, modelConfig } from "./config.ts";
import { answer } from "./run.ts";
import { createServer } from "./server.ts";
import { statusFacts } from "./status.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { scriptedModel } from "./test/fake-model.ts";
import { openQuestionLog } from "./test/question-log.ts";
import { requestLog } from "./test/request-log.ts";
import { countedModel } from "./usage-model.ts";
import { legacyUsage } from "./test/usage-store.ts";
import { readUsage, usageRecorder, usageStatus, type UsageSettings } from "./usage.ts";

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const team = loadTeam(teamsDir, "default-seat");
const secret = "synthetic-usage-value";
const settings: UsageSettings = { prices: { "synthetic/main": { input: "1", cachedInput: "0", output: "0" } }, currency: "USD", monthlyBudget: "10", warningPercent: "80", retentionDays: 400 };
const opened: { storage: PostgresStore; admin: PostgresStore; name: string }[] = [];
function deferred() { let resolve: () => void = () => undefined; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; }
async function database() {
  const name = `usage_read_${randomUUID().replaceAll("-", "")}`;
  const admin = new PostgresStore({ id: "usage-read-admin", connectionString: url ?? "", disableInit: true });
  await admin.db.none(`create database "${name}"`);
  const address = new URL(url ?? "");
  address.pathname = `/${name}`;
  const storage = new PostgresStore({ id: "usage-read", connectionString: address.toString(), schemaName: "agent_memory", disableInit: true });
  await storage.db.none("create schema agent_memory");
  opened.push({ storage, admin, name });
  const store = await legacyUsage(storage.db, "agent_memory", "support");
  return { store, address: address.toString(), read: () => readUsage(storage.db, "agent_memory", settings) };
}
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllGlobals();
  for (const { storage, admin, name } of opened.splice(0)) { await storage.close(); await admin.db.none(`drop database "${name}" with (force)`); await admin.close(); }
});

describe.skipIf(url === undefined)("operator usage reads", () => {
  it.each([false, true])("waits for a delivered answer's queued count, or marks the interval incomplete at its bound (timeout %s)", async (timeout) => {
    const db = await database();
    const held = deferred();
    const entered = deferred();
    const recorder = usageRecorder({ ...db.store, write: async (call) => { await held.promise; await db.store.write(call); } }, () => undefined);
    const scripted = scriptedModel([{ text: "Synthetic answer." }]);
    const agent = createAgent({ team, model: countedModel(scripted.model as unknown as Parameters<typeof countedModel>[0], recorder, "answer", "synthetic/main"), storage: new InMemoryStore(), tools: {}, maxSteps: 1 });
    const replies: Record<string, unknown>[] = [];
    const deps = { agent, appUrl: "http://app.invalid", secret, fetch: (_input: unknown, init?: RequestInit) => { replies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>); return Promise.resolve(Response.json({ ok: true })); }, maxSteps: 1, deadlineMs: 10000, log: () => undefined, flushMs: 0, retryDelaysMs: [], linkHosts: new Set<string>() };
    await answer(deps, { replyId: "usage-read", roomId: "room1", threadId: "usage-read", question: "Synthetic question", user: { id: "user1", username: "jade" } });
    expect(replies.some((reply) => reply["done"] === true)).toBe(true);
    expect((await db.read()).month.total.calls).toBe("0");
    const app = createServer({ ...deps, agentId: "support", health: {}, requests: requestLog(), questions: openQuestionLog(), usageSnapshot: () => { const reading = recorder.snapshot(db.read); entered.resolve(); return reading; } });
    // Transport only is fake: the command, image driver, signature check, service barrier and SQL are real.
    vi.stubGlobal("fetch", (input: string, init: RequestInit) => { return app.request(input, init); });
    const driver = imageDriver({ AGENT_CORE_SERVICE_URL: "http://service.invalid", AGENT_CORE_ROCKETCHAT_APP_SECRET: secret, AGENT_CORE_DATABASE_URL: db.address, AGENT_CORE_MODEL_PROVIDER: "synthetic", AGENT_CORE_MODEL: "main", AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION: "1", AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION: "0", AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION: "0", AGENT_CORE_USAGE_CURRENCY: "USD", AGENT_CORE_USAGE_MONTHLY_BUDGET: "10" });
    if (timeout) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let complete = false;
    const reading = command({ driver, args: [], flags: {}, root: process.cwd(), where: "this service" }).then((result) => { complete = true; return result; });
    try {
      await Promise.race([entered.promise, reading]);
      await Promise.resolve();
      expect(complete).toBe(false);
      if (timeout) await vi.advanceTimersByTimeAsync(2000);
      else held.resolve();
      const result = await reading;
      expect(result.usage).toMatchObject({ consistency: { source: "service", settled: !timeout, failedWrites: 0 }, month: { total: { calls: timeout ? "0" : "1" } } });
      expect(result.state).toBe(timeout ? "ATTENTION" : "OK");
      expect(result.evidence?.join(" ")).toContain(timeout ? "interval is incomplete" : "queued count writes settled");
    } finally { held.resolve(); vi.useRealTimers(); await recorder.flush(); }
    expect((await app.request("/v1/usage", { method: "POST", body: "{}" })).status).toBe(401);
    const failed = usageRecorder({ ...db.store, write: () => Promise.reject(new Error("synthetic count failure")) }, () => undefined);
    failed.record({ model: "synthetic/main", purpose: "answer", inputTokens: 1 });
    const loss = await failed.snapshot(db.read);
    expect(loss.consistency).toEqual({ source: "service", settled: true, failedWrites: 1 });
  });

  it("does not charge a thrown rate limit, counts its real retry once, and keeps an unreported result's lower bound", async () => {
    const db = await database();
    const recorder = usageRecorder(db.store, () => undefined);
    let requests = 0;
    let missing = false;
    vi.stubGlobal("fetch", () => {
      requests += 1;
      if (requests === 2) return Promise.resolve(Response.json({ error: { message: "synthetic rate limit", code: 429 } }, { status: 429 }));
      // The retry's input is all cached, which costs 0 here: a report of no input at all would count as unreported.
      const usage = missing ? {} : { usage: requests === 1 ? { prompt_tokens: 1000000, completion_tokens: 0, total_tokens: 1000000 } : { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens: 0, total_tokens: 10 } };
      const chunk = { id: "synthetic-usage", object: "chat.completion.chunk", created: 0, model: "synthetic", choices: [{ index: 0, delta: { content: "Synthetic answer." }, finish_reason: "stop" }], ...usage };
      return Promise.resolve(new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }));
    });
    const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: secret, AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-model-value" });
    const model = countedModel(new ModelRouterLanguageModel(modelConfig(config)), recorder, "answer", "synthetic/main");
    const agent = createAgent({ team, model, storage: new InMemoryStore(), tools: {}, maxSteps: 1, modelRetryWaitsMs: [0] });
    expect(await (await agent.stream("Synthetic first")).text).toContain("Synthetic answer.");
    await recorder.flush();
    expect((await db.read()).budget).toMatchObject({ used: 1, state: "below" });
    expect(await (await agent.stream("Synthetic retry")).text).toContain("Synthetic answer.");
    await recorder.flush();
    const retried = await db.read();
    expect(requests).toBe(3);
    expect(retried.month).toMatchObject({ estimate: 1, total: { calls: "2", unreportedCalls: "0" } });
    expect(retried.budget).toMatchObject({ used: 1, state: "below" });
    missing = true;
    expect(await (await agent.stream("Synthetic missing usage")).text).toContain("Synthetic answer.");
    await recorder.flush();
    const lower = await db.read();
    expect(lower.month).toMatchObject({ estimate: 1, estimatedCost: "1", atLeast: true, total: { calls: "3", unreportedCalls: "1" } });
    expect(lower.budget).toMatchObject({ state: "below", used: 1, atLeast: true });
    const facts = statusFacts({ modelUsage: usageStatus(lower) }, undefined);
    expect(facts.usageSummary).toContain("Estimated at least 1 USD");
    expect(facts.usageSummary).toContain("1 model call did not report tokens; estimates are lower bounds.");
    expect(facts.warnings.map((warning) => warning.id)).toEqual(["model-usage-incomplete"]);
    const driver = { ...imageDriver({}), usage: () => Promise.resolve(lower) };
    const result = await command({ driver, args: [], flags: {}, root: process.cwd(), where: "this service" });
    expect(result.evidence?.join(" ")).toContain("1 model call did not report tokens; estimates are lower bounds.");
  });
});
