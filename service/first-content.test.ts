import { effectiveSet } from "./capabilities.ts";
import { InMemoryStore } from "@mastra/core/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgent } from "./agent.ts";
import { loadConfig, modelConfig, modelProviderOptions } from "./config.ts";
import { coreLines } from "./persona.ts";
import { answer } from "./run.ts";
import { testAccess } from "./test/ledger.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { answerLinkHosts } from "./tools/catalogue.ts";
import { teamTools } from "./tools/index.ts";

// T13, first content (#210): a model call that sends nothing before the
// first-content timeout gets one more call, and that is the step's last.
// This fixture exercises the OpenRouter model route selected by the test
// configuration, through Mastra's own provider with only fetch fake:
// keepalive comments and response metadata are what a real stream sends
// before content. Every text is synthetic.

const appUrl = "http://app.invalid/api/apps/public/app-id";
const secret = "synthetic-shared-value";
const completions = "https://openrouter.ai/api/v1/chat/completions";
const firstContentMs = 300;
const env = {
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: secret,
  AGENT_CORE_ROCKETCHAT_APP_URL: appUrl,
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
  AGENT_CORE_MODEL_RETRY_WAITS_SECONDS: "0.05,0.05,0.05",
};

afterEach(() => { vi.unstubAllGlobals(); });

const encoder = new TextEncoder();
const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
  id: "gen-synthetic", object: "chat.completion.chunk", created: 0, model: "openai/gpt-6-luna", provider: "Azure",
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...(finish === null ? {} : { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
});
const data = (item: unknown) => encoder.encode(`data: ${JSON.stringify(item)}\n\n`);
const done = encoder.encode("data: [DONE]\n\n");
const keepalive = encoder.encode(": OPENROUTER PROCESSING\n\n");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Reply = (signal: AbortSignal | undefined) => Response;

/** A server-sent stream that plays its parts in order, waiting where a part is a number of milliseconds; it stops when the request is aborted. */
function stream(parts: (Uint8Array | number)[], close = true): Reply {
  return (signal) => new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      // An object, so the abort listener's change is seen after each wait.
      const state = { open: true };
      signal?.addEventListener("abort", () => { if (state.open) { state.open = false; controller.error(new Error("aborted")); } }, { once: true });
      for (const part of parts) {
        if (!state.open) return;
        if (typeof part === "number") await pause(part);
        else controller.enqueue(part);
      }
      // A silent stream keeps sending keepalives until it is aborted.
      while (state.open && !close) { await pause(50); if (state.open as boolean) controller.enqueue(keepalive); }
      if (state.open) { state.open = false; controller.close(); }
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

const text = (words = "The thread asks about push notifications.") => stream([data(chunk({ role: "assistant", content: words }, null)), data(chunk({}, "stop")), done]);
/** Keepalive comments only: the transport is alive, the model sends nothing. */
const silent = stream([keepalive], false);
/** The role and response metadata, then nothing: metadata is not content. */
const metadataOnly = stream([data(chunk({ role: "assistant" }, null))], false);
/** Reasoning first, then text after more than the first-content timeout: reasoning is content. */
const reasoningFirst = stream([data(chunk({ role: "assistant", reasoning: "Thinking about the thread." }, null)), firstContentMs * 2, data(chunk({ content: "Reasoned answer." }, null)), data(chunk({}, "stop")), done]);
/** Text at once, then a pause longer than the timeout before the rest: a started call is not cut. */
const slowStarted = stream([data(chunk({ role: "assistant", content: "Part one," }, null)), firstContentMs * 2, data(chunk({ content: " part two." }, null)), data(chunk({}, "stop")), done]);
const threadRead = stream([data(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "rocketchat_thread_read", arguments: "{}" } }] }, null)), data(chunk({}, "tool_calls")), done]);
/** A busy response from the fixture's OpenRouter route arrives inside HTTP 200 (#257): the busy case ADR 0051's waits retry. */
const busy = stream([data({ error: { code: 429, message: "Synthetic upstream rate limit" }, user_id: "user_synthetic" })]);

