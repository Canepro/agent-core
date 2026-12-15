import { randomUUID } from "node:crypto";
import type { MastraModelConfig } from "@mastra/core/llm";
import { createTool } from "@mastra/core/tools";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createAgent } from "./agent.ts";
import { loadConfig, promptTokens } from "./config.ts";
import { memoryThreadId, sweepMemory, type Turns } from "./memory.ts";
import { coreLines } from "./persona.ts";
import { answer } from "./run.ts";
import { scriptedModel, type Step } from "./test/fake-model.ts";
import { workflowDatabases } from "./test/workflow-databases.ts";
import { loadTeam, teamsDir } from "./team.ts";

// T13, history (#209): remembered history is trimmed to the prompt budget
// before the model sees it, on a real Postgres that
// AGENT_CORE_TEST_DATABASE_URL names, through the service's own answer()
// and agent. The trim point survives a restart, follows a budget change and
// goes with the thread when the retention sweep deletes it; the full stored
// history still verifies an earlier turn's citation. A question that alone
// does not fit is refused before any model call. Every text is synthetic.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const stores = workflowDatabases(url, "history");
afterAll(stores.close, 60_000);

const appUrl = "http://app.invalid/api/apps/public/app-id";
const secret = "synthetic-shared-value";
const team = loadTeam(teamsDir, "default-seat");
/** About 15,000 tokens: far over the small budget below, far under the default one. */
const oldResult = `${"alpha beta gamma delta epsilon ".repeat(2000)} The root cause is in ticket #48213.`;
const budget = 6000;

type Prompt = { role: string; content: string | { type: string; text?: string; toolCallId?: string }[] }[];

/** Every text the prompt carries, its tool calls and results included. */
const textOf = (prompt: unknown): string => JSON.stringify(prompt);

/** The tool call ids the prompt's assistant messages make and the ids its tool messages answer. */
function toolIds(prompt: unknown): { calls: string[]; results: string[] } {
  const calls: string[] = [];
  const results: string[] = [];
  for (const message of prompt as Prompt) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "tool-call" && part.toolCallId !== undefined) calls.push(part.toolCallId);
      if (part.type === "tool-result" && part.toolCallId !== undefined) results.push(part.toolCallId);
    }
  }
  return { calls: calls.sort(), results: results.sort() };
}

/** A synthetic lookup tool: the first turn's call returns the oversized result. */
const lookup = createTool({ id: "lookup", description: "Looks up the synthetic record.", inputSchema: z.object({}), execute: () => Promise.resolve({ text: oldResult }) });

/** The service's agent on this store with a scripted model; ask() runs one question through answer() as the server does. */
function service(storage: Parameters<typeof createAgent>[0]["storage"], steps: Step[], tokens = budget) {
  const scripted = scriptedModel(steps);
  const agent = createAgent({ team, model: scripted.model as unknown as MastraModelConfig, storage, tools: { lookup }, maxSteps: 5, promptTokens: tokens });
  const replies: Record<string, unknown>[] = [];
  const logs: Record<string, unknown>[] = [];
  const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = input instanceof Request ? input.url : input.toString();
    if (target !== `${appUrl}/reply`) throw new Error(`unexpected request to ${target}`);
    replies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
    return Promise.resolve(Response.json({ ok: true }));
  };
  const ask = async (replyId: string, question: string) => {
    let released = 0;
    const category = await answer({ agent, appUrl, secret, fetch: fetchImpl, maxSteps: 5, deadlineMs: 20_000, log: (line) => { logs.push(line); }, flushMs: 0, retryDelaysMs: [], linkHosts: new Set() },
      { replyId, roomId: "room1", threadId: "thread1", question, user: { id: "u1", username: "jade" } }, Date.now(), () => { released += 1; });
    return { category, released, final: replies.at(-1), logged: logs.filter((line) => line["replyId"] === replyId) };
  };
  return { ask, scripted, agent };
}

