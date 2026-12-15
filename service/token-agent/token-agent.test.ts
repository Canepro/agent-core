import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { createAgent } from "../agent.ts";
import { relayVerifier, rocketChatToken, sealedFile } from "../consumers/rocketchat-token.ts";
import { currentMatcher } from "../secrets/registered.ts";
import { seal } from "../secrets/types.ts";
import { loadConfig } from "../config.ts";
import { acquireOwnership, defaultOwnership } from "../ownership.ts";
import { signedHeaders } from "../signing.ts";
import type { ToolName } from "../tools/catalogue.ts";
import { teamTools } from "../tools/index.ts";
import { type Scripted, scriptedModel, type Step } from "../test/fake-model.ts";
import { deferred } from "../test/interleavings.ts";
import { memoryLedger } from "../test/ledger.ts";
import { ownDatabase } from "../test/own-database.ts";
import { bot, type FakeMessage, fakeRocketChat, memoryLock, testRoles, token, tokenTestTeam, tokenTestTools, until } from "../test/token-agent.ts";
import { defaultQuestionLimits } from "../limits.ts";
import { agentAdmission, slots } from "./admission.ts";
import { turnScope } from "./authority.ts";
import { openLive } from "./ddp.ts";
import { relayIngress } from "./ingress.ts";
import { parseTokenAgent, type TokenAgent } from "./model.ts";
import { agentRefusal, askerRefusal, roomRefusal } from "./policy.ts";
import { createPresence, tokenMemoryThread, type OwnerLock, type Presence, type PresenceDeps } from "./presence.ts";
import { openingMessage, retryActionId, voteActionId } from "./blocks.ts";
import type { RelayUpdate } from "./relay-update.ts";
import { engineAnswer, tokenCapabilities } from "./runner.ts";
import { tokenScopedRead } from "./scoped-read.ts";
import { memoryPresenceStore, postgresPresenceStore, type PresenceStore, type Queryable, tokenStateFence } from "./state.ts";
import { restTransport, type RocketChatTransport } from "./transport.ts";
import { postgresWorkspaceActionStore } from "../workspace/store.ts";

// The token agent end to end over a fake Rocket.Chat (REST and the live DDP
// connection, service/test/token-agent.ts) and the scripted model: the
// engine's own run.ts, checks and tools answer, and every assertion reads
// what the fake workspace holds afterwards. All ids and text are synthetic.

const relayAppId = "658dc045-4f78-4f8b-b338-f0c9dcec9177";
const team = tokenTestTeam();
const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });
const asker = { id: "user-asker-1", username: "support-verify-1" };
const other = { id: "user-other-2", username: "other-person-2" };

function record(overrides: Partial<TokenAgent> = {}): TokenAgent {
  return parseTokenAgent({
    agentId: "buddy-token", userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "active", tokenState: "present",
    roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] },
    behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 }, ...overrides,
  });
}

const offLine = "Buddy is switched off by its setup right now, so it cannot answer.";

const stops: Presence[] = [];
afterEach(() => { for (const presence of stops.splice(0)) presence.stop("signal"); });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface HarnessOptions {
  agent?: TokenAgent; steps?: Scripted[]; rc?: ReturnType<typeof fakeRocketChat>; store?: PresenceStore; lock?: OwnerLock;
  /** The model never answers until the run is aborted, or for this many ms: a stop always lands mid-answer. */
  hold?: number;
  /** How long room and person facts are trusted, and how long a stop drains. */
  ttlMs?: number; drainMs?: number;
  /** Held until it settles: the live connection's opening, and every chat.update (a write the server is still taking). */
  liveGate?: Promise<void>; updateGate?: Promise<void>;
  /** Answers update in place through a relay that writes the fake workspace, as the relay app's POST /update does. */
  relay?: boolean;
  /** This many chat.syncMessages calls fail with 500 first: a catch-up that fails after the connection opened. */
  failSyncs?: number;
  /** Test-only wiring for durable admitted-question tracking, answer hooks, per-user concurrency, and the shared turns map. */
  onAnswered?: boolean | undefined;
  wrapAnswer?: ((base: PresenceDeps["answer"]) => PresenceDeps["answer"]) | undefined;
  turns?: Map<string, Promise<void>> | undefined;
  userRunning?: number | undefined;
  notify?: PresenceDeps["notify"];
  displayName?: PresenceDeps["displayName"];
  onRoomLeft?: PresenceDeps["onRoomLeft"];
  closeReply?: PresenceDeps["closeReply"];
}

/** The relay app's update over the fake workspace: only the bot's own message, in its room and thread, text and blocks only. */
function fakeRelay(rc: ReturnType<typeof fakeRocketChat>): RelayUpdate {
  return (update) => {
    const message = rc.messages.find((m) => m._id === update.messageId);
    if (message?.u._id !== bot.id || message.rid !== update.roomId || message.tmid !== update.threadId) return Promise.reject(new Error("relay-update-403"));
    message.msg = update.msg;
    message.blocks = update.blocks;
    return Promise.resolve();
  };
}

/** One token agent over a fresh or shared fake workspace, store and lock. */
function harness(options: HarnessOptions = {}) {
  const rc = options.rc ?? fakeRocketChat();
  if (options.rc === undefined) {
    rc.user(asker.id, asker.username);
    rc.user(other.id, other.username);
    rc.room("chan-listed", "c", [bot.id, asker.id, other.id]);
    rc.room("chan-unlisted", "c", [bot.id, asker.id]);
    rc.room("chan-unjoined", "c", [asker.id]);
    rc.room("group-unjoined", "p", [asker.id]);
    rc.room("dm-asker", "d", [bot.id, asker.id]);
  }
  const agentRecord = options.agent ?? record();
  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>) => { logs.push(line); };
  let editsStarted = 0, failSyncs = options.failSyncs ?? 0;
  const gated: typeof rc.fetch = async (input, init) => {
    if (String(input instanceof Request ? input.url : input).includes("/chat.syncMessages") && failSyncs > 0) {
      failSyncs -= 1;
      return Response.json({ success: false }, { status: 500 });
    }
    if (String(input instanceof Request ? input.url : input).endsWith("/chat.update")) {
      editsStarted += 1;
      await options.updateGate;
    }
    return rc.fetch(input, init);
  };
  const credential = rocketChatToken({ url: "http://rc.invalid", userId: bot.id, token: seal(token), fetch: gated });
  const transport: RocketChatTransport = restTransport({ baseUrl: "http://rc.invalid", fetch: credential.fetch });
  const scripted = scriptedModel(options.steps ?? [{ text: "Synthetic answer one." }, { text: "Synthetic answer two." }, { text: "Synthetic answer three." }]);
  const ledger = memoryLedger();
  const late: { presence?: Presence } = {};
  const scopedRead = tokenScopedRead({ transport, botId: bot.id, allowed: (roomId) => late.presence?.readAllowed(roomId) ?? Promise.resolve("needs-token"), agent: () => late.presence?.current() ?? agentRecord, onTokenRefused: () => late.presence?.tokenRefused() });
  // As main.ts builds them: from the effective set run.ts puts on each run's context, never a fixed list.
  const tools = (set: { tools: readonly ToolName[] }) => teamTools(set.tools, config, fetch, { ledger, log, scopedRead });
  const held = { ...scripted.model, doStream: (call: { abortSignal?: AbortSignal }) => new Promise((_, reject) => {
    call.abortSignal?.addEventListener("abort", () => { reject(new Error("aborted")); });
    setTimeout(() => { reject(new Error("held too long")); }, options.hold);
  }) };
  const agent = createAgent({ team, model: (options.hold === undefined ? scripted.model : held) as unknown as MastraModelConfig, storage: new InMemoryStore(), tools, maxSteps: 5 });
  const store = options.store ?? memoryPresenceStore();
  const relay = options.relay === true ? fakeRelay(rc) : undefined;
  const baseAnswer = engineAnswer(
    { agent, capabilities: tokenCapabilities(team), maxSteps: 5, deadlineMs: 20_000, linkHosts: new Set(), retryDelaysMs: [], log },
    { agent: () => presence.current(), transport, relayAppId, relay, working: "Thinking…", onTokenRefused: () => { presence.tokenRefused(); }, ...(options.onAnswered === true ? { onAnswered: () => presence.noteAdmittedQuestion() } : {}) },
  );
  const presence = createPresence({
    agent: agentRecord, transport, store, log, lock: options.lock ?? memoryLock(), placeholder: () => openingMessage("Thinking…", undefined, relay !== undefined, new Set()), reconnectMs: [20], followOnSettleMs: 0, firstCatchUpMs: 3_600_000,
    roomTtlMs: options.ttlMs, userTtlMs: options.ttlMs, drainMs: options.drainMs, turns: options.turns, roles: testRoles(rc, { log }).roles, notify: options.notify,
    displayName: options.displayName, onRoomLeft: options.onRoomLeft, closeReply: options.closeReply,
    admission: agentAdmission({ agentId: agentRecord.agentId, engine: slots(4), maxInFlight: 2, maxQueued: 4, limits: { ...defaultQuestionLimits, user: { running: options.userRunning ?? 10, perHour: 100, perDay: 100 } }, personKey: (id) => id }), spendLimitLine: "Spend limit.", spendUnavailableLine: "Spend unavailable.", offLine: () => offLine,
    live: async (handlers) => { await options.liveGate; return openLive({ url: "http://rc.invalid", login: credential.login, socket: rc.socket, pingMs: 60_000 }, handlers); },
    answer: options.wrapAnswer === undefined ? baseAnswer : options.wrapAnswer(baseAnswer),
  });
  late.presence = presence;
  stops.push(presence);
  const answered = () => logs.filter((line) => line["event"] === "token-agent-answer-posted");
  return { rc, presence, logs, scripted, ledger, store, transport, scopedRead, answered, editsStarted: () => editsStarted };
}

