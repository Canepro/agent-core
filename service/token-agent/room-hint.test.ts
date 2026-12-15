import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { relaySigner, relayVerifier, rocketChatToken } from "../consumers/rocketchat-token.ts";
import { defaultQuestionLimits } from "../limits.ts";
import { seal } from "../secrets/types.ts";
import { signedHeaders } from "../signing.ts";
import { bot, fakeRocketChat, memoryLock, testRoles, token, tokenTestTeam, until } from "../test/token-agent.ts";
import { agentAdmission, slots } from "./admission.ts";
import { createAuthority } from "./authority.ts";
import { openLive, type LiveHandlers } from "./ddp.ts";
import { hostHealth } from "./host.ts";
import { relayIngress } from "./ingress.ts";
import { parseRegistry, parseTokenAgent, type TokenAgent } from "./model.ts";
import { pageReport, roleLookupAdvice } from "./page-report.ts";
import { hostSnapshot } from "./registry-source.ts";
import { createPresence, type Presence, type RoomHint, type Turn } from "./presence.ts";
import { hintsRoom } from "./presence-types.ts";
import { relayNotifier, relayNotifyUrl, sanitizeAgentName } from "./relay-notify.ts";
import type { RelayNotice } from "./wire.ts";
import { askerRoles, type AskerRoles, type MissingRolesPolicy, type RelayRoleLookup, relayRoleLookup, type RelayRoles } from "./relay-roles.ts";
import { memoryPresenceStore } from "./state.ts";
import { restTransport, type RcMessage, type RocketChatTransport, type Subscription } from "./transport.ts";

// The asker-first check and the room hint over a fake Rocket.Chat: a person who
// may ask an agent and mentions it in a room it does not work in is told, once
// a minute at most, where it does; anyone the agent does not serve is refused
// as such and told nothing. All ids, names and text are synthetic.

const asker = { id: "user-asker-1", username: "support-verify-1" };
const other = { id: "user-other-2", username: "other-person-2" };
const sibling = { id: "bot-sibling-9", username: "scout-token-check" };

function record(overrides: Partial<TokenAgent> = {}): TokenAgent {
  return parseTokenAgent({
    agentId: "buddy-token", userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "active", tokenState: "present",
    roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed", "group-listed"] }, askerScope: { mode: "all_users", userIds: [] },
    behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 }, ...overrides,
  });
}

const stops: Presence[] = [];
const roleSources: { stop(): void }[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const presence of stops.splice(0)) presence.stop("signal"); for (const roles of roleSources.splice(0)) roles.stop(); });

/**
 * One agent over a fake workspace; its room hints are collected, and its live handlers are kept. Askers' roles come
 * through the fake relay's POST /asker-roles, as a bot token's users.info leaves them out, unless `relay` is false
 * (then `policy` decides) or the bot holds view-full-other-user-info (`fullUserInfo`).
 */
function harness(options: { roomCeiling?: () => readonly string[] | undefined; agent?: TokenAgent; name?: () => string; beforeSync?: () => void; onSubscriptions?: () => Promise<void> | void; onRoomInfo?: () => Promise<void> | void; onMembers?: () => Promise<void> | void; answer?: (turn: Turn, transport: RocketChatTransport) => Promise<void> | void; relay?: boolean; policy?: MissingRolesPolicy; fullUserInfo?: boolean } = {}) {
  const rc = fakeRocketChat(undefined, { botHasFullUserInfo: options.fullUserInfo === true });
  rc.user(asker.id, asker.username);
  rc.user(other.id, other.username);
  rc.user(sibling.id, sibling.username, { roles: ["bot"] });
  rc.user("guest-1", "guest.one", { roles: ["guest"] });
  rc.user("anon-1", "anon.one", { roles: ["anonymous"] });
  rc.user("page-bot-1", "page.bot", { type: "bot", roles: ["bot"] });
  rc.user("rest-bot-1", "rest.bot", { roles: ["bot"] });
  rc.user("fed-1", "fed.one", { federated: true });
  rc.user("idle-1", "idle.one");
  rc.setActive("idle-1", false);
  rc.room("chan-listed", "c", [bot.id, asker.id, other.id]);
  rc.room("group-listed", "p", [bot.id, asker.id]);
  rc.room("chan-unlisted", "c", [bot.id, asker.id, other.id, sibling.id, "guest-1", "anon-1", "page-bot-1", "rest-bot-1", "fed-1", "idle-1"]);
  rc.room("chan-unjoined", "c", [asker.id]);
  rc.room("dm-asker", "d", [bot.id, asker.id]);
  const agent = options.agent ?? record();
  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>) => { logs.push(line); };
  const notices: RelayNotice[] = [];
  let roleChanges = 0;
  const { roles, relay } = testRoles(rc, { relay: options.relay, policy: options.policy, log, changed: () => { roleChanges += 1; } });
  roleSources.push(roles);
  const store = memoryPresenceStore();
  let handlers: LiveHandlers | undefined;
  const fetch: typeof rc.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/chat.syncMessages")) options.beforeSync?.();
    if (url.includes("/subscriptions.get")) await options.onSubscriptions?.();
    if (url.includes("/rooms.info")) await options.onRoomInfo?.();
    if (url.includes("/channels.members") || url.includes("/groups.members")) await options.onMembers?.();
    return rc.fetch(input, init);
  };
  const credential = rocketChatToken({ url: "http://rc.invalid", userId: bot.id, token: seal(token), fetch });
  const transport = restTransport({ baseUrl: "http://rc.invalid", fetch: credential.fetch });
  const presence = createPresence({
    agent, roomCeiling: options.roomCeiling, transport, store, log, lock: memoryLock(), roles, placeholder: () => ({ msg: "Thinking" }), reconnectMs: [20], firstCatchUpMs: 3_600_000,
    admission: agentAdmission({ agentId: agent.agentId, engine: slots(4), maxInFlight: 2, maxQueued: 4, limits: { ...defaultQuestionLimits, user: { running: 10, perHour: 100, perDay: 100 } }, personKey: (id) => id }),
    spendLimitLine: "Spend limit.", spendUnavailableLine: "Spend unavailable.", answer: async (turn) => { await options.answer?.(turn, transport); },
    live: (live) => { handlers = live; return openLive({ url: "http://rc.invalid", login: credential.login, socket: rc.socket, pingMs: 60_000 }, live); },
    agentUsers: () => new Set([bot.id, sibling.id]),
    displayName: options.name ?? (() => "Buddy"),
    notify: (notice) => { notices.push(notice); return Promise.resolve(); },
  });
  stops.push(presence);
  const refused = () => logs.filter((line) => line["event"] === "token-agent-refused").map((line) => line["reason"]);
  /** A mention delivered live as the stream would, in any room and with any stream room type. */
  const mention = (userId: string, rid: string, roomType: string): void => {
    const message: RcMessage = { _id: `msg-${randomUUID()}`, rid, msg: "@buddy-token-check hello", ts: Date.now(), u: { _id: userId, username: rc.users.get(userId)?.username ?? userId }, mentions: [{ _id: bot.id, username: bot.username }], files: [], links: {} };
    handlers?.message(message, roomType);
  };
  return { rc, presence, logs, notices, refused, mention, roles, relay, store, roleChanges: () => roleChanges };
}