/** The trim point Mastra stored on the thread, or undefined. */
async function boundary(storage: Parameters<typeof createAgent>[0]["storage"]): Promise<unknown> {
  const memory = await storage.getStore("memory");
  const thread = await memory?.getThreadById({ threadId: memoryThreadId("thread1") });
  return thread?.metadata?.["memoryTokenLimiter"];
}

describe("the prompt budget", () => {
  it("is the context window less the reserve, and both are settings", () => {
    const env = { AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: secret, AGENT_CORE_ROCKETCHAT_APP_URL: appUrl, AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" };
    expect(promptTokens(loadConfig(env).model.budget)).toBe(104_000);
    expect(promptTokens(loadConfig({ ...env, AGENT_CORE_MODEL_CONTEXT_TOKENS: "200000", AGENT_CORE_MODEL_RESERVED_TOKENS: "30000" }).model.budget)).toBe(170_000);
    expect(() => loadConfig({ ...env, AGENT_CORE_MODEL_CONTEXT_TOKENS: "8000", AGENT_CORE_MODEL_RESERVED_TOKENS: "7000" })).toThrow(/AGENT_CORE_MODEL_RESERVED_TOKENS must be a whole number of tokens from 1000 to 6000/);
    expect(() => loadConfig({ ...env, AGENT_CORE_MODEL_CONTEXT_TOKENS: "1e6" })).toThrow(/AGENT_CORE_MODEL_CONTEXT_TOKENS/);
  });
});

describe.skipIf(url === undefined)("remembered history on Postgres (#209)", () => {
  it("leaves an old oversized tool result out of later prompts, keeps calls with their results, and still verifies a citation from it", async () => {
    const { storage } = await stores.database();
    const first = service(storage, [
      { toolCalls: [{ name: "lookup", input: {} }] }, { text: "Found the record." },
      { text: "Second answer." },
      { text: "As found earlier, the cause is in ticket #48213." },
    ]);
    expect((await first.ask("reply1", "What does the record say?")).category).toBeUndefined();
    expect(await boundary(storage)).toBeUndefined();
    expect((await first.ask("reply2", "Anything else?")).category).toBeUndefined();
    const third = await first.ask("reply3", "Which ticket was it?");
    expect(third.category).toBeUndefined();

    const prompts = first.scripted.prompts;
    expect(prompts).toHaveLength(4);
    // The first turn's second step carries its own result: the current turn is never trimmed.
    expect(textOf(prompts[1])).toContain("#48213");
    for (const prompt of prompts.slice(2)) {
      expect(textOf(prompt)).not.toContain("alpha beta gamma");
      const ids = toolIds(prompt);
      expect(ids.calls).toEqual(ids.results);
    }
    // The second turn is remembered; the first one's call and result left together.
    expect(textOf(prompts[3])).toContain("Second answer.");
    expect(toolIds(prompts[3]).calls).toEqual([]);
    expect(await boundary(storage)).toMatchObject({ maxTokens: budget });
    // The answer checks read the whole stored thread, so the citation from the trimmed turn is not marked unverified.
    expect(third.logged.find((line) => line["event"] === "answered")).toMatchObject({ unverified: 0 });
    expect(third.final?.["text"]).toContain("ticket #48213.");
    expect(third.final?.["text"]).not.toContain("unverified");
  });

  it("keeps the trim point across a restart, recounts after a budget change, and drops it with the swept thread", async () => {
    const { storage, schema } = await stores.database();
    const before = service(storage, [{ toolCalls: [{ name: "lookup", input: {} }] }, { text: "Found the record." }, { text: "Second answer." }]);
    await before.ask("reply1", "What does the record say?");
    await before.ask("reply2", "Anything else?");
    const stored = await boundary(storage);
    expect(stored).toMatchObject({ maxTokens: budget });

    // A new process on the same database: the same budget reads the stored point and moves nothing.
    const restarted = service(storage, [{ text: "After the restart." }]);
    expect((await restarted.ask("reply3", "Still there?")).category).toBeUndefined();
    expect(textOf(restarted.scripted.prompts[0])).not.toContain("alpha beta gamma");
    expect(textOf(restarted.scripted.prompts[0])).toContain("Second answer.");
    expect(await boundary(storage)).toEqual(stored);

    // A larger budget ignores a point stored for another budget and counts again: the old turn fits now.
    const larger = service(storage, [{ text: "With more room." }], 100_000);
    await larger.ask("reply4", "And now?");
    expect(textOf(larger.scripted.prompts[0])).toContain("#48213");
    expect(toolIds(larger.scripted.prompts[0]).calls).toHaveLength(1);
    expect(toolIds(larger.scripted.prompts[0]).calls).toEqual(toolIds(larger.scripted.prompts[0]).results);

    // The retention sweep deletes the idle thread with its trim point; the next question starts empty.
    await storage.db.none(`update "${schema}"."mastra_threads" set "updatedAt" = now() - interval '40 days', "updatedAtZ" = now() - interval '40 days' where id = $1`, [memoryThreadId("thread1")]);
    const logs: Record<string, unknown>[] = [];
    await sweepMemory({ storage, sql: storage.db, schema, retentionDays: 30, turns: new Map() as Turns, log: (line) => { logs.push(line); } });
    expect(await boundary(storage)).toBeUndefined();
    const fresh = service(storage, [{ text: "A new thread." }]);
    await fresh.ask("reply5", "Starting over?");
    expect(textOf(fresh.scripted.prompts[0])).not.toContain("Second answer.");
    expect(textOf(fresh.scripted.prompts[0])).not.toContain("#48213");
    expect(await boundary(storage)).toBeUndefined();
  });

  it("remembers the newest 40 messages of a longer thread, in order", async () => {
    const { storage } = await stores.database();
    const memory = await storage.getStore("memory");
    const threadId = memoryThreadId("thread1");
    const resourceId = "rc-room-room1";
    const start = Date.now() - 60_000;
    await memory!.saveThread({ thread: { id: threadId, resourceId, title: "Synthetic thread", metadata: { roomId: "room1" }, createdAt: new Date(start), updatedAt: new Date(start) } });
    await memory!.saveMessages({
      messages: Array.from({ length: 50 }, (_, n) => ({
        id: randomUUID(), threadId, resourceId, role: n % 2 === 0 ? "user" as const : "assistant" as const, type: "v2", createdAt: new Date(start + n),
        content: { format: 2 as const, parts: [{ type: "text" as const, text: `Synthetic message ${String(n)}.` }] },
      })),
    });
    // A budget that fits all 50, so only the message cap decides what the model sees.
    const { ask, scripted } = service(storage, [{ text: "Latest answer." }], promptTokens());
    expect((await ask("reply1", "And the latest?")).category).toBeUndefined();
    expect(textOf(scripted.prompts[0]).match(/Synthetic message \d+\./g)).toEqual(Array.from({ length: 40 }, (_, n) => `Synthetic message ${String(n + 10)}.`));
  });

  it("refuses a question that alone does not fit, with no model call, a named failure and the turn released", async () => {
    const { storage } = await stores.database();
    const { ask, scripted } = service(storage, [{ text: "Never sent." }]);
    const asked = await ask("reply1", `Please read this: ${"zeta eta theta iota kappa ".repeat(3000)}`);
    expect(scripted.calls()).toBe(0);
    expect(asked.category).toBe("question too long");
    expect(asked.released).toBe(1);
    expect(asked.final).toMatchObject({ error: coreLines.questionTooLong });
    expect(asked.logged.find((line) => line["event"] === "failed")).toMatchObject({ category: "question too long", steps: 0 });
    // The same question fits the default budget: the refusal follows the budget, not a fixed length.
    const roomy = service(storage, [{ text: "Read it." }], promptTokens());
    expect((await roomy.ask("reply2", `Please read this: ${"zeta eta theta iota kappa ".repeat(3000)}`)).category).toBeUndefined();
    expect(roomy.scripted.calls()).toBe(1);
  });
});
