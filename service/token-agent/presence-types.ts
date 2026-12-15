import type { LimitReason } from "../limits.ts";
import type { Turns } from "../memory.ts";
import type { Question } from "../run.ts";
import type { Admission, Hold } from "./admission.ts";
import type { Live, LiveHandlers } from "./ddp.ts";
import type { TokenAgent } from "./model.ts";
import type { Refusal } from "./policy.ts";
import type { RelayNotify } from "./relay-notify.ts";
import type { RoomHint } from "./wire.ts";
import type { AskerRoles } from "./relay-roles.ts";
import type { ShareClick } from "./personal-share.ts";
import type { PersonalConnections } from "./personal-connections.ts";
import type { AskedRoom, PresenceStore } from "./state.ts";
import type { Block, RocketChatTransport } from "./transport.ts";

// What one token agent's presence (presence.ts) is built from, and what it answers: the parts the host gives it, the
// turn it hands the engine, and the fixed outcome the relay turns into a private notice. presence.ts re-exports them.

/** The engine's single-owner lock (service/ownership.ts, ADR 0050), or a stand-in in tests. */
export interface OwnerLock { acquire(): Promise<{ lost: Promise<unknown>; release(): Promise<void> }> }

/** An event the engine may answer: a message heard live or in catch-up, a slash command, or a Retry click. */
export type Via = "live" | "catch-up" | "slash" | "retry" | "approval";

/** A decided approval card: the paused answer goes on in its own message, `replyId`, with the decision (approval.ts). */
export interface Resume { actionId: string; replyId: string; approverUserId: string; approved: boolean; standing?: "thread" | "room" | undefined }

export interface Turn {
  /** Only for a question moved to the asker's DM. The original thread is never the DM's thread. */
  origin?: AskedRoom | undefined;
  answeredInDm?: () => void;
  question: Question; via: Via; signal: AbortSignal; /** The answer offers Retry: the question is a message. */ retry: boolean;
  /** The placeholder's thread, where any fallback answer goes too. */ tmid: string | undefined;
  /** When the event passed every check: the run's deadline counts from here, so time waiting in the queue is part of it. */
  acceptedAt: number;
  /** The day's spend the answer runs under, renewed when its slot came: the answer runs on what it covers (host.ts). */
  hold?: Hold | undefined;
  /** Registers synchronous post-release work to run once this turn's slots and running limits are free (presence.ts). */
  after?: ((fn: () => void) => void) | undefined;
  /** Set when the turn continues a run paused on an approval card instead of asking anew. */
  resume?: Resume | undefined;
  /** Shared room-type DM decision for lessons (fails closed to true when unknown, ADR 0084). */
  lessonDm?: boolean | undefined;
}

