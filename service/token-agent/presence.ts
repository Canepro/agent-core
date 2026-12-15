import { setTimeout as sleep } from "node:timers/promises";
import { ownDirect } from "../connectors/personal-signin.ts";
import type { ShareClick } from "./personal-share.ts";
import type { DisconnectClick } from "./personal-connections.ts";
import type { AskedRoom } from "./state.ts";
import { memoryThreadId, type Turns } from "../memory.ts";
import type { Hold } from "./admission.ts";
import { createAdmitted } from "./admitted.ts";
import { createAuthority, turnScope } from "./authority.ts";
import { createLifecycle } from "./lifecycle.ts";
import type { Live } from "./ddp.ts";
import type { TokenAgent } from "./model.ts";
import { botAccountRefusal } from "./places.ts";
import { agentRefusal, roomRefusal } from "./policy.ts";
import { noteRefusal } from "./metrics.ts";
import { hintedRefusals, hintsRoom, type Outcome, type PresenceDeps, type Reason, type Resume, type RoomHint, type Via } from "./presence-types.ts";
import { roomRemovedLine } from "./paused-cards.ts";
import { perQuestionNotice, type LiveNoticeReason } from "./wire.ts";
import type { AskedFiles } from "../run.ts";
import { askedFiles, followOns } from "./scoped-read.ts";
import { type RcMessage, TokenRefused } from "./transport.ts";

export type { OwnerLock, Outcome, PresenceDeps, Reason, Resume, RoomHint, Turn, Via } from "./presence-types.ts";

// One token agent's presence in Rocket.Chat. It holds the engine's single-owner lock before it listens or posts, since
// Rocket.Chat lets two copies use one token and both answer (spike row 13). It hears mentions and DMs live, catches up
// each room from that room's cursor after every (re)connect, claims each event atomically so nothing is answered twice,
// and runs every event through the room and asker checks (authority.ts), again when a queued answer starts. A draft
// agent never connects; a refused one listens only to say it is off (offAnswer). Disabling or refusing it, or a 401,
// aborts every running answer at once, without a retry; a 401 also stores needs-token before the lock goes. A stop
// fences work mid-await, aborts each answer's REST calls and drains them before the lock goes (lifecycle.ts); a write
// Rocket.Chat already took cannot be recalled, but no new one starts.

/** The most notice cooldowns one agent remembers; the oldest goes first past it. */
const maxNotifyCooldowns = 10_000;

/** The most people and rooms a refused agent remembers telling it is off; the oldest goes first past it. */
const maxOffTold = 10_000;

/** The most messages one connection attempt keeps from before it listens, and their size as JSON in bytes (connect()). */
const maxEarlyMessages = 100;
const maxEarlyBytes = 1_048_576;

/** A hold already given back: what a turn keeps once its renewal found no room, so nothing is given back twice. */
const givenBack: Hold = { release: () => Promise.resolve() };

/** An agent's memory thread for a Rocket.Chat thread or DM: never shared with another agent, and the same whatever its data zone (runner.ts). */
export const tokenMemoryThread = (agentId: string, rcThreadId: string): string => `token-${agentId}-${memoryThreadId(rcThreadId)}`;

/** Room-type check for lessons: fails closed to DM when roomType is absent or anything other than channel/private group (ADR 0084). */
export const isDmRoomType = (roomType: string | undefined): boolean => roomType !== "c" && roomType !== "p";

