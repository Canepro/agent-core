import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { LocalSkillSource, Workspace } from "@mastra/core/workspace";
import type { IHttp, ILogger, IModify, IPersistence, IRead } from "@rocket.chat/apps-engine/definition/accessors";
import type { IApiEndpointInfo, IApiRequest, IApiResponse } from "@rocket.chat/apps-engine/definition/api";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { updateEndpoint } from "../../tools/token-app/src/update.ts";
import { createAgent } from "../agent.ts";
import { checkAnswer, type ToolResult } from "../checks.ts";
import { connectorToolId, connectorToolLabel } from "../connectors/tool-id.ts";
import { relaySigner } from "../consumers/rocketchat-token.ts";
import { sendReply } from "../reply.ts";
import { answer } from "../run.ts";
import { formatAnswerReply } from "../run-reply.ts";
import { seal } from "../secrets/types.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { testAccess } from "../test/ledger.ts";
import { scriptedModel, type Step } from "../test/fake-model.ts";
import { fakeRocketChat, token, tokenTestTeam } from "../test/token-agent.ts";
import { answerLinkHosts } from "../tools/catalogue.ts";
import { docsHosts, docsTools } from "../tools/docs.ts";
import { teamTools } from "../tools/index.ts";
import type { Fetch } from "../tools/http.ts";
import { weatherAttribution } from "../tools/weather.ts";
import { type WeatherCard, weatherCardPlainSummary } from "../weather-card.ts";
import { askedLine, openingMessage } from "./blocks.ts";
import { agentConnectors, type TokenConnectors } from "./connectors.ts";
import { openLive, type SocketFactory } from "./ddp.ts";
import { maxUpdateBytes, relayUpdater, type RelayUpdate, type Update } from "./relay-update.ts";
import { turnSink } from "./reply-sink.ts";
import { TokenRefused, type RocketChatTransport } from "./transport.ts";

// The token agent's live connection and its one live answer message, each at
// its own boundary: a scripted socket for the connection, and a recording
// transport and relay for the message. All ids, hosts and text are synthetic.

/** Flushes pending promise continuations without any wall-clock sleep. */
async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 32; i += 1) await Promise.resolve();
}

/** Waits for queued surface writes and any follow-up kick scheduled in their finally handlers. */
async function drain(sink: { settled(): Promise<void> }): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await sink.settled();
    await Promise.resolve();
  }
}

/** The fake workspace's socket, counting the listeners each connection holds. */
function counted(factory: SocketFactory) {
  let listeners = 0;
  const socket: SocketFactory = (url) => {
    const inner = factory(url);
    return { ...inner, send: (data) => { inner.send(data); }, close: (code) => { inner.close(code); },
      addEventListener: (type, listener) => { listeners += 1; inner.addEventListener(type, listener); },
      removeEventListener: (type, listener) => { listeners -= 1; inner.removeEventListener(type, listener); } };
  };
  return { socket, listeners: () => listeners };
}

describe("the live connection", () => {
  const login = () => [{ resume: token }];
  it("gives up an opening that never completes by its deadline, removes its listeners, and never reports it closed", async () => {
    vi.useFakeTimers();
    try {
      let closedSocket = false;
      const silent = counted(() => ({ send: () => undefined, close: () => { closedSocket = true; }, addEventListener: () => undefined, removeEventListener: () => undefined }));
      const closed: string[] = [];
      const opening = openLive({ url: "http://rc.invalid", login, socket: silent.socket, handshakeMs: 30 }, { message: () => undefined, closed: (reason) => { closed.push(reason); } });
      const rejected = expect(opening).rejects.toThrow("live-connect-failed");
      await vi.advanceTimersByTimeAsync(30);
      await rejected;
      expect([silent.listeners(), closedSocket, closed]).toEqual([0, true, []]);
    } finally { vi.useRealTimers(); }
  });

  it("reports an open connection closed exactly once, and a refused login never, with no listener left either way", async () => {
    const rc = fakeRocketChat();
    const sockets = counted(rc.socket);
    const closed: string[] = [];
    let markClosed: () => void = () => undefined;
    const closedOnce = new Promise<void>((resolve) => { markClosed = resolve; });
    const live = await openLive({ url: "http://rc.invalid", login, socket: sockets.socket, pingMs: 60_000 }, { message: () => undefined, closed: (reason) => { closed.push(reason); markClosed(); } });
    rc.dropLive();
    await closedOnce;
    live.close();
    await drainMicrotasks();
    expect([closed, sockets.listeners()]).toEqual([["closed"], 0]);
    rc.deactivate();
    await expect(openLive({ url: "http://rc.invalid", login, socket: sockets.socket }, { message: () => undefined, closed: (reason) => { closed.push(reason); } })).rejects.toBeInstanceOf(TokenRefused);
    expect([closed, sockets.listeners()]).toEqual([["closed"], 0]);
  });
});

const hosts = new Set(["docs.example.invalid"]);

