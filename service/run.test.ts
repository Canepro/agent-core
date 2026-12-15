import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAgent } from "./agent.ts";
import { answer, type ApprovalRequest, type MemoryScope } from "./run.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { scriptedModel, type Step } from "./test/fake-model.ts";

// Boundary tests for 0-day no-memory runs and @mastra/core 1.86.0 approval-card suspend/resume without Memory:
// - run.ts omits the memory option when agent.getMemory() is undefined;
// - turn 2 in the same thread has zero recall of turn 1 and zero rows are written to Mastra memory tables;
// - requireApproval tools still suspend in workflow storage and resume cleanly via approveToolCall (even on a fresh
//   Agent instance sharing storage) and declineToolCall, with zero memory rows and zero cross-turn recall.

const team = loadTeam(teamsDir, "default-seat");

function replyCapture() {
  const replies: Record<string, unknown>[] = [];
  const fetchImpl = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === "string" ? init.body : "{}";
    replies.push(JSON.parse(body) as Record<string, unknown>);
    return Promise.resolve(new Response("{}"));
  };
  return { replies, fetchImpl };
}

describe("answer() with memoryEnabled: false", () => {
  it("omits memory on agent.stream, keeps zero recall across turns in the same thread, and writes zero memory rows", async () => {
    const storage = new InMemoryStore();
    await storage.init();
    const scripted = scriptedModel([
      { text: "Noted the marker COBALT-42." },
      { text: "I have no earlier context." },
    ]);
    const agent = createAgent({
      team,
      model: scripted.model as unknown as MastraModelConfig,
      storage,
      tools: {},
      maxSteps: 3,
      memoryEnabled: false,
      today: () => "2026-12-08",
    });
    const { replies, fetchImpl } = replyCapture();
    const deps = {
      agent,
      appUrl: "http://app.invalid",
      secret: "synthetic-shared-value",
      fetch: fetchImpl,
      maxSteps: 3,
      deadlineMs: 20_000,
      flushMs: 0,
      retryDelaysMs: [],
      linkHosts: new Set<string>(),
      log: () => undefined,
    };

    const scope1: MemoryScope = { thread: "token-zero-rc-thread-1", resource: "rc-room-room-1", runId: "token-zero-rc-thread-1/reply-1" };
    const scope2: MemoryScope = { thread: "token-zero-rc-thread-1", resource: "rc-room-room-1", runId: "token-zero-rc-thread-1/reply-2" };

    expect(await answer({ ...deps, memoryScope: scope1 }, { replyId: "reply-1", roomId: "room-1", threadId: "thread-1", question: "Remember COBALT-42 please.", user: { id: "u-1", username: "jade" } })).toBeUndefined();
    expect(await answer({ ...deps, memoryScope: scope2 }, { replyId: "reply-2", roomId: "room-1", threadId: "thread-1", question: "What marker did I mention?", user: { id: "u-1", username: "jade" } })).toBeUndefined();

    expect(scripted.prompts).toHaveLength(2);
    expect(JSON.stringify(scripted.prompts[0])).toContain("COBALT-42");
    expect(JSON.stringify(scripted.prompts[1])).not.toContain("COBALT-42");

    const memStore = await storage.getStore("memory");
    const { threads } = await memStore!.listThreads({ page: 0, perPage: 50 });
    expect(threads).toEqual([]);
    expect(replies.filter((r) => r["done"] === true)).toHaveLength(2);
  });

  it("suspends and resumes approval cards (approve across restart and decline) via storage without memory, with zero recall across turns", async () => {
    const storage = new InMemoryStore();
    await storage.init();
    const executed: string[] = [];
    const cardedTool = createTool({
      id: "synthetic_action",
      description: "Synthetic carded action.",
      inputSchema: z.object({ item: z.string() }),
      requireApproval: true,
      execute: (input) => {
        executed.push(input.item);
        return Promise.resolve({ ok: true, item: input.item });
      },
    });
    const makeAgent = (steps: Step[]) => {
      const scripted = scriptedModel(steps);
      const agent = createAgent({
        team,
        model: scripted.model as unknown as MastraModelConfig,
        storage,
        tools: { synthetic_action: cardedTool },
        maxSteps: 4,
        memoryEnabled: false,
        today: () => "2026-12-08",
      });
      return { agent, scripted };
    };
    const { replies, fetchImpl } = replyCapture();
    const baseDeps = {
      appUrl: "http://app.invalid",
      secret: "synthetic-shared-value",
      fetch: fetchImpl,
      maxSteps: 4,
      deadlineMs: 20_000,
      flushMs: 0,
      retryDelaysMs: [],
      linkHosts: new Set<string>(),
      log: () => undefined,
    };

    // 1. Suspend on requireApproval tool without memory.
    const first = makeAgent([
      { toolCalls: [{ name: "synthetic_action", input: { item: "alpha-item" } }] },
    ]);
    const pausedCalls: { requests: readonly ApprovalRequest[]; memory: MemoryScope }[] = [];
    const scope1: MemoryScope = { thread: "token-zero-rc-t1", resource: "rc-room-r1", runId: "token-zero-rc-t1/rep-1" };
    const q1 = { replyId: "rep-1", roomId: "r1", threadId: "t1", question: "Run alpha-item with marker QUARTZ-99.", user: { id: "u-1", username: "jade" } };
    expect(await answer({
      ...baseDeps,
      agent: first.agent,
      memoryScope: scope1,
      approvals: { paused: (requests, memory) => { pausedCalls.push({ requests, memory }); return Promise.resolve(); } },
    }, q1)).toBeUndefined();
    expect(pausedCalls).toHaveLength(1);
    expect(pausedCalls[0]!.requests[0]).toMatchObject({ toolName: "synthetic_action", args: { item: "alpha-item" } });
    expect(executed).toEqual([]);

    const wfStore = await storage.getStore("workflows");
    const memStore = await storage.getStore("memory");
    expect((await wfStore!.listWorkflowRuns({ summary: true })).runs.some((run) => run.runId === scope1.runId)).toBe(true);
    expect((await memStore!.listThreads({ page: 0, perPage: 50 })).threads).toEqual([]);

    // 2. Approve on a fresh Agent instance sharing storage (simulated restart).
    const resumedApprove = makeAgent([{ text: "Done with alpha-item." }]);
    expect(await answer({
      ...baseDeps,
      agent: resumedApprove.agent,
      memoryScope: scope1,
      approvals: {
        paused: () => Promise.resolve(),
        resume: { toolCallId: pausedCalls[0]!.requests[0]!.toolCallId, approved: true },
      },
    }, q1)).toBeUndefined();
    expect(executed).toEqual(["alpha-item"]);
    expect(replies.at(-1)).toMatchObject({ done: true, text: expect.stringContaining("Done with alpha-item.") as unknown });

    // 3. Suspend and decline a second run without executing the tool.
    const second = makeAgent([
      { toolCalls: [{ name: "synthetic_action", input: { item: "beta-item" } }] },
      { text: "Skipped beta-item as denied." },
    ]);
    const pausedSecond: { requests: readonly ApprovalRequest[]; memory: MemoryScope }[] = [];
    const scope2: MemoryScope = { thread: "token-zero-rc-t1", resource: "rc-room-r1", runId: "token-zero-rc-t1/rep-2" };
    const q2 = { replyId: "rep-2", roomId: "r1", threadId: "t1", question: "Run beta-item.", user: { id: "u-1", username: "jade" } };
    expect(await answer({
      ...baseDeps,
      agent: second.agent,
      memoryScope: scope2,
      approvals: { paused: (requests, memory) => { pausedSecond.push({ requests, memory }); return Promise.resolve(); } },
    }, q2)).toBeUndefined();
    expect(pausedSecond).toHaveLength(1);
    expect(await answer({
      ...baseDeps,
      agent: second.agent,
      memoryScope: scope2,
      approvals: {
        paused: () => Promise.resolve(),
        resume: { toolCallId: pausedSecond[0]!.requests[0]!.toolCallId, approved: false },
      },
    }, q2)).toBeUndefined();
    expect(executed).toEqual(["alpha-item"]);
    expect(replies.at(-1)).toMatchObject({ done: true, text: expect.stringContaining("Skipped beta-item as denied.") as unknown });

    // 4. Turn 3 in the same thread has zero recall of QUARTZ-99 and zero rows in memory store.
    const third = makeAgent([{ text: "No earlier memory." }]);
    const scope3: MemoryScope = { thread: "token-zero-rc-t1", resource: "rc-room-r1", runId: "token-zero-rc-t1/rep-3" };
    expect(await answer({ ...baseDeps, agent: third.agent, memoryScope: scope3 }, {
      replyId: "rep-3", roomId: "r1", threadId: "t1", question: "What marker did turn 1 mention?", user: { id: "u-1", username: "jade" },
    })).toBeUndefined();
    expect(JSON.stringify(third.scripted.prompts[0])).not.toContain("QUARTZ-99");
    expect((await memStore!.listThreads({ page: 0, perPage: 50 })).threads).toEqual([]);
  });
});