export function createPresence(deps: PresenceDeps) {
  let agent = deps.agent;
  const { store, log } = deps;
  const connecting = new AbortController(), transport = deps.transport.withSignal(connecting.signal);
  const ids = { agentId: agent.agentId };
  const life = createLifecycle(deps.drainMs);
  const { running, track } = life;
  // Event ids currently between authority check and durable claim, so concurrent deliveries of the same event drop as duplicate.
  const taking = new Set<string>();
  // Catch-up includes the cursor's timestamp. Keep it at or before every undecided upload, even when
  // later messages finish first. Once the room's lists are saved, release the furthest deferred advance.
  const choosing = new Map<string, { marks: Map<Promise<void>, number>; latest: number }>();
  const advance = (roomId: string, at: number): Promise<void> => {
    const room = choosing.get(roomId);
    let through = at;
    for (const time of room?.marks.values() ?? []) through = Math.min(through, time);
    if (room && through < at) room.latest = Math.max(room.latest, at);
    return store.advance(agent.agentId, roomId, through);
  };
  const turns: Turns = deps.turns ?? new Map<string, Promise<void>>();
  let live: Live | undefined, listening = false, catchUpFloor = 0;
  // The one pending reconnect and connection owner: an older attempt's close or failure is ignored.
  let retrying: NodeJS.Timeout | undefined, owner: object | undefined;
  // What the stream delivered to the connecting attempt (connect()) before it listens, kept while it buffers and then
  // while it replays. It belongs to the owner: a close, a stop or a newer attempt drops it at once, even mid-replay, so
  // no closed, stopped or superseded attempt holds a message.
  let early: { owner: object; buffering: boolean; messages: [RcMessage, string | undefined][]; bytes: number; invalidated: boolean; joinedRooms: Set<string>; leftRooms: Set<string>; full: boolean } | undefined;
  const forget = (): void => { if (early !== undefined) early.messages.length = 0; early = undefined; };
  interface ActiveRun {
    controller: AbortController;
    generation: number;
    replyId?: string | undefined;
    replyRoomId?: string | undefined;
    replyThreadId?: string | undefined;
    leftAt?: Date | undefined;
  }
  const roomRuns = new Map<string, Set<ActiveRun>>();
  const roomMembership = new Map<string, { generation: number; left: boolean }>();
  // Read through a function: a stop can land during any await, which narrowing cannot see.
  const isStopped = (): boolean => life.stopped;
  const backoff = (attempt: number): number => { const waits = deps.reconnectMs ?? [1000, 2000, 5000, 10_000, 30_000]; return waits[Math.min(attempt, waits.length - 1)] ?? 30_000; };
  const admitted = createAdmitted({ agentId: agent.agentId, store, persist: (write) => { life.persist(write); }, isStopped, backoff, log, onAdmitted: deps.onAdmittedQuestion });
  const deactivate = async (): Promise<void> => { try { await store.deactivate(agent.agentId); } catch (error: unknown) { log({ event: "token-agent-token-state-failed", ...ids, error: error instanceof Error ? error.name : "unknown" }); } };
  const isOffReason = (reason: string): boolean => reason === "disabled" || reason === "draft" || reason === "needs-token" || reason === "token-refused" || reason === "removed";
  const close = (reason: string, persisted: boolean): void => {
    if (isStopped()) return;
    const aborted = running.size;
    listening = false;
    admitted.flush();
    if (!persisted && isOffReason(reason)) life.persist(deactivate());
    if (!life.end()) return;
    deps.roles.stopped?.(agent.userId);
    log({ event: "token-agent-stopped", ...ids, reason, aborted });
    connecting.abort(); clearTimeout(retrying); owner = undefined; forget();
    live?.close(); live = undefined;
  };
  const stop = (reason: string): void => { close(reason, false); };
  const tokenRefused = (): void => {
    if (isStopped() || agent.tokenState === "needs-token") return;
    agent = { ...agent, tokenState: "needs-token" };
    log({ event: "token-agent-needs-token", ...ids });
    life.persist(store.setTokenState(agent.agentId, "needs-token").catch((error: unknown) => {
      log({ event: "token-agent-token-state-failed", ...ids, error: error instanceof Error ? error.name : "unknown" });
    }));
    close("token-refused", true);
  };
  const noteAdmittedQuestion = (): Promise<void> => admitted.note();
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch (error) {
      if (error instanceof TokenRefused && !isStopped()) tokenRefused();
      throw error;
    }
  };
  const authorityOptions = { transport, agent: () => agent, call: guard, agentUsers: deps.agentUsers, roomCeiling: deps.roomCeiling, roles: deps.roles, signal: connecting.signal };
  const authority = createAuthority({ ...authorityOptions, roomTtlMs: deps.roomTtlMs, userTtlMs: deps.userTtlMs });
  const joinRoom = (roomId: string): void => {
    const state = roomMembership.get(roomId) ?? { generation: 0, left: false };
    if (state.left) {
      state.generation += 1;
      state.left = false;
      authority.invalidate();
    }
    roomMembership.set(roomId, state);
  };
  const leaveRoom = (roomId: string): void => {
    if (isStopped()) return;
    const state = roomMembership.get(roomId) ?? { generation: 0, left: false };
    // Duplicate removal events for a room already marked left are no-ops.
    if (state.left) return;
    state.left = true;
    state.generation += 1;
    roomMembership.set(roomId, state);
    authority.invalidate();
    const leftAt = new Date();
    const active = roomRuns.get(roomId);
    let cancelled = 0;
    if (active !== undefined) {
      for (const run of active) {
        if (run.generation >= state.generation || run.leftAt !== undefined) continue;
        run.leftAt = leftAt;
        cancelled += 1;
        run.controller.abort();
      }
    }
    if (deps.onRoomLeft !== undefined) {
      life.persist(deps.onRoomLeft(roomId, leftAt).catch((error: unknown) => {
        log({ event: "token-agent-room-left-failed", ...ids, roomId, error: error instanceof Error ? error.name : "unknown" });
      }));
    }
    if (cancelled > 0) log({ event: "token-agent-room-left", ...ids, roomId, cancelled });
  };
  // Account controls get a fresh check, including membership of a listed room, even just after an ordinary turn.
  const accountAccess = async ({ roomId, userId }: { roomId: string; userId: string }) => {
    const checked = agent;
    const current = () => listening && agent === checked && agent.status === "active" && !deps.settingsHeld?.held();
    const fresh = createAuthority(authorityOptions);
    if (!current() || await fresh.check(roomId, userId) || !current()) return undefined;
    const type = (await fresh.roomTypes()).get(roomId);
    if (!current()) return undefined;
    return type === "d" ? current : "room" as const;
  };

  // A room refusal for a person who may ask: where to ask instead. A live mention sends it to the relay for a private
  // notice, at most once a minute for each person; a slash command returns it to the relay with the refusal. Never
  // for catch-up or Retry, never for livechat, and never for an asker refusal, which the check returns first, except
  // in a DM for a person who belongs to none of the agent's rooms. A live hint with nowhere to send the person (no
  // room the bot is in, no DM) is not sent at all.
  const cooldownMs = 60_000;
  const notified = new Map<string, number>();
  const hintFor = async (roomId: string, userId: string, refusal: string | undefined): Promise<RoomHint> => {
    const hint = await authority.roomHint(userId, refusal, roomId);
    return { agentName: deps.displayName?.() ?? agent.username, ...hint };
  };
  /** A wait must not silence a subsequent refusal, or either silence a room hint. */
  const coolDown = (key: string): boolean => {
    const at = Date.now();
    const last = notified.get(key);
    if (last !== undefined && at - last < cooldownMs) return false;
    for (const [entry, when] of notified) if (at - when >= cooldownMs) notified.delete(entry);
    notified.delete(key);
    if (notified.size >= maxNotifyCooldowns) { const oldest = notified.keys().next().value; if (oldest !== undefined) notified.delete(oldest); }
    notified.set(key, at);
    return true;
  };
  const notify = (roomId: string, userId: string, reason?: LiveNoticeReason, threadId?: string, turn?: AbortSignal, refusal?: Reason): void => {
    const send = deps.notify;
    if (send === undefined || isStopped() || turn?.aborted === true) return;
    if (!perQuestionNotice(reason) && !coolDown(`${reason ?? "room"}:${userId}`)) return;
    const signal = turn === undefined ? connecting.signal : AbortSignal.any([connecting.signal, turn]);
    life.persist((async () => {
      if (reason !== undefined) return send({ roomId, userId, reason, threadId }, signal);
      const hint = await hintFor(roomId, userId, refusal);
      if (!hint.notJoined && hint.roomIds.length === 0 && !hint.dmAllowed) return;
      await send({ roomId, userId, hint }, signal);
    })().catch((error: unknown) => {
      log({ event: "token-agent-notify-failed", ...ids, roomId, error: error instanceof Error ? error.name : "unknown" });
    }));
  };

  // Retry and approval resume use only the saved list. Check the original message again before using it.
  const savedQuestion = async (replyId: string, roomId: string, userId: string, threadId?: string) => {
    const record = await store.replyOf(agent.agentId, replyId);
    if (record?.roomId !== roomId || (threadId !== undefined && record.threadId !== threadId)) return "unknown-answer";
    if (record.askerId !== userId) return "not-requester";
    const origin = record.origin;
    if (origin) {
      if (await authority.check(roomId, userId) || !await ownDirect(transport, agent.userId, userId, roomId) ||
        await authority.check(origin.roomId, userId)) return "unknown-answer";
      if (record.askedId.startsWith("slash-")) return { askedId: record.askedId, origin, askMessage: undefined };
    }
    const ask = await guard(() => transport.getMessage(record.askedId)).catch(() => undefined);
    if (ask?.rid !== (origin?.roomId ?? roomId) || ask._id !== record.askedId) return "unknown-answer";
    const topLevel = record.threadId === roomId || record.threadId === ask._id;
    if (ask.tmid !== (origin ? origin.threadId : topLevel ? undefined : record.threadId)) return "unknown-answer";
    if (ask.u._id !== userId || (ask.editedAt !== undefined && ask.editedBy !== userId)) return "not-requester";
    return { askedId: ask._id, origin, askMessage: ask, listed: record.askedMessages ?? [] };
  };

  const questionFiles = async (via: Via, ask: RcMessage, signal: AbortSignal, listed: string[] | undefined): Promise<AskedFiles | undefined> => {
    if (ask.files.length === 0) return undefined;
    if (listed !== undefined) {
      const kept = await Promise.all(listed.map((id) => guard(() => transport.getMessage(id)).catch(() => undefined)));
      return askedFiles(ask, kept.filter((message): message is RcMessage => message?.rid === ask.rid && message.u._id === ask.u._id && message.tmid === ask.tmid));
    }
    if (via === "live") await sleep(deps.followOnSettleMs ?? 2000, undefined, { signal }).catch(() => undefined);
    return askedFiles(ask, await guard(() => followOns(transport, ask, agent.userId)).catch(() => []));
  };

  // Each room and person a refused agent has told it is off since it was refused: told once, until it runs again.
  const offTold = new Set<string>();
  /**
   * A refused agent (model.ts) runs no model. Every event that passed the checks a running agent's answer passes is
   * claimed, so it is never answered later, by surprise, once the agent runs again; the line asked them to ask again.
   * The first from each person in each room gets the off line where an answer would go. Live and catch-up only: a
   * slash, Retry or card asker is told privately by the relay. Bots and the agent itself never pass the checks
   * (authority.ts), so two refused agents never answer each other's lines.
   */
  const offAnswer = async (via: Via, event: { eventId: string; roomId: string; userId: string; tmid: string | undefined }): Promise<Outcome> => {
    if (!await store.claim(agent.agentId, event.eventId)) {
      log({ event: "token-agent-duplicate", ...ids, via, reason: "duplicate", roomId: event.roomId });
      noteRefusal("duplicate");
      return { outcome: "refused", reason: "duplicate" };
    }
    const key = `${event.roomId}\u0000${event.userId}`;
    const line = deps.offLine?.();
    const tell = (via === "live" || via === "catch-up") && line !== undefined && !offTold.has(key) && !isStopped();
    if (tell) {
      if (offTold.size >= maxOffTold) { const oldest = offTold.values().next().value; if (oldest !== undefined) offTold.delete(oldest); }
      offTold.add(key);
      await guard(() => transport.send({ rid: event.roomId, tmid: event.tmid, msg: line })).catch(() => undefined);
    }
    log({ event: "token-agent-refused", ...ids, via, reason: "agent-off", roomId: event.roomId, told: tell });
    noteRefusal("agent-off");
    return { outcome: "refused", reason: "agent-off" };
  };

  /** Every check, the claim, the placeholder and the run, in that order; refusals are fixed codes. */
  const take = async (via: Via, event: { eventId: string; origin?: AskedRoom | undefined; roomId: string; userId: string; username: string; text: string; tmid: string | undefined; memoryThread?: string; askedId: string; askMessage?: RcMessage | undefined; listed?: string[] | undefined; chosen?: (() => void) | undefined; retry: boolean; roomType?: string | undefined; resume?: Resume | undefined }): Promise<Outcome> => {
    const gone = life.epoch();
    const unavailable = (): Outcome => ({ outcome: "unavailable", reason: agentRefusal(agent) ?? "not-listening" });
    if (!listening) return unavailable();
    const refused = (reason: Reason): Outcome => {
      log({ event: reason === "duplicate" ? "token-agent-duplicate" : "token-agent-refused", ...ids, via, reason, roomId: event.roomId });
      noteRefusal(reason);
      return { outcome: "refused", reason };
    };
    const checked = (await authority.check(event.roomId, event.userId))
      ?? (roomMembership.get(event.roomId)?.left === true ? "room-not-joined" : undefined);
    if (gone()) return unavailable();
    if (checked === "asker-roles-unavailable") {
      // Who is asking cannot be checked now: the agent is unavailable to them, never refused, and nothing is sent.
      log({ event: "token-agent-refused", ...ids, via, reason: checked, roomId: event.roomId });
      noteRefusal(checked);
      return { outcome: "unavailable", reason: checked };
    }
    if (checked !== undefined) {
      const reason: Reason = checked === "room-not-joined" && event.roomType === "d" ? "dm-not-joined" : checked;
      const outcome = refused(reason);
      if ((!hintedRefusals.has(reason) && reason !== "asker-no-allowed-room") || (via !== "live" && via !== "slash")) return outcome;
      // Livechat is never hinted; a type that cannot be read now is no hint either.
      const roomType = event.roomType ?? await authority.roomTypes().then((types) => types.get(event.roomId) ?? "unknown", () => "l");
      if (!hintsRoom(reason, roomType) || gone()) return outcome;
      if (via === "live") { notify(event.roomId, event.userId, undefined, undefined, undefined, reason); return outcome; }
      // A hint that cannot be read leaves the plain refusal: the relay then sends its generic room notice.
      const hint = await hintFor(event.roomId, event.userId, reason).catch(() => undefined);
      return hint === undefined || gone() ? outcome : { outcome: "refused", reason, hint };
    }
    // Drop an already-claimed or concurrently-entering event as duplicate before taking a busy slot or quota. This
    // covers redelivered live and catch-up messages (keyed by Rocket.Chat message id) and duplicate in-flight retry
    // clicks (keyed by reply id); slash commands and approval clicks each carry a fresh nonce, so distinct concurrent
    // calls still hit user_busy. Authority stays first above so unauthorized callers never query the claim store.
    if (taking.has(event.eventId)) return refused("duplicate");
    const notifyMention = (reason: LiveNoticeReason, signal?: AbortSignal): void => {
      const ask = event.askMessage;
      if (via === "live" && ask !== undefined && mentions(ask)) notify(event.roomId, event.userId, reason, ask.tmid, signal);
    };
    taking.add(event.eventId);
    let ticket: ReturnType<typeof deps.admission.enter> | undefined;
    let hold: Hold | "spend-unavailable" | undefined;
    try {
      if (await store.claimed(agent.agentId, event.eventId)) return refused("duplicate");
      if (gone()) return unavailable();
      if (agent.status === "refused") return await offAnswer(via, event);
      // A busy refusal takes no place and posts nothing. Only the relay may tell the asker privately.
      ticket = deps.admission.enter(event.userId);
      if (typeof ticket === "string") { notifyMention(ticket); return refused(ticket); }
      // A clicked card continues a question that was already counted. It still takes the busy slot above, respects
      // the zero-limit off switch, and takes the spend hold below, without charging another hour or day.
      if (via === "approval") {
        const disabled = deps.admission.disabled(event.userId);
        if (disabled !== undefined) { ticket.leave(); return refused(disabled); }
      } else {
        const limited = await deps.admission.record(event.userId, event.eventId);
        if (limited !== undefined) {
          ticket.leave();
          if (limited === "seen") return refused("duplicate");
          if (!gone()) notifyMention(limited);
          return refused(limited);
        }
      }
      if (gone()) { ticket.leave(); return unavailable(); }
      if (!await store.claim(agent.agentId, event.eventId)) { ticket.leave(); return refused("duplicate"); }
      if (gone()) { ticket.leave(); return unavailable(); }
      const settingsStop = deps.settingsHeld;
      if (settingsStop?.held() === true) {
        // A settings document it runs on is stopped: the claimed message gets its one notice, a slash or Retry asker is
        // told privately by the relay, and no model is called. Answers already running finish.
        ticket.leave();
        if (via === "live" || via === "catch-up") await guard(() => transport.send({ rid: event.roomId, tmid: event.tmid, msg: settingsStop.line })).catch(() => undefined);
        log({ event: "token-agent-refused", ...ids, via, reason: "settings-held", roomId: event.roomId });
        noteRefusal("settings-held");
        return { outcome: "unavailable", reason: "settings-held" };
      }
      // A typed account command is claimed once like a question. It cannot run from Retry, a resumed answer
      // or a channel redirected to a DM, and needs neither a model nor a spend reservation.
      const connections = deps.connections;
      const command = connections && agent.roomScope.mode !== "channels_only" && via !== "retry" && via !== "approval"
        ? connections.command(event.text, agent.username) : undefined;
      if (connections && command) {
        event.chosen?.();
        const access = await accountAccess(event).catch(() => undefined);
        if (access === "room") {
          if (via === "live" || via === "slash") notify(event.roomId, event.userId, "ask-in-dm", event.tmid);
        } else if (access) {
          await guard(() => connections.answer(event, command, transport, access)).catch(async () => {
            log({ event: "personal-connections-failed", ...ids, kind: command.kind });
            if (access()) await guard(() => transport.send({ rid: event.roomId, msg: 'I could not confirm your connections. Send "my connections" to check.' })).catch(() => undefined);
          });
        } else log({ event: "personal-connections-failed", ...ids, kind: command.kind });
        ticket.leave();
        return { outcome: "accepted" };
      }
      hold = await deps.admission.reserve();
    } catch (error) {
      if (ticket !== undefined && typeof ticket !== "string") ticket.leave();
      throw error;
    } finally {
      taking.delete(event.eventId);
    }
    if (gone()) { ticket.leave(); if (hold !== undefined && hold !== "spend-unavailable") void hold.release().catch(() => undefined); return unavailable(); }
    if (hold === undefined || hold === "spend-unavailable") {
      ticket.leave();
      const unchecked = hold === "spend-unavailable";
      // The claimed message gets its one notice; the relay tells a slash or Retry asker privately. No model is called.
      if (via === "live" || via === "catch-up") await guard(() => transport.send({ rid: event.roomId, tmid: event.tmid, msg: unchecked ? deps.spendUnavailableLine : deps.spendLimitLine })).catch(() => undefined);
      if (!unchecked) return refused("spend-limit");
      log({ event: "token-agent-refused", ...ids, via, reason: "spend-unavailable", roomId: event.roomId });
      noteRefusal("spend-unavailable");
      return { outcome: "unavailable", reason: "spend-unavailable" };
    }
    let spent: Hold = hold;
    const membership = roomMembership.get(event.roomId);
    if (membership?.left === true) {
      ticket.leave();
      void spent.release().catch(() => undefined);
      return refused(event.roomType === "d" ? "dm-not-joined" : "room-not-joined");
    }
    const acceptedAt = Date.now();
    const controller = new AbortController();
    const { signal } = controller;
    running.add(controller);
    const runEntry: ActiveRun = { controller, generation: membership?.generation ?? 0 };
    const inRoom = roomRuns.get(event.roomId) ?? new Set<ActiveRun>();
    inRoom.add(runEntry);
    roomRuns.set(event.roomId, inRoom);
    const own = transport.withSignal(signal);
    const thread = tokenMemoryThread(agent.agentId, event.memoryThread ?? event.tmid ?? event.roomId);
    // Report only a real wait, once even if the same turn waits for a thread and both sets of slots.
    const before = turns.get(thread);
    let waiting = false;
    const onWait = (): void => {
      if (!waiting) notifyMention("queued", signal);
      waiting = true;
    };
    if (before !== undefined) onWait();
    const after: (() => void)[] = [];
    const answerTurn = () => turnScope.run({ userId: event.userId, roomId: event.roomId, signal, askedId: event.askedId }, async () => {
      // The slot came after a wait: the agent may have stopped, or the room or the person changed, since the event was checked.
      const aborted = (): boolean => signal.aborted;
      if (aborted()) return;
      const again = (await authority.check(event.roomId, event.userId))
        ?? (roomMembership.get(event.roomId)?.left === true ? "room-not-joined" : undefined);
      if (aborted()) return;
      if (again !== undefined) { refused(again === "room-not-joined" && event.roomType === "d" ? "dm-not-joined" : again); return; }
      // Refused while it waited: it runs no model now.
      if (agent.status === "refused") return;
      // The hold must cover what the answer runs on now: a reload while it waited may have changed the agent's model.
      if (spent.renew !== undefined) {
        const renewed = await spent.renew();
        spent = typeof renewed === "object" ? renewed : givenBack;
        if (renewed === undefined || renewed === "spend-unavailable") {
          // Accepted already, so the one notice goes where the answer would have; no model is called.
          await guard(() => own.send({ rid: event.roomId, tmid: event.tmid, msg: renewed === undefined ? deps.spendLimitLine : deps.spendUnavailableLine })).catch(() => undefined);
          if (renewed === undefined) refused("spend-limit");
          else { log({ event: "token-agent-refused", ...ids, via, reason: "spend-unavailable", roomId: event.roomId }); noteRefusal("spend-unavailable"); }
          return;
        }
        if (aborted()) return;
      }
      // An approval always continues in place. An already redirected Retry always stays private.
      let { roomId, tmid, memoryThread, origin } = event;
      if (!origin && via !== "approval" && deps.connected && agent.roomScope.mode === "channels_and_dm") {
        // If routing information is unavailable, the normal room turn still fences out personal tools.
        const skip = (reason: "room-type" | "connected") => {
          log({ event: "personal-redirect-skipped", ...ids, reason });
          return false;
        };
        const type = await authority.roomTypes().then(types => types.get(roomId), () => skip("room-type"));
        if ((type === "c" || type === "p") && await deps.connected(event.userId).catch(() => skip("connected"))) {
          origin = { roomId, threadId: event.askMessage?.tmid ?? (via === "slash" ? tmid : undefined) };
          const direct = await guard(() => own.openDirect(event.username)).catch(() => undefined);
          if (!direct || !await ownDirect(own, agent.userId, event.userId, direct) ||
            await authority.check(direct, event.userId).catch(() => "unavailable") !== undefined) {
            notify(roomId, event.userId, "ask-in-dm", origin.threadId, signal);
            return;
          }
          roomId = direct;
          memoryThread = direct;
          tmid = undefined;
        }
      }
      if (aborted()) return;
      // A resumed answer goes on in the message its card is on; every other answer posts its placeholder first.
      const placeholder = event.resume === undefined ? await guard(() => own.send({ rid: roomId, tmid, ...deps.placeholder({ via, username: event.username, text: event.text }) })) : { id: event.resume.replyId };
      runEntry.replyId = placeholder.id;
      runEntry.replyRoomId = roomId;
      runEntry.replyThreadId = tmid;
      const threadId = memoryThread ?? tmid ?? placeholder.id;
      const asked = origin || event.askMessage === undefined ? undefined : await questionFiles(via, event.askMessage, signal, event.listed);
      const answerThread = tokenMemoryThread(agent.agentId, threadId);
      let releaseAnswer = (): void => undefined;
      let answerWork: Promise<void> | undefined;
      if (answerThread !== thread) {
        const priorAnswer = turns.get(answerThread) ?? Promise.resolve();
        const nextAnswer = new Promise<void>((resolve) => { releaseAnswer = resolve; });
        answerWork = priorAnswer.catch(() => undefined).then(() => nextAnswer);
        turns.set(answerThread, answerWork);
        await priorAnswer.catch(() => undefined);
      }
      try {
        if (aborted()) return;
        // The one list of follow-ons: stored for Retry and for a file-only DM message's check, and the only ones a read takes.
        const askedMessages = [...new Set(asked?.files.map((file) => file.messageId))].filter((id) => id !== event.askedId);
        if (event.resume === undefined) await store.noteReply(agent.agentId, event.eventId, placeholder.id, { askedId: event.askedId, origin, roomId, threadId, askerId: event.userId, askedMessages });
        event.chosen?.();
        if (aborted()) return;
        log({ event: "token-agent-heard", ...ids, via, roomId, replyId: placeholder.id });
        const resolvedRoomType = event.roomType ?? await authority.roomTypes().then((types) => types.get(roomId), () => undefined);
        // Personal tools require a confirmed DM (false when unknown); lessons fail closed to DM when unknown (ADR 0084).
        const dm = !!origin || resolvedRoomType === "d";
        const lessonDm = !!origin || isDmRoomType(resolvedRoomType);
        await turnScope.run({ userId: event.userId, roomId, signal, ...(!origin && { askedId: event.askedId }), askedMessages }, () => deps.answer({
          via, signal, retry: event.retry, tmid, acceptedAt, hold: spent, after: (fn) => { after.push(fn); }, resume: event.resume, lessonDm,
          ...(origin && { origin, answeredInDm: () => { notify(origin.roomId, event.userId, "answered-in-dm", origin.threadId); } }),
          question: { replyId: placeholder.id, roomId, threadId, question: event.text, user: { id: event.userId, username: event.username }, ...(asked === undefined ? {} : { asked }), dm },
        }));
      } finally {
        releaseAnswer();
        if (answerWork !== undefined && turns.get(answerThread) === answerWork) turns.delete(answerThread);
      }
    });
    // One answer at a time in each memory thread, and only within the agent's and host's slots.
    const work = (before ?? Promise.resolve()).catch(() => undefined).then(() => ticket.run(signal, answerTurn, onWait)).catch((error: unknown) => {
      if (!(error instanceof TokenRefused) && !signal.aborted) log({ event: "token-agent-turn-failed", ...ids, via, roomId: event.roomId, error: error instanceof Error ? error.name : "unknown" });
    }).finally(() => {
      event.chosen?.();
      running.delete(controller);
      inRoom.delete(runEntry);
      if (inRoom.size === 0 && roomRuns.get(event.roomId) === inRoom) roomRuns.delete(event.roomId);
      ticket.leave();
      void spent.release().catch(() => undefined);
      if (runEntry.leftAt !== undefined && !isStopped()) {
        if (deps.onRoomLeft !== undefined) life.persist(deps.onRoomLeft(event.roomId, runEntry.leftAt).catch(() => undefined));
        const agentName = deps.displayName?.() ?? agent.username;
        const text = roomRemovedLine(agentName);
        if (runEntry.replyId !== undefined && deps.closeReply !== undefined) {
          life.persist(deps.closeReply({ replyId: runEntry.replyId, roomId: runEntry.replyRoomId ?? event.roomId, threadId: runEntry.replyThreadId, text }).catch(() => undefined));
        } else if (deps.notify !== undefined) {
          life.persist(deps.notify({ roomId: event.roomId, userId: event.userId, reason: "room-removed", agentName, ...(event.tmid === undefined ? {} : { threadId: event.tmid }) }, connecting.signal).catch(() => undefined));
        }
      }
      for (const fn of after) {
        try { fn(); } catch { /* post-release callbacks never fail a completed turn */ }
      }
    });
    turns.set(thread, work);
    void track(work);
    void work.catch(() => undefined).finally(() => { if (turns.get(thread) === work) turns.delete(thread); });
    return { outcome: "accepted" };
  };
  const tracked = (...args: Parameters<typeof take>): Promise<Outcome> => track(take(...args));

  // Never its own message, an edit (anyone with edit-message could put a question in another person's message),
  // or a post an integration made as some user.
  const unanswerable = (message: RcMessage): boolean => message.u._id === agent.userId || message.editedAt !== undefined || message.integration === true;
  const mentions = (message: RcMessage): boolean => message.mentions.some((mention) => mention._id === agent.userId || mention.username === agent.username);
  const hear = async (via: "live" | "catch-up", message: RcMessage, roomType: string | undefined): Promise<void> => {
    if (message.t !== undefined) { authority.invalidate(); return; }
    if (unanswerable(message)) return;
    const { rid, ts } = message;
    const upload = message.files.length > 0 && (roomType === "d" || roomType === undefined);
    const fileOnly = upload && message.msg.trim() === "";
    const earlier = fileOnly ? [...choosing.get(rid)?.marks.keys() ?? []] : [];
    let chosen = (): void => undefined;
    // Register before the first await, in arrival order.
    if (upload) {
      const room = choosing.get(rid) ?? { marks: new Map<Promise<void>, number>(), latest: 0 };
      choosing.set(rid, room);
      let settle = (): void => undefined;
      const mark = new Promise<void>((resolve) => { settle = resolve; });
      room.marks.set(mark, ts);
      chosen = () => {
        if (!room.marks.delete(mark)) return;
        settle();
        if (room.marks.size !== 0) return;
        choosing.delete(rid);
        if (listening && room.latest > 0) void track(advance(rid, room.latest));
      };
    }
    const decide = async (): Promise<void> => {
      const type = roomType ?? (await authority.roomTypes()).get(rid);
      const dm = type === "d";
      if (!dm && !mentions(message)) { chosen(); return; }
      // Only a saved list makes a file-only DM part of an earlier question. A late upload gets its own answer.
      if (dm && fileOnly) {
        await Promise.all(earlier);
        if (await store.selected(agent.agentId, rid, message._id).catch(() => false)) { chosen(); return advance(rid, ts); }
      }
      const tmid = dm ? message.tmid : message.tmid ?? message._id;
      const taken = await tracked(via, { eventId: message._id, roomId: message.rid, userId: message.u._id, username: message.u.username, text: message.msg, tmid, ...(dm && tmid === undefined ? { memoryThread: message.rid } : {}), askedId: message._id, askMessage: message, chosen, retry: true, roomType: type });
      if (taken.outcome !== "accepted") chosen();
      // Leave disconnected messages for catch-up. Spend and role outages already gave a final decision.
      if (taken.outcome !== "unavailable" || taken.reason === "spend-unavailable" || taken.reason === "asker-roles-unavailable") await advance(rid, ts);
    };
    if (earlier.length > 0) void track(decide().catch(chosen));
    else await decide().catch((error: unknown) => { chosen(); throw error; });
  };

  /** Each room's cursor, read before the agent listens, so a live event cannot move it past what the catch-up must read; rooms outside where it works are never read. */
  const cursors = async (): Promise<[string, string, number][]> => {
    const rooms = [...await authority.roomTypes(true)].filter(([roomId, type]) => roomRefusal(agent, { id: roomId, type, joined: true }, deps.roomCeiling?.()) === undefined);
    const first = Date.now() - (deps.firstCatchUpMs ?? 10 * 60_000);
    return Promise.all(rooms.map(async ([roomId, type]) => [roomId, type, Math.max((await store.lastSeen(agent.agentId, roomId)) || first, catchUpFloor)] as [string, string, number]));
  };
  const catchUp = async (rooms: [string, string, number][]): Promise<void> => {
    let found = 0;
    for (const [roomId, type, since] of rooms) {
      if (isStopped()) return;
      if (roomRefusal(agent, { id: roomId, type, joined: true }, deps.roomCeiling?.())) continue;
      const messages = (await guard(() => transport.syncMessages(roomId, new Date(Math.max(0, since - 1))))).filter((message) => message.ts >= since).sort((a, b) => a.ts - b.ts);
      found += messages.length;
      for (const message of messages) await hear("catch-up", message, type);
      const newest = messages.at(-1);
      if (newest !== undefined && listening) await advance(roomId, newest.ts);
    }
    log({ event: "token-agent-caught-up", ...ids, rooms: rooms.length, messages: found });
  };

  /**
   * The stream delivers from its subscription on, before an attempt has read its cursors and listens. What it delivers
   * meanwhile is kept here and heard live, one at a time, once it listens: turned away, a question stamped before its
   * room's cursor or the catch-up floor (a server clock behind the engine's) would never be read again. Only what hear()
   * could answer is kept, at most maxEarlyMessages and maxEarlyBytes: past either, the rest of this attempt's early
   * messages are dropped and logged once with the count kept. A system message only sets a flag, as hear() would only
   * read room facts again.
   */
  const keep = (held: NonNullable<typeof early>, message: RcMessage, roomType: string | undefined): void => {
    if (message.t !== undefined) { held.invalidated = true; return; }
    if (held.full || unanswerable(message) || (roomType !== undefined && roomType !== "d" && !mentions(message))) return;
    const bytes = Buffer.byteLength(JSON.stringify(message));
    const over = held.messages.length >= maxEarlyMessages ? "count" : held.bytes + bytes > maxEarlyBytes ? "bytes" : undefined;
    if (over !== undefined) { held.full = true; log({ event: "token-agent-early-overflow", ...ids, reason: over, kept: held.messages.length }); return; }
    held.messages.push([message, roomType]);
    held.bytes += bytes;
  };

  const connect = async (attempt: number): Promise<void> => {
    if (isStopped()) return;
    const self = {};
    // A close or a newer attempt makes this one stale: it never listens, logs or keeps a socket after that.
    const stale = (): boolean => isStopped() || owner !== self;
    // This attempt's early list, read through a function: a close or a stop can drop it during any await.
    const mine = (): typeof early => early?.owner === self ? early : undefined;
    let listened = false;
    try {
      forget();
      owner = self;
      early = { owner: self, buffering: true, messages: [], bytes: 0, invalidated: false, joinedRooms: new Set<string>(), leftRooms: new Set<string>(), full: false };
      const opened = await deps.live({
        message: (message, roomType) => {
          const held = mine();
          if (held?.buffering === true) { keep(held, message, roomType); return; }
          if (listened) void hear("live", message, roomType).catch(() => undefined);
        },
        roomJoined: (roomId) => {
          const held = mine();
          if (held?.buffering === true) { held.invalidated = true; held.leftRooms.delete(roomId); held.joinedRooms.add(roomId); return; }
          if (listened && !stale()) joinRoom(roomId);
        },
        roomLeft: (roomId) => {
          const held = mine();
          if (held?.buffering === true) { held.invalidated = true; held.joinedRooms.delete(roomId); held.leftRooms.add(roomId); return; }
          if (listened && !stale()) leaveRoom(roomId);
        },
        closed: (reason) => {
          if (owner !== self) return;
          owner = undefined; listening = false; live = undefined; forget();
          if (isStopped()) return;
          log({ event: "token-agent-live-closed", ...ids, reason });
          // A deactivated user's connection closes at once; the REST check in connect() then finds the 401.
          later(0);
        },
      });
      // A stop while the connection was opening: it is closed here, since stop() could not reach it.
      if (stale()) { opened.close(); return; }
      live = opened;
      await guard(() => transport.me());
      if (stale()) return;
      authority.invalidate();
      // subscriptions-changed does not replay joins made while disconnected: clear left marks so fresh REST membership decides again.
      for (const state of roomMembership.values()) {
        if (!state.left) continue;
        state.left = false;
        state.generation += 1;
      }
      const rooms = await cursors();
      if (stale()) return;
      // From here what arrives is heard live; the list stays this attempt's, so a close, a stop or a newer attempt
      // during the replay below empties what is left of it at once.
      const held = mine();
      if (held !== undefined) held.buffering = false;
      listened = true;
      listening = true;
      if (held?.invalidated === true) authority.invalidate();
      if (held !== undefined) {
        for (const rid of held.joinedRooms) joinRoom(rid);
        for (const rid of held.leftRooms) leaveRoom(rid);
      }
      // One at a time, each through every check and the admission limits before the next starts: a full list is no burst.
      for (let next = mine()?.messages.shift(); next !== undefined && !stale(); next = mine()?.messages.shift()) await hear("live", ...next).catch(() => undefined);
      if (mine() !== undefined) forget();
      // Closed or superseded while it replayed: the next attempt catches up from its own cursors.
      if (stale()) return;
      await catchUp(rooms);
      if (!stale()) log({ event: "token-agent-listening", ...ids });
    } catch (error) {
      if (owner !== self) return;
      // This attempt's connection goes with it, so a failed catch-up never leaves a second one open.
      owner = undefined; listening = false; forget();
      live?.close(); live = undefined;
      if (error instanceof TokenRefused) { tokenRefused(); return; }
      if (isStopped()) return;
      log({ event: "token-agent-reconnecting", ...ids, attempt: attempt + 1, error: error instanceof Error ? error.name : "unknown" });
      later(attempt + 1);
    } finally {
      if (mine() !== undefined) forget();
    }
  };
  /** The next connection attempt, after a back-off that grows with each failure in a row; it replaces any pending one. */
  const later = (attempt: number): void => { clearTimeout(retrying); (retrying = setTimeout(() => { retrying = undefined; void connect(attempt); }, backoff(attempt))).unref(); };

  return {
    /** Takes the lock and listens; resolves once listening, or at once for an agent that may not run. */
    async start(): Promise<void> {
      const stored = await store.tokenState(agent.agentId);
      if (stored === "needs-token") agent = { ...agent, tokenState: "needs-token" };
      const refusal = agentRefusal(agent);
      if (refusal !== undefined) {
        await deactivate();
        log({ event: "token-agent-not-started", ...ids, reason: refusal });
        life.never();
        return;
      }
      const lock = await deps.lock.acquire();
      life.hold(lock);
      void lock.lost.then(() => { stop("ownership-lost"); });
      if (isStopped()) return;
      const me = await guard(() => transport.me()).catch((error: unknown) => { if (!(error instanceof TokenRefused) && !isStopped()) throw error; });
      if (me === undefined || isStopped()) return;
      if (me.userId !== agent.userId) { stop("identity-mismatch"); return; }
      // Only an account with the bot role answers, type "user" (a token-bound bot) or "bot": never a person's own account.
      const self = await guard(() => transport.userInfo(agent.userId)).catch((error: unknown) => { if (!(error instanceof TokenRefused) && !isStopped()) throw error; return undefined; });
      if (isStopped()) return;
      // A read of its own account carries its roles; none at all is no bot either.
      if (botAccountRefusal(self, deps.allowedBotRoles ?? ["bot"]) !== undefined) { log({ event: "token-agent-not-started", ...ids, reason: "agent-not-bot" }); stop("agent-not-bot"); return; }
      // The host's role source learns of the agent: the relay's start probe, or one read of its owner (relay-roles.ts).
      await deps.roles.started({ botUserId: agent.userId, ownerUserId: agent.ownerUserId, read: (userId) => transport.userInfo(userId) });
      if (isStopped()) return;
      catchUpFloor = await store.activate(agent.agentId, Date.now());
      if (isStopped()) return;
      await admitted.hydrate();
      if (isStopped()) return;
      log({ event: "token-agent-started", ...ids });
      await connect(0);
    },
    /** A new registry record: its scope applies from the next check on; disabling, or moving back to draft, stops at once. */
    update(next: TokenAgent): void {
      const was = agent.status;
      agent = { ...next, tokenState: agent.tokenState === "needs-token" ? "needs-token" : next.tokenState };
      authority.invalidate();
      // Refused while answering: every running answer stops at once, as a disable would, and the agent keeps listening.
      if (agent.status === "refused" && was !== "refused") for (const controller of running) controller.abort();
      // Running again: the next time it is refused, each person is told once more.
      if (agent.status !== "refused") offTold.clear();
      const refusal = agentRefusal(agent);
      if (refusal !== undefined) stop(refusal);
    },
    slash(event: { nonce: string; roomId: string; roomType?: string | undefined; threadId?: string | undefined; userId: string; username: string; text: string }): Promise<Outcome> {
      return tracked("slash", { eventId: `slash-${event.nonce}`, roomId: event.roomId, userId: event.userId, username: event.username, text: event.text, tmid: event.threadId, ...(event.roomType === undefined ? {} : { roomType: event.roomType }), askedId: `slash-${event.nonce}`, retry: false });
    },
    async disconnect(event: DisconnectClick): Promise<boolean> {
      const connections = deps.connections;
      if (!listening || !connections) return false;
      return track(accountAccess(event).then(access => typeof access === "function" ? connections.disconnect(event, access) : false));
    },
    async share(event: ShareClick): Promise<boolean> {
      if (!listening || !deps.claimShare || deps.agentUsers?.().has(event.userId)) return false;
      return track(deps.claimShare(event, connecting.signal).then(finish => {
        if (!finish) return false;
        // Acknowledge the claim without waiting for Rocket.Chat. Drain the post and card update on stop.
        void track(finish());
        return true;
      }));
    },
    async retry(event: { replyId: string; roomId: string; userId: string; username: string }): Promise<Outcome> {
      const saved = await savedQuestion(event.replyId, event.roomId, event.userId);
      if (typeof saved === "string") return { outcome: "refused", reason: saved };
      const asked = saved.askMessage;
      if (!asked) return { outcome: "refused", reason: "unknown-answer" };
      if (saved.origin) return tracked("retry", { eventId: `retry-${event.replyId}`, roomId: event.roomId, userId: event.userId,
        username: event.username, text: asked.msg, tmid: undefined, memoryThread: event.roomId, ...saved, retry: true });
      const dm = (await authority.roomTypes()).get(event.roomId) === "d";
      return tracked("retry", { eventId: `retry-${event.replyId}`, roomId: event.roomId, userId: event.userId, username: event.username, text: asked.msg, tmid: dm ? asked.tmid : asked.tmid ?? asked._id, ...(dm && asked.tmid === undefined ? { memoryThread: event.roomId } : {}), ...saved, retry: true });
    },
    /** Resume the asker's turn in the same message. The card decision is claimed once at turn start (approval.ts). */
    async resume(event: { nonce: string; resume: Resume; roomId: string; threadId: string; tmid: string | undefined; userId: string; username: string }): Promise<Outcome> {
      // A missing question (including slash commands) grants no extra file access but does not invalidate the card.
      const saved = await savedQuestion(event.resume.replyId, event.roomId, event.userId, event.threadId);
      const question = typeof saved === "string" ? { askedId: event.resume.replyId } : saved;
      return tracked("approval", { eventId: `approval-${event.nonce}`, roomId: event.roomId, userId: event.userId, username: event.username, text: "", tmid: event.tmid, memoryThread: event.threadId, ...question, retry: false, resume: event.resume });
    },
    /** The check a thread or file read runs (scoped-read.ts): the answer's own asker and room, read fresh. */
    readAllowed: authority.readAllowed,
    /** Every check for one person in one room now (authority.ts), as a thumbs vote runs it (feedback.ts). */
    check: authority.check,
    /** A person's roles now (authority.ts), for a connector card's role approvers (connector-gate.ts). */
    rolesOf: authority.rolesOf,
    /** A person's live account facts through users.info and the role ladder (authority.ts), for status checks (ADR 0076). */
    askerFacts: authority.askerFacts,
    /** Where a person refused for the room may ask instead (authority.ts), for slash and status refusals. */
    hintFor,
    /** The record the agent runs with now, which the answer's pacing and the host's bindings read. */
    current: (): TokenAgent => agent,
    tokenRefused, noteAdmittedQuestion, stop, finished: life.finished,
    /** `off` while it is refused (model.ts): it may listen, but only to say it is off. */
    get state() { return { listening, ...(agent.status === "refused" ? { off: true as const } : {}), stopped: life.stopped, tokenState: agent.tokenState, running: running.size, working: life.working, admittedQuestionSeen: admitted.seen }; },
  };
}

export type Presence = ReturnType<typeof createPresence>;