/** Asks one question through answer() with these provider replies in order; counts every model request, thread read and the turn's release. */
async function ask(replies: Reply[], options: { deadlineMs?: number } = {}) {
  const bodies: Record<string, unknown>[] = [];
  const replies_: Record<string, unknown>[] = [];
  const logs: Record<string, unknown>[] = [];
  let threadReads = 0;
  const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    const body = typeof init?.body === "string" ? init.body : "";
    if (url === completions) {
      bodies.push(JSON.parse(body) as Record<string, unknown>);
      return Promise.resolve((replies[bodies.length - 1] ?? text())(init?.signal ?? undefined));
    }
    if (url === `${appUrl}/thread`) { threadReads += 1; return Promise.resolve(Response.json({ messages: [{ id: "m1", username: "jade", text: "Push notifications stopped" }] })); }
    if (url === `${appUrl}/reply`) { replies_.push(JSON.parse(body) as Record<string, unknown>); return Promise.resolve(Response.json({ ok: true })); }
    throw new Error(`unexpected request to ${url}`);
  };
  vi.stubGlobal("fetch", fetchImpl);
  const config = loadConfig(env);
  const team = loadTeam(teamsDir, "default-seat");
  const tools = ["rocketchat_thread_read"] as const;
  const agent = createAgent({ team, model: modelConfig(config), providerOptions: modelProviderOptions(config.model), storage: new InMemoryStore(), tools: teamTools([...tools], config, fetchImpl, testAccess()), maxSteps: 5, modelRetryWaitsMs: config.modelRetryWaitsMs, firstContentMs });
  let released = 0;
  const started = Date.now();
  const category = await answer({
    capabilities: effectiveSet({ ...team, tools: [...tools], dependencies: [] }), agent, appUrl, secret, fetch: fetchImpl, maxSteps: 5, deadlineMs: options.deadlineMs ?? 8000, log: (line) => { logs.push(line); }, flushMs: 0, retryDelaysMs: [], linkHosts: answerLinkHosts([...tools], config),
  }, { replyId: "reply1", roomId: "room1", threadId: "thread1", question: "What does this thread ask?", user: { id: "u1", username: "jade" } }, Date.now(), () => { released += 1; });
  return { category, elapsedMs: Date.now() - started, calls: bodies.length, models: bodies.map((body) => body["model"]), threadReads, released, final: replies_.at(-1), logs };
}

describe("a model call that sends nothing in time (#210)", () => {
  it("is given up at the first-content timeout and called once more, which answers", async () => {
    const asked = await ask([silent, text()]);
    expect(asked.calls).toBe(2);
    expect(asked.category).toBeUndefined();
    expect(asked.final?.["text"]).toContain("push notifications");
    expect(asked.logs.filter((line) => line["event"] === "model-retry")).toEqual([{ event: "model-retry", replyId: "reply1", threadId: "thread1", roomId: "room1", attempt: 1 }]);
    expect(asked.released).toBe(1);
  });

  it("ends after two silent calls with the named failure, the turn released, long before the run deadline", async () => {
    for (const quiet of [silent, metadataOnly]) {
      const asked = await ask([quiet, quiet, text()]);
      expect(asked.calls).toBe(2);
      expect(asked.category).toBe("model did not start");
      expect(asked.final).toMatchObject({ error: coreLines.modelDidNotStart });
      expect(asked.logs.find((line) => line["event"] === "failed")).toMatchObject({ category: "model did not start", errorClass: "MastraTimeoutError" });
      expect(asked.released).toBe(1);
      expect(asked.elapsedMs).toBeLessThan(4000);
    }
  });

  it("does not cut a call whose first content is reasoning or text, however slow the rest", async () => {
    for (const started of [reasoningFirst, slowStarted]) {
      const asked = await ask([started]);
      expect(asked.calls).toBe(1);
      expect(asked.category).toBeUndefined();
      expect(asked.logs.filter((line) => line["event"] === "model-retry")).toEqual([]);
    }
  });

  it("is the step's last retry: no busy retry after a silent one, and no silent retry after a busy one", async () => {
    const silentThenBusy = await ask([silent, busy, text()]);
    expect(silentThenBusy.calls).toBe(2);
    expect(silentThenBusy.category).toBe("provider error");
    const busyThenSilent = await ask([busy, silent, text()]);
    expect(busyThenSilent.calls).toBe(2);
    expect(busyThenSilent.category).toBe("model did not start");
    // A busy provider alone keeps its configured waits (ADR 0051).
    const busyOnly = await ask([busy, busy, text()]);
    expect(busyOnly.calls).toBe(3);
    expect(busyOnly.category).toBeUndefined();
  });

  it("after a completed tool call, retries only the silent step and never runs the tool again", async () => {
    const asked = await ask([threadRead, silent, silent, text()]);
    expect(asked.threadReads).toBe(1);
    expect(asked.calls).toBe(3);
    expect(asked.category).toBe("model did not start");
    expect(asked.released).toBe(1);
    // A fresh step gets its own retry: a silence after the tool step is answered on its one retry.
    const answered = await ask([threadRead, silent, text()]);
    expect(answered.threadReads).toBe(1);
    expect(answered.calls).toBe(3);
    expect(answered.category).toBeUndefined();
  });
});