export interface PresenceDeps {
  agent: TokenAgent;
  transport: RocketChatTransport;
  live(handlers: LiveHandlers): Promise<Live>;
  store: PresenceStore;
  lock: OwnerLock;
  /** The agent's slots, each person's limits and the day's spend, taken before the event is claimed (admission.ts). */
  admission: Admission;
  /** The one notice a message gets when the day's spend has no room for its answer; no model is called. */ spendLimitLine: string;
  /** The one notice instead when spend cannot be checked now (the key is paused); no model is called. */ spendUnavailableLine: string;
  /**
   * While `held()` is true a settings document this agent runs on is stopped (admin/coordinator.ts): a new question is
   * refused `settings-held` with `line`, its own notice, and answers already running finish. Unset, never.
   */
  settingsHeld?: { held: () => boolean; line: string } | undefined;
  /**
   * The one line a `refused` agent (model.ts) posts where an answer would go, read at each use so the agent's page name
   * shows; unset, it posts nothing. It never names a tool or the admin's advice.
   */
  offLine?: (() => string) | undefined;
  /** Runs the engine on one question and edits the placeholder with the answer (runner.ts). */ answer(turn: Turn): Promise<void>;
  log: (line: Record<string, unknown>) => void;
  /** The first message an answer posts, at once: the text, and the live steps when the relay can update them. */
  placeholder(asked: { via: Via; username: string; text: string }): { msg: string; blocks?: Block[] | undefined };
  reconnectMs?: readonly number[];
  /** How long a live question that carries files waits for the asker's file-only follow-ons before it lists them; default 2 s. */
  followOnSettleMs?: number | undefined;
  /** How far back a room's first catch-up reads, with no cursor yet. */ firstCatchUpMs?: number;
  /** How long room and asker facts are trusted (authority.ts). */
  roomTtlMs?: number | undefined;
  userTtlMs?: number | undefined;
  /** How long a stop waits for running answers and their writes before it releases the lock; default 15 s. */ drainMs?: number | undefined;
  /** Each memory thread's turns by Mastra thread id, shared with the memory sweep (service/memory.ts). */ turns?: Turns | undefined;
  roomCeiling?: (() => readonly string[] | undefined) | undefined;
  /** The user ids of every agent the host runs now: none of them is a person who may ask (authority.ts). */ agentUsers?: (() => ReadonlySet<string>) | undefined;
  /** The host's role ladder (relay-roles.ts): an asker's roles when users.info leaves them out, and the start probe. */ roles: AskerRoles;
  /** Roles this bot account may hold. Absent, only `bot`, and `admin` is never allowed. */
  allowedBotRoles?: readonly string[] | undefined;
  /** Fires once when this presence first transitions to having completed a real answer. */ onAdmittedQuestion?: (() => void) | undefined;
  /** The agent's name as people see it now (the Agents page's, else its username), already safe for a notice (relay-notify.ts). */
  displayName?: (() => string) | undefined;
  /** Private room hints and live mention notices through the relay (relay-notify.ts). */
  notify?: RelayNotify | undefined;
  /** Called when the bot leaves or is removed from a room: expires pending approval/consent cards created before `leftAt` and closes them in place. */
  onRoomLeft?: ((roomId: string, leftAt: Date) => Promise<void>) | undefined;
  /** Closes an in-flight answer's placeholder message in place (via POST /update, no new room post) with one plain final line. */
  closeReply?: ((reply: { replyId: string; roomId: string; threadId: string | undefined; text: string }) => Promise<void>) | undefined;
  connected?: ((userId: string) => Promise<boolean>) | undefined;
  connections?: PersonalConnections | undefined;
  claimShare?: ((event: ShareClick, signal: AbortSignal) => Promise<(() => Promise<void>) | undefined>) | undefined;
}

/** Where a person refused for the room may ask the agent instead: its name, its rooms the bot is in, and whether a DM would do. */
export type { RoomHint } from "./wire.ts";

/** The room refusals a person who may ask the agent is told about with a hint; never an asker refusal. */
export const hintedRefusals: ReadonlySet<string> = new Set(["room-not-allowed", "room-not-listed", "room-not-joined", "room-type"]);

/**
 * Whether a refusal in a room of this type gets a hint: a room refusal anywhere but livechat, and in a DM a person who
 * may ask but belongs to none of the agent's rooms now (asker-no-allowed-room, which only a two-person DM returns).
 */
export const hintsRoom = (reason: string, roomType: string): boolean => roomType !== "l" && !(roomType === "d" && reason === "room-not-joined") && (hintedRefusals.has(reason) || (reason === "asker-no-allowed-room" && roomType === "d"));

/** Why an event got no answer: a check, a limit, a full queue, the day's spend or its check, or the relay's own words. */
export type Reason = Refusal | LimitReason | "dm-not-joined" | "busy" | "spend-limit" | "spend-unavailable" | "settings-held" | "agent-off" | "duplicate" | "not-requester" | "unknown-answer" | "not-listening" | "unknown-agent" | "ambiguous-agent";
export type Outcome = { outcome: "accepted" } | { outcome: "refused" | "unavailable"; reason: Reason; /** A slash command's room refusal: where to ask instead. */ hint?: RoomHint };