/** A slash command from this person in this room, as the relay forwards it. */
const ask = (presence: Presence, roomId: string, userId: string) => presence.slash({ nonce: randomUUID(), roomId, userId, username: "someone", text: "hello" });

const hint = (overrides: Partial<RoomHint> = {}): RoomHint => ({ agentName: "Buddy", roomIds: ["chan-listed", "group-listed"], dmAllowed: true, ...overrides });

describe("the asker before the room, and the room hint", () => {
  it("limits joined rooms and hints on the next ask, leaving two-person DMs alone", async () => {
    let rooms = ["chan-listed"];
    const { presence, rc } = harness({ agent: record({ roomScope: { mode: "channels_and_dm", roomIds: [], onlyListedRooms: false } }), roomCeiling: () => rooms });
    await presence.start();
    const synced = rc.calls.filter((call) => call.path === "chat.syncMessages");
    expect(synced).toHaveLength(2); // The listed channel and the DM.
    expect(JSON.stringify(synced)).not.toContain("group-listed");
    expect(await ask(presence, "group-listed", asker.id)).toEqual({ outcome: "refused", reason: "room-not-allowed", hint: hint({ roomIds: rooms }) });
    expect(await ask(presence, "chan-unjoined", asker.id)).toMatchObject({ hint: hint({ roomIds: rooms }) });
    expect(await ask(presence, "dm-asker", asker.id)).toEqual({ outcome: "accepted" });
    rooms = ["group-listed"];
    expect(await ask(presence, "group-listed", asker.id)).toEqual({ outcome: "accepted" });
  });

  it("refuses everyone the agent does not serve as an asker in a room it does not work in, and tells them nothing", async () => {
    const { rc, presence, notices, refused } = harness({ agent: record({ askerScope: { mode: "all_except_selected", userIds: [other.id] } }) });
    await presence.start();
    for (const userId of ["guest-1", "anon-1", "page-bot-1", "rest-bot-1", sibling.id, "fed-1", "idle-1", other.id]) rc.post(userId, "chan-unlisted", "@buddy-token-check hello", { mention: true });
    await until(() => refused().length === 8, "eight refusals");
    await rc.drain();
    expect(refused().sort()).toEqual(["asker-federated", "asker-guest", "asker-guest", "asker-inactive", "asker-not-allowed", "asker-not-person", "asker-not-person", "asker-not-person"]);
    expect([notices, rc.sentBy("chan-unlisted")]).toEqual([[], []]);
  });

  it("tells a person who may ask, once a minute, where the agent works after a mention in an unlisted, unjoined or wrong-type room", async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
    const { rc, presence, notices, refused, mention } = harness();
    await presence.start();
    rc.post(asker.id, "chan-unlisted", "@buddy-token-check hello", { mention: true });
    await until(() => notices.length === 1, "the first hint");
    expect(notices).toEqual([{ roomId: "chan-unlisted", userId: asker.id, hint: hint() }]);
    // Within the minute: refused again, told nothing more, here or in another room.
    rc.post(asker.id, "chan-unlisted", "@buddy-token-check again", { mention: true });
    mention(asker.id, "chan-unjoined", "c");
    await until(() => refused().length === 3, "three refusals");
    await rc.drain();
    expect(notices).toHaveLength(1);
    // Another person is told at once; the first person again once the minute has passed.
    rc.post(other.id, "chan-unlisted", "@buddy-token-check hello", { mention: true });
    await until(() => notices.length === 2, "the other person's hint");
    expect(notices[1]).toEqual({ roomId: "chan-unlisted", userId: other.id, hint: hint() });
    offsetMs += 60_000;
    mention(asker.id, "chan-unjoined", "c");
    await until(() => notices.length === 3, "the hint after the cooldown");
    expect(notices[2]).toEqual({ roomId: "chan-unjoined", userId: asker.id, hint: hint() });
    expect(refused().sort()).toEqual(["room-not-joined", "room-not-joined", "room-not-listed", "room-not-listed", "room-not-listed"]);
    // Nothing was ever posted in a room the agent does not work in.
    expect([rc.sentBy("chan-unlisted"), rc.sentBy("chan-unjoined")]).toEqual([[], []]);
  });

  it("hints a channels-only agent's DM as the wrong room type, with no DM offered, and never hints livechat", async () => {
    const { rc, presence, notices, refused, mention } = harness({ agent: record({ roomScope: { mode: "channels_only", roomIds: ["chan-listed"] } }) });
    await presence.start();
    rc.post(asker.id, "dm-asker", "a DM question");
    await until(() => notices.length === 1, "the DM hint");
    expect(notices).toEqual([{ roomId: "dm-asker", userId: asker.id, hint: hint({ roomIds: ["chan-listed"], dmAllowed: false }) }]);
    mention(other.id, "omni-1", "l");
    await until(() => refused().length === 2, "the livechat refusal");
    await rc.drain();
    expect([notices.length, rc.sentBy("dm-asker")]).toEqual([1, []]);
  });

  it("offers a DM-only agent's DM with no rooms, and reads the agent's name at each hint", async () => {
    let name = "Buddy";
    const { rc, presence, notices } = harness({ agent: record({ roomScope: { mode: "dm_only", roomIds: [] } }), name: () => name });
    await presence.start();
    rc.post(asker.id, "chan-listed", "@buddy-token-check hello", { mention: true });
    await until(() => notices.length === 1, "the first hint");
    name = "Buddy Two";
    rc.post(other.id, "chan-listed", "@buddy-token-check hello", { mention: true });
    await until(() => notices.length === 2, "the renamed hint");
    expect(notices.map((notice) => "hint" in notice && notice.hint)).toEqual([{ agentName: "Buddy", roomIds: [], dmAllowed: true }, { agentName: "Buddy Two", roomIds: [], dmAllowed: true }]);
  });

  it("sends no hint for a catch-up message, even one refused for the room", async () => {
    const box: { presence?: Presence } = {};
    let narrowed = false;
    // The scope narrows after the catch-up cursors are read, so the caught-up mention is refused for its room.
    const h = harness({ beforeSync: () => { if (!narrowed) { narrowed = true; box.presence?.update(record({ roomScope: { mode: "channels_and_dm", roomIds: [], onlyListedRooms: true } })); } } });
    box.presence = h.presence;
    // Stamped after the start's floor, as a mention the catch-up must read.
    h.rc.post(asker.id, "chan-listed", "@buddy-token-check while away", { mention: true, live: false, at: Date.now() + 120_000 });
    await h.presence.start();
    await until(() => h.refused().length === 1, "the catch-up refusal");
    await h.rc.drain();
    expect([h.refused(), h.notices]).toEqual([["room-not-listed"], []]);
  });

  it("returns the hint with a slash command's room refusal, and the relay door names the bot with it; an asker refusal has neither", async () => {
    const { presence } = harness();
    await presence.start();
    const slash = (roomId: string, userId = asker.id) => presence.slash({ nonce: randomUUID(), roomId, userId, username: "someone", text: "hello" });
    expect(await slash("chan-unlisted")).toEqual({ outcome: "refused", reason: "room-not-listed", hint: hint() });
    expect(await slash("chan-unjoined")).toEqual({ outcome: "refused", reason: "room-not-joined", hint: hint() });
    expect(await slash("chan-unlisted", "guest-1")).toEqual({ outcome: "refused", reason: "asker-guest" });
    const secret = "synthetic-synthetic-synthetic-synthetic";
    const entries = () => [{ agent: presence.current(), credentialGroups: [], tokenFile: "/run/secrets/buddy", slashAlias: "buddy", turnReserveNanoUsd: 1 }];
    const door = relayIngress({ verify: relayVerifier(seal(secret)), presences: new Map([["buddy-token", presence]]), entries, vote: () => Promise.resolve({ outcome: "accepted", recorded: "new" }), log: () => undefined });
    const send = async (event: Record<string, unknown>) => {
      const body = JSON.stringify({ kind: "slash", agentId: "buddy", nonce: randomUUID(), username: "someone", text: "hello", ...event });
      const response = await door(new Request("http://runner.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }));
      return [response.status, await response.json()] as const;
    };
    expect(await send({ roomId: "chan-unlisted", userId: asker.id })).toEqual([200, { outcome: "refused", reason: "room-not-listed", hint: hint(), botUserId: bot.id }]);
    expect(await send({ roomId: "chan-unlisted", userId: "guest-1" })).toEqual([200, { outcome: "refused", reason: "asker-guest" }]);
    expect(await send({ roomId: "dm-ghost", roomType: "d", userId: asker.id })).toEqual([200, { outcome: "refused", reason: "dm-not-joined" }]);
    expect(await send({ roomId: "dm-ghost", userId: asker.id })).toEqual([200, { outcome: "refused", reason: "room-not-joined", hint: hint(), botUserId: bot.id }]);
  });

  it("sends the notJoined hint once a minute for a default-mode agent in an unjoined room, and never hints livechat", async () => {
    const { rc, presence, notices, refused, mention } = harness({
      agent: record({ roomScope: { mode: "channels_and_dm", roomIds: [], onlyListedRooms: false } }),
    });
    await presence.start();
    mention(asker.id, "chan-unjoined", "c");
    await until(() => notices.length === 1, "notJoined hint");
    expect(notices).toEqual([{ roomId: "chan-unjoined", userId: asker.id, hint: { agentName: "Buddy", roomIds: [], dmAllowed: false, notJoined: true } }]);
    // Cooldown suppresses repeat notJoined notices within 60 s; livechat stays refused and silent.
    mention(asker.id, "chan-unjoined", "c");
    mention(other.id, "omni-1", "l");
    await until(() => refused().length === 3, "repeat and livechat refusals");
    await rc.drain();
    expect(notices).toHaveLength(1);
    expect(refused()).toEqual(["room-not-joined", "room-not-joined", "room-not-joined"]);
  });
});

describe("the room hint where there is nowhere to send the person, and in a DM", () => {
  it("stays silent on a live mention when no room or DM can be named, and /agent gets a hint with nowhere in it", async () => {
    // Its one room is one the bot is not in: no room can be named, and no one belongs to an allowed room, so no DM either.
    const { rc, presence, notices, refused } = harness({ agent: record({ roomScope: { mode: "channels_and_dm", roomIds: ["chan-unjoined"] } }) });
    await presence.start();
    rc.post(asker.id, "chan-unlisted", "@buddy-token-check hello", { mention: true });
    await until(() => refused().length === 1, "the refusal");
    await rc.drain();
    expect([refused(), notices, rc.sentBy("chan-unlisted")]).toEqual([["room-not-listed"], [], []]);
    // The relay turns this into its opening line alone (tools/token-app/token-app.test.ts), naming no private room.
    expect(await ask(presence, "chan-unlisted", asker.id)).toEqual({ outcome: "refused", reason: "room-not-listed", hint: hint({ roomIds: [], dmAllowed: false }) });
  });

  it("hints a person who may ask but is in none of its rooms in a DM with it, live and by /agent, with no DM offered", async () => {
    const { rc, presence, notices, refused } = harness();
    rc.user("loner-1", "loner.one");
    rc.room("dm-loner", "d", [bot.id, "loner-1"]);
    await presence.start();
    rc.post("loner-1", "dm-loner", "a DM question");
    await until(() => notices.length === 1, "the DM hint");
    expect(notices).toEqual([{ roomId: "dm-loner", userId: "loner-1", hint: hint({ dmAllowed: false }) }]);
    expect(await ask(presence, "dm-loner", "loner-1")).toEqual({ outcome: "refused", reason: "asker-no-allowed-room", hint: hint({ dmAllowed: false }) });
    await rc.drain();
    expect([refused(), rc.sentBy("dm-loner")]).toEqual([["asker-no-allowed-room", "asker-no-allowed-room"], []]);
  });

  it("answers the first message of a brand-new DM while the room cache is still fresh", async () => {
    const turns: Turn[] = [];
    const { rc, presence, notices, refused, logs } = harness({
      answer: async (turn, transport) => {
        turns.push(turn);
        await transport.update({ roomId: turn.question.roomId, msgId: turn.question.replyId, text: "First DM answer" });
      },
    });
    await presence.start();
    const subsBefore = rc.calls.filter((c) => c.path === "subscriptions.get").length;
    rc.room("dm-brand-new", "d", [bot.id, asker.id]);
    rc.post(asker.id, "dm-brand-new", "first DM question");
    await until(() => rc.sentBy("dm-brand-new")[0]?.msg === "First DM answer", "first DM answer");
    await rc.drain();
    expect([refused(), notices]).toEqual([[], []]);
    expect(rc.sentBy("dm-brand-new").map((m) => [m._id, m.msg])).toEqual([[turns[0]?.question.replyId, "First DM answer"]]);
    expect([turns[0]?.question.roomId, turns[0]?.question.question]).toEqual(["dm-brand-new", "first DM question"]);
    expect(logs.some((line) => line["event"] === "token-agent-heard" && line["roomId"] === "dm-brand-new" && line["replyId"] === turns[0]?.question.replyId)).toBe(true);
    expect(rc.calls.filter((c) => c.path === "subscriptions.get").length).toBe(subsBefore + 1);
  });

  it("bounds unknown-room refreshes to at most one per room per TTL, coalesces concurrent misses, and never refreshes for a refused asker", async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
    let subsStarted = 0;
    let nextGate: { promise: Promise<void>; release: () => void } | undefined;
    const armGate = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      nextGate = { promise, release };
      return () => { release(); };
    };
    const { rc, presence, refused, mention } = harness({
      onSubscriptions: () => {
        subsStarted += 1;
        const gate = nextGate;
        nextGate = undefined;
        return gate?.promise;
      },
    });
    rc.room("chan-unjoined-2", "c", [asker.id]);
    await presence.start();
    const subs = () => rc.calls.filter((c) => c.path === "subscriptions.get").length;
    expect([subsStarted, subs()]).toEqual([1, 1]);
    mention("guest-1", "chan-unjoined", "c");
    await until(() => refused().length === 1, "refused asker");
    await rc.drain();
    expect(subs()).toBe(1);
    const releaseConcurrent = armGate();
    mention(asker.id, "chan-unjoined", "c");
    mention(asker.id, "chan-unjoined", "c");
    await until(() => subsStarted === 2, "concurrent miss entered");
    await Promise.resolve();
    await Promise.resolve();
    releaseConcurrent();
    await until(() => refused().length === 3, "concurrent unjoined misses");
    await rc.drain();
    expect(subs()).toBe(2);
    mention(asker.id, "chan-unjoined", "c");
    await until(() => refused().length === 4, "atomic negative hit");
    await rc.drain();
    expect(subs()).toBe(2);
    mention(asker.id, "chan-unjoined-2", "c");
    await until(() => refused().length === 5, "second unjoined room miss");
    await rc.drain();
    expect(subs()).toBe(3);
    mention(asker.id, "chan-unjoined-2", "c");
    mention(asker.id, "chan-unjoined", "c");
    await until(() => refused().length === 7, "alternating unjoined rooms stay cached");
    await rc.drain();
    expect(subs()).toBe(3);
    offsetMs += 10_000;
    mention(asker.id, "chan-unjoined", "c");
    await until(() => refused().length === 8, "refresh after TTL");
    await rc.drain();
    expect(subs()).toBe(4);
    mention(asker.id, "chan-unjoined", "c");
    await until(() => refused().length === 9, "negative entry cached again");
    await rc.drain();
    expect(subs()).toBe(4);
    expect(refused()).toEqual(["asker-guest", ...Array<string>(8).fill("room-not-joined")]);
  });

  it("never hints in a DM on a not-joined refusal, live or by /agent, and logs dm-not-joined", async () => {
    const { rc, presence, notices, refused, mention } = harness();
    await presence.start();
    mention(asker.id, "dm-ghost", "d");
    await until(() => refused().length === 1, "live DM not-joined refusal");
    expect(await presence.slash({ nonce: randomUUID(), roomId: "dm-ghost", roomType: "d", userId: asker.id, username: asker.username, text: "hello" })).toEqual({ outcome: "refused", reason: "dm-not-joined" });
    await rc.drain();
    expect(refused()).toEqual(["dm-not-joined", "dm-not-joined"]);
    expect([notices, rc.sentBy("dm-ghost")]).toEqual([[], []]);
    expect([hintsRoom("room-not-joined", "d"), hintsRoom("dm-not-joined", "d")]).toEqual([false, false]);
  });

  it("discards a superseded subscription read on a queued turn and refuses after scope narrows", async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
    let turn1Started = false;
    let releaseTurn1!: () => void;
    const turn1Hold = new Promise<void>((resolve) => { releaseTurn1 = resolve; });
    let subsStarted = 0;
    let holdNext = false;
    let releaseSubs!: () => void;
    const subsHold = new Promise<void>((resolve) => { releaseSubs = resolve; });
    const { rc, presence, refused, notices } = harness({
      answer: async () => { if (!turn1Started) { turn1Started = true; await turn1Hold; } },
      onSubscriptions: () => {
        subsStarted += 1;
        if (holdNext) { holdNext = false; return subsHold; }
        return undefined;
      },
    });
    await presence.start();
    const first = rc.post(asker.id, "chan-listed", "@buddy-token-check first", { mention: true });
    await until(() => turn1Started, "first turn running");
    rc.post(asker.id, "chan-listed", "@buddy-token-check queued", { mention: true, tmid: first._id });
    await rc.drain();
    offsetMs += 10_000;
    holdNext = true;
    releaseTurn1();
    await until(() => subsStarted === 2, "queued recheck held on subscriptions");
    presence.update(record({ roomScope: { mode: "channels_and_dm", roomIds: [], onlyListedRooms: true } }));
    releaseSubs();
    await until(() => refused().length === 1, "queued turn refused under narrowed scope");
    await rc.drain();
    expect(notices).toEqual([{ roomId: "chan-listed", userId: asker.id, threadId: first._id, reason: "queued" }]);
    expect(refused()).toEqual(["room-not-listed"]);
    expect(rc.sentBy("chan-listed")).toHaveLength(1);
  });

  it("does not clear the current epoch when an obsolete subscription read rejects while replacement read is held or completed", async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);

    // Ordering A: replacement read B is still in flight when obsolete read A rejects.
    {
      let subsStarted = 0;
      let rejectA!: (error: Error) => void;
      const holdA = new Promise<void>((_, reject) => { rejectA = reject; });
      let resolveB!: () => void;
      const holdB = new Promise<void>((resolve) => { resolveB = resolve; });
      const { presence } = harness({
        onSubscriptions: () => {
          subsStarted += 1;
          if (subsStarted === 2) return holdA;
          if (subsStarted === 3) return holdB;
          return undefined;
        },
      });
      await presence.start();
      offsetMs += 10_000;
      const checkA = presence.check("chan-listed", asker.id).then(() => "ok", () => "err");
      await until(() => subsStarted === 2, "obsolete read A in flight");
      presence.update(record());
      const checkB1 = presence.check("chan-listed", asker.id);
      await until(() => subsStarted === 3, "replacement read B held");
      rejectA(new Error("obsolete-failure"));
      expect(await checkA).toBe("err");
      const checkB2 = presence.check("chan-listed", asker.id);
      expect(subsStarted).toBe(3);
      resolveB();
      expect(await Promise.all([checkB1, checkB2])).toEqual([undefined, undefined]);
      expect(subsStarted).toBe(3);
    }

    // Ordering B: replacement read B already completed before obsolete read A rejects.
    {
      let subsStarted = 0;
      let rejectA!: (error: Error) => void;
      const holdA = new Promise<void>((_, reject) => { rejectA = reject; });
      const { presence } = harness({
        onSubscriptions: () => {
          subsStarted += 1;
          if (subsStarted === 2) return holdA;
          return undefined;
        },
      });
      await presence.start();
      offsetMs += 10_000;
      const checkA = presence.check("chan-listed", asker.id).then(() => "ok", () => "err");
      await until(() => subsStarted === 2, "obsolete read A in flight");
      presence.update(record());
      expect(await presence.check("chan-listed", asker.id)).toBeUndefined();
      expect(subsStarted).toBe(3);
      rejectA(new Error("obsolete-failure"));
      expect(await checkA).toBe("err");
      expect(await presence.check("chan-listed", asker.id)).toBeUndefined();
      expect(subsStarted).toBe(3);
    }
  });

  it("starts a fresh refresh and marks a distinct absent room when it joins right as a pending refresh resolves", async () => {
    const rc = fakeRocketChat();
    rc.user(asker.id, asker.username);
    rc.room("chan-listed", "c", [bot.id, asker.id]);
    rc.room("chan-unjoined-2", "c", [asker.id]);
    const { roles } = testRoles(rc);
    roleSources.push(roles);
    const credential = rocketChatToken({ url: "http://rc.invalid", userId: bot.id, token: seal(token), fetch: rc.fetch });
    const base = restTransport({ baseUrl: "http://rc.invalid", fetch: credential.fetch });
    let subsCount = 0;
    let resolveHold!: (rows: Subscription[]) => void;
    const hold2 = new Promise<Subscription[]>((resolve) => { resolveHold = resolve; });
    const transport: RocketChatTransport = {
      ...base,
      subscriptions: () => {
        subsCount += 1;
        if (subsCount === 2) return hold2;
        return base.subscriptions();
      },
    };
    const agent = record();
    const authority = createAuthority({ transport, agent: () => agent, call: (work) => work(), roles });
    // Pre-warm room list and asker facts so check("chan-unjoined") refreshes via roomTypeFor's forced path immediately.
    expect(await authority.check("chan-listed", asker.id)).toBeUndefined();
    expect(subsCount).toBe(1);
    const firstCheck = authority.check("chan-unjoined", asker.id);
    await until(() => subsCount === 2, "second subscriptions read in flight");
    const late: { promise?: Promise<ReadonlyMap<string, string>> } = {};
    void hold2.then(() => { late.promise = authority.roomTypes(true, "chan-unjoined-2"); });
    resolveHold([{ rid: "chan-listed", t: "c" }]);
    expect(await firstCheck).toBe("room-not-joined");
    expect(late.promise).toBeDefined();
    await late.promise;
    expect(subsCount).toBe(3);
    // Both distinct absent rooms are now negatively cached, with zero extra subscriptions reads or leftover pending keys.
    expect(await authority.check("chan-unjoined", asker.id)).toBe("room-not-joined");
    expect(await authority.check("chan-unjoined-2", asker.id)).toBe("room-not-joined");
    expect(subsCount).toBe(3);
  });

  it("fences DM membership across scope changes while rooms.info is held and ignores obsolete rooms.info rejections", async () => {
    let subsCount = 0;
    let roomInfoCount = 0;
    let nextRoomInfo: Promise<void> | undefined;
    const { rc, presence } = harness({
      onSubscriptions: () => { subsCount += 1; },
      onRoomInfo: async () => {
        roomInfoCount += 1;
        const hold = nextRoomInfo;
        nextRoomInfo = undefined;
        await hold;
      },
    });
    // other belongs to chan-listed, not group-listed.
    rc.room("dm-other", "d", [bot.id, other.id]);
    await presence.start();
    let releaseFirst!: () => void;
    nextRoomInfo = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const narrowedCheck = presence.check("dm-other", other.id);
    await until(() => roomInfoCount === 1, "DM rooms.info in flight");
    presence.update(record({ roomScope: { mode: "channels_and_dm", roomIds: ["group-listed"] } }));
    releaseFirst();
    expect(await narrowedCheck).toBe("asker-no-allowed-room");
    expect(await presence.check("dm-other", other.id)).toBe("asker-no-allowed-room");
    // Obsolete rooms.info failure does not clear caches populated in the replacement epoch.
    const subsBeforeObsolete = subsCount;
    const infoBeforeObsolete = roomInfoCount;
    let rejectObsolete!: (error: Error) => void;
    nextRoomInfo = new Promise<void>((_, reject) => { rejectObsolete = reject; });
    const obsoleteCheck = presence.check("dm-asker", asker.id).then(() => "ok", () => "err");
    await until(() => roomInfoCount === infoBeforeObsolete + 1, "obsolete rooms.info held");
    presence.update(record());
    expect(await presence.check("dm-asker", asker.id)).toBeUndefined();
    const subsAfterReplacement = subsCount;
    const infoAfterReplacement = roomInfoCount;
    expect(subsAfterReplacement).toBeGreaterThan(subsBeforeObsolete);
    rejectObsolete(new Error("obsolete-rooms-info-failure"));
    expect(await obsoleteCheck).toBe("err");
    expect(await presence.check("dm-asker", asker.id)).toBeUndefined();
    expect([subsCount, roomInfoCount]).toEqual([subsAfterReplacement, infoAfterReplacement]);
  });

  it("recomputes or drops room hints when scope narrows while membership lookup is held", async () => {
    // Slash refusal: room scope narrows from channels_and_dm (chan-listed, group-listed) to channels_only (group-listed).
    {
      let membersCount = 0;
      let releaseMembers!: () => void;
      const membersHold = new Promise<void>((resolve) => { releaseMembers = resolve; });
      const { presence } = harness({
        onMembers: async () => {
          membersCount += 1;
          if (membersCount === 1) await membersHold;
        },
      });
      await presence.start();
      const slashResult = ask(presence, "chan-unlisted", asker.id);
      await until(() => membersCount === 1, "slash roomHint checking membership");
      presence.update(record({ roomScope: { mode: "channels_only", roomIds: ["group-listed"] } }));
      releaseMembers();
      expect(await slashResult).toEqual({ outcome: "refused", reason: "room-not-listed", hint: hint({ roomIds: ["group-listed"], dmAllowed: false }) });
    }

    // Live refusal: asker scope excludes other mid-hint so no room hint notice is sent.
    {
      let subsCount = 0;
      let membersCount = 0;
      let releaseMembers!: () => void;
      const membersHold = new Promise<void>((resolve) => { releaseMembers = resolve; });
      const { rc, presence, notices } = harness({
        onSubscriptions: () => { subsCount += 1; },
        onMembers: async () => {
          membersCount += 1;
          if (membersCount === 1) await membersHold;
        },
      });
      await presence.start();
      rc.post(other.id, "chan-unlisted", "@buddy-token-check hello", { mention: true });
      await until(() => membersCount === 1, "live roomHint checking membership");
      const subsBeforeRetry = subsCount;
      presence.update(record({ askerScope: { mode: "all_except_selected", userIds: [other.id] } }));
      releaseMembers();
      await until(() => subsCount > subsBeforeRetry, "live roomHint retried under new epoch");
      await rc.drain();
      expect(notices).toEqual([]);
    }
  });
});

