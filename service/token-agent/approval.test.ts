import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { rocketChatToken } from "../consumers/rocketchat-token.ts";
import { type QuestionLog } from "../limits.ts";
import { seal } from "../secrets/types.ts";
import { bot, fakeRocketChat, memoryLock, testRoles, token, until } from "../test/token-agent.ts";
import { type ActionRow, type WorkspaceActionStore } from "../workspace/store.ts";
import { type WorkspaceParts } from "../workspace/workspace.ts";
import { agentAdmission, type Hold, slots } from "./admission.ts";
import { approvalDesk } from "./approval.ts";
import { type LiveHandlers, openLive } from "./ddp.ts";
import { parseTokenAgent } from "./model.ts";
import { createPresence, type Presence } from "./presence.ts";
import { memoryPresenceStore } from "./state.ts";
import { type RcMessage, restTransport } from "./transport.ts";

// An approval click continues a question that was already counted. It does not
// take another hour or day, it still takes the busy slot and the spend hold,
// and a limit of zero still refuses it. The helper below drives the real
// admission (enter, disabled, record, reserve) over a small in-memory log.
// All ids and text are synthetic.

const boundaryAsker = { id: "user-asker-1", username: "support-verify-1" };
const boundaryAgentId = "buddy-token";
const questionHourMs = 3_600_000;
const questionDayMs = 86_400_000;

interface QuestionRow { replyId: string; at: number }

/** Hour and day counts from `now`. A row is written only when both windows still have room, matching postgresQuestionLog. */
function rollingQuestions(now: () => number): QuestionLog & { rows: QuestionRow[] } {
  const rows: QuestionRow[] = [];
  return {
    rows,
    async record(_userKey, replyId, perHour, perDay) {
      if (perHour === 0 || perDay === 0) return { reason: "questions-disabled", limit: 0 };
      const at = now();
      const inDay = rows.filter((row) => at - row.at < questionDayMs);
      const inHour = inDay.filter((row) => at - row.at < questionHourMs);
      if (inDay.length >= perDay) return { reason: "daily_limit", limit: perDay, retryAfterSeconds: 1 };
      if (inHour.length >= perHour) return { reason: "hourly_limit", limit: perHour, retryAfterSeconds: 1 };
      if (rows.some((row) => row.replyId === replyId)) return "seen";
      rows.push({ replyId, at });
      return undefined;
    },
  };
}

interface BoundaryOptions {
  perHour: number;
  perDay: number;
  /** Questions this person may have running at once. */
  running?: number;
  /** Held for the whole answer, so the person's running slot stays taken. */
  holdAnswer?: Promise<void>;
  /** Replaces the free spend hold. `undefined` is the spend-limit refusal. */
  reserve?: () => Promise<Hold | "spend-unavailable" | undefined>;
}

interface Boundary {
  presence: Presence;
  questions: QuestionLog & { rows: QuestionRow[] };
  calls: { record: number };
  answers(): number;
  deliver(eventId?: string): string;
  heard(): number;
  reasons(event: "token-agent-duplicate" | "token-agent-refused"): string[];
  stop(): void;
}