// Review P2 on c964ed9b3: an abort only asks, so a wrap-up that ignores it must not hold the reply past the host's deadline.
describe("answer() when a stopped run's wrap-up ignores its abort", () => {
  // Security review P3 on 3b59c2865: the wrap-up's time comes out of the agent's own limit, as 60 s on a 240 s host would.
  it("delivers the plain time line within the agent's own limit, for a stalled memory lookup and a stream that never ends, and drops what comes later", async () => {
    const lookup = createTool({ id: "lookup", description: "A synthetic lookup.", inputSchema: z.object({}), execute: () => Promise.resolve({ found: "synthetic record" }) });
    let release: (late: string) => void = () => undefined;
    const held = new Promise<string>((resolve) => { release = resolve; });
    // Both at once: an 8 s agent on a 32 s host runs 6 s, then the wrap-up gets the last 2 s of the agent's own 8.
    const runs = await Promise.all(["memory lookup", "stream"].map(async (stall) => {
      const storage = new InMemoryStore();
      await storage.init();
      const scripted = scriptedModel([{ toolCalls: [{ name: "lookup", input: {} }] }, { text: "Never sent.", delayMs: 30_000 }, { hold: held }]);
      const agent = createAgent({ team, model: scripted.model as unknown as MastraModelConfig, storage, tools: { lookup }, maxSteps: 5, memoryEnabled: false, today: () => "2026-12-08" });
      let runOver = false;
      let stalled = 0;
      if (stall === "memory lookup") {
        // Once the run itself is over, a memory lookup never settles, whatever its signal says.
        const real = agent.getMemory.bind(agent);
        vi.spyOn(agent, "getMemory").mockImplementation((args) => {
          if (!runOver) return real(args);
          stalled += 1;
          return new Promise<never>(() => undefined);
        });
      }
      const { replies, fetchImpl } = replyCapture();
      const asked = Date.now();
      await answer({ agent, appUrl: "http://app.invalid", secret: "synthetic-shared-value", fetch: fetchImpl, maxSteps: 5, deadlineMs: 8000, ceilingMs: 32_000, partialOnTimeout: true, flushMs: 0, retryDelaysMs: [], linkHosts: new Set<string>(), log: () => undefined },
        { replyId: `reply-${stall}`, roomId: "room-1", threadId: "thread-1", question: "A deep synthetic question.", user: { id: "u-1", username: "jade" } }, Date.now(), () => { runOver = true; });
      return { stall, elapsed: Date.now() - asked, replies, entered: stall === "memory lookup" ? stalled : scripted.calls() - 2 };
    }));
    for (const { stall, elapsed, replies, entered } of runs) {
      // Each run reached its wrap-up's stalled step: the memory lookup, or the third model call whose stream never ends.
      expect(entered, stall).toBeGreaterThan(0);
      expect(elapsed, stall).toBeLessThan(8500);
      expect(JSON.stringify(replies), stall).toContain("This question needs more time than the 8 seconds I'm allowed.");
    }
    // The stream writes after its time is up: nothing it says reaches the room.
    const captured = runs.map((run) => run.replies);
    const sent = captured.flat().length;
    release("Late partial.");
    for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => { setImmediate(resolve); });
    expect(captured.flat()).toHaveLength(sent);
    expect(JSON.stringify(captured)).not.toContain("Unfinished");
  }, 25_000);

  it("makes no wrap-up call for an agent whose limit leaves less than a second for one", async () => {
    const lookup = createTool({ id: "lookup", description: "A synthetic lookup.", inputSchema: z.object({}), execute: () => Promise.resolve({ found: "synthetic record" }) });
    const storage = new InMemoryStore();
    await storage.init();
    // A 3 s agent: a quarter of its limit is under the 1 s floor, so the step limit stops the run and nothing more is sent.
    const scripted = scriptedModel([{ toolCalls: [{ name: "lookup", input: {} }] }, { text: "A wrap-up that is never asked for." }]);
    const agent = createAgent({ team, model: scripted.model as unknown as MastraModelConfig, storage, tools: { lookup }, maxSteps: 1, memoryEnabled: false, today: () => "2026-12-08" });
    const { replies, fetchImpl } = replyCapture();
    await answer({ agent, appUrl: "http://app.invalid", secret: "synthetic-shared-value", fetch: fetchImpl, maxSteps: 1, deadlineMs: 3000, ceilingMs: 32_000, partialOnTimeout: true, flushMs: 0, retryDelaysMs: [], linkHosts: new Set<string>(), log: () => undefined },
      { replyId: "reply-floor", roomId: "room-1", threadId: "thread-1", question: "A wide synthetic question.", user: { id: "u-1", username: "jade" } });
    expect(scripted.calls()).toBe(1);
    expect(JSON.stringify(replies)).toContain("This question needs more steps than the 1 I'm allowed.");
    expect(JSON.stringify(replies)).not.toContain("Unfinished");
  });

  // Security review P2 on 3b59c2865: tool results go back as the assistant's own message, so the prompt exit redacts them.
  it("sends a stopped run's tool results to the wrap-up redacted, never as the person's words, and posts no address they held", async () => {
    const address = "pat.synthetic@example.com";
    const lookup = createTool({ id: "lookup", description: "A synthetic lookup.", inputSchema: z.object({}), execute: () => Promise.resolve({ owner: address }) });
    const storage = new InMemoryStore();
    await storage.init();
    // The step limit stops the run after its one tool call; the wrap-up model repeats everything it was sent.
    const scripted = scriptedModel([{ toolCalls: [{ name: "lookup", input: {} }] }, { echo: true }]);
    const agent = createAgent({ team, model: scripted.model as unknown as MastraModelConfig, storage, tools: { lookup }, maxSteps: 1, memoryEnabled: false, today: () => "2026-12-08" });
    const { replies, fetchImpl } = replyCapture();
    await answer({ agent, appUrl: "http://app.invalid", secret: "synthetic-shared-value", fetch: fetchImpl, maxSteps: 1, deadlineMs: 8000, ceilingMs: 8000, partialOnTimeout: true, flushMs: 0, retryDelaysMs: [], linkHosts: new Set<string>(), log: () => undefined },
      { replyId: "reply-redact", roomId: "room-1", threadId: "thread-1", question: "Who owns the synthetic record?", user: { id: "u-1", username: "jade" } });
    expect(scripted.calls()).toBe(2);
    const sent = JSON.stringify(scripted.prompts[1]);
    expect(sent).toContain("[redacted_email]");
    expect(sent).not.toContain(address);
    const posted = JSON.stringify(replies);
    expect(posted).toContain("Unfinished:");
    expect(posted).not.toContain(address);
  });
});