describe("the asker's roles, which a bot token's users.info leaves out", () => {
  it("uses users.info's roles when the bot may read them, and never asks the relay about an asker", async () => {
    const { rc, presence, refused, relay } = harness({ fullUserInfo: true });
    await presence.start();
    await until(() => relay.asked.length === 1, "the start probe");
    for (const userId of ["guest-1", "rest-bot-1"]) rc.post(userId, "chan-listed", "@buddy-token-check hello", { mention: true });
    await until(() => refused().length === 2, "two refusals");
    expect(refused().sort()).toEqual(["asker-guest", "asker-not-person"]);
    // The relay heard only the start probe, for the bot's own id.
    expect(relay.asked).toEqual([bot.id]);
  });

  it("asks the relay otherwise: keeps its answer 30 s, refuses a user it does not find, and fails closed and silent while it is down", async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
    const { rc, presence, notices, refused, relay, logs, store } = harness();
    await presence.start();
    await until(() => relay.asked.length === 1, "the start probe");
    expect([await ask(presence, "chan-listed", asker.id), await ask(presence, "chan-listed", asker.id)]).toEqual([{ outcome: "accepted" }, { outcome: "accepted" }]);
    expect(relay.asked.filter((id) => id === asker.id)).toHaveLength(1);
    relay.unknown.add(other.id);
    expect(await ask(presence, "chan-listed", other.id)).toEqual({ outcome: "refused", reason: "asker-not-allowed" });
    // Let the accepted slash turns finish before advancing the clock past the 30 s cache and taking the relay down.
    await rc.drain();
    // Past the 30 s the asker is read again, and the relay is down: unavailable, never refused or answered.
    offsetMs += 30_000;
    relay.down = 503;
    expect(await ask(presence, "chan-listed", asker.id)).toEqual({ outcome: "unavailable", reason: "asker-roles-unavailable" });
    const posted = rc.sentBy("chan-listed").length;
    const during = rc.post(asker.id, "chan-listed", "@buddy-token-check during the outage", { mention: true });
    await until(() => refused().length === 3, "the live refusal");
    await rc.drain();
    // Nothing is posted or hinted, and the room's cursor moved past it: no catch-up answers it later.
    expect([rc.sentBy("chan-listed").length, notices]).toEqual([posted, []]);
    expect(await store.lastSeen("buddy-token", "chan-listed")).toBe(Date.parse(during.ts));
    expect(refused()).toEqual(["asker-not-allowed", "asker-roles-unavailable", "asker-roles-unavailable"]);
    expect(logs.filter((line) => line["event"] === "token-agent-role-lookup-failed")).toEqual([{ event: "token-agent-role-lookup-failed", level: "warn", state: "failing", reason: "http-5xx" }]);
  });

  it("without a relay, lets people ask with no roles under allow-without-roles and warns at start, or refuses them under refuse", async () => {
    const open = harness({ relay: false });
    await open.presence.start();
    open.roles.announce();
    expect(open.logs).toContainEqual({ event: "token-agent-role-source", level: "warn", source: "none", policy: "allow-without-roles", gap: "guests-and-rest-bots-unfiltered" });
    // The gap the warning names: a guest's roles cannot be read, so the guest is not refused as one.
    expect(await ask(open.presence, "chan-listed", "guest-1")).toEqual({ outcome: "accepted" });
    const strict = harness({ relay: false, policy: "refuse" });
    await strict.presence.start();
    expect(await ask(strict.presence, "chan-listed", asker.id)).toEqual({ outcome: "unavailable", reason: "asker-roles-unavailable" });
    expect(strict.roles.health()).toEqual({ roleSource: "none", missingRolesPolicy: "refuse" });
  });

  it("never lets allow-without-roles stand in for a relay that is configured and down", async () => {
    const { presence, relay, roles } = harness({ policy: "allow-without-roles" });
    await presence.start();
    await until(() => relay.asked.length === 1, "the start probe");
    relay.down = 0;
    expect(await ask(presence, "chan-listed", "guest-1")).toEqual({ outcome: "unavailable", reason: "asker-roles-unavailable" });
    expect(roles.health()).toEqual({ roleSource: "relay", roleLookup: { state: "failing", since: expect.any(String) as unknown, reason: "network" } });
  });

  it("shows a relay that fails its start probe on /healthz and the Agents page, with one log line each way, until a lookup succeeds", async () => {
    const { presence, relay, roles, logs, roleChanges } = harness();
    // An engine started before relay 0.1.4 is installed: the route is not there yet.
    relay.down = 404;
    await presence.start();
    await until(() => roles.failing(), "the failed start probe");
    const presences = new Map([["buddy-token", presence]]);
    expect(hostHealth(presences, roles, [], () => undefined, undefined, false)).toEqual({ status: 200, body: { listening: true, status: "ok", connectorActions: false, agents: [{ agentId: "buddy-token", botUserId: bot.id, listening: true, tokenState: "present", tools: "ok", withheld: 0, reasons: [] }], roleSource: "relay", roleLookup: { state: "failing", since: expect.any(String) as unknown, reason: "http-404" } } });
    const bindings = parseRegistry({ agents: [{ agent: presence.current(), tokenFile: "/run/secrets/buddy" }] });
    const seen = new Map(bindings.agents.map((entry) => [entry.agent.agentId, { kind: "live" as const, entry, version: 1 }]));
    const options = { bindings, engineId: "engine-1", workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"] };
    const seat = (contract: "1.2.0" | "1.3.0") => pageReport(options, seen, hostSnapshot(presences, roles), contract).seats[0];
    expect(seat("1.3.0")).toMatchObject({ availability: "unavailable", reason: "asker-roles-unavailable", advice: roleLookupAdvice });
    expect(seat("1.2.0")).toMatchObject({ availability: "unavailable", reason: "asker-roles-unavailable" });
    expect(seat("1.2.0")).not.toHaveProperty("advice");
    // A second failure keeps the first time and logs nothing more.
    expect(await ask(presence, "chan-listed", asker.id)).toEqual({ outcome: "unavailable", reason: "asker-roles-unavailable" });
    // Relay 0.1.4 is installed: the next lookup clears it at once, as the 30 s re-probe would.
    relay.down = undefined;
    expect(await ask(presence, "chan-listed", asker.id)).toEqual({ outcome: "accepted" });
    expect(roles.health()).toEqual({ roleSource: "relay", roleLookup: { state: "ok" } });
    expect(seat("1.3.0")).toMatchObject({ availability: "available", reason: "ready" });
    expect(seat("1.3.0")).not.toHaveProperty("advice");
    expect(logs.filter((line) => String(line["event"]).startsWith("token-agent-role-lookup"))).toEqual([
      { event: "token-agent-role-lookup-failed", level: "warn", state: "failing", reason: "http-404" },
      { event: "token-agent-role-lookup-recovered", state: "ok" },
    ]);
    // Each change asked for an Agents page report at once (main.ts).
    expect(roleChanges()).toBe(2);
  });

  const startPresence = async (rc: ReturnType<typeof fakeRocketChat>, roles: AskerRoles, agentId: string, one: { id: string; username: string; token: string }) => {
    const credential = rocketChatToken({ url: "http://rc.invalid", userId: one.id, token: seal(one.token), fetch: rc.fetch });
    const presence = createPresence({
      agent: record({ agentId, userId: one.id, username: one.username }),
      transport: restTransport({ baseUrl: "http://rc.invalid", fetch: credential.fetch }),
      store: memoryPresenceStore(), log: () => undefined, lock: memoryLock(), roles,
      placeholder: () => ({ msg: "Thinking" }), reconnectMs: [20], firstCatchUpMs: 3_600_000,
      admission: agentAdmission({ agentId, engine: slots(4), maxInFlight: 2, maxQueued: 4, limits: { ...defaultQuestionLimits, user: { running: 10, perHour: 100, perDay: 100 } }, personKey: (id) => id }),
      spendLimitLine: "Spend limit.", spendUnavailableLine: "Spend unavailable.", answer: () => Promise.resolve(),
      live: (live) => openLive({ url: "http://rc.invalid", login: credential.login, socket: rc.socket, pingMs: 60_000 }, live),
    });
    stops.push(presence);
    await presence.start();
    return presence;
  };

  it("switches the 30 s relay re-probe to a still-active bot after the first started agent stops and is deactivated", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const second = { id: "bot-second-2", username: "second-token-check", token: "synthetic-second-token-0123456789" };
      const rc = fakeRocketChat([{ ...bot, token, type: "bot" }, { ...second, type: "bot" }]);
      rc.room("chan-listed", "c", [bot.id, second.id]);
      const { roles, relay } = testRoles(rc);
      roleSources.push(roles);
      relay.down = 503;
      const first = await startPresence(rc, roles, "buddy-token", { ...bot, token });
      await until(() => roles.failing(), "first bot start probe failed");
      await startPresence(rc, roles, "second-token", second);
      first.stop("removed");
      rc.setActive(bot.id, false);
      relay.down = undefined;
      const before = relay.asked.length;
      await vi.advanceTimersByTimeAsync(30_000);
      await until(() => !roles.failing(), "re-probe recovered on second bot");
      expect(relay.asked.slice(before)).toEqual([second.id]);
      expect(roles.health()).toEqual({ roleSource: "relay", roleLookup: { state: "ok" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("probes a remaining active bot when the first bot stops while its startup probe is still in flight", async () => {
    const second = { id: "bot-second-2", username: "second-token-check", token: "synthetic-second-token-0123456789" };
    const rc = fakeRocketChat([{ ...bot, token, type: "bot" }, { ...second, type: "bot" }]);
    rc.room("chan-listed", "c", [bot.id, second.id]);
    const asked: string[] = [];
    const firstProbe: { release?: (value: RelayRoles) => void } = {};
    const lookup: RelayRoleLookup = (userId) => {
      asked.push(userId);
      if (userId === bot.id) return new Promise<RelayRoles>((resolve) => { firstProbe.release = resolve; });
      return Promise.resolve({ ok: false, reason: "http-5xx" });
    };
    const roles = askerRoles({ lookup, policy: "allow-without-roles", log: () => undefined });
    roleSources.push(roles);
    const first = await startPresence(rc, roles, "buddy-token", { ...bot, token });
    await until(() => firstProbe.release !== undefined, "first startup probe in flight");
    await startPresence(rc, roles, "second-token", second);
    first.stop("removed");
    firstProbe.release?.({ ok: false, reason: "http-404" });
    await until(() => roles.failing(), "second bot startup probe failed");
    expect(asked).toEqual([bot.id, second.id]);
    expect(roles.health()).toEqual({ roleSource: "relay", roleLookup: { state: "failing", since: expect.any(String) as unknown, reason: "http-5xx" } });
  });

  it("enforces the 16 KiB UTF-8 byte cap while streaming without Content-Length and on multibyte JSON", async () => {
    const streamState = { pulls: 0, cancelled: false };
    const chunk = new Uint8Array(4096).fill(0x61);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        streamState.pulls += 1;
        if (streamState.pulls > 20) { controller.close(); return; }
        controller.enqueue(chunk);
      },
      cancel() { streamState.cancelled = true; },
    }, { highWaterMark: 0 });
    const streamLookup = relayRoleLookup({
      url: "http://rc.invalid/api/apps/public/relay-app/asker-roles",
      sign: () => ({}),
      fetch: () => Promise.resolve(new Response(stream, { status: 200 })),
    });
    expect(await streamLookup("user-1")).toEqual({ ok: false, reason: "invalid-response" });
    expect([streamState.cancelled, streamState.pulls]).toEqual([true, 5]);

    const roles = Array.from({ length: 60 }, (_, index) => `${"\u2603".repeat(120)}-${String(index)}`);
    const json = JSON.stringify({ found: true, roles, type: "user", active: true });
    expect(json.length).toBeLessThan(16 * 1024);
    expect(Buffer.byteLength(json, "utf8")).toBeGreaterThan(16 * 1024);
    const multibyteLookup = relayRoleLookup({
      url: "http://rc.invalid/api/apps/public/relay-app/asker-roles",
      sign: () => ({}),
      fetch: () => Promise.resolve(new Response(json, { status: 200 })),
    });
    expect(await multibyteLookup("user-1")).toEqual({ ok: false, reason: "invalid-response" });
  });

  it("ignores keys a newer relay adds, and still fails closed on a missing or mistyped key it reads", async () => {
    const answer = (body: unknown) => relayRoleLookup({
      url: "http://rc.invalid/api/apps/public/relay-app/asker-roles",
      sign: () => ({}),
      fetch: () => Promise.resolve(Response.json(body)),
    })("user-1");
    const user = { found: true, roles: ["user"], type: "user", active: true };
    expect(await answer({ ...user, federated: false, addedLater: { any: "shape" } })).toEqual({ ok: true, ...user, federated: false });
    expect(await answer({ found: false, addedLater: 1 })).toEqual({ ok: true, found: false });
    for (const broken of [{ roles: ["user"], type: "user", active: true, addedLater: 1 }, { ...user, type: undefined }, { ...user, active: "yes" }, { ...user, federated: "no" }]) {
      expect(await answer(broken), JSON.stringify(broken)).toEqual({ ok: false, reason: "invalid-response" });
    }
  });

  it("coalesces concurrent role lookups for one uncached user on a presence without caching failures", async () => {
    const rc = fakeRocketChat();
    rc.user(asker.id, asker.username);
    rc.user(other.id, other.username);
    rc.room("chan-listed", "c", [bot.id, asker.id, other.id]);
    const asked: string[] = [];
    const held: { release?: (value: RelayRoles) => void } = {};
    let otherDown = true;
    const lookup: RelayRoleLookup = (userId) => {
      asked.push(userId);
      if (userId === bot.id) return Promise.resolve({ ok: true, found: true, roles: ["bot"], type: "bot", active: true });
      if (userId === asker.id) return new Promise<RelayRoles>((resolve) => { held.release = resolve; });
      if (otherDown) return Promise.resolve({ ok: false, reason: "http-5xx" });
      return Promise.resolve({ ok: true, found: true, roles: ["user"], type: "user", active: true });
    };
    const roles = askerRoles({ lookup, policy: "allow-without-roles", log: () => undefined });
    roleSources.push(roles);
    const presence = await startPresence(rc, roles, "buddy-token", { ...bot, token });
    await until(() => asked.includes(bot.id), "start probe");
    await rc.drain();
    const userInfoBefore = rc.calls.filter((call) => call.path === "users.info").length;
    const first = ask(presence, "chan-listed", asker.id);
    const second = ask(presence, "chan-listed", asker.id);
    await until(() => held.release !== undefined, "held asker lookup");
    await new Promise((resolve) => { setImmediate(resolve); });
    held.release?.({ ok: true, found: true, roles: ["user"], type: "user", active: true });
    expect(await Promise.all([first, second])).toEqual([{ outcome: "accepted" }, { outcome: "accepted" }]);
    await rc.drain();
    expect(rc.calls.filter((call) => call.path === "users.info").length - userInfoBefore).toBe(1);
    expect(asked.filter((id) => id === asker.id)).toHaveLength(1);
    expect(await ask(presence, "chan-listed", other.id)).toEqual({ outcome: "unavailable", reason: "asker-roles-unavailable" });
    otherDown = false;
    expect(await ask(presence, "chan-listed", other.id)).toEqual({ outcome: "accepted" });
    expect(asked.filter((id) => id === other.id)).toHaveLength(2);
  });
});

describe("the engine's POST /notify client", () => {
  it("finds the relay's /notify beside /update, or on the same origin when set", () => {
    expect(relayNotifyUrl("https://rc.invalid/api/apps/public/app-1/update")).toBe("https://rc.invalid/api/apps/public/app-1/notify");
    expect(relayNotifyUrl(undefined)).toBeUndefined();
    expect(relayNotifyUrl("https://rc.invalid/api/apps/public/app-1/other")).toBeUndefined();
    expect(relayNotifyUrl("https://rc.invalid/api/apps/public/app-1/update", "")).toBe("https://rc.invalid/api/apps/public/app-1/notify");
    expect(relayNotifyUrl("https://rc.invalid/a/update", "https://rc.invalid/b/notify")).toBe("https://rc.invalid/b/notify");
    expect(relayNotifyUrl(undefined, "http://relay.invalid/notify")).toBe("http://relay.invalid/notify");
    for (const override of ["https://elsewhere.invalid/notify", "ftp://rc.invalid/notify", "https://rc.invalid", "not a url"]) {
      expect(() => relayNotifyUrl("https://rc.invalid/a/update", override), override).toThrow("token-agent-relay-notify-url-invalid");
    }
  });

  it("keeps an agent's name to plain words a notice can show", () => {
    expect(sanitizeAgentName("Buddy", "buddy-bot")).toBe("Buddy");
    expect(sanitizeAgentName("  Bud\u0000dy  [docs](https://x.invalid) `run`\n", "buddy-bot")).toBe("Buddy docs(https x.invalid) run");
    expect(sanitizeAgentName("x".repeat(100), "buddy-bot")).toBe("x".repeat(80));
    expect(sanitizeAgentName(undefined, "buddy-bot")).toBe("buddy-bot");
    expect(sanitizeAgentName("[]``\u0007", "buddy-bot")).toBe("buddy-bot");
    expect(sanitizeAgentName(":///", "buddy-bot")).toBe("/");
  });

  it("posts the signed hint with fixed fields, and logs a refusal or failure without the person", async () => {
    const secret = seal("synthetic-synthetic-synthetic-synthetic");
    const verify = relayVerifier(secret);
    const sent: { url: string; body: Record<string, unknown>; signed: boolean; redirect: unknown }[] = [];
    const logs: Record<string, unknown>[] = [];
    let status = 200;
    const fetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (status === 0) return Promise.reject(new TypeError("fetch failed"));
      const body = typeof init?.body === "string" ? init.body : "";
      const headers = new Headers(init?.headers);
      sent.push({ url: url instanceof Request ? url.url : url.toString(), body: JSON.parse(body) as Record<string, unknown>, signed: verify(headers.get("x-agent-core-signature") ?? undefined, headers.get("x-agent-core-timestamp") ?? undefined, body), redirect: init?.redirect });
      return Promise.resolve(new Response("{}", { status }));
    };
    const notify = relayNotifier({ url: "https://rc.invalid/api/apps/public/app-1/notify", agentId: "buddy-token", botUserId: bot.id, sign: relaySigner(secret), fetch, log: (line) => { logs.push(line); } });
    const notice = { roomId: "chan-unlisted", userId: asker.id, hint: hint() };
    await notify(notice, new AbortController().signal);
    expect(sent).toEqual([{ url: "https://rc.invalid/api/apps/public/app-1/notify", signed: true, redirect: "error", body: { nonce: expect.any(String) as unknown, agentId: "buddy-token", botUserId: bot.id, roomId: "chan-unlisted", userId: asker.id, agentName: "Buddy", roomIds: ["chan-listed", "group-listed"], dmAllowed: true } }]);
    expect(logs).toEqual([]);
    status = 403;
    await notify(notice, new AbortController().signal);
    status = 0;
    await notify(notice, new AbortController().signal);
    expect(logs).toEqual([{ event: "token-agent-notify-failed", agentId: "buddy-token", roomId: "chan-unlisted", status: 403 }, { event: "token-agent-notify-failed", agentId: "buddy-token", roomId: "chan-unlisted", error: "TypeError" }]);
    expect(JSON.stringify(logs)).not.toContain(asker.id);
    expect(() => relayNotifier({ url: "https://rc.invalid", agentId: "buddy-token", botUserId: bot.id, sign: relaySigner(secret), fetch, log: () => undefined })).toThrow("token-agent-relay-notify-url-invalid");
  });
});