/** One started-ready agent. `start` is the caller's; `stop` ends the presence and the role probe. */
function boundaryPresence(options: BoundaryOptions): Boundary {
  const rc = fakeRocketChat();
  rc.user(boundaryAsker.id, boundaryAsker.username);
  rc.room("chan-listed", "c", [bot.id, boundaryAsker.id]);
  const agent = parseTokenAgent({
    agentId: boundaryAgentId, userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "active", tokenState: "present",
    roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] },
    behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 },
  });
  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>): void => { logs.push(line); };
  const { roles } = testRoles(rc, { log });
  const nowMs = 1_700_000_000_000;
  const inner = rollingQuestions(() => nowMs);
  const calls = { record: 0 };
  const questions: QuestionLog & { rows: QuestionRow[] } = {
    rows: inner.rows,
    record(userKey, replyId, perHour, perDay) {
      calls.record += 1;
      return inner.record(userKey, replyId, perHour, perDay);
    },
  };
  const admission = agentAdmission({
    agentId: agent.agentId, engine: slots(4), maxInFlight: 4, maxQueued: 4,
    limits: { slots: 4, user: { running: options.running ?? 10, perHour: options.perHour, perDay: options.perDay } },
    questions, personKey: (id) => id,
    ...(options.reserve === undefined ? {} : { reserve: options.reserve }),
  });
  let handlers: LiveHandlers | undefined;
  let seq = 0;
  let answers = 0;
  const credential = rocketChatToken({ url: "http://rc.invalid", userId: bot.id, token: seal(token), fetch: rc.fetch });
  const transport = restTransport({ baseUrl: "http://rc.invalid", fetch: credential.fetch });
  const presence = createPresence({
    agent, transport, store: memoryPresenceStore(), log, lock: memoryLock(), roles, admission,
    placeholder: () => ({ msg: "Thinking" }), reconnectMs: [20], firstCatchUpMs: questionHourMs,
    spendLimitLine: "Spend limit.", spendUnavailableLine: "Spend unavailable.",
    answer: async () => { answers += 1; await options.holdAnswer; },
    live: (live) => { handlers = live; return openLive({ url: "http://rc.invalid", login: credential.login, socket: rc.socket, pingMs: 60_000 }, live); },
  });
  return {
    presence, questions, calls,
    answers: () => answers,
    deliver(eventId) {
      if (handlers === undefined) throw new Error("not listening");
      const id = eventId ?? `msg-${String(++seq)}`;
      const message: RcMessage = {
        _id: id, rid: "chan-listed", msg: "@buddy-token-check hello", ts: Date.now(),
        u: { _id: boundaryAsker.id, username: boundaryAsker.username }, mentions: [{ _id: bot.id, username: bot.username }], files: [], links: {},
      };
      handlers.message(message, "c");
      return id;
    },
    heard: () => logs.filter((line) => line["event"] === "token-agent-heard").length,
    reasons: (event) => logs.filter((line) => line["event"] === event).map((line) => String(line["reason"])),
    stop() { presence.stop("signal"); roles.stop(); },
  };
}

const opened: Boundary[] = [];
afterEach(() => { for (const presence of opened.splice(0)) presence.stop(); });

const row = (): ActionRow => ({
  actionId: "11111111-1111-4111-8111-111111111111", agentId: boundaryAgentId, roomId: "chan-listed", threadId: "thread-card-1", replyId: "reply-card-1",
  runId: "run-card-1", toolCallId: "call-card-1", requesterUserId: boundaryAsker.id, toolName: "mastra_workspace_read_file", targetPath: "notes/one.md",
  argsSha256: "ab".repeat(32), subjectKind: "file", offeredScopes: "once", decision: "pending", outcome: undefined, expired: false,
});

/** The signed click's path into the resumed turn: the desk checks the card, then presence.resume. */
const click = (presence: Boundary) => approvalDesk({
  agentId: boundaryAgentId,
  actions: { find: () => Promise.resolve(row()) } as unknown as WorkspaceActionStore,
  hours: 24,
  files: { reach: () => "thread" } as WorkspaceParts,
  appId: "app-synthetic",
  relay: () => Promise.resolve(),
  agent: () => presence.presence.current(),
  agentName: () => "Buddy",
  presence: () => presence.presence,
  policyEpoch: () => 0,
  filesEpoch: () => 0,
  transport: { userInfo: () => Promise.resolve(undefined) } as unknown as Parameters<typeof approvalDesk>[0]["transport"],
  log: () => undefined,
}).decide({
  nonce: randomUUID(), agentId: boundaryAgentId, actionId: row().actionId, decision: "approve",
  roomId: "chan-listed", replyId: "reply-card-1", userId: boundaryAsker.id, username: boundaryAsker.username,
}, new Set());

const quiet = (presence: Boundary, heard: number) => until(() => presence.heard() === heard && presence.presence.state.running === 0, "the turn to finish");