describe("answering through the bot's token", () => {
  it("answers a mention in its thread and a DM in the DM, as the bot, in one message whose thumbs and Retry go to the relay app", async () => {
    // Each turn says whether it is in a direct message, so an approval card there can say how to stop without a mention.
    const dms: (boolean | undefined)[] = [];
    const { rc, presence, answered } = harness({ relay: true, wrapAnswer: (base) => async (turn) => { dms.push(turn.question.dm); await base(turn); } });
    await presence.start();
    const mention = rc.post(asker.id, "chan-listed", "@buddy-token-check what is synthetic?", { mention: true });
    await until(() => answered().length === 1, "the mention answer");
    const dm = rc.post(asker.id, "dm-asker", "and a DM question");
    await until(() => answered().length === 2, "the DM answer");
    // One message per answer: the placeholder, updated in place into the answer, with exactly one footer.
    const [only, ...more] = rc.sentBy("chan-listed");
    expect(more).toEqual([]);
    expect(only?.tmid).toBe(mention._id);
    expect(only?.msg).toMatch(/^Synthetic answer one\.\n\n_✅ Done · \d+ s_$/);
    const blocks = (only?.blocks ?? []) as { type: string; appId?: string; elements?: { actionId?: string; type: string }[] }[];
    expect(blocks.map((block) => block.type)).toEqual(["markdown", "context", "context_actions", "actions"]);
    expect(blocks.filter((block) => block.appId !== undefined).map((block) => [block.appId, block.elements?.[0]?.actionId])).toEqual([[relayAppId, voteActionId], [relayAppId, retryActionId]]);
    expect(JSON.stringify(blocks)).not.toMatch(/image_url|thumb_url|author_icon|hero_image|"icon"|!\[/);
    const [dmAnswer] = rc.sentBy("dm-asker");
    expect(dmAnswer?.tmid).toBeUndefined();
    expect(dmAnswer?.msg).toContain("Synthetic answer two.");
    expect(dm.rid).toBe("dm-asker");
    expect(dms).toEqual([false, true]);
    // Blocks went through chat.sendMessage; chat.postMessage was never called.
    expect(rc.calls.some((call) => call.path === "chat.postMessage")).toBe(false);
  });

  it("runs with the team's tools", () => {
    // Regression: without a capability set the run gets the closed set and the agent has no tools at all.
    expect(tokenCapabilities(team).tools).toEqual([...tokenTestTools]);
  });

  it("reads the thread and a file through the token with the room fence, and the access ledger records both", async () => {
    const rc = fakeRocketChat();
    rc.user(asker.id, asker.username);
    rc.room("chan-listed", "c", [bot.id, asker.id]);
    rc.room("chan-unjoined", "c", [asker.id]);
    const root = rc.post(asker.id, "chan-listed", "root question", { live: false });
    const withFile = rc.post(asker.id, "chan-listed", "here is the log", { tmid: root._id, live: false, file: { name: "server.log", type: "text/plain", bytes: Buffer.from("synthetic log line one\n") } });
    const elsewhere = rc.post(asker.id, "chan-unjoined", "not the bot's room", { live: false });
    const fileId = rc.messages.find((m) => m._id === withFile._id)?.files?.[0]?._id ?? "";
    const { presence, ledger, scripted, scopedRead, answered } = harness({ rc, ttlMs: 30, steps: [
      { toolCalls: [{ name: "rocketchat_thread_read", input: {} }] },
      { toolCalls: [{ name: "rocketchat_attachment_read", input: { messageId: withFile._id, fileId } }] },
      { text: "The log has one synthetic line." },
    ] });
    await presence.start();
    rc.post(asker.id, "chan-listed", "@buddy-token-check read the log", { tmid: root._id, mention: true });
    await until(() => answered().length === 1, "the answer");
    expect(JSON.stringify(scripted.prompts.at(-1))).toContain("synthetic log line one");
    expect(ledger.rows.map((row) => [row.tool, row.recordType, row.recordId])).toEqual(expect.arrayContaining([
      ["rocketchat_thread_read", "thread", root._id], ["rocketchat_attachment_read", "file", fileId],
    ]));
    // Outside an answer every read is refused. Inside one, only its own room, checked again on every read, and a
    // thread must belong to it; a person deactivated mid-answer is refused at the next read.
    expect((await scopedRead("thread", { roomId: "chan-listed", threadId: root._id, limit: 10 })).status).toBe(403);
    const inTurn = (roomId: string, read: () => Promise<Response>) => turnScope.run({ userId: asker.id, roomId, signal: new AbortController().signal }, read);
    expect((await inTurn("chan-unjoined", () => scopedRead("thread", { roomId: "chan-unjoined", threadId: elsewhere._id, limit: 10 }))).status).toBe(403);
    expect((await inTurn("chan-listed", () => scopedRead("thread", { roomId: "chan-unjoined", threadId: elsewhere._id, limit: 10 }))).status).toBe(403);
    expect((await inTurn("chan-listed", () => scopedRead("thread", { roomId: "chan-listed", threadId: elsewhere._id, limit: 10 }))).status).toBe(404);
    expect((await inTurn("chan-listed", () => scopedRead("file", { roomId: "chan-listed", threadId: root._id, messageId: withFile._id, fileId: "no-such-file", offset: 0, length: 10 }, 1_000_000))).status).toBe(404);
    expect((await inTurn("chan-listed", () => scopedRead("thread", { roomId: "chan-listed", threadId: root._id, limit: 10 }))).status).toBe(200);
    rc.setActive(asker.id, false);
    await sleep(40);
    expect((await inTurn("chan-listed", () => scopedRead("thread", { roomId: "chan-listed", threadId: root._id, limit: 10 }))).status).toBe(403);
  });
});

describe("the asked message's files", () => {
  const file = (name: string) => ({ name: `${name}.txt`, type: "text/plain", bytes: Buffer.from(`synthetic contents of ${name}`) });
  const tool = "rocketchat_attachment_read";
  // The model learns the ids for each read from the prompt. Also try known unlisted ids to check refusals.
  const read = (names: string[], denied: FakeMessage[] = []) => (prompt: string): Step => ({
    toolCalls: [...names.map((name) => {
      const [, messageId, fileId] = new RegExp(`${name}\\.txt \\(text/plain, message id ([\\w-]+), file id ([\\w-]+)\\)`).exec(prompt) ?? [];
      return { name: tool, input: { messageId, fileId } };
    }), ...denied.map((m) => ({ name: tool, input: { messageId: m._id, fileId: m.files?.[0]?._id } }))],
  });

  it.each(["another author", "text", "one minute", "one minute in a thread"])("ends the upload list at %s and keeps it on Retry", async (end) => {
    const roomId = "chan-listed", inThread = end === "one minute in a thread";
    const denied: FakeMessage[] = [];
    const { rc, presence, scripted, ledger, answered } = harness({ steps: [read(["first", "extra"], denied), { text: "Read." }, { text: "Retried." }] });
    await presence.start();
    const thread = inThread ? { tmid: rc.post(asker.id, roomId, "root", { live: false })._id } : {};
    const at = Date.now(), prefix = "a".repeat(199);
    const ask = rc.post(asker.id, roomId, "check these files", { ...thread, at, mention: true, files: [
      file("first"), { name: `${prefix}📄.pdf`, type: "application/pdf", bytes: Buffer.from("%PDF-1.4 synthetic") },
    ] });
    const upload = (name: string, ms: number, user = asker, text = "") => rc.post(user.id, roomId, text, { ...thread, live: false, at: at + ms, file: file(name) });
    const extra = upload("extra", 1000);
    const cutoff = end.startsWith("one minute") ? 61_000 : 3000;
    const stop = upload("stop", cutoff, end === "another author" ? other : asker, end === "text" ? "new question" : "");
    // A thread's own files remain readable even when outside the question's list.
    if (!inThread) denied.push(stop, upload("after", cutoff + 1000));
    await until(() => answered().length === 1, "first answer");
    upload("late", 2000);
    const replyId = rc.sentBy(roomId).find((m) => m.blocks === undefined)?._id ?? "";
    expect(await presence.retry({ replyId, roomId, userId: asker.id, username: asker.username })).toEqual({ outcome: "accepted" });
    await until(() => answered().length === 2, "retry");
    for (const index of [0, 2]) {
      const prompt = JSON.stringify((scripted.prompts[index] as { role: string }[]).findLast((m) => m.role === "user"));
      expect(prompt).toContain(`first.txt (text/plain, message id ${ask._id}, file id ${ask.files?.[0]?._id ?? ""})`);
      expect(prompt).toContain(`${prefix} (application/pdf, message id ${ask._id}, file id ${ask.files?.[1]?._id ?? ""})`);
      expect(prompt).toContain(`extra.txt (text/plain, message id ${extra._id}, file id ${extra.files?.[0]?._id ?? ""})`);
      expect(prompt).not.toMatch(/(late|stop|after)\.txt/);
    }
    expect(JSON.stringify(scripted.prompts[1])).toContain("synthetic contents of first");
    expect(ledger.rows.map((row) => row.recordId)).toEqual([ask.files?.[0]?._id, extra.files?.[0]?._id, ...denied.map(() => null)]);
  });

  it.each(["", "read these"])("answers a DM pair once and a late upload separately (caption '%s')", async (caption) => {
    const { rc, presence, scripted, ledger, answered } = harness({ steps: [read(["first", "extra"]), { text: "Both." }, read(["late"]), { text: "Late." }, { text: "Done." }] });
    await presence.start();
    const at = Date.now(), room = "dm-asker";
    const post = (name: string, ms: number, text = "") => rc.post(asker.id, room, text, { at: at + ms, file: file(name) }).files?.[0]?._id;
    const first = post("first", 0, caption), extra = post("extra", 1000);
    await until(() => answered().length >= 1, "the pair");
    const late = post("late", 2000);
    await until(() => answered().length >= 2, "the late upload");
    rc.post(asker.id, room, "anything else?", { at: at + 3000 });
    await until(() => answered().length >= 3, "the next question");
    await rc.drain();
    expect(answered()).toHaveLength(3);
    expect(JSON.stringify(scripted.prompts[1])).toContain("synthetic contents of first");
    expect(JSON.stringify(scripted.prompts[4])).toContain("anything else?");
    expect(ledger.rows.map((row) => row.recordId)).toEqual([first, extra, late]);
  });

  it.each([true, false])("recovers a waiting DM file after restart despite a later question (live %s)", async (live) => {
    const room = "dm-asker", agent = record(), held = deferred<undefined>();
    const turns = new Map([[tokenMemoryThread(agent.agentId, room), held.promise]]);
    const { rc, store, presence } = harness({ agent, turns });
    if (live) await presence.start();
    const at = Date.now() + 1000;
    rc.post(asker.id, room, "first", { live, at, file: file("first") });
    rc.post(asker.id, room, "", { live, at: at + 1, file: file("waiting") });
    rc.post(asker.id, room, "later", { live, at: at + 2 });
    if (!live) await presence.start();
    await rc.drain();
    presence.stop("signal");
    held.resolve(undefined);
    await presence.finished;
    const next = harness({ rc, store });
    await next.presence.start();
    await until(() => next.presence.state.working === 0, "catch-up finished");
    expect(next.answered()).toHaveLength(1);
    expect(JSON.stringify(next.scripted.prompts[0])).toContain("waiting.txt");
  });
});

describe("the token's custody", () => {
  it("refuses a token or secret file reached through a symlink to a file of another name, even an owner-only one", () => {
    const dir = mkdtempSync(join(tmpdir(), "token-agent-"));
    try {
      const target = join(dir, "target");
      writeFileSync(target, "synthetic-symlink-token-0123456789\n", { mode: 0o600 });
      const link = join(dir, "link");
      symlinkSync(target, link);
      expect(() => sealedFile(link, "token-agent:custody")).toThrow("token-agent-secret-file-open");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reads the token only from a 0600 file, keeps it out of every log line, and sends it to its own workspace only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-agent-"));
    try {
      const file = join(dir, "token");
      const value = "synthetic-custody-token-0123456789";
      writeFileSync(file, `${value}\n`, { mode: 0o644 });
      expect(() => sealedFile(file, "token-agent:custody")).toThrow("token-agent-secret-file-open");
      chmodSync(file, 0o600);
      const sealed = sealedFile(file, "token-agent:custody");
      expect(JSON.stringify({ sealed })).not.toContain(value);
      expect(currentMatcher().has(Buffer.from(`log line with ${value}`))).toBe(true);
      const seen: Headers[] = [];
      const credential = rocketChatToken({ url: "http://rc.invalid", userId: bot.id, token: sealed, fetch: (_input, init) => { seen.push(new Headers(init?.headers)); return Promise.resolve(new Response("{}")); } });
      await credential.fetch("http://rc.invalid/api/v1/me");
      expect(seen[0]?.get("X-Auth-Token")).toBe(value);
      await expect(credential.fetch("http://elsewhere.invalid/api/v1/me")).rejects.toThrow("token-agent-foreign-origin");
      expect(seen).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("where it works and who can use it", () => {
  it("decides rooms, askers and the agent's own state by fixed codes", () => {
    const agent = record();
    // Upgraded agent with a non-empty roomIds list (onlyListedRooms omitted) keeps its list.
    expect(roomRefusal(agent, { id: "chan-listed", type: "c", joined: true })).toBeUndefined();
    expect(roomRefusal(agent, { id: "chan-listed", type: "c", joined: false })).toBe("room-not-joined");
    expect(roomRefusal(agent, { id: "chan-unlisted", type: "c", joined: true })).toBe("room-not-listed");
    expect(roomRefusal(agent, { id: "omni", type: "l", joined: true })).toBe("room-type");
    // Default mode (onlyListedRooms: false): membership is the gate.
    const open = record({ roomScope: { mode: "channels_and_dm", roomIds: [], onlyListedRooms: false } });
    expect(roomRefusal(open, { id: "chan-unlisted", type: "c", joined: true })).toBeUndefined();
    expect(roomRefusal(open, { id: "group-any", type: "p", joined: true })).toBeUndefined();
    expect(roomRefusal(open, { id: "chan-unjoined", type: "c", joined: false })).toBe("room-not-joined");
    expect(roomRefusal(open, { id: "omni", type: "l", joined: true })).toBe("room-type");
    // Upgraded empty-list channels agents (onlyListedRooms omitted) write onlyListedRooms: true on load and stay silent.
    for (const mode of ["channels_and_dm", "channels_only"] as const) {
      const upgraded = record({ roomScope: { mode, roomIds: [] } });
      expect(upgraded.roomScope.onlyListedRooms).toBe(true);
      expect(roomRefusal(upgraded, { id: "chan-listed", type: "c", joined: true })).toBe("room-not-listed");
    }
    expect(record({ roomScope: { mode: "dm_only", roomIds: [] } }).roomScope.onlyListedRooms).toBe(false);
    // Opt-in "Only these rooms" keeps the old fixed-list gate even with an empty list.
    expect(roomRefusal(record({ roomScope: { mode: "channels_and_dm", roomIds: [], onlyListedRooms: true } }), { id: "chan-listed", type: "c", joined: true })).toBe("room-not-listed");
    expect(roomRefusal(record({ roomScope: { mode: "dm_only", roomIds: ["chan-listed"] } }), { id: "chan-listed", type: "c", joined: true })).toBe("room-type");
    expect(roomRefusal(record({ roomScope: { mode: "channels_only", roomIds: [] } }), { id: "dm", type: "d", joined: true })).toBe("room-type");
    const person = { id: asker.id, username: asker.username, roles: ["user"], type: "user", active: true, federated: false };
    expect(askerRefusal(agent, person)).toBeUndefined();
    expect(askerRefusal(agent, { ...person, active: false })).toBe("asker-inactive");
    expect(askerRefusal(record({ askerScope: { mode: "selected_users", userIds: [other.id] } }), person)).toBe("asker-not-allowed");
    expect(askerRefusal(record({ askerScope: { mode: "selected_users", userIds: [asker.id] } }), person)).toBeUndefined();
    expect(askerRefusal(record({ askerScope: { mode: "all_except_selected", userIds: [asker.id] } }), person)).toBe("asker-not-allowed");
    expect(askerRefusal(agent, { ...person, roles: ["guest"] })).toBe("asker-guest");
    expect(askerRefusal(agent, { ...person, federated: true })).toBe("asker-federated");
    expect(askerRefusal(agent, { ...person, type: "bot" })).toBe("asker-not-person");
    // A bot made through REST: type "user" with the bot role. Two such bots never answer each other.
    expect(askerRefusal(agent, { ...person, roles: ["bot"] })).toBe("asker-not-person");
    expect([agentRefusal(record({ status: "draft" })), agentRefusal(record({ status: "disabled" })), agentRefusal(record({ tokenState: "needs-token" }))]).toEqual(["draft", "disabled", "needs-token"]);
  });

  it("stays silent outside its rooms and for people it does not serve, and never reads an unjoined or unlisted room in catch-up", async () => {
    const { rc, presence, logs, answered } = harness({ agent: record({ askerScope: { mode: "all_except_selected", userIds: [other.id] } }) });
    rc.post(asker.id, "chan-unjoined", "@buddy-token-check away", { mention: true, live: false });
    await presence.start();
    rc.post(asker.id, "chan-unlisted", "@buddy-token-check unlisted", { mention: true });
    rc.post(other.id, "chan-listed", "@buddy-token-check excluded person", { mention: true });
    rc.post(asker.id, "chan-listed", "@buddy-token-check allowed", { mention: true });
    await until(() => answered().length === 1, "the one allowed answer");
    expect(rc.sentBy("chan-unlisted")).toEqual([]);
    expect(logs.filter((line) => line["event"] === "token-agent-refused").map((line) => line["reason"]).sort()).toEqual(["asker-not-allowed", "room-not-listed"]);
    expect(rc.calls.filter((call) => call.path === "chat.syncMessages").map((call) => call.path)).toHaveLength(2);
    expect(rc.calls.some((call) => call.path === "chat.syncMessages" && JSON.stringify(call).includes("unjoined"))).toBe(false);
    // A slash command from a public channel the bot never joined is refused by code, though Rocket.Chat would let it read there.
    // The refusal carries where the asker may ask instead (room-hint.test.ts).
    expect(await presence.slash({ nonce: randomUUID(), roomId: "chan-unjoined", userId: asker.id, username: asker.username, text: "hello" })).toEqual({ outcome: "refused", reason: "room-not-joined", hint: { agentName: bot.username, roomIds: ["chan-listed"], dmAllowed: true } });
    const listing = harness({ rc, agent: record({ roomScope: { mode: "channels_only", roomIds: ["chan-unjoined"] } }) });
    await listing.presence.start();
    expect(await listing.presence.slash({ nonce: randomUUID(), roomId: "chan-unjoined", userId: asker.id, username: asker.username, text: "hello" })).toEqual({ outcome: "refused", reason: "room-not-joined", hint: { agentName: bot.username, roomIds: [], dmAllowed: false } });
    // Upgraded empty-list channels agent (onlyListedRooms omitted) stays silent in joined channels.
    const emptyChannels = harness({ rc, agent: record({ roomScope: { mode: "channels_only", roomIds: [] } }) });
    await emptyChannels.presence.start();
    expect(await emptyChannels.presence.slash({ nonce: randomUUID(), roomId: "chan-listed", userId: asker.id, username: asker.username, text: "hello" })).toEqual({ outcome: "refused", reason: "room-not-listed", hint: { agentName: bot.username, roomIds: [], dmAllowed: false } });
    // Default mode (onlyListedRooms: false): answers in any joined channel and DMs, refuses unjoined with notJoined hint.
    const membership = harness({ rc, agent: record({ roomScope: { mode: "channels_and_dm", roomIds: [], onlyListedRooms: false } }) });
    await membership.presence.start();
    expect(await membership.presence.slash({ nonce: randomUUID(), roomId: "chan-unlisted", userId: asker.id, username: asker.username, text: "hello" })).toEqual({ outcome: "accepted" });
    expect(await membership.presence.slash({ nonce: randomUUID(), roomId: "dm-asker", userId: asker.id, username: asker.username, text: "hello" })).toEqual({ outcome: "accepted" });
    expect(await membership.presence.slash({ nonce: randomUUID(), roomId: "chan-unjoined", userId: asker.id, username: asker.username, text: "hello" })).toEqual({ outcome: "refused", reason: "room-not-joined", hint: { agentName: bot.username, roomIds: [], dmAllowed: false, notJoined: true } });
  });

  it("refuses guests and federated users, and a DM-only agent ignores channels", async () => {
    const { rc, presence, logs, answered } = harness({ agent: record({ roomScope: { mode: "dm_only", roomIds: [] } }) });
    rc.user("guest-1", "guest.one", { roles: ["guest"] });
    rc.user("fed-1", "fed:example.invalid", { federated: true });
    rc.room("dm-guest", "d", [bot.id, "guest-1"]);
    rc.room("dm-fed", "d", [bot.id, "fed-1"]);
    await presence.start();
    rc.post(asker.id, "chan-listed", "@buddy-token-check in a channel", { mention: true });
    rc.post("guest-1", "dm-guest", "guest question");
    rc.post("fed-1", "dm-fed", "federated question");
    rc.post(asker.id, "dm-asker", "allowed DM");
    await until(() => answered().length === 1, "the DM answer");
    expect(logs.filter((line) => line["event"] === "token-agent-refused").map((line) => line["reason"]).sort()).toEqual(["asker-federated", "asker-guest", "room-type"]);
  });

  it("keeps admittedQuestionSeen when ownership loss lands right after delivery settles, and leaves it false when stop lands before delivery", async () => {
    const baseStore = memoryPresenceStore();
    const lock = memoryLock();
    let enterAdmitted: () => void = () => undefined;
    let releaseAdmitted: () => void = () => undefined;
    const admittedEntered = new Promise<void>((resolve) => { enterAdmitted = resolve; });
    const admittedRelease = new Promise<void>((resolve) => { releaseAdmitted = resolve; });
    try {
      const store: PresenceStore = {
        ...baseStore,
        noteAdmittedQuestion: async (agentId) => {
          enterAdmitted();
          await admittedRelease;
          await baseStore.noteAdmittedQuestion(agentId);
        },
      };
      const { rc, presence } = harness({
        store,
        lock,
        onAnswered: true,
        wrapAnswer: (base) => async (turn) => {
          await base(turn);
          lock.lose();
        },
      });
      await presence.start();
      rc.post(asker.id, "chan-listed", "@buddy-token-check handoff?", { mention: true });
      await Promise.race([admittedEntered, presence.finished]);
      await until(() => presence.state.stopped, "stopped at handoff");
      let ended = false;
      const done = presence.finished.then(() => { ended = true; });
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(ended).toBe(false);
      releaseAdmitted();
      await done;
      expect(ended).toBe(true);
      expect(await baseStore.admittedQuestionSeen("buddy-token")).toBe(true);
    } finally {
      releaseAdmitted();
    }

    const store2 = memoryPresenceStore();
    const lock2 = memoryLock();
    const before = harness({ hold: 1500, store: store2, lock: lock2, onAnswered: true });
    await before.presence.start();
    before.rc.post(asker.id, "chan-listed", "@buddy-token-check before delivery?", { mention: true });
    await until(() => before.presence.state.running === 1, "turn running before delivery");
    lock2.lose();
    await before.presence.finished;
    expect(await store2.admittedQuestionSeen("buddy-token")).toBe(false);
  });

  it("isolates a throwing post-release callback without an unhandled rejection and still clears turns", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const turns = new Map<string, Promise<void>>();
      const { rc, presence, answered } = harness({
        turns,
        wrapAnswer: (base) => async (turn) => {
          turn.after?.(() => { throw new Error("synthetic post-release throw"); });
          await base(turn);
        },
      });
      await presence.start();
      rc.post(asker.id, "chan-listed", "@buddy-token-check throw in after?", { mention: true });
      await until(() => answered().length === 1 && turns.size === 0, "answer logged and turns cleared after throwing callback");
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(unhandled).toEqual([]);
      expect(presence.state.running).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("registers the placeholder memory thread in turns for an in-flight top-level slash turn and clears it on resolve or throw", async () => {
    const turns = new Map<string, Promise<void>>();
    const seen: { threadId: string; answerThread: string; busy: boolean }[] = [];
    let failNext = false;
    const { presence, answered, logs } = harness({
      turns,
      wrapAnswer: (base) => async (turn) => {
        const answerThread = tokenMemoryThread("buddy-token", turn.question.threadId);
        seen.push({ threadId: turn.question.threadId, answerThread, busy: turns.has(answerThread) });
        if (failNext) throw new Error("synthetic slash failure");
        await base(turn);
      },
    });
    await presence.start();

    expect(await presence.slash({ nonce: randomUUID(), roomId: "chan-listed", userId: asker.id, username: asker.username, text: "first top-level slash" })).toEqual({ outcome: "accepted" });
    await until(() => answered().length === 1 && presence.state.running === 0, "first slash answer settled");
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.threadId).not.toBe("chan-listed");
    expect(seen[0]!.busy).toBe(true);
    expect(turns.has(seen[0]!.answerThread)).toBe(false);
    expect(turns.size).toBe(0);

    failNext = true;
    expect(await presence.slash({ nonce: randomUUID(), roomId: "chan-listed", userId: asker.id, username: asker.username, text: "failing top-level slash" })).toEqual({ outcome: "accepted" });
    await until(() => logs.some((line) => line["event"] === "token-agent-turn-failed") && presence.state.running === 0, "throwing slash turn settled");
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.threadId).not.toBe("chan-listed");
    expect(seen[1]!.busy).toBe(true);
    expect(turns.has(seen[1]!.answerThread)).toBe(false);
    expect(turns.size).toBe(0);
  });

  it("never answers an edit or an integration's post as the person it names, and Retry never replays another person's edit", async () => {
    const { rc, presence, logs, answered } = harness();
    await presence.start();
    // Another person puts a question into the asker's old message by editing it, and a webhook posts as the asker.
    const old = rc.post(asker.id, "chan-listed", "an ordinary line, no question");
    rc.edit(old._id, other.id, "@buddy-token-check the editor's question");
    rc.post(asker.id, "chan-listed", "@buddy-token-check from a webhook", { mention: true, integration: true });
    const real = rc.post(asker.id, "chan-listed", "@buddy-token-check the asker's own question", { mention: true });
    await until(() => answered().length >= 1, "the asker's answer");
    // Every frame delivered and the work it started settled before counting what was answered and heard.
    await rc.drain();
    expect([answered().length, [...new Set(rc.sentBy("chan-listed").map((m) => m.tmid))]]).toEqual([1, [real._id]]);
    expect(logs.filter((line) => line["event"] === "token-agent-heard")).toHaveLength(1);
    // Retry of that answer after someone else edited the question is refused; after the asker's own edit it runs.
    const replyId = rc.sentBy("chan-listed").find((m) => m.tmid === real._id && m.blocks === undefined)?._id ?? "";
    const retry = () => presence.retry({ replyId, roomId: "chan-listed", userId: asker.id, username: asker.username });
    rc.edit(real._id, other.id, "@buddy-token-check a swapped question");
    expect(await retry()).toEqual({ outcome: "refused", reason: "not-requester" });
    rc.edit(real._id, asker.id, "@buddy-token-check the asker's own question, fixed");
    expect(await retry()).toEqual({ outcome: "accepted" });
    await until(() => answered().length === 2, "the retried answer");
    expect(logs.filter((line) => line["event"] === "token-agent-heard")).toHaveLength(2);
  });
});

describe("authority read fresh", () => {
  it("expires what it knows of rooms and people: a deactivated asker, a removed bot, and ADR 0030's DM rule", async () => {
    const { rc, presence, answered } = harness({ ttlMs: 30 });
    const loner = { id: "user-loner-3", username: "loner-three" };
    rc.user(loner.id, loner.username);
    rc.room("dm-loner", "d", [bot.id, loner.id]);
    rc.room("dm-crowd", "d", [bot.id, asker.id, other.id]);
    await presence.start();
    const ask = (roomId: string, person: { id: string; username: string } = asker) => presence.slash({ nonce: randomUUID(), roomId, userId: person.id, username: person.username, text: "a question" });
    const refused = (reason: string) => ({ outcome: "refused", reason });
    // A person in none of the agent's channels is told, in the DM, where it works; a DM is no answer for them.
    const noRoom = { ...refused("asker-no-allowed-room"), hint: { agentName: bot.username, roomIds: ["chan-listed"], dmAllowed: false } };
    expect(await ask("chan-listed")).toEqual({ outcome: "accepted" });
    // A DM counts only with exactly the asker and this bot, and its asker must be in one of the agent's channels now.
    expect(await ask("dm-asker")).toEqual({ outcome: "accepted" });
    expect(await ask("dm-crowd")).toEqual(refused("room-dm-members"));
    expect(await ask("dm-loner", loner)).toEqual(noRoom);
    await until(() => answered().length === 2, "the two answers");
    // Each change shows within a fact's lifetime, with no reconnect: a person who left, then one deactivated.
    rc.rooms.get("chan-listed")?.members.delete(asker.id);
    rc.setActive(other.id, false);
    await sleep(40);
    expect(await ask("dm-asker")).toEqual(noRoom);
    expect(await ask("chan-listed", other)).toEqual(refused("asker-inactive"));
    // The bot removed from a room it was allowed in stops answering there; added back, it answers again.
    rc.rooms.get("chan-listed")?.members.add(asker.id);
    rc.rooms.get("chan-listed")?.members.delete(bot.id);
    await sleep(40);
    expect(await ask("chan-listed")).toEqual({ ...refused("room-not-joined"), hint: { agentName: bot.username, roomIds: [], dmAllowed: false } });
    rc.rooms.get("chan-listed")?.members.add(bot.id);
    await sleep(40);
    expect(await ask("chan-listed")).toEqual({ outcome: "accepted" });
  });

  it("checks again when a queued answer starts: a person deactivated while waiting gets nothing posted", async () => {
    const { rc, presence, logs } = harness({ hold: 300, ttlMs: 30 });
    await presence.start();
    const root = rc.post(asker.id, "chan-listed", "@buddy-token-check slow one", { mention: true });
    await until(() => rc.sentBy("chan-listed").length === 1, "the first placeholder");
    // The same thread: it waits for the answer before it.
    rc.post(other.id, "chan-listed", "@buddy-token-check queued", { tmid: root._id, mention: true });
    await sleep(20);
    rc.setActive(other.id, false);
    await until(() => logs.some((line) => line["reason"] === "asker-inactive"), "the refusal when it starts");
    // Only the first answer's placeholder: the queued one posted nothing.
    expect(rc.sentBy("chan-listed").filter((message) => message.blocks === undefined)).toHaveLength(1);
  });
});

describe("a stop fences every await", () => {
  it("starts nothing for an event waiting on its claim, and closes a connection that opened after it", async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const store = memoryPresenceStore();
    const { rc, presence } = harness({ store: { ...store, claim: async (agentId, eventId) => { await gate; return store.claim(agentId, eventId); } } });
    await presence.start();
    const pending = presence.slash({ nonce: randomUUID(), roomId: "chan-listed", userId: asker.id, username: asker.username, text: "a question" });
    await sleep(20);
    presence.stop("signal");
    open();
    expect(await pending).toEqual({ outcome: "unavailable", reason: "not-listening" });
    await presence.finished;
    expect(rc.sentBy("chan-listed")).toEqual([]);
    let connect: () => void = () => undefined;
    const late = harness({ rc, liveGate: new Promise<void>((resolve) => { connect = resolve; }) });
    const starting = late.presence.start();
    await sleep(20);
    late.presence.stop("signal");
    connect();
    await starting;
    await sleep(20);
    expect([rc.liveCount(), late.presence.state.listening]).toEqual([0, false]);
  });

  it("releases the lock only once the answer's writes have ended, at most drainMs, and starts no card after", async () => {
    let release: () => void = () => undefined;
    const lock = memoryLock();
    const { rc, presence, editsStarted } = harness({ lock, updateGate: new Promise<void>((resolve) => { release = resolve; }) });
    await presence.start();
    rc.post(asker.id, "chan-listed", "@buddy-token-check a question", { mention: true });
    await until(() => editsStarted() > 0, "an edit in flight");
    presence.stop("signal");
    await sleep(50);
    expect(lock.holders()).toBe(1);
    release();
    await presence.finished;
    expect(lock.holders()).toBe(0);
    const calls = rc.calls.length;
    await sleep(50);
    expect(rc.calls.length).toBe(calls);
    expect(rc.sentBy("chan-listed").filter((message) => message.blocks !== undefined)).toEqual([]);
    // A write that never ends holds the lock no longer than the drain allows.
    const stuck = harness({ rc, lock, drainMs: 100, updateGate: new Promise<void>(() => undefined) });
    await stuck.presence.start();
    rc.post(asker.id, "chan-listed", "@buddy-token-check another", { mention: true });
    await until(() => stuck.editsStarted() > 0, "a stuck edit");
    stuck.presence.stop("signal");
    await stuck.presence.finished;
    expect(lock.holders()).toBe(0);
  });
});

describe("draft, disabled and a refused token", () => {
  it("a draft agent never connects, subscribes or answers", async () => {
    const { rc, presence, logs } = harness({ agent: record({ status: "draft" }) });
    await presence.start();
    expect(rc.calls).toEqual([]);
    expect(rc.liveCount()).toBe(0);
    expect(logs).toEqual([expect.objectContaining({ event: "token-agent-not-started", reason: "draft" })]);
  });

  it("disabling stops a running answer at once and nothing more is posted", async () => {
    const { rc, presence, logs } = harness({ hold: 1500 });
    await presence.start();
    rc.post(asker.id, "chan-listed", "@buddy-token-check slow question", { mention: true });
    await until(() => rc.sentBy("chan-listed").length === 1, "the placeholder");
    presence.update(record({ status: "disabled" }));
    await presence.finished;
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Only the placeholder, at most edited to a status line with its elapsed time: no answer.
    expect(rc.sentBy("chan-listed").map((m) => m.msg.replace(/^\S+ /, "").replace(/ · \d+ s$/, ""))).toEqual(["Thinking"]);
    expect(logs).toContainEqual(expect.objectContaining({ event: "token-agent-stopped", reason: "disabled" }));
    expect(rc.liveCount()).toBe(0);
    expect(await presence.slash({ nonce: randomUUID(), roomId: "chan-listed", userId: asker.id, username: asker.username, text: "again" })).toEqual({ outcome: "unavailable", reason: "disabled" });
  });

  it("a 401 stops everything without a retry and stores needs-token before the lock goes, which a restart keeps", async () => {
    const lock = memoryLock();
    const durable = memoryPresenceStore();
    const heldWhenStored: number[] = [];
    const slowStore: PresenceStore = { ...durable, setTokenState: async (agentId, state) => { await sleep(50); await durable.setTokenState(agentId, state); heldWhenStored.push(lock.holders()); } };
    const { rc, presence, store, logs } = harness({ hold: 1500, lock, store: slowStore });
    await presence.start();
    rc.post(asker.id, "chan-listed", "@buddy-token-check question", { mention: true });
    await until(() => rc.sentBy("chan-listed").length === 1, "the placeholder");
    rc.deactivate();
    await presence.finished;
    const callsAtStop = rc.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(rc.calls.length).toBe(callsAtStop);
    expect(presence.state.tokenState).toBe("needs-token");
    expect(await store.tokenState("buddy-token")).toBe("needs-token");
    expect([heldWhenStored, lock.holders()]).toEqual([[1], 0]);
    expect(logs.filter((line) => line["event"] === "token-agent-needs-token")).toHaveLength(1);
    const again = harness({ rc, store });
    await again.presence.start();
    expect(again.logs).toEqual([expect.objectContaining({ event: "token-agent-not-started", reason: "needs-token" })]);
  });
});

describe("refused by its setup", () => {
  /** A workspace with a second refused agent in the room: a bot account, like this one, with its own off line. */
  const withOtherBot = () => {
    const rc = fakeRocketChat();
    rc.user(asker.id, asker.username);
    rc.user(other.id, other.username);
    rc.user("bot-second-9", "second-refused-bot", { roles: ["bot"] });
    rc.room("chan-listed", "c", [bot.id, asker.id, other.id, "bot-second-9"]);
    return rc;
  };
  const offs = (logs: Record<string, unknown>[]) => logs.filter((line) => line["reason"] === "agent-off").map((line) => line["told"]);

  it("tells each person once per room that it is off, in the thread, and never a bot, another refused agent or itself", async () => {
    const rc = withOtherBot();
    const { presence, logs, scripted } = harness({ rc, agent: record({ status: "refused" }) });
    await presence.start();
    const first = rc.post(asker.id, "chan-listed", "@buddy-token-check are you there?", { mention: true });
    await until(() => offs(logs).length === 1, "the first off line");
    rc.post(asker.id, "chan-listed", "@buddy-token-check hello?", { mention: true });
    await until(() => offs(logs).length === 2, "the second question");
    // The other refused agent's own off line, mentioning this one, and this bot's own message: neither is a person.
    rc.post("bot-second-9", "chan-listed", `@buddy-token-check ${offLine}`, { mention: true });
    const own = rc.post(bot.id, "chan-listed", "@buddy-token-check talking to myself", { mention: true });
    await until(() => logs.some((line) => line["reason"] === "asker-not-person"), "the bot refused");
    const second = rc.post(other.id, "chan-listed", "@buddy-token-check me too?", { mention: true });
    await until(() => offs(logs).length === 3, "the other person's off line");
    await sleep(100);
    expect(rc.sentBy("chan-listed").filter((m) => m._id !== own._id).map((m) => [m.tmid, m.msg])).toEqual([[first._id, offLine], [second._id, offLine]]);
    expect(offs(logs)).toEqual([true, false, true]);
    expect(scripted.calls()).toBe(0);
  });

  it("never answers later a question that got the off line, after it runs again or restarts", async () => {
    const first = harness({ agent: record({ status: "refused" }) });
    await first.presence.start();
    const base = Date.now();
    const told = first.rc.post(asker.id, "chan-listed", "@buddy-token-check while off", { mention: true, at: base + 1_000 });
    await until(() => offs(first.logs).length === 1, "the off line");
    // Fixed: it runs again in place, then restarts and catches up; only a question asked since is answered.
    first.presence.update(record());
    const after = first.rc.post(asker.id, "chan-listed", "@buddy-token-check and now?", { mention: true, at: base + 2_000 });
    await until(() => first.answered().length === 1, "the answer after the fix");
    first.presence.stop("signal");
    await first.presence.finished;
    const second = harness({ rc: first.rc, store: first.store });
    await second.presence.start();
    await until(() => second.logs.some((line) => line["event"] === "token-agent-caught-up"), "the catch-up");
    await sleep(100);
    expect(first.rc.sentBy("chan-listed").filter((m) => m.tmid === told._id).map((m) => m.msg)).toEqual([offLine]);
    expect(first.rc.sentBy("chan-listed").filter((m) => m.tmid === after._id && m.blocks === undefined)).toHaveLength(1);
    expect([first.answered().length, second.answered().length]).toEqual([1, 0]);
  });
});

describe("catch-up and one poster", () => {
  it("answers what it missed while away exactly once, after a restart and after a dropped connection", async () => {
    const first = harness();
    await first.presence.start();
    const base = Date.now();
    first.rc.post(asker.id, "chan-listed", "@buddy-token-check first", { mention: true, at: base + 1_000 });
    await until(() => first.answered().length === 1, "the first answer");
    first.presence.stop("signal");
    await first.presence.finished;
    const missed = first.rc.post(asker.id, "chan-listed", "@buddy-token-check while away", { mention: true, live: false, at: base + 2_000 });
    const second = harness({ rc: first.rc, store: first.store });
    await second.presence.start();
    await until(() => second.answered().length === 1, "the missed answer");
    expect(first.rc.sentBy("chan-listed").filter((m) => m.tmid === missed._id && m.blocks === undefined)).toHaveLength(1);
    first.rc.dropLive();
    first.rc.post(asker.id, "chan-listed", "@buddy-token-check during the drop", { mention: true, live: false, at: base + 3_000 });
    await until(() => second.answered().length === 2, "the answer after reconnect");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(second.answered()).toHaveLength(2);
  });

  it("keeps one cursor per room: a message stamped before another room's newest, written while away, is still answered", async () => {
    const h = harness();
    await h.presence.start();
    const live = h.rc.post(asker.id, "chan-listed", "@buddy-token-check the newest, in the channel", { mention: true, at: Date.now() + 120_000 });
    await until(() => h.answered().length === 1, "the channel answer");
    h.rc.dropLive();
    // The DM's server time lags the channel's by a minute: one cursor for both rooms would skip it.
    h.rc.post(asker.id, "dm-asker", "a DM written while away", { live: false, at: Date.parse(live.ts) - 60_000 });
    await until(() => h.answered().length === 2, "the lagging DM's answer");
    await sleep(100);
    expect(h.answered()).toHaveLength(2);
    expect(await h.store.lastSeen("buddy-token", "dm-asker")).toBe(Date.parse(live.ts) - 60_000);
  });

  it("has one reconnect owner: a failed catch-up and repeated drops never leave a second connection or a second loop", async () => {
    const h = harness({ failSyncs: 2 });
    await h.presence.start();
    await until(() => h.presence.state.listening, "listening after the failed catch-ups");
    expect(h.rc.liveCount()).toBe(1);
    const listened = () => h.logs.filter((line) => line["event"] === "token-agent-listening").length;
    for (let drop = 1; drop <= 3; drop += 1) {
      h.rc.dropLive();
      await until(() => listened() === drop + 1, "listening again");
    }
    await sleep(100);
    expect([h.rc.liveCount(), listened(), h.logs.filter((line) => line["event"] === "token-agent-live-closed").length]).toEqual([1, 4, 3]);
    h.presence.stop("signal");
    await h.presence.finished;
    await sleep(60);
    expect(h.rc.liveCount()).toBe(0);
  });

  it("a connection that closes while its cursors are read never listens; the reconnect listens once its own cursors are in", async () => {
    // Each cursor read waits on the gate in place when it starts: the first attempt's on one, the reconnect's on the next.
    const inner = memoryPresenceStore();
    const opens: (() => void)[] = [];
    const gates = [0, 1].map(() => new Promise<void>((resolve) => { opens.push(resolve); }));
    let phase = 0, firstReads = 0;
    const store: PresenceStore = { ...inner, lastSeen: async (agentId, roomId) => {
      const gate = gates[phase];
      if (phase === 0) firstReads += 1;
      await gate;
      return inner.lastSeen(agentId, roomId);
    } };
    const h = harness({ store });
    const listened = () => h.logs.filter((line) => line["event"] === "token-agent-listening").length;
    const started = h.presence.start();
    await until(() => firstReads > 0, "the first attempt reading its cursors");
    phase = 1;
    h.rc.dropLive();
    await until(() => h.logs.some((line) => line["event"] === "token-agent-live-closed"), "the close");
    opens[0]?.();
    await started;
    await sleep(100);
    expect([h.presence.state.listening, listened()]).toEqual([false, 0]);
    opens[1]?.();
    await until(() => h.presence.state.listening, "the reconnect listening");
    await until(() => listened() === 1, "the reconnect's listening line");
    expect(h.rc.liveCount()).toBe(1);
  });

  it("answers once a question that arrives live while its cursors are read, though the server stamps it before the catch-up floor", async () => {
    const inner = memoryPresenceStore();
    let open: () => void = () => undefined, reads = 0;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const h = harness({ store: { ...inner, lastSeen: async (agentId, roomId) => { reads += 1; await gate; return inner.lastSeen(agentId, roomId); } } });
    const started = h.presence.start();
    await until(() => reads > 0, "the cursor reads");
    expect([h.rc.liveCount(), h.presence.state.listening]).toEqual([1, false]);
    // Subscribed, not yet listening: the server's clock is half a minute behind the engine's, so catch-up skips it.
    h.rc.post(asker.id, "chan-listed", "@buddy-token-check asked while it connects", { mention: true, at: Date.now() - 30_000 });
    await h.rc.drain();
    open();
    await started;
    await until(() => h.answered().length === 1, "the answer to the early question");
    await sleep(100);
    expect(h.answered()).toHaveLength(1);
  });

  it("keeps a bounded count and size of what arrives while its cursors are read, and a flood from a room it does not serve reaches no model", async () => {
    // Past 100 messages, or 1 MiB of them as JSON, the rest of what arrives before it listens is dropped, logged once.
    const cases = [["count", "@buddy-token-check flood-marker", 150, 100], ["bytes", `@buddy-token-check flood-marker ${"x".repeat(200_000)}`, 10, 6]] as const;
    for (const [reason, text, flood, kept] of cases) {
      const inner = memoryPresenceStore();
      let open: () => void = () => undefined, reads = 0;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      const h = harness({ store: { ...inner, lastSeen: async (agentId, roomId) => { reads += 1; await gate; return inner.lastSeen(agentId, roomId); } } });
      const events = (name: string): Record<string, unknown>[] => h.logs.filter((line) => line["event"] === name);
      const started = h.presence.start();
      await until(() => reads > 0, "the cursor reads");
      h.rc.post(asker.id, "chan-listed", "@buddy-token-check the first question", { mention: true, at: Date.now() - 30_000 });
      for (let sent = 0; sent < flood; sent += 1) h.rc.post(asker.id, "chan-unlisted", text, { mention: true, at: Date.now() - 30_000 });
      await h.rc.drain();
      expect(events("token-agent-early-overflow"), reason).toEqual([{ event: "token-agent-early-overflow", agentId: "buddy-token", reason, kept }]);
      expect([h.presence.state.listening, events("token-agent-refused").length]).toEqual([false, 0]);
      open();
      await started;
      await until(() => h.answered().length === 1, "the answer to the first question");
      await sleep(100);
      // Only the first question reached the model; each kept flood message was refused by the room check in turn, and
      // none of the dropped ones was heard at all.
      expect([h.answered().length, h.scripted.calls(), events("token-agent-early-overflow").length]).toEqual([1, 1, 1]);
      expect(events("token-agent-refused").map((line) => line["reason"])).toEqual(Array.from({ length: kept - 1 }, () => "room-not-listed"));
      expect(JSON.stringify(h.scripted.prompts)).not.toContain("flood-marker");
      expect(JSON.stringify(h.logs)).not.toContain("flood-marker");
      expect(h.rc.sentBy("chan-unlisted")).toEqual([]);
      h.presence.stop("signal");
    }
  });

  it("drops what is left to replay when a stop or a close lands while a replayed question waits on its claim", async () => {
    // A stop answers nothing; after a close the question already being taken goes on, and the rest are never heard.
    for (const [ending, answers] of [["stop", 0], ["close", 1]] as const) {
      const inner = memoryPresenceStore();
      let openCursors: () => void = () => undefined, openClaim: () => void = () => undefined, reads = 0, claims = 0;
      const cursorGate = new Promise<void>((resolve) => { openCursors = resolve; });
      const claimGate = new Promise<void>((resolve) => { openClaim = resolve; });
      const h = harness({ store: {
        ...inner,
        lastSeen: async (agentId, roomId) => { reads += 1; await cursorGate; return inner.lastSeen(agentId, roomId); },
        claim: async (agentId, eventId) => { claims += 1; if (claims === 1) await claimGate; return inner.claim(agentId, eventId); },
      } });
      const started = h.presence.start();
      await until(() => reads > 0, "the cursor reads");
      for (const text of ["first", "second", "third"]) h.rc.post(asker.id, "chan-listed", `@buddy-token-check ${text} queued question`, { mention: true, at: Date.now() - 30_000 });
      await h.rc.drain();
      openCursors();
      await until(() => claims === 1, "the first replayed claim");
      expect(h.presence.state.listening, ending).toBe(true);
      if (ending === "stop") h.presence.stop("signal");
      else {
        h.rc.dropLive();
        await until(() => h.logs.some((line) => line["event"] === "token-agent-listening") && h.rc.liveCount() === 1, "the reconnect listening");
      }
      openClaim();
      await started;
      await sleep(200);
      expect([claims, h.answered().length, h.scripted.calls()], ending).toEqual([1, answers, answers]);
      expect(JSON.stringify(h.scripted.prompts), ending).not.toMatch(/second queued|third queued/);
      h.presence.stop("signal");
    }
  });

  it("two copies on one token: only the lock holder listens, the other takes over and answers nothing twice", async () => {
    const lock = memoryLock();
    const store = memoryPresenceStore();
    const one = harness({ lock, store });
    const two = harness({ rc: one.rc, lock, store });
    await one.presence.start();
    const waiting = two.presence.start();
    rc_post(one, "@buddy-token-check once");
    await until(() => one.answered().length === 1, "the holder's answer");
    expect(two.presence.state.listening).toBe(false);
    expect(one.rc.liveCount()).toBe(1);
    one.presence.stop("signal");
    await waiting;
    await until(() => two.presence.state.listening, "the takeover");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(two.answered()).toHaveLength(0);
    expect(await store.claim("buddy-token", one.rc.messages.find((m) => m.msg.includes("once"))?._id ?? "")).toBe(false);
  });

  it("reports claimed() state per agent through memoryPresenceStore and tokenStateFence without claiming", async () => {
    const raw = memoryPresenceStore();
    const fenced = tokenStateFence(raw).forPresence("buddy-token");
    expect(await raw.claimed("buddy-token", "ev-1")).toBe(false);
    expect(await fenced.claimed("buddy-token", "ev-1")).toBe(false);
    expect(await raw.claim("buddy-token", "ev-1")).toBe(true);
    expect(await raw.claimed("buddy-token", "ev-1")).toBe(true);
    expect(await fenced.claimed("buddy-token", "ev-1")).toBe(true);
    expect(await raw.claimed("other-agent", "ev-1")).toBe(false);
  });

  it("drops a redelivered or concurrent duplicate before user_busy while keeping authority first and distinct events user_busy", async () => {
    // (a) Redelivered live/catch-up event while the asker's first turn is in-flight drops as duplicate, not user_busy;
    // (b) a different event from the same asker while in-flight still returns user_busy.
    let releaseFirst: () => void = () => undefined;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstStarted = false;
    const notices: unknown[] = [];
    const { rc, presence, logs } = harness({
      userRunning: 1,
      notify: (notice) => { notices.push(notice); return Promise.resolve(); },
      wrapAnswer: (base) => async (turn) => {
        firstStarted = true;
        await firstHeld;
        await base(turn);
      },
    });
    await presence.start();
    const first = rc.post(asker.id, "chan-listed", "@buddy-token-check first question", { mention: true, at: Date.now() });
    await until(() => firstStarted, "first turn running");
    // Reconnect catch-up replays the still-in-flight message id (`first._id`) while the user's busy slot is held.
    rc.dropLive();
    await until(() => logs.filter((line) => line["event"] === "token-agent-listening").length === 2, "listening after reconnect");
    expect(logs.some((line) => line["event"] === "token-agent-duplicate" && line["via"] === "catch-up")).toBe(true);
    expect(logs.some((line) => line["event"] === "token-agent-refused" && line["reason"] === "user_busy")).toBe(false);
    // A distinct question from the same user while the first is still running hits user_busy.
    expect(await presence.slash({ nonce: "distinct-while-busy", roomId: "chan-listed", userId: asker.id, username: asker.username, text: "second" })).toEqual({ outcome: "refused", reason: "user_busy" });
    // Only an explicit live mention gets a busy notice, even when the same person also asks in a DM.
    rc.post(asker.id, "dm-asker", "a plain DM");
    await until(() => logs.some((line) => line["reason"] === "user_busy" && line["roomId"] === "dm-asker"), "plain DM refused");
    expect(notices).toEqual([]);
    rc.post(asker.id, "chan-listed", "@buddy-token-check another question", { mention: true });
    await until(() => notices.length === 1, "live mention refused privately");
    expect(notices).toEqual([{ roomId: "chan-listed", userId: asker.id, reason: "user_busy" }]);
    releaseFirst();
    await until(() => logs.some((line) => line["event"] === "token-agent-answer-posted"), "first answer posted");
    expect(rc.sentBy("chan-listed").filter((m) => m.tmid === first._id)).toHaveLength(1);

    // (c) Two concurrent take() calls with the same eventId while claimed() is pending admit one and drop the second as duplicate.
    let releaseClaimed: () => void = () => undefined;
    const claimedGate = new Promise<void>((resolve) => { releaseClaimed = resolve; });
    let claimedChecks = 0;
    const baseStore = memoryPresenceStore();
    const gatedStore: PresenceStore = {
      ...baseStore,
      claimed: async (agentId, eventId) => {
        claimedChecks += 1;
        if (claimedChecks === 1) await claimedGate;
        return baseStore.claimed(agentId, eventId);
      },
    };
    const concurrent = harness({ userRunning: 1, store: gatedStore });
    await concurrent.presence.start();
    const sameNonce = "concurrent-same-nonce";
    const firstCall = concurrent.presence.slash({ nonce: sameNonce, roomId: "chan-listed", userId: asker.id, username: asker.username, text: "race" });
    await until(() => claimedChecks === 1, "first call inside claimed()");
    const secondCall = concurrent.presence.slash({ nonce: sameNonce, roomId: "chan-listed", userId: asker.id, username: asker.username, text: "race" });
    expect(await secondCall).toEqual({ outcome: "refused", reason: "duplicate" });
    releaseClaimed();
    expect(await firstCall).toEqual({ outcome: "accepted" });
    await until(() => concurrent.answered().length === 1, "concurrent winner answered");
    expect(concurrent.logs.some((line) => line["event"] === "token-agent-refused" && line["reason"] === "user_busy")).toBe(false);

    // (d) An unauthorized user replaying a claimed eventId fails authority first and never queries store.claimed.
    let unauthorizedClaimedReads = 0;
    const scopedStoreBase = memoryPresenceStore();
    await scopedStoreBase.claim("buddy-token", "slash-replayed-nonce");
    const scopedStore: PresenceStore = {
      ...scopedStoreBase,
      claimed: async (agentId, eventId) => {
        unauthorizedClaimedReads += 1;
        return scopedStoreBase.claimed(agentId, eventId);
      },
    };
    const scoped = harness({
      agent: record({ askerScope: { mode: "selected_users", userIds: [asker.id] } }),
      store: scopedStore,
    });
    await scoped.presence.start();
    expect(await scoped.presence.slash({ nonce: "replayed-nonce", roomId: "chan-listed", userId: other.id, username: other.username, text: "probe" })).toEqual({ outcome: "refused", reason: "asker-not-allowed" });
    expect(unauthorizedClaimedReads).toBe(0);
  });

  it("drops a repeated Retry click while the first retry is in flight as duplicate rather than user_busy", async () => {
    let releaseRetry: () => void = () => undefined;
    const retryHeld = new Promise<void>((resolve) => { releaseRetry = resolve; });
    let retryStarted = false;
    const { rc, presence, logs, answered } = harness({
      userRunning: 1,
      wrapAnswer: (base) => async (turn) => {
        if (turn.via === "retry") {
          retryStarted = true;
          await retryHeld;
        }
        await base(turn);
      },
    });
    await presence.start();
    const first = rc.post(asker.id, "chan-listed", "@buddy-token-check retry once", { mention: true, at: Date.now() });
    await until(() => answered().length === 1, "initial answer");
    const replyId = rc.sentBy("chan-listed").find((m) => m.tmid === first._id && m.blocks === undefined)?._id ?? "";
    expect(replyId).not.toBe("");
    const clickRetry = () => presence.retry({ replyId, roomId: "chan-listed", userId: asker.id, username: asker.username });
    expect(await clickRetry()).toEqual({ outcome: "accepted" });
    await until(() => retryStarted, "first retry running");
    // Second click on the same Retry button (`retry-<replyId>`) while the first retry holds the user's busy slot.
    expect(await clickRetry()).toEqual({ outcome: "refused", reason: "duplicate" });
    expect(logs.some((line) => line["event"] === "token-agent-duplicate" && line["via"] === "retry")).toBe(true);
    expect(logs.some((line) => line["event"] === "token-agent-refused" && line["reason"] === "user_busy")).toBe(false);
    releaseRetry();
    await until(() => answered().length === 2, "first retry answer posted");
  });

  const url = ownDatabase("token_agent");
  it.skipIf(url === undefined)("in Postgres, a claim goes to one caller only and the engine's lock admits one owner", async () => {
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    // pool.end() settles before each socket closes; the database's forced drop at teardown may then end one.
    pool.on("connect", (client) => { client.on("error", () => undefined); });
    try {
      const store = postgresPresenceStore(pool, "public");
      await store.init();
      expect(await store.claimed("buddy-token", "msg-race")).toBe(false);
      const claims = await Promise.all(Array.from({ length: 8 }, () => store.claim("buddy-token", "msg-race")));
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await store.claimed("buddy-token", "msg-race")).toBe(true);
      expect(await store.claimed("other-agent", "msg-race")).toBe(false);
      // Each room keeps its own cursor, only forward; a room with none starts from the old single cursor, if any.
      await store.advance("buddy-token", "room-a", 2000);
      await store.advance("buddy-token", "room-a", 1000);
      await store.advance("buddy-token", "room-b", 500);
      expect([await store.lastSeen("buddy-token", "room-a"), await store.lastSeen("buddy-token", "room-b"), await store.lastSeen("buddy-token", "room-c")]).toEqual([2000, 500, 0]);
      await pool.query(`insert into public.token_agent_cursor (agent_id, last_seen) values ('buddy-token', 1500) on conflict (agent_id) do update set last_seen = 1500`);
      expect([await store.lastSeen("buddy-token", "room-b"), await store.lastSeen("buddy-token", "room-c")]).toEqual([500, 1500]);
      await store.noteReply("buddy-token", "msg-race", "reply-1", { askedId: "msg-race", roomId: "room1", threadId: "thread1", askerId: asker.id });
      expect(await store.replyOf("buddy-token", "reply-1")).toEqual({ askedId: "msg-race", roomId: "room1", threadId: "thread1", askerId: asker.id });
      const database = { connectionString: url ?? "" };
      const owner = await acquireOwnership({ database, team: "token-test", schema: "token_lock", settings: defaultOwnership, log: () => undefined });
      let second = false;
      const contender = acquireOwnership({ database, team: "token-test", schema: "token_lock", settings: { ...defaultOwnership, checkSeconds: 1 }, log: () => undefined, onWaiting: () => { second = true; } });
      await until(() => second, "the second copy to wait");
      await owner.release();
      await (await contender).release();
    } finally { await pool.end(); }
  });

  it.skipIf(url === undefined)("in Postgres, skips mentions stamped before creation, while disabled, or while needing a token, and answers post-active mentions", async () => {
    const schema = `floor_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    pool.on("connect", (client) => { client.on("error", () => undefined); });
    try {
      await pool.query(`create schema ${schema}`);
      const rawStore = postgresPresenceStore(pool, schema);
      await rawStore.init();
      const fence = tokenStateFence(rawStore);
      const botAccount = { ...bot, token, type: "bot" };
      const rc = fakeRocketChat([botAccount]);
      rc.user(asker.id, asker.username);
      rc.room("chan-listed", "c", [bot.id, asker.id]);
      // (i) Brand-new agent skips mention stamped before creation.
      rc.post(asker.id, "chan-listed", "@buddy-token-check before creation", { mention: true, live: false, at: Date.now() - 5_000 });
      const h1 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h1.presence.start();
      const whileActive = rc.post(asker.id, "chan-listed", "@buddy-token-check while active", { mention: true, at: Date.now() });
      await until(() => h1.answered().length === 1, "initial active answer");
      // (ii) Disabled agent skips mention posted while off and answers once re-enabled.
      h1.presence.update(record({ status: "disabled" }));
      await h1.presence.finished;
      await sleep(15);
      rc.post(asker.id, "chan-listed", "@buddy-token-check while disabled", { mention: true, live: false, at: Date.now() });
      await sleep(15);
      const h2 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h2.presence.start();
      const afterEnable = rc.post(asker.id, "chan-listed", "@buddy-token-check after re-enable", { mention: true, at: Date.now() });
      await until(() => h2.answered().length === 1, "post-enable answer");
      // (iii) 401 (needs-token) skips mention posted while without a token even after setTokenState("present") and restart.
      botAccount.token = "synthetic-revoked-token-0123456789";
      rc.dropLive();
      await h2.presence.finished;
      expect(await rawStore.tokenState("buddy-token")).toBe("needs-token");
      await sleep(15);
      rc.post(asker.id, "chan-listed", "@buddy-token-check while without token", { mention: true, live: false, at: Date.now() });
      await sleep(15);
      botAccount.token = token;
      await fence.setTokenState("buddy-token", "present");
      const h3 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h3.presence.start();
      const afterRestore = rc.post(asker.id, "chan-listed", "@buddy-token-check after token restored", { mention: true, at: Date.now() });
      await until(() => h3.answered().length === 1, "post-restore answer");
      await sleep(100);
      await rc.drain();
      expect([...new Set(rc.sentBy("chan-listed").map((m) => m.tmid))]).toEqual([whileActive._id, afterEnable._id, afterRestore._id]);
      h3.presence.stop("signal");
      await h3.presence.finished;
    } finally { await pool.end(); }
  });

  it.skipIf(url === undefined)("in Postgres, an active agent stopped on signal keeps its floor across present restore and catches up an outage mention once", async () => {
    const schema = `outage_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    pool.on("connect", (client) => { client.on("error", () => undefined); });
    try {
      await pool.query(`create schema ${schema}`);
      const rawStore = postgresPresenceStore(pool, schema);
      await rawStore.init();
      const fence = tokenStateFence(rawStore);
      const rc = fakeRocketChat();
      rc.user(asker.id, asker.username);
      rc.room("chan-listed", "c", [bot.id, asker.id]);
      const h1 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h1.presence.start();
      const beforeOutage = rc.post(asker.id, "chan-listed", "@buddy-token-check before outage", { mention: true, at: Date.now() });
      await until(() => h1.answered().length === 1, "answer before outage");
      h1.presence.stop("signal");
      await h1.presence.finished;
      await sleep(15);
      const duringOutage = rc.post(asker.id, "chan-listed", "@buddy-token-check during engine outage", { mention: true, live: false, at: Date.now() });
      await sleep(15);
      // Matches token-claim.ts reuse() -> restore() calling setTokenState("present") on a normal engine restart.
      await fence.setTokenState("buddy-token", "present");
      const h2 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h2.presence.start();
      await until(() => h2.answered().length === 1, "outage mention caught up");
      await sleep(100);
      await rc.drain();
      expect(h2.answered()).toHaveLength(1);
      expect([...new Set(rc.sentBy("chan-listed").map((m) => m.tmid))]).toEqual([beforeOutage._id, duringOutage._id]);
      expect(rc.sentBy("chan-listed").filter((m) => m.tmid === duringOutage._id && m.blocks === undefined)).toHaveLength(1);
      h2.presence.stop("signal");
      await h2.presence.finished;
    } finally { await pool.end(); }
  });

  it.skipIf(url === undefined)("in Postgres, a failed deactivation write fails closed on recovery without breaking later outage catch-up", async () => {
    const schema = `fail_off_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    pool.on("connect", (client) => { client.on("error", () => undefined); });
    try {
      await pool.query(`create schema ${schema}`);
      let failDeactivate = false;
      let failActivate = false;
      const db: Queryable = {
        query(text, values) {
          if (failDeactivate && text.includes("set active = false") && !text.includes("needs-token")) {
            failDeactivate = false;
            return Promise.reject(new Error("transient-db-deactivate"));
          }
          if (failActivate && text.includes("returning catch_up_floor")) {
            failActivate = false;
            return Promise.reject(new Error("transient-db-activate"));
          }
          return pool.query<Record<string, unknown>>(text, values);
        },
      };
      const rawStore = postgresPresenceStore(db, schema);
      await rawStore.init();
      const fence = tokenStateFence(rawStore);
      const rc = fakeRocketChat();
      rc.user(asker.id, asker.username);
      rc.room("chan-listed", "c", [bot.id, asker.id]);
      const h1 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h1.presence.start();
      const beforeDisable = rc.post(asker.id, "chan-listed", "@buddy-token-check before disable", { mention: true, at: Date.now() });
      await until(() => h1.answered().length === 1, "answer before disable");
      // Deactivation SQL fails transiently: row stays active in Postgres, while pendingOff retains the unresolved off transition.
      failDeactivate = true;
      h1.presence.update(record({ status: "disabled" }));
      await h1.presence.finished;
      expect(h1.logs).toContainEqual({ event: "token-agent-token-state-failed", agentId: "buddy-token", error: "Error" });
      await sleep(15);
      rc.post(asker.id, "chan-listed", "@buddy-token-check during failed deactivate", { mention: true, live: false, at: Date.now() });
      await sleep(15);
      // If Postgres is still down on re-enable, activation rejects and fails closed without listening or clearing pendingOff.
      failActivate = true;
      const hFail = harness({ rc, store: fence.forPresence("buddy-token") });
      await expect(hFail.presence.start()).rejects.toThrow("transient-db-activate");
      expect([hFail.presence.state.listening, rc.liveCount()]).toEqual([false, 0]);
      hFail.presence.stop("start-failed");
      await hFail.presence.finished;
      // Once Postgres recovers, re-enable advances catch_up_floor and skips the off-interval mention.
      const h2 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h2.presence.start();
      const afterEnable = rc.post(asker.id, "chan-listed", "@buddy-token-check after recovery", { mention: true, at: Date.now() });
      await until(() => h2.answered().length === 1, "post-recovery answer");
      // A subsequent normal signal outage still preserves the floor and catches up its outage mention.
      h2.presence.stop("signal");
      await h2.presence.finished;
      await sleep(15);
      const duringOutage = rc.post(asker.id, "chan-listed", "@buddy-token-check normal signal outage", { mention: true, live: false, at: Date.now() });
      await sleep(15);
      const h3 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h3.presence.start();
      await until(() => h3.answered().length === 1, "normal outage caught up after recovery");
      // A failed deactivate on synchronous disabled startup also logs safely, stops cleanly, and fails closed on re-enable.
      h3.presence.stop("signal");
      await h3.presence.finished;
      failDeactivate = true;
      const disabledFail = harness({ rc, agent: record({ status: "disabled" }), store: fence.forPresence("buddy-token") });
      await disabledFail.presence.start();
      expect(disabledFail.presence.state.stopped).toBe(true);
      expect(disabledFail.logs).toContainEqual({ event: "token-agent-token-state-failed", agentId: "buddy-token", error: "Error" });
      expect(disabledFail.logs).toContainEqual({ event: "token-agent-not-started", agentId: "buddy-token", reason: "disabled" });
      await sleep(15);
      rc.post(asker.id, "chan-listed", "@buddy-token-check after refused deactivate fail", { mention: true, live: false, at: Date.now() });
      await sleep(15);
      const h4 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h4.presence.start();
      const afterRefusedFail = rc.post(asker.id, "chan-listed", "@buddy-token-check after refused recovery", { mention: true, at: Date.now() });
      await until(() => h4.answered().length === 1, "post-refused-recovery answer");
      await sleep(100);
      await rc.drain();
      expect([...new Set(rc.sentBy("chan-listed").map((m) => m.tmid))]).toEqual([beforeDisable._id, afterEnable._id, duringOutage._id, afterRefusedFail._id]);
      h4.presence.stop("signal");
      await h4.presence.finished;
    } finally { await pool.end(); }
  });

  it.skipIf(url === undefined)("in Postgres, catch-up answers two distinct mentions at the exact floor millisecond once across reconnect and excludes pre-floor", async () => {
    const schema = `boundary_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    pool.on("connect", (client) => { client.on("error", () => undefined); });
    try {
      await pool.query(`create schema ${schema}`);
      const rawStore = postgresPresenceStore(pool, schema);
      await rawStore.init();
      const fence = tokenStateFence(rawStore);
      const rc = fakeRocketChat();
      rc.user(asker.id, asker.username);
      rc.room("chan-listed", "c", [bot.id, asker.id]);
      let openLiveGate: () => void = () => undefined;
      const liveGate = new Promise<void>((resolve) => { openLiveGate = resolve; });
      const h = harness({ rc, store: fence.forPresence("buddy-token"), liveGate });
      const starting = h.presence.start();
      await until(() => h.logs.some((line) => line["event"] === "token-agent-started"), "activation committed before live connect");
      const { rows } = await pool.query<{ catch_up_floor: string }>(`select catch_up_floor::text from ${schema}.token_agent_cursor where agent_id = 'buddy-token'`);
      const floor = Number(rows[0]?.catch_up_floor ?? 0);
      expect(floor).toBeGreaterThan(0);
      rc.post(asker.id, "chan-listed", "@buddy-token-check pre-floor ms", { mention: true, live: false, at: floor - 1 });
      const atFloorA = rc.post(asker.id, "chan-listed", "@buddy-token-check at-floor-a", { mention: true, live: false, at: floor });
      const atFloorB = rc.post(asker.id, "chan-listed", "@buddy-token-check at-floor-b", { mention: true, live: false, at: floor });
      openLiveGate();
      await starting;
      await until(() => h.answered().length === 2, "both at-boundary mentions answered");
      // Reconnecting overlaps the same boundary millisecond again; atomic claims prevent any duplicate answer.
      rc.dropLive();
      await until(() => h.logs.filter((line) => line["event"] === "token-agent-listening").length === 2, "listening after reconnect");
      await sleep(100);
      await rc.drain();
      expect(h.answered()).toHaveLength(2);
      expect([...new Set(rc.sentBy("chan-listed").map((m) => m.tmid))].sort()).toEqual([atFloorA._id, atFloorB._id].sort());
      expect(rc.sentBy("chan-listed").filter((m) => m.tmid === atFloorA._id && m.blocks === undefined)).toHaveLength(1);
      expect(rc.sentBy("chan-listed").filter((m) => m.tmid === atFloorB._id && m.blocks === undefined)).toHaveLength(1);
      h.presence.stop("signal");
      await h.presence.finished;
    } finally { await pool.end(); }
  });

  it.skipIf(url === undefined)("in Postgres, an offline-disabled startup after a signal stop deactivates the persisted active row and skips off-interval mentions", async () => {
    const schema = `offline_off_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    pool.on("connect", (client) => { client.on("error", () => undefined); });
    try {
      await pool.query(`create schema ${schema}`);
      const rawStore = postgresPresenceStore(pool, schema);
      await rawStore.init();
      const fence = tokenStateFence(rawStore);
      const rc = fakeRocketChat();
      rc.user(asker.id, asker.username);
      rc.room("chan-listed", "c", [bot.id, asker.id]);
      const h1 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h1.presence.start();
      const beforeStop = rc.post(asker.id, "chan-listed", "@buddy-token-check before signal stop", { mention: true, at: Date.now() });
      await until(() => h1.answered().length === 1, "initial answer before signal stop");
      h1.presence.stop("signal");
      await h1.presence.finished;
      // Row is still active in Postgres until the offline-disabled startup refuses and deactivates it.
      const beforeDisabledStart = await pool.query<{ active: boolean }>(`select active from ${schema}.token_agent_cursor where agent_id = 'buddy-token'`);
      expect(beforeDisabledStart.rows).toEqual([{ active: true }]);
      const disabledStart = harness({ rc, agent: record({ status: "disabled" }), store: fence.forPresence("buddy-token") });
      await disabledStart.presence.start();
      await sleep(15);
      rc.post(asker.id, "chan-listed", "@buddy-token-check while offline disabled", { mention: true, live: false, at: Date.now() });
      await sleep(15);
      const h2 = harness({ rc, store: fence.forPresence("buddy-token") });
      await h2.presence.start();
      const afterEnable = rc.post(asker.id, "chan-listed", "@buddy-token-check after offline re-enable", { mention: true, at: Date.now() });
      await until(() => h2.answered().length === 1, "answer after offline re-enable");
      await sleep(100);
      await rc.drain();
      expect([...new Set(rc.sentBy("chan-listed").map((m) => m.tmid))]).toEqual([beforeStop._id, afterEnable._id]);
      h2.presence.stop("signal");
      await h2.presence.finished;
    } finally { await pool.end(); }
  });
});

describe("the relay's door", () => {
  it("accepts a signed slash command once, refuses a forged or replayed one, and Retry belongs to the asker", async () => {
    const secret = "synthetic-synthetic-synthetic-synthetic";
    const { rc, presence, answered } = harness();
    await presence.start();
    const entries = () => [{ agent: presence.current(), credentialGroups: [], tokenFile: "/run/secrets/buddy", slashAlias: "buddy-token", turnReserveNanoUsd: 1 }];
    const door = relayIngress({ verify: relayVerifier(seal(secret)), presences: new Map([["buddy-token", presence]]), entries, vote: () => Promise.resolve({ outcome: "accepted", recorded: "new" }), log: () => undefined });
    const send = (event: Record<string, unknown>, key = secret) => {
      const body = JSON.stringify({ agentId: "buddy-token", nonce: randomUUID(), ...event });
      return door(new Request("http://runner.invalid/relay", { method: "POST", headers: signedHeaders(key, body), body }));
    };
    const slash = { kind: "slash", roomId: "chan-listed", userId: asker.id, username: asker.username, text: "slash question" };
    const accepted = await send(slash);
    expect([accepted.status, await accepted.json()]).toEqual([200, { outcome: "accepted" }]);
    await until(() => answered().length === 1, "the slash answer");
    expect((await send(slash, "a-forged-secret-value-0123456789")).status).toBe(401);
    const body = JSON.stringify({ agentId: "buddy-token", nonce: randomUUID(), ...slash });
    expect((await door(new Request("http://runner.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }))).status).toBe(200);
    expect((await door(new Request("http://runner.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }))).status).toBe(409);
    await until(() => answered().length === 2, "the second slash answer");
    const refused = await send({ ...slash, roomId: "chan-unlisted" });
    expect(await refused.json()).toEqual({ outcome: "refused", reason: "room-not-listed", hint: { agentName: bot.username, roomIds: ["chan-listed"], dmAllowed: true }, botUserId: bot.id });
    // Retry on a mention answer: only its asker, once; taken or already taken, the answer names its bot for the relay.
    const mention = rc.post(asker.id, "chan-listed", "@buddy-token-check retry me", { mention: true });
    await until(() => answered().length === 3, "the mention answer");
    const replyId = rc.sentBy("chan-listed").find((m) => m.tmid === mention._id && m.blocks === undefined)?._id ?? "";
    expect(await (await send({ kind: "retry", roomId: "chan-listed", replyId, userId: other.id, username: other.username })).json()).toEqual({ outcome: "refused", reason: "not-requester" });
    const botUserId = presence.current().userId;
    expect(await (await send({ kind: "retry", roomId: "chan-listed", replyId, userId: asker.id, username: asker.username })).json()).toEqual({ outcome: "accepted", botUserId });
    await until(() => answered().length === 4, "the retried answer");
    expect(await (await send({ kind: "retry", roomId: "chan-listed", replyId, userId: asker.id, username: asker.username })).json()).toEqual({ outcome: "refused", reason: "duplicate", botUserId });
  });

  it("cancels an in-flight answer, triggers card expiry, updates the placeholder in place, and writes no extra post when removed from a room", async () => {
    const leftRooms: [string, Date][] = [];
    const closed: { replyId: string; roomId: string; threadId: string | undefined; text: string }[] = [];
    const relayHolder: { send?: RelayUpdate } = {};
    const { rc, presence, answered } = harness({
      hold: 5_000,
      relay: true,
      displayName: () => "Buddy",
      onRoomLeft: (roomId, leftAt) => { leftRooms.push([roomId, leftAt]); return Promise.resolve(); },
      closeReply: async (reply) => {
        closed.push(reply);
        await relayHolder.send?.({ messageId: reply.replyId, roomId: reply.roomId, ...(reply.threadId === undefined ? {} : { threadId: reply.threadId }), seq: Date.now(), final: true, msg: reply.text, blocks: [{ type: "markdown", text: reply.text }] }, AbortSignal.timeout(5_000));
      },
    });
    relayHolder.send = fakeRelay(rc);
    await presence.start();
    const mention = rc.post(asker.id, "chan-listed", "@buddy-token-check long answer", { mention: true });
    await until(() => rc.sentBy("chan-listed").length === 1, "placeholder posted");
    rc.removeMember("chan-listed", bot.id);
    await until(() => answered().length === 1 && closed.length === 1, "in-flight turn cancelled and closed in place");
    expect(leftRooms.map(([rid]) => rid)).toContain("chan-listed");
    expect(closed[0]?.text).toBe("This request ended because Buddy was removed from this room.");
    // No extra bot post in the room: only the existing placeholder, updated in place.
    const posts = rc.sentBy("chan-listed");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.tmid).toBe(mention._id);
    expect(posts[0]?.msg).toBe("This request ended because Buddy was removed from this room.");
  });

  const roomLeaveDb = ownDatabase("token_agent_room_leave");
  it.skipIf(roomLeaveDb === undefined)("binds room-leave card expiry to the leave timestamp and ignores duplicate removals so a quick re-add's new card survives a delayed old cancellation", async () => {
    const schema = `room_leave_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pool = new pg.Pool({ connectionString: roomLeaveDb, max: 4 });
    const actions = postgresWorkspaceActionStore(pool, schema);
    await pool.query(`create schema "${schema}"`);
    try {
      await actions.init();
      const oldCardId = await actions.createPending({
        agentId: "buddy-token", roomId: "chan-listed", threadId: "t-old", replyId: "r-old", runId: "run-old",
        toolCallId: "tc-old", requesterUserId: asker.id, toolName: "mastra_workspace_write_file", targetPath: "_room/old.txt", argsSha256: "a".repeat(64),
      }, "once");
      const oldDataGuardId = await actions.createPending({
        agentId: "buddy-token", roomId: "chan-listed", threadId: "t-dg", replyId: "r-dg", runId: "run-dg",
        toolCallId: "tc-dg", requesterUserId: asker.id, toolName: "web_search", targetPath: "web_search", argsSha256: "c".repeat(64),
        subjectKind: "data-guard", subjectKey: "web_search",
      }, "once");
      // Delay the first leave's DB expiry until after a duplicate removal, a quick re-add, and a new card creation.
      const releaseLeave = deferred<undefined>();
      let leaveCalls = 0;
      const expiredIds: string[] = [];
      const { rc, presence } = harness({
        onRoomLeft: async (roomId, leftAt) => {
          leaveCalls += 1;
          await releaseLeave.promise;
          const rows = await actions.expirePendingInRoom("buddy-token", roomId, leftAt);
          for (const row of rows) expiredIds.push(row.actionId);
        },
      });
      await presence.start();
      rc.removeMember("chan-listed", bot.id);
      // Even if REST still reports membership before a roomJoined event, a turn starting after leave is refused and never clears left.
      rc.rooms.get("chan-listed")?.members.add(bot.id);
      expect(await presence.slash({ nonce: randomUUID(), roomId: "chan-listed", userId: asker.id, username: asker.username, text: "too soon" })).toMatchObject({ outcome: "refused", reason: "room-not-joined" });
      rc.removeMember("chan-listed", bot.id); // duplicate removal must still be a no-op
      await until(() => leaveCalls === 1, "first leave registered");
      rc.addMember("chan-listed", bot.id);
      expect(await presence.slash({ nonce: randomUUID(), roomId: "chan-listed", userId: asker.id, username: asker.username, text: "after rejoin" })).toEqual({ outcome: "accepted" });
      await sleep(25); // advance Postgres clock past leftAt
      const newCardId = await actions.createPending({
        agentId: "buddy-token", roomId: "chan-listed", threadId: "t-new", replyId: "r-new", runId: "run-new",
        toolCallId: "tc-new", requesterUserId: asker.id, toolName: "mastra_workspace_write_file", targetPath: "_room/new.txt", argsSha256: "b".repeat(64),
      }, "once");
      releaseLeave.resolve(undefined);
      await until(() => expiredIds.includes(oldCardId) && expiredIds.includes(oldDataGuardId), "old file and data-guard cards expired by delayed cancellation");
      expect(leaveCalls).toBe(1);
      expect(expiredIds.sort()).toEqual([oldCardId, oldDataGuardId].sort());
      const oldRow = await actions.find({ actionId: oldCardId, agentId: "buddy-token", roomId: "chan-listed", replyId: "r-old" }, 24);
      const oldDgRow = await actions.find({ actionId: oldDataGuardId, agentId: "buddy-token", roomId: "chan-listed", replyId: "r-dg" }, 24);
      const newRow = await actions.find({ actionId: newCardId, agentId: "buddy-token", roomId: "chan-listed", replyId: "r-new" }, 24);
      expect(oldRow).toMatchObject({ decision: "expired", outcome: "room-left" });
      expect(oldDgRow).toMatchObject({ decision: "expired", outcome: "room-left", subjectKind: "data-guard" });
      expect(newRow).toMatchObject({ decision: "pending", outcome: undefined });
    } finally {
      await pool.query(`drop schema if exists "${schema}" cascade`);
      await pool.end();
    }
  });

  it("clears left marks on reconnect so a room re-added while the stream was down answers again", async () => {
    const { rc, presence, logs } = harness();
    const listened = () => logs.filter((line) => line["event"] === "token-agent-listening").length;
    await presence.start();
    await until(() => listened() === 1, "initial listen");
    rc.removeMember("chan-listed", bot.id);
    expect(await presence.slash({ nonce: randomUUID(), roomId: "chan-listed", userId: asker.id, username: asker.username, text: "while gone" })).toMatchObject({ outcome: "refused", reason: "room-not-joined" });
    // Stream drops, bot is re-added while disconnected (no roomJoined event reaches the stream), then stream reconnects.
    rc.dropLive();
    expect(rc.liveCount()).toBe(0);
    rc.addMember("chan-listed", bot.id);
    await until(() => listened() === 2, "reconnected and listening");
    expect(await presence.slash({ nonce: randomUUID(), roomId: "chan-listed", userId: asker.id, username: asker.username, text: "back after reconnect" })).toEqual({ outcome: "accepted" });
  });
});

function rc_post(h: ReturnType<typeof harness>, text: string) {
  return h.rc.post(asker.id, "chan-listed", text, { mention: true });
}
