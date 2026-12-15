import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createAgent } from "./agent.ts";
import { promptCacheKey } from "./config.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { scriptedModel } from "./test/fake-model.ts";

// Per-route prompt caching at the createAgent / Mastra InputProcessor boundary:
// - "off" (default) sends no cacheControl or promptCacheKey;
// - "ephemeral" marks ONLY the static system prompt message (never user
//   messages, recalled thread history, assistant replies, or tool results);
// - "auto" on OpenAI sends a scoped non-PII promptCacheKey (team, routeId, agentId).

const baseTeam = loadTeam(teamsDir, "default-seat");

const lookupTool = createTool({
  id: "synthetic_lookup",
  description: "Returns synthetic fixture text.",
  inputSchema: z.object({ query: z.string() }),
  execute: () => Promise.resolve({ note: "synthetic tool output with no cache breakpoint" }),
});

describe("createAgent per-route prompt caching", () => {
  it("emits no cacheControl or promptCacheKey when promptCaching is omitted or off", async () => {
    const scripted = scriptedModel([{ text: "Synthetic reply." }]);
    const agent = createAgent({
      team: baseTeam,
      model: scripted.model as unknown as MastraModelConfig,
      routeId: "openrouter/anthropic/claude-sonnet-4-5",
      providerOptions: { openrouter: { provider: { data_collection: "deny", zdr: true } } },
      storage: new InMemoryStore(),
      tools: {},
      maxSteps: 1,
    });
    const stream = await agent.stream("Synthetic user turn.", { maxSteps: 1 });
    expect(await stream.text).toBe("Synthetic reply.");
    expect(JSON.stringify(scripted.prompts)).not.toContain("cacheControl");
    expect(scripted.providerOptions[0]).toEqual({ openrouter: { provider: { data_collection: "deny", zdr: true } } });
  });

  it("attaches ephemeral cacheControl only to the static system prompt across tool steps and recalled turns on OpenRouter Anthropic", async () => {
    const scripted = scriptedModel([
      { toolCalls: [{ name: "synthetic_lookup", input: { query: "status" } }] },
      { text: "Turn one answer." },
      { text: "Turn two answer." },
    ]);
    const storage = new InMemoryStore();
    const agent = createAgent({
      team: baseTeam,
      model: scripted.model as unknown as MastraModelConfig,
      routeId: "openrouter/anthropic/claude-sonnet-4-5",
      promptCaching: "ephemeral",
      providerOptions: { openrouter: { provider: { data_collection: "deny", zdr: true } } },
      storage,
      tools: { synthetic_lookup: lookupTool },
      maxSteps: 3,
    });
    const memory = { thread: "rc-thread-synthetic-1", resource: "rc-room-synthetic-1" };
    expect(await (await agent.stream("First question from user-99.", { maxSteps: 3, memory })).text).toBe("Turn one answer.");
    expect(await (await agent.stream("Second question in same thread.", { maxSteps: 3, memory })).text).toBe("Turn two answer.");
    expect(scripted.prompts).toHaveLength(3);
    for (const rawPrompt of scripted.prompts) {
      const messages = rawPrompt as { role: string; providerOptions?: Record<string, unknown> }[];
      const systemMessages = messages.filter((m) => m.role === "system");
      expect(systemMessages.length).toBeGreaterThanOrEqual(1);
      expect(systemMessages[0]?.providerOptions?.["openrouter"]).toEqual({ cacheControl: { type: "ephemeral" } });
      // Every non-system message (user, assistant, tool, recalled history) carries ZERO cacheControl.
      for (const nonSystem of messages.filter((m) => m.role !== "system")) {
        expect(JSON.stringify(nonSystem)).not.toContain("cacheControl");
      }
    }
    expect(scripted.providerOptions[0]).toEqual({ openrouter: { provider: { data_collection: "deny", zdr: true } } });

    // Unsupported routes (such as direct anthropic with custom url) emit no cacheControl even if ephemeral is passed.
    const direct = scriptedModel([{ text: "Direct reply." }]);
    const directAgent = createAgent({
      team: baseTeam,
      model: direct.model as unknown as MastraModelConfig,
      routeId: "anthropic/claude-sonnet-4-5",
      routeUrl: "https://api.anthropic.com/v1",
      promptCaching: "ephemeral",
      storage: new InMemoryStore(),
      tools: {},
      maxSteps: 1,
    });
    expect(await (await directAgent.stream("Synthetic direct question.", { maxSteps: 1 })).text).toBe("Direct reply.");
    expect(JSON.stringify(direct.prompts)).not.toContain("cacheControl");
  });

  it("passes a scoped non-PII promptCacheKey on OpenAI auto routes that varies by agentId and never leaks user or room ids", async () => {
    const runFor = async (agentId: string) => {
      const scripted = scriptedModel([{ text: "Synthetic OpenAI reply." }]);
      const agent = createAgent({
        team: { ...baseTeam, agent: { ...baseTeam.agent, id: agentId } },
        model: scripted.model as unknown as MastraModelConfig,
        routeId: "openai/gpt-6-luna",
        promptCaching: "auto",
        storage: new InMemoryStore(),
        tools: {},
        maxSteps: 1,
      });
      await (await agent.stream("Question from user-secret-42 in room-secret-7.", {
        maxSteps: 1,
        memory: { thread: "rc-thread-secret-7", resource: "rc-room-secret-7" },
      })).text;
      return scripted;
    };
    const alpha = await runFor("agent-alpha");
    const beta = await runFor("agent-beta");
    const optsA = alpha.providerOptions[0] as { openai?: { promptCacheKey?: string } } | undefined;
    const optsB = beta.providerOptions[0] as { openai?: { promptCacheKey?: string } } | undefined;
    expect(optsA?.openai?.promptCacheKey).toBe(promptCacheKey(baseTeam.name, "openai/gpt-6-luna", "agent-alpha"));
    expect(optsB?.openai?.promptCacheKey).toBe(promptCacheKey(baseTeam.name, "openai/gpt-6-luna", "agent-beta"));
    expect(optsA?.openai?.promptCacheKey).not.toBe(optsB?.openai?.promptCacheKey);
    expect(JSON.stringify(optsA)).not.toContain("user-secret-42");
    expect(JSON.stringify(optsA)).not.toContain("room-secret-7");
    expect(JSON.stringify(alpha.prompts)).not.toContain("cacheControl");
  });
});

// Agent construction boundary for per-agent memoryEnabled (Slice E):
// memoryEnabled: false omits Mastra Memory completely, while omitted or true attaches it.

describe("createAgent memoryEnabled", () => {
  it("attaches Mastra Memory by default and when memoryEnabled is true, and omits it when memoryEnabled is false", async () => {
    const storage = new InMemoryStore();
    await storage.init();
    const model = scriptedModel([{ text: "ok" }]).model as unknown as MastraModelConfig;

    const defaultAgent = createAgent({ team: baseTeam, model, storage, tools: {}, maxSteps: 3, today: () => "2026-12-08" });
    expect(await defaultAgent.getMemory()).toBeDefined();

    const enabledAgent = createAgent({ team: baseTeam, model, storage, tools: {}, maxSteps: 3, memoryEnabled: true, today: () => "2026-12-08" });
    expect(await enabledAgent.getMemory()).toBeDefined();

    const noMemoryAgent = createAgent({ team: baseTeam, model, storage, tools: {}, maxSteps: 3, memoryEnabled: false, today: () => "2026-12-08" });
    expect(await noMemoryAgent.getMemory()).toBeUndefined();
  });
});