describe("an approval click and the asker's question limits", () => {
  it.each([
    { name: "hour", perHour: 2, perDay: 5, limit: "hourly_limit" },
    { name: "day", perHour: 5, perDay: 2, limit: "daily_limit" },
  ])("does not spend the $name the click lands in, so the next question still fits", async ({ perHour, perDay, limit }) => {
    const presence = boundaryPresence({ perHour, perDay });
    opened.push(presence);
    await presence.presence.start();
    presence.deliver("msg-one");
    await quiet(presence, 1);
    expect(await click(presence)).toEqual({ outcome: "accepted" });
    await quiet(presence, 2);
    expect(presence.questions.rows.map((one) => one.replyId)).toEqual([`${boundaryAgentId}:msg-one`]);
    expect(presence.calls.record).toBe(1);
    presence.deliver("msg-two");
    await quiet(presence, 3);
    expect(presence.questions.rows.map((one) => one.replyId)).toEqual([`${boundaryAgentId}:msg-one`, `${boundaryAgentId}:msg-two`]);
    presence.deliver("msg-over");
    await until(() => presence.reasons("token-agent-refused").includes(limit), "the limit after the two questions");
    expect(presence.reasons("token-agent-refused")).toEqual([limit]);
    expect(presence.questions.rows).toHaveLength(2);
  });

  it.each([
    { name: "hour", perHour: 1, perDay: 5, limit: "hourly_limit" },
    { name: "day", perHour: 5, perDay: 1, limit: "daily_limit" },
  ])("is accepted when the $name is already full, and the next question is still refused", async ({ perHour, perDay, limit }) => {
    const presence = boundaryPresence({ perHour, perDay });
    opened.push(presence);
    await presence.presence.start();
    presence.deliver("msg-full");
    await quiet(presence, 1);
    const recorded = presence.calls.record;
    expect(await click(presence)).toEqual({ outcome: "accepted" });
    await quiet(presence, 2);
    expect(presence.calls.record).toBe(recorded);
    expect(presence.questions.rows.map((one) => one.replyId)).toEqual([`${boundaryAgentId}:msg-full`]);
    presence.deliver("msg-next");
    await until(() => presence.reasons("token-agent-refused").includes(limit), "the limit that the click did not clear");
    expect(presence.reasons("token-agent-refused")).toEqual([limit]);
    expect(presence.questions.rows).toHaveLength(1);
  });

  it("is refused user_busy while an answer is still running, and does not count or resume", async () => {
    let release = (): void => undefined;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const presence = boundaryPresence({ perHour: 5, perDay: 5, running: 1, holdAnswer: hold });
    opened.push(presence);
    await presence.presence.start();
    try {
      presence.deliver("msg-held");
      await until(() => presence.answers() === 1, "the running answer");
      const recorded = presence.calls.record;
      expect(recorded).toBe(1);
      expect(await click(presence)).toEqual({ outcome: "refused", reason: "user_busy" });
      expect(presence.calls.record).toBe(recorded);
      expect(presence.answers()).toBe(1);
      expect(presence.heard()).toBe(1);
      expect(presence.questions.rows).toHaveLength(1);
      expect(presence.reasons("token-agent-refused")).toEqual(["user_busy"]);
    } finally { release(); }
    await quiet(presence, 1);
  });

  it("is refused spend-limit when the spend hold is refused, and does not resume", async () => {
    const presence = boundaryPresence({ perHour: 5, perDay: 5, reserve: () => Promise.resolve(undefined) });
    opened.push(presence);
    await presence.presence.start();
    expect(await click(presence)).toEqual({ outcome: "refused", reason: "spend-limit" });
    expect(presence.calls.record).toBe(0);
    expect(presence.answers()).toBe(0);
    expect(presence.heard()).toBe(0);
    expect(presence.questions.rows).toHaveLength(0);
    expect(presence.reasons("token-agent-refused")).toEqual(["spend-limit"]);
  });

  it.each([
    { name: "hour", perHour: 0, perDay: 5 },
    { name: "day", perHour: 5, perDay: 0 },
  ])("is refused when the $name limit is zero, and it does not resume or count a question", async ({ perHour, perDay }) => {
    const presence = boundaryPresence({ perHour, perDay });
    opened.push(presence);
    await presence.presence.start();
    expect(await click(presence)).toEqual({ outcome: "refused", reason: "questions-disabled" });
    expect(presence.calls.record).toBe(0);
    expect(presence.answers()).toBe(0);
    expect(presence.heard()).toBe(0);
    expect(presence.questions.rows).toHaveLength(0);
    expect(presence.reasons("token-agent-refused")).toEqual(["questions-disabled"]);
  });
});