/** One answer's sink over a recording transport and relay; `relay: "down"` refuses every update. */
function surface(options: { relay?: "up" | "down" | "slow" | RelayUpdate; flushMs?: number; maxEdits?: number; heartbeatMs?: number; header?: string; replyId?: string; linkHosts?: ReadonlySet<string> } = {}) {
  const updates: Update[] = [], edits: string[] = [], sent: { rid: string; tmid?: string | undefined; msg: string }[] = [];
  let release: () => void = () => undefined;
  let markStarted: () => void = () => undefined;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  const firstStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  const transport = {
    update: (edit: { text: string }) => { edits.push(edit.text); return Promise.resolve(); },
    send: (message: { rid: string; tmid?: string; msg: string }) => { sent.push(message); return Promise.resolve({ id: "fallback-1" }); },
    getMessage: () => Promise.resolve({ msg: edits.at(-1) ?? "" }),
  } as unknown as RocketChatTransport;
  const relay: RelayUpdate | undefined = typeof options.relay === "function" ? options.relay : options.relay === undefined ? undefined : async (update: Update) => {
    if (options.relay === "down") throw new Error("relay-update-503");
    if (options.relay === "slow" && updates.length === 0) { markStarted(); await slow; }
    updates.push(update);
  };
  const controller = new AbortController();
  const replyId = options.replyId ?? "reply1";
  const sink = turnSink({
    transport, agentId: "buddy-token", roomId: "room1", replyId, tmid: "thread1", header: options.header, relay, relayAppId: "relay-app", botUserId: "bot-buddy",
    retry: true, linkHosts: options.linkHosts ?? hosts, working: "Thinking…", flushMs: options.flushMs ?? 0, maxEdits: options.maxEdits ?? 50, heartbeatMs: options.heartbeatMs ?? 60_000,
    signal: controller.signal, onTokenRefused: () => undefined,
  });
  const deps = { appUrl: sink.appUrl, secret: sink.secret, fetch: sink.fetch, log: () => undefined };
  const final = (text: string, rich: { answer: string; drafts?: string[]; sources?: { text: string; label?: string; url?: string }[]; context: string; weatherCard?: WeatherCard }) =>
    sendReply(deps, replyId, { text, done: true, rich: { drafts: [], sources: [], ...rich } });
  return { sink, deps, updates, edits, sent, controller, final, release, firstStarted };
}
/** A draft through the final answer's own checks, with itself as the turn's evidence so a cited link is not unverified. */
const draftOf = (text: string) => () => checkAnswer(text, [], text, hosts);

/** Real updateEndpoint paired with a fake message store to model client-timeout / server-retained mutations. */
function relayHarness(mode: "in-lock" | "before-lock" | "direct") {
  const relaySecret = "synthetic-synthetic-synthetic-synthetic";
  const quiet = () => undefined;
  const endpoint = updateEndpoint(() => ({ debug: quiet, info: quiet, warn: quiet, error: quiet }) as unknown as ILogger);
  const state = { text: "Thinking…", blocks: [] as Record<string, unknown>[], parseUrls: true };
  const committed: string[] = [];
  const sizes: number[] = [];
  let enteredFirst: () => void = () => undefined;
  let releaseFirst: () => void = () => undefined;
  const firstInFinish = new Promise<void>((resolve) => { enteredFirst = resolve; });
  const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let finishCalls = 0;
  const builder = {
    // A token agent's account as an Agents page bot: the bot role, as update.ts requires.
    getSender: () => ({ id: "bot-buddy", type: "bot", roles: ["bot"] }),
    getRoom: () => ({ id: "room1" }),
    getThreadId: () => "thread1",
    setText(text: string) { state.text = text; return builder; },
    setBlocks(blocks: Record<string, unknown>[]) { state.blocks = blocks; return builder; },
    setParseUrls(value: boolean) { state.parseUrls = value; return builder; },
  };
  const read = {
    getEnvironmentReader: () => ({ getSettings: () => ({ getValueById: (id: string) => Promise.resolve(id === "relay_secret" ? relaySecret : undefined) }) }),
    getUserReader: () => ({ getAppUser: () => Promise.resolve({ id: "relay-bot" }) }),
  } as unknown as IRead;
  const modify = {
    getUpdater: () => ({
      message: (id: string) => id === "reply1" ? Promise.resolve(builder) : Promise.reject(new Error("no such message")),
      finish: async () => {
        finishCalls += 1;
        const text = state.text;
        if (mode === "in-lock" && finishCalls === 1) { enteredFirst(); await holdFirst; }
        committed.push(text);
      },
    }),
  } as unknown as IModify;
  const invoke = (headers: Record<string, string>, raw: string): Promise<IApiResponse> => {
    if (endpoint.post === undefined) throw new Error("missing post handler");
    return endpoint.post({ headers, content: raw } as unknown as IApiRequest, {} as IApiEndpointInfo, read, modify, {} as IHttp, {} as IPersistence);
  };
  let calls = 0;
  let retainedServerCall: Promise<IApiResponse> | undefined;
  let deliverDelayed: (() => Promise<IApiResponse>) | undefined;
  const fetchImpl: Fetch = async (_input, init) => {
    calls += 1;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const raw = typeof init?.body === "string" ? init.body : "";
    sizes.push(Buffer.byteLength(raw, "utf8"));
    if (calls === 1 && mode === "in-lock") {
      retainedServerCall = invoke(headers, raw);
      await firstInFinish;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    if (calls === 1 && mode === "before-lock") {
      deliverDelayed = () => invoke(headers, raw);
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    const response = await invoke(headers, raw);
    return new Response(JSON.stringify(response.content ?? {}), { status: response.status, headers: { "content-type": "application/json" } });
  };
  const relay = relayUpdater({ url: "http://relay.invalid/update", agentId: "buddy-token", botUserId: "bot-buddy", sign: relaySigner(seal(relaySecret)), fetch: fetchImpl });
  return { relay, state, committed, sizes, releaseFirst, getRetained: () => retainedServerCall, getDelayed: () => deliverDelayed };
}

describe("one live answer message", () => {
  it("shows a draft only once it passes the answer checks, holding the last clean one meanwhile", async () => {
    const s = surface({ relay: "up" });
    s.sink.live.step({ id: "writing", title: "Writing the answer…", done: false });
    s.sink.live.draft(draftOf("First clean part."));
    await drain(s.sink);
    expect(s.updates.some((update) => update.msg.includes("First clean part."))).toBe(true);
    // A link off the team's hosts and an image: checkAnswer disarms them, so this draft is held back whole.
    s.sink.live.draft(draftOf("First clean part. See [this](https://elsewhere.invalid/x) ![pic](https://images.invalid/p.png)"));
    await drain(s.sink);
    s.sink.live.draft(draftOf("First clean part. Then [the docs](https://docs.example.invalid/a)."));
    await drain(s.sink);
    expect(s.updates.some((update) => update.msg.includes("the docs"))).toBe(true);
    const shown = JSON.stringify(s.updates);
    expect(shown).not.toMatch(/elsewhere\.invalid|images\.invalid|!\[/);
    expect(s.sink.counts().held).toBeGreaterThan(0);
    expect(s.updates.every((update) => update.messageId === "reply1" && update.roomId === "room1" && update.threadId === "thread1")).toBe(true);
  });

  it("keeps the elapsed time moving while a step is slow, and stops at maxEdits until the final reply, which always lands", async () => {
    vi.useFakeTimers();
    try {
      const s = surface({ relay: "up", heartbeatMs: 20, maxEdits: 4 });
      s.sink.live.step({ id: "tool-1", title: "Searching the docs…", done: false });
      await drain(s.sink);
      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(20);
        await drain(s.sink);
      }
      await vi.advanceTimersByTimeAsync(60);
      await drain(s.sink);
      expect(s.updates).toHaveLength(4);
      expect(s.updates.map((update) => update.seq)).toEqual([1, 2, 3, 4]);
      expect(s.updates.every((update) => (update.blocks[0] as { type: string; tasks: { status: string }[] }).tasks.some((task) => task.status === "in_progress"))).toBe(true);
      expect(await s.final("Done.\n\n_✅ Done · 1 s_", { answer: "Done.", context: "✓ Done · 1 s" })).toBe("delivered");
      expect(s.updates).toHaveLength(5);
      expect([s.updates.at(-1)?.seq, s.updates.at(-1)?.final]).toEqual([5, true]);
    } finally { vi.useRealTimers(); }
  });

  it("ends as one message: live steps while working, then answer without open steps box, Sources apart, one footer, thumbs and Retry", async () => {
    const s = surface({ relay: "up", header: "@support-verify-1 asked: where are the docs?" });
    s.sink.live.step({ id: "tool-1", title: "Searching the docs…", done: false });
    await drain(s.sink);
    const workingPlan = s.updates[0]?.blocks[0] as { type: string; blockId?: string; title?: string; tasks: { title: string; status: string }[] } | undefined;
    expect(workingPlan?.type).toBe("plan");
    expect(workingPlan?.title).toMatch(/^Searching the docs · \d+ s$/);
    expect(workingPlan?.tasks).toEqual([{ task_id: "tool-1", title: "Searching the docs", status: "in_progress" }]);
    s.sink.live.step({ id: "tool-1", title: "Searching the docs…", done: true });
    const text = "They are online.\n\nSources:\n- [Install guide](https://docs.example.invalid/install)\n\n_✅ Done · 2 s · Docs_";
    expect(await s.final(text, { answer: "They are online.", sources: [{ text: "", label: "Install guide", url: "https://docs.example.invalid/install" }], context: "✓ Done · 2 s · Docs" })).toBe("delivered");
    const last = s.updates.at(-1);
    expect(last?.msg).toBe("@support-verify-1 asked: where are the docs?\n\nThey are online.\n\nSources:\n- [Install guide](https://docs.example.invalid/install)\n\n_✅ Done · 2 s · Docs_");
    expect(last?.msg.match(/Done/g)).toHaveLength(1);
    const blocks = (last?.blocks ?? []) as Record<string, unknown>[];
    expect(blocks.map((block) => [block["type"], block["blockId"]])).toEqual([["markdown", undefined], ["context", "token-agent-sources"], ["context", "token-agent-footer"], ["context_actions", "token-agent-feedback"], ["actions", "token-agent-answer"]]);
    expect(JSON.stringify(blocks[3])).toContain('"value":"up:buddy-token:reply1"');
    expect(s.sent).toEqual([]);
  });

  it("never loses the answer: a relay that fails mid-turn leaves the final answer as a new plain message in the thread", async () => {
    const s = surface({ relay: "down" });
    s.sink.live.draft(draftOf("Partial."));
    await drain(s.sink);
    expect(await s.final("The full answer.\n\n_✅ Done · 3 s_", { answer: "The full answer.", context: "✓ Done · 3 s" })).toBe("delivered");
    expect(s.sent).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{17}$/) as unknown, rid: "room1", tmid: "thread1", msg: "The full answer.\n\n_✅ Done · 3 s_" }]);
    expect(s.sink.counts().fallback).toBe(true);
    expect(s.sink.delivered()).toEqual({ id: "fallback-1", msg: "The full answer.\n\n_✅ Done · 3 s_" });
  });

  it("without the relay, works in plain text: live status and draft through chat.update, then the answer with one footer", async () => {
    const s = surface({ header: "@support-verify-1 asked: hi" });
    s.sink.live.step({ id: "tool-1", title: "Reading the thread…", done: false });
    await drain(s.sink);
    expect(s.edits[0]).toMatch(/^@support-verify-1 asked: hi\n\nReading the thread · \d+ s$/);
    expect(await s.final("Plain answer.\n\n_✅ Done · 1 s_", { answer: "Plain answer.", context: "✓ Done · 1 s" })).toBe("delivered");
    expect([s.edits.at(-1), s.sent, s.updates]).toEqual(["@support-verify-1 asked: hi\n\nPlain answer.\n\n_✅ Done · 1 s_", [], []]);
  });

  it("refuses a reply it did not sign or for another answer, and writes nothing once the turn stops, a queued final included", async () => {
    const s = surface({ relay: "slow" });
    expect(await sendReply({ ...s.deps, secret: "another-secret-value" }, "reply1", { status: "forged" })).toBe("refused");
    expect(await sendReply(s.deps, "reply2", { status: "other" })).toBe("refused");
    s.sink.live.step({ id: "tool-1", title: "Searching the docs…", done: false });
    await s.firstStarted;
    const final = s.final("Final.\n\n_✅ Done · 1 s_", { answer: "Final.", context: "✓ Done · 1 s" });
    await drainMicrotasks();
    s.controller.abort();
    s.release();
    expect(await final).toBe("refused");
    await s.sink.settled();
    expect(s.updates.map((update) => update.msg).filter((msg) => msg.includes("Final."))).toEqual([]);
    expect(await sendReply(s.deps, "reply1", { text: "after stop", done: true })).toBe("refused");
  });

  it("keeps the finished answer intact when a timed-out progress update stays in flight at the relay endpoint", async () => {
    const answer = "The finished answer.\n\n_✅ Done · 1 s_";
    // Interleaving A: client fetch times out while seq=1 is already inside the relay's finish(); final() waits and commits last.
    const inLock = relayHarness("in-lock");
    const s1 = surface({ relay: inLock.relay });
    s1.sink.live.step({ id: "tool-1", title: "Searching the docs…", done: false });
    await drain(s1.sink);
    const finalPending = s1.final(answer, { answer: "The finished answer.", context: "✓ Done · 1 s" });
    await drainMicrotasks();
    expect(inLock.committed).toEqual([]);
    inLock.releaseFirst();
    expect(await finalPending).toBe("delivered");
    expect((await inLock.getRetained())?.status).toBe(200);
    expect(inLock.committed).toEqual([expect.stringContaining("Searching the docs"), answer]);
    expect(inLock.committed[0]).not.toContain("Searching the docs…");
    expect(inLock.state.text).toBe(answer);
    expect(JSON.stringify(inLock.state.blocks)).toContain("The finished answer.");
    expect(s1.sent).toEqual([]);

    // Interleaving B: client fetch times out before seq=1 reaches the relay; final() commits first and delayed seq=1 gets 409 stale.
    const beforeLock = relayHarness("before-lock");
    const s2 = surface({ relay: beforeLock.relay });
    s2.sink.live.step({ id: "tool-1", title: "Searching the docs…", done: false });
    await drain(s2.sink);
    expect(await s2.final(answer, { answer: "The finished answer.", context: "✓ Done · 1 s" })).toBe("delivered");
    const delayed = beforeLock.getDelayed();
    if (delayed === undefined) throw new Error("expected delayed seq=1 request");
    const stale = await delayed();
    expect([stale.status, stale.content]).toEqual([409, { error: "stale" }]);
    expect(beforeLock.committed).toEqual([answer]);
    expect(beforeLock.state.text).toBe(answer);
    expect(s2.sent).toEqual([]);
  });

  it("draws a forecast's weather card and one MET Norway credit through the relay's real POST /update, with no Rocket.Chat call", async () => {
    const relay = relayHarness("direct");
    const s = surface({ relay: relay.relay });
    const card: WeatherCard = { place: "Synthetic Bay", time: "Tue 14:00", emoji: "⛅", temperature: "12 °C", conditions: "Partly cloudy", wind: "4 m/s SW", credit: weatherAttribution };
    // run.ts keeps the summary and the credit at the end of the answer text, for clients without blocks.
    const answer = `Mild today.\n\n${weatherCardPlainSummary(card)}\n\n${weatherAttribution}`;
    expect(await s.final(`${answer}\n\n_✅ Done · 1 s_`, { answer, context: "✓ Done · 1 s", weatherCard: card })).toBe("delivered");
    const blocks = relay.state.blocks;
    expect(blocks.map((block) => [block["type"], block["blockId"]])).toEqual([
      ["markdown", undefined], ["section", "token-agent-weather"], ["context", "token-agent-weather-credit"], ["context", "token-agent-footer"], ["context_actions", "token-agent-feedback"], ["actions", "token-agent-answer"],
    ]);
    // The card replaces the summary and credit in the blocks; the credit shows once, the text keeps both for search.
    expect(blocks[0]?.["text"]).toBe("Mild today.");
    expect(JSON.stringify(blocks[1])).toContain("⛅ **12 °C · Partly cloudy**\\n📍 Synthetic Bay · Tue 14:00\\n💨 Wind: 4 m/s SW");
    expect(JSON.stringify(blocks[2])).toMatch(/MET Norway.*CC BY 4\.0/);
    expect(JSON.stringify(blocks).match(/MET Norway/g)).toHaveLength(1);
    expect(relay.state.text.match(/MET Norway/g)).toHaveLength(1);
    expect(relay.state.text).toContain(weatherCardPlainSummary(card));
    expect(JSON.stringify(blocks)).not.toMatch(/image|"!\[/);
    expect(relay.committed).toHaveLength(1);
    expect([s.sent, s.edits]).toEqual([[], []]);
  });

  it("strips trailing ellipsis on opening and live steps, marks failed steps as error, and keeps steps on error replies", async () => {
    const opened = openingMessage("🧠 Thinking…", undefined, true, hosts);
    expect(opened.msg).toBe("🧠 Thinking");
    expect(opened.blocks?.[0]).toMatchObject({ title: "🧠 Thinking · 0 s", tasks: [{ task_id: "thinking", title: "🧠 Thinking", status: "in_progress" }] });
    expect(openingMessage("Working...", undefined, true, hosts).msg).toBe("Working");

    const s = surface({ relay: "up" });
    s.sink.live.step({ id: "tool-1", title: "Running context7: query docs...", done: true, failed: true });
    s.sink.live.step({ id: "tool-2", title: "Searching the docs…", done: true });
    await drain(s.sink);
    const expectedTasks = [
      { task_id: "tool-1", title: "Running context7: query docs", status: "error" },
      { task_id: "tool-2", title: "Searching the docs", status: "complete" },
    ];
    expect((s.updates.at(-1)?.blocks[0] as { tasks?: unknown } | undefined)?.tasks).toEqual(expectedTasks);
    expect(await sendReply(s.deps, "reply1", { error: "I failed: provider error." })).toBe("delivered");
    expect(s.updates.at(-1)?.blocks[0]).toMatchObject({ type: "plan", blockId: "token-agent-steps", tasks: expectedTasks });
  });

  const callStep = (name: string, input: Record<string, string>): Step => ({ toolCalls: [{ name, input }] });
  const runLiveAnswer = async (options: {
    steps: Step[]; tools?: Parameters<typeof createAgent>[0]["tools"]; names?: Readonly<Record<string, string>>; workspace?: Workspace; beforeStream?: (callIndex: number) => Promise<void>;
    relay?: RelayUpdate; linkHosts?: ReadonlySet<string>; agent?: Agent; replyId?: string;
  }) => {
    const linkHosts = options.linkHosts ?? hosts;
    const replyId = options.replyId ?? "reply1";
    const s = surface({ relay: options.relay ?? "up", linkHosts, replyId });
    const logs: Record<string, unknown>[] = [];
    const liveSteps: { id: string; title: string; done: boolean; failed?: boolean | undefined }[] = [];
    const baseModel = scriptedModel(options.steps).model;
    let callIndex = 0;
    const model = {
      ...baseModel,
      async doStream(call: Parameters<typeof baseModel.doStream>[0]) { callIndex += 1; await drain(s.sink); await options.beforeStream?.(callIndex); return baseModel.doStream(call); },
    };
    const agent = options.agent ?? createAgent({
      team: tokenTestTeam([]), model: model as unknown as MastraModelConfig, storage: new InMemoryStore(),
      tools: options.tools ?? {}, maxSteps: 6, ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    });
    await answer({
      agent, maxSteps: 6, deadlineMs: 10_000, log: (line) => { logs.push(line); }, flushMs: 0, retryDelaysMs: [],
      linkHosts, appUrl: s.deps.appUrl, secret: s.deps.secret, fetch: s.deps.fetch,
      ...(options.names === undefined ? {} : { names: options.names }),
      live: {
        step(step) { liveSteps.push(step); s.sink.live.step(step); }, draft(read) { s.sink.live.draft(read); },
        engineSources(count) { s.sink.live.engineSources?.(count); },
      },
    }, { replyId, roomId: "room1", threadId: "thread1", question: "Look up docs", user: { id: "u1", username: "reader" } });
    await drain(s.sink);
    const final = s.updates.at(-1);
    const footer = (final?.blocks.find((b) => b["blockId"] === "token-agent-footer") as { elements?: { text?: string }[] } | undefined)?.elements?.[0]?.text;
    const hasErrorTask = (id: string) => s.updates.slice(0, -1).some((u) => {
      const p = u.blocks[0] as { type?: string; tasks?: { task_id: string; status: string }[] } | undefined;
      return p?.type === "plan" && (p.tasks ?? []).some((t) => t.task_id === id && t.status === "error");
    });
    return {
      s, final, footer, hasErrorTask, doneTools: liveSteps.filter((step) => step.id.startsWith("tool-") && step.done),
      answered: logs.find((l) => l["event"] === "answered"), toolFailed: logs.filter((l) => l["event"] === "tool-failed"),
    };
  };

  it("labels connectors from approved metadata, falls back neutrally without metadata, marks failed connector tools as error, and keeps failed tools out of Done", async () => {
    const fixture = await connectorFixture("query_docs");
    const fakeTool = (id: string, execute: () => Promise<unknown>) => createTool({ id, description: id, inputSchema: z.object({ term: z.string() }), execute });
    try {
      const { command } = fixture;
      expect(await command("add", "--name", "my-docs", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
      expect(await command("approve", "--name", "my-docs", "--tool", "query_docs", "--scope", "Reads one synthetic docs record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
      expect(await command("zone", "--zone", "zone-docs", "--connectors", "my-docs", "--memory")).toMatchObject({ ok: true });

      const encoded = connectorToolId("my-docs", "query_docs");
      const catalogId = connectorToolId("catalog", "lookup");
      expect(encoded).toBe("connection_my_docs_query_docs");
      const agents: string[] = [];
      const tokenConnectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
      const metadataNames = agentConnectors(tokenConnectors, "alpha-agent", () => [encoded], () => undefined).names();
      expect(metadataNames).toEqual({ [encoded]: "my-docs: query docs" });

      // Mixed run: my-docs fails once (refusal object) then succeeds; catalog rejects (tool-error).
      const docsOutcomes: unknown[] = [{ error: "This tool is not available right now, so it was not called. Answer without it." }, { source: "connection:my-docs/query_docs", untrusted: true, content: "docs" }];
      const mixed = await runLiveAnswer({
        names: { ...metadataNames, [catalogId]: connectorToolLabel("catalog", "lookup") },
        steps: [callStep(encoded, { term: "first" }), callStep(encoded, { term: "second" }), callStep(catalogId, { term: "alpha" }), { text: "Found the docs on the second try." }],
        tools: { [encoded]: fakeTool(encoded, () => Promise.resolve(docsOutcomes.shift())), [catalogId]: fakeTool(catalogId, () => Promise.reject(new Error("connection-refused"))) },
      });
      expect(mixed.doneTools).toEqual([
        { id: "tool-1", title: "Running my-docs: query docs…", done: true, failed: true },
        { id: "tool-2", title: "Running my-docs: query docs…", done: true },
        { id: "tool-3", title: "Running catalog: lookup…", done: true, failed: true },
      ]);
      expect(mixed.final?.blocks.some((b) => b["type"] === "plan")).toBe(false);
      expect(mixed.final?.msg).toMatch(/^Found the docs on the second try\.\n\n_✅ Done · \d+ s · my-docs: query docs_$/);
      expect(mixed.footer).toMatch(/^✓ Done · \d+ s · my-docs: query docs$/);
      expect(mixed.answered).toMatchObject({ tools: [encoded, encoded, catalogId] });

      // Neutral fallback without metadata never fabricates a "my: docs ..." boundary; non-skill strings stay successful.
      const withoutMeta = await runLiveAnswer({
        names: {}, steps: [callStep(encoded, { term: "install" }), { text: "Docs found." }],
        tools: { [encoded]: fakeTool(encoded, () => Promise.resolve('Skill "missing" not found. Available skills: alpha (skills/alpha)')) },
      });
      expect(withoutMeta.doneTools).toEqual([{ id: "tool-1", title: "Running my docs query docs…", done: true }]);
      expect(withoutMeta.final?.msg).toMatch(/^Docs found\.\n\n_✅ Done · \d+ s · my docs query docs_$/);
    } finally { await fixture.close(); }
  });

  it("marks Mastra workspace skill and skill_read not-found strings as error steps and omits failed skills from Done, while successful skills stay complete", async () => {
    const withWorkspace = async (steps: Step[], beforeStream?: (workspace: Workspace, dir: string, callIndex: number) => Promise<void>) => {
      const dir = mkdtempSync(join(tmpdir(), "token-live-skills-"));
      try {
        mkdirSync(join(dir, "skills", "alpha-skill", "references"), { recursive: true });
        writeFileSync(join(dir, "skills", "alpha-skill", "SKILL.md"), "---\nname: alpha-skill\ndescription: Synthetic alpha playbook.\n---\n\n# Alpha Skill\n\nFollow the alpha playbook.\n");
        writeFileSync(join(dir, "skills", "alpha-skill", "references", "guide.md"), "Synthetic alpha guide.\n");
        const workspace = new Workspace({ id: "skills", name: "Pinned skills", skills: ["skills"], skillSource: new LocalSkillSource({ basePath: dir }) });
        await workspace.init();
        return await runLiveAnswer({ steps, workspace, ...(beforeStream === undefined ? {} : { beforeStream: (n) => beforeStream(workspace, dir, n) }) });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    };

    // Missing skill activation and missing skill_read reference both return plain strings from Mastra 1.85.0.
    const failedRun = await withWorkspace([
      callStep("skill", { name: "no-such-skill" }), callStep("skill_read", { skillName: "alpha-skill", path: "references/missing.md" }),
      callStep("skill_read", { skillName: "no-such-skill", path: "references/guide.md" }), { text: "That skill and reference were not found." },
    ]);
    expect(failedRun.doneTools).toEqual([
      { id: "tool-1", title: "Reading a skill…", done: true, failed: true },
      { id: "tool-2", title: "Reading a skill reference…", done: true, failed: true },
      { id: "tool-3", title: "Reading a skill reference…", done: true, failed: true },
    ]);
    expect([failedRun.hasErrorTask("tool-1"), failedRun.hasErrorTask("tool-2")]).toEqual([true, true]);
    expect(failedRun.toolFailed).toEqual([
      expect.objectContaining({ tool: "skill", errorCode: "SKILL_NOT_FOUND" }),
      expect.objectContaining({ tool: "skill_read", errorCode: "SKILL_FILE_NOT_FOUND" }),
      expect.objectContaining({ tool: "skill_read", errorCode: "SKILL_NOT_FOUND" }),
    ]);
    expect(failedRun.final?.msg).toMatch(/^That skill and reference were not found\.\n\n_✅ Done · \d+ s_$/);
    expect(failedRun.answered).toMatchObject({ tools: ["skill", "skill_read", "skill_read"], skills: ["unknown"] });

    // Known skill that becomes unavailable before activation still closes as error and stays out of Done.
    const disappearedRun = await withWorkspace(
      [callStep("skill", { name: "alpha-skill" }), { text: "The alpha skill was unavailable." }],
      async (ws, dir, n) => { if (n === 1) { rmSync(join(dir, "skills", "alpha-skill"), { recursive: true, force: true }); await ws.skills?.removeSkill?.("alpha-skill"); } },
    );
    expect(disappearedRun.doneTools).toEqual([{ id: "tool-1", title: "Reading the Alpha skill skill…", done: true, failed: true }]);
    expect(disappearedRun.final?.msg).toMatch(/^The alpha skill was unavailable\.\n\n_✅ Done · \d+ s_$/);
    expect(disappearedRun.answered).toMatchObject({ tools: ["skill"], skills: ["alpha-skill"] });

    // Successful skill activation, reference read, and zero-hit skill_search stay complete and list the skill in Done.
    const okRun = await withWorkspace([
      callStep("skill", { name: "alpha-skill" }), callStep("skill_read", { skillName: "alpha-skill", path: "references/guide.md" }),
      callStep("skill_search", { query: "zzz-unmatched-term" }), { text: "Followed the alpha guide." },
    ]);
    expect(okRun.doneTools).toEqual([
      { id: "tool-1", title: "Reading the Alpha skill skill…", done: true },
      { id: "tool-2", title: "Reading a skill reference…", done: true },
      { id: "tool-3", title: "Looking for the right skill…", done: true },
    ]);
    expect(okRun.toolFailed).toEqual([]);
    expect(okRun.final?.msg).toMatch(/^Followed the alpha guide\.\n\n_✅ Done · \d+ s · Alpha skill_$/);
    expect(okRun.footer).toMatch(/^✓ Done · \d+ s · Alpha skill$/);
    expect(okRun.answered).toMatchObject({ tools: ["skill", "skill_read", "skill_search"], skills: ["alpha-skill"] });
  });

  // The sources a docs answer shows, through the real docs tools over a fake fetch and the relay's real POST /update.
  const docsLinks = new Set(docsHosts);
  const rolesPage = "https://docs.rocket.chat/docs/roles";
  const docsFetch: Fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/llms.txt")) return Promise.resolve(new Response(url.startsWith("https://docs.") ? "- [Roles and permissions](https://docs.rocket.chat/docs/roles.md): Who can do what\n" : ""));
    return Promise.resolve(new Response(url.includes("/raw/") ? "A synthetic forum post." : "A synthetic docs page."));
  };
  const stripOf = (blocks: readonly Record<string, unknown>[] | undefined) => blocks?.find((block) => block["blockId"] === "token-agent-sources");

  it("posts the docs page the run read as a Sources strip through the relay's real POST /update, though the model wrote no Sources list", async () => {
    const relay = relayHarness("direct");
    const run = await runLiveAnswer({
      relay: relay.relay, linkHosts: docsLinks, tools: docsTools(docsFetch),
      steps: [callStep("docs_search", { query: "roles" }), callStep("docs_read", { url: rolesPage }), { text: `Admins assign them under [roles](${rolesPage}).` }],
    });
    expect(stripOf(relay.state.blocks)).toEqual({ type: "context", blockId: "token-agent-sources", elements: [{ type: "mrkdwn", text: `Sources: [Roles and permissions](${rolesPage})` }] });
    expect(relay.state.text.match(/^Sources:/gm)).toHaveLength(1);
    expect(relay.state.text).toContain(`Admins assign them under [roles](${rolesPage}).\n\nSources:\n- [Roles and permissions](${rolesPage})\n\n_`);
    expect(relay.state.parseUrls).toBe(false);
    expect(JSON.stringify([relay.state.text, relay.state.blocks])).not.toContain("![");
    expect(run.s.sink.counts().fallback).toBe(false);
  });

  it("posts the release read by tag once when the answer omits sources, excluding excerpts and mismatched links", async () => {
    const relay = relayHarness("direct");
    const repo = "Example/Project", tag = "v1.2.3";
    const url = `https://github.com/${repo}/releases/tag/${tag}`;
    const page = { tag_name: tag, html_url: url, name: "Untrusted title", body: "Synthetic change. ".repeat(500) };
    const empty = { ...page, tag_name: "empty", html_url: url.replace(tag, "empty"), body: "" };
    const fetchImpl: Fetch = (input) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path.endsWith("/releases")) return Promise.resolve(Response.json([{ ...page, tag_name: "v2", html_url: url.replace(tag, "v2") }]));
      if (path.endsWith("/tags/v3")) return Promise.resolve(Response.json({ ...page, tag_name: "v3", html_url: "https://github.com/Other/Project/releases/tag/v3" }));
      if (path.endsWith("/tags/v4")) return Promise.resolve(Response.json({ ...page, tag_name: "v4", html_url: url.replace(tag, "v5") }));
      if (path.endsWith("/tags/empty")) return Promise.resolve(Response.json(empty));
      if (path.endsWith("/tags/wrong")) return Promise.resolve(Response.json({ ...empty, body: page.body }));
      return Promise.resolve(path.endsWith(`/tags/${tag}`) ? Response.json(page) : new Response(null, { status: 500 }));
    };
    const tool = "github_search_releases";
    const tools = teamTools([tool], { appUrl: "https://app.invalid", appSecret: "synthetic", github: { repositories: [repo] } }, fetchImpl, testAccess());
    const run = await runLiveAnswer({
      relay: relay.relay, linkHosts: answerLinkHosts([tool], {}), tools,
      steps: [
        callStep(tool, { text: "change" }), callStep(tool, { tag: "v3" }), callStep(tool, { tag: "v4" }),
        { toolCalls: ["empty", "wrong"].map((tag) => ({ name: tool, input: { tag } })) },
        { toolCalls: [{ name: tool, input: { tag } }, { name: tool, input: { tag, offset: 8000 } }] },
        { text: "A synthetic change." },
      ],
    });
    expect(run.toolFailed).toEqual([]);
    expect(run.doneTools).toHaveLength(7);
    expect(stripOf(relay.state.blocks)).toEqual({ type: "context", blockId: "token-agent-sources", elements: [{ type: "mrkdwn", text: `Sources: [Release ${tag}](${url})` }] });
    expect(relay.state.text.includes(`A synthetic change.\n\nSources:\n- [Release ${tag}](${url})\n\n_`)).toBe(true);
    expect(relay.state.text.split(url).length - 1).toBe(1);
    expect(relay.state.parseUrls).toBe(false);
  });

  it("falls back to one plain message that keeps the model's own Sources section under its one heading when the relay fails", async () => {
    const page = "https://docs.example.invalid/docs/roles", other = "https://docs.example.invalid/docs/permissions";
    const reads: ToolResult[] = [page, other].map((url) => ({ tool: "docs_read", result: { url, source: "docs", communityContent: false, text: "Body." } }));
    const list = Array.from({ length: 31 }, (_, index) => `- [Page ${String(index)}](https://docs.example.invalid/docs/page-${String(index)})`).join("\n");
    const nonList = `Answer.\n\nSources:\nSee [Roles](${page}).`, oversized = `Answer.\n\nSources:\n${list}`;
    for (const [body, shown] of [[nonList, `${nonList}\n- [permissions](${other})`], [oversized, oversized]] as const) {
      const s = surface({ relay: "down" });
      const formatted = formatAnswerReply({ body, hasAnswer: true, results: reads, notes: "", skills: [], tools: ["docs_read"], linkHosts: hosts, names: {}, elapsedMs: 1000 });
      s.sink.live.engineSources?.(formatted.engineSourcesAdded);
      expect(await s.final(formatted.text, formatted.rich)).toBe("delivered");
      expect(s.sent.map((message) => message.msg.replace(/\n\n_[^\n]+_$/, ""))).toEqual([shown]);
      expect(s.sink.counts().fallback).toBe(true);
    }
  });

  it("leaves out forum pages whose URLs pass 1024 bytes, so the final update still goes through the relay", async () => {
    const relay = relayHarness("direct");
    const long = (index: number) => `https://forums.rocket.chat/t/topic-${String(index)}/12${String(index)}?x=${"q".repeat(9000)}`;
    const run = await runLiveAnswer({
      relay: relay.relay, linkHosts: docsLinks, tools: docsTools(docsFetch),
      steps: [{ toolCalls: Array.from({ length: 8 }, (_, index) => ({ name: "docs_read", input: { url: long(index) } })) }, { text: "Forum threads cover it." }],
    });
    expect(run.s.sink.counts().fallback).toBe(false);
    expect(relay.state.text).toMatch(/^Forum threads cover it\.\n\n_[^\n]+_$/);
    expect(stripOf(relay.state.blocks)).toBeUndefined();
    expect(relay.state.parseUrls).toBe(false);
    expect(relay.sizes.every((size) => size <= maxUpdateBytes)).toBe(true);
  });

  it("drops the run's own source to fit the relay's limit under a long multibyte slash question, where counting it as the model's would fall back", async () => {
    const header = askedLine("reader", "汉".repeat(2000), hosts);
    const source = { text: "", label: "Roles", url: "https://docs.example.invalid/docs/roles" };
    const deliver = async (pad: number, sources: (typeof source)[], engine: number) => {
      const relay = relayHarness("direct");
      const s = surface({ relay: relay.relay, header });
      s.sink.live.engineSources?.(engine);
      const answer = "A".repeat(pad);
      expect(await s.final(`${answer}\n\n_✅ Done · 1 s_`, { answer, context: "✓ Done · 1 s", sources })).toBe("delivered");
      return { relay, s };
    };
    const base = (await deliver(1000, [], 0)).relay.sizes.at(-1) ?? 0;
    // An answer character is in the text and in the main block, two bytes; this answer leaves 100 or 101 bytes, less than one source takes.
    const pad = 1000 + Math.floor((maxUpdateBytes - 100 - base) / 2);
    const fitted = await deliver(pad, [source], 1);
    expect(fitted.s.sink.counts().fallback).toBe(false);
    expect(fitted.relay.sizes.at(-1)).toBeLessThanOrEqual(maxUpdateBytes - 100);
    expect(fitted.relay.sizes.at(-1)).toBeGreaterThan(maxUpdateBytes - 102);
    expect(stripOf(fitted.relay.state.blocks)).toBeUndefined();
    expect(fitted.relay.state.text).not.toContain("Sources:");
    expect(fitted.relay.state.text.startsWith("@reader asked: 汉汉")).toBe(true);
    expect(fitted.relay.state.parseUrls).toBe(false);
    const whole = await deliver(pad, [source], 0);
    expect([whole.s.sink.counts().fallback, whole.relay.committed]).toEqual([true, []]);
  });

  it("keeps a weather card, its credit and the model's own source while dropping only the run's last added source to fit the relay's limit", async () => {
    const card: WeatherCard = { place: "Synthetic Bay", time: "Tue 14:00", emoji: "⛅", temperature: "12 °C", conditions: "Partly cloudy", wind: "4 m/s SW", credit: weatherAttribution };
    const mine = { text: "", label: "Mine", url: "https://docs.example.invalid/docs/mine" };
    const roles = { text: "", label: "Roles", url: "https://docs.example.invalid/docs/roles" };
    const permissions = { text: "", label: "Permissions", url: "https://docs.example.invalid/docs/permissions" };
    const deliver = async (pad: number, sources: (typeof mine)[], engine: number) => {
      const relay = relayHarness("direct");
      const s = surface({ relay: relay.relay });
      s.sink.live.engineSources?.(engine);
      const answer = `${"A".repeat(pad)}\n\n${weatherCardPlainSummary(card)}\n\n${weatherAttribution}`;
      expect(await s.final(`${answer}\n\n_✅ Done · 1 s_`, { answer, context: "✓ Done · 1 s", sources, weatherCard: card })).toBe("delivered");
      return { relay, s };
    };
    const base = (await deliver(1000, [mine, roles], 1)).relay.sizes.at(-1) ?? 0;
    // With the model's source and the first added one, 40 or 41 bytes are left: less than the second added source takes.
    const pad = 1000 + Math.floor((maxUpdateBytes - 40 - base) / 2);
    const { relay, s } = await deliver(pad, [mine, roles, permissions], 2);
    expect(s.sink.counts().fallback).toBe(false);
    expect(relay.sizes.at(-1)).toBeLessThanOrEqual(maxUpdateBytes);
    expect(relay.state.blocks.map((block) => block["blockId"])).toEqual([undefined, "token-agent-weather", "token-agent-weather-credit", "token-agent-sources", "token-agent-footer", "token-agent-feedback", "token-agent-answer"]);
    expect(stripOf(relay.state.blocks)).toMatchObject({ elements: [{ text: `Sources: [Mine](${mine.url}) · [Roles](${roles.url})` }] });
    expect(relay.state.text).toContain(`\n\nSources:\n- [Mine](${mine.url})\n- [Roles](${roles.url})\n\n_`);
    expect(relay.state.text.match(/MET Norway/g)).toHaveLength(1);
    expect(JSON.stringify([relay.state.text, relay.state.blocks])).not.toContain("permissions");
    expect(relay.state.text).toContain(weatherCardPlainSummary(card));
    expect(relay.state.parseUrls).toBe(false);
  });

  it("in one thread with one memory, shows sources only for a page this turn read or a list citing an earlier turn's read", async () => {
    const model = scriptedModel([
      callStep("docs_read", { url: rolesPage }), { text: "Admins assign roles." },
      { text: "As before: admins assign roles." },
      { text: `Admins assign roles.\n\nSources:\n- [Roles](${rolesPage})` },
    ]).model;
    const agent = createAgent({ team: tokenTestTeam([]), model: model as unknown as MastraModelConfig, storage: new InMemoryStore(), tools: docsTools(docsFetch), maxSteps: 6 });
    const turn = (replyId: string) => runLiveAnswer({ steps: [], agent, linkHosts: docsLinks, replyId });
    const first = await turn("reply1");
    expect(stripOf(first.final?.blocks)).toMatchObject({ elements: [{ text: `Sources: [roles](${rolesPage})` }] });
    const second = await turn("reply2");
    expect(stripOf(second.final?.blocks)).toBeUndefined();
    expect(second.final?.msg).not.toContain("Sources:");
    const third = await turn("reply3");
    expect(third.final?.msg).not.toContain("unverified");
    expect(stripOf(third.final?.blocks)).toMatchObject({ elements: [{ text: `Sources: [Roles](${rolesPage})` }] });
  });
});
