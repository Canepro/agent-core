import { randomUUID } from "node:crypto";
import type { IHttp, IModify, IRead } from "@rocket.chat/apps-engine/definition/accessors";
import type { IMessage } from "@rocket.chat/apps-engine/definition/messages";
import type { IRoom } from "@rocket.chat/apps-engine/definition/rooms";
import type { IUser } from "@rocket.chat/apps-engine/definition/users";
import { type LiveNoticeReason, relayBodyBytes, type RoomHint as Hint } from "../../../service/token-agent/wire.ts";
import { appVersion, command } from "./command.ts";
import { signedHeaders } from "./signing.ts";

// What the relay forwards: one event to the token agents' engine, signed and
// naming the agent it is for, and a refusal or an unreachable engine as a
// private notice only the person sees. It never posts a message to a room,
// as itself or as anyone else; each token agent answers as its own user, and
// the relay only updates that agent's own answer when the engine asks
// (update.ts), and gives private feedback on live mentions (notify.ts).
// The engine's address and any alias overrides are the
// administrator's settings. A typed name goes to the engine, which resolves it
// against the agents it runs now; nothing a person sends chooses an address.

export const settingIds = { engineUrl: "engine_url", relaySecret: "relay_secret", routes: "routes_json", adminUrl: "admin_url", adminSecret: "admin_secret" } as const;
export const retryActionId = "token-agent-retry";
export const retryBlockId = "token-agent-answer";
export const voteActionId = "token-agent-vote";
export const approvalActionId = "token-agent-approval";
export { lessonUndoActionId, lessonUndoBlockId, personalAllowActionId, personalDisconnectActionId, personalShareActionId, signInLinkActionId } from "../../../service/token-agent/wire.ts";

export type RelayEvent =
  | { kind: "slash"; agentId: string; roomId: string; threadId?: string; userId: string; username: string; text: string }
  | { kind: "status"; agentId: string; roomId: string; roomType: string; userId: string; username: string }
  | { kind: "retry"; agentId: string; roomId: string; replyId: string; userId: string; username: string }
  | { kind: "vote"; agentId: string; roomId: string; replyId: string; vote: "up" | "down"; userId: string; username: string }
  | { kind: "lesson-undo"; agentId: string; lessonId: string; roomId: string; replyId: string; userId: string; username: string }
  | { kind: "approval"; decision: ApprovalDecision; agentId: string; actionId: string; roomId: string; replyId: string; userId: string; username: string }
  | { kind: "personal-share"; agentId: string; shareId: string; roomId: string; replyId: string; userId: string }
  | { kind: "personal-disconnect"; agentId: string; registrationId: string; roomId: string; replyId: string; userId: string }
  | { kind: "personal-allow"; agentId: string; registrationId: string; roomId: string; replyId: string; userId: string }
  | { kind: "signin-link"; agentId: string; registrationId: string; roomId: string; replyId: string; userId: string; username: string }
  | { kind: "oauth-lookup"; state: string }
  | { kind: "oauth-callback"; state: string; decision: "connect" | "cancel"; code?: string; iss?: string; emails: string[] };

/** What the engine answered, as a fixed word: accepted, or why the person gets a notice. */
export type Forwarded = string;
/**
 * The engine's answer; on a taken Retry the user id of the bot that wrote the answer; on a slash command's room refusal,
 * where to ask instead and the bot; on a status check, the engine's status, unchecked (status-view.ts checks it).
 */
export interface ForwardResult { outcome: Forwarded; botUserId?: string; hint?: Hint; status?: unknown; recorded?: Recorded }

/** What an accepted vote did to the person's vote on the answer: their first, a changed one, or the same one again. */
export type Recorded = "new" | "changed" | "same";
const recordedWords: readonly string[] = ["new", "changed", "same"];

const refusalNotices = {
  hourly_limit: "You've asked this agent as many questions as it takes in an hour. Try again later.",
  daily_limit: "You've asked this agent as many questions as it takes in a day. Try again tomorrow.",
  "questions-disabled": "This agent is not taking questions right now.",
  busy: "This agent is busy right now. Try again in a moment.",
  user_busy: "Your earlier question to this agent is still running. Try again once it has answered.",
};
export const liveNotices: Record<LiveNoticeReason, string> = {
  ...refusalNotices,
  "answered-in-dm": "I answered you in a direct message.",
  "ask-in-dm": "Ask me in a direct message to use your own account.",
  queued: "Your question to this agent is queued behind other questions.",
};

const notices: Record<string, string> = {
  unavailable: "This agent is not available right now. Try again in a moment.",
  room: "This agent does not work in this room.",
  asker: "You can't ask this agent.",
  "not-requester": "Only the person who asked can retry this answer.",
  "unknown-answer": "This answer can't be retried.",
  "unknown-agent": `There is no agent by that name here. Type /${command}, the agent's name, then your question.`,
  "ambiguous-agent": "More than one agent matches that name. Ask it by @mention or exact id.",
  duplicate: "This was already received.",
  empty: "Type a question after the agent's name.",
  ...refusalNotices,
  "spend-limit": "This agent has reached its usage limit for today. Please try again tomorrow.",
  vote_limit: "You've rated as many answers as you can in an hour. Try again later.",
  "vote-unknown": "This answer can't be rated.",
  "not-approver": "Only an authorized approver can decide this request.",
  "approval-expired": "This approval request has expired.",
  "approval-decided": "This approval request was already decided.",
  "unknown-approval": "This approval request can no longer be used.",
  "approval-once-only": "This request can only be approved once. Choose Approve or Deny.",
  "status-rate-limit": "You've checked status too many times in a minute. Try again in a moment.",
  "status-unsupported": "Status check requires a newer engine release.",
  "signin-not-yours": "Only the person this card is for can get a new sign-in link.",
  "lesson-not-found": "That lesson was already removed.",
};

/**
 * The private note after an accepted vote (ADR 0043's words), the one place the vote's states are said. The answer is
 * every viewer's message, so the voter's own choice is told to them alone and never drawn on it. An engine from before
 * this note sends no `recorded`; its accepted vote reads as noted.
 */
export function voteNotice(vote: "up" | "down", recorded: Recorded | undefined): string {
  const thumb = vote === "up" ? "👍" : "👎";
  if (recorded === "changed") return `Changed to ${thumb}.`;
  if (recorded === "same") return `You already gave this ${thumb}.`;
  return `Thanks, I've noted your ${thumb}.`;
}

/** The private notice for an outcome, or undefined when the engine took the event. */
export function noticeFor(outcome: Forwarded): string | undefined {
  if (outcome === "accepted") return undefined;
  // Who is asking could not be checked: the engine is unavailable to them, which is not "you can't ask".
  if (outcome === "asker-roles-unavailable") return notices["unavailable"];
  if (outcome.startsWith("room-") || outcome === "dm-not-joined") return notices["room"];
  if (outcome.startsWith("asker-")) return notices["asker"];
  return notices[outcome] ?? notices["unavailable"];
}

export const agentPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const idPattern = /^[A-Za-z0-9_-]{1,64}$/;
/** The most rooms a hint may name. */
export const maxHintRooms = 50;
const maxNameChars = 80;
/** A name typed after the command: an agent id, a username or a page name made into a slug. */
export const aliasPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The routes setting's name overrides: unset, empty or `{}` is none; anything but a valid map is undefined, which refuses every slash command. */
export function parseRoutes(raw: unknown): ReadonlyMap<string, string> | undefined {
  if (raw === undefined || raw === "") return new Map();
  if (typeof raw !== "string") return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const routes = Object.entries(parsed);
  if (routes.some(([alias, agentId]) => !agentPattern.test(alias) || typeof agentId !== "string" || !agentPattern.test(agentId))) return undefined;
  return new Map(routes as [string, string][]);
}

/** A Retry button's `<agentId>:<replyId>` value (service/token-agent/reply-sink.ts), or undefined for any other string. */
export function parseRetryValue(value: unknown): { agentId: string; replyId: string } | undefined {
  if (typeof value !== "string") return undefined;
  const at = value.indexOf(":");
  const agentId = value.slice(0, at), replyId = value.slice(at + 1);
  return at > 0 && agentPattern.test(agentId) && idPattern.test(replyId) ? { agentId, replyId } : undefined;
}

/** An approval button's choice: once, for this conversation, always in this room, or deny. */
export type ApprovalDecision = "approve" | "approve-thread" | "approve-room" | "deny";
const approvalDecisions: readonly string[] = ["approve", "approve-thread", "approve-room", "deny"];
const actionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An approval button's `<decision>:<agentId>:<actionId>` value (service/token-agent/blocks.ts), nothing more, or undefined. */
export function parseApprovalValue(value: unknown): { decision: ApprovalDecision; agentId: string; actionId: string } | undefined {
  if (typeof value !== "string") return undefined;
  const [decision = "", agentId = "", actionId = "", ...rest] = value.split(":");
  return approvalDecisions.includes(decision) && rest.length === 0 && agentPattern.test(agentId) && actionPattern.test(actionId) ? { decision: decision as ApprovalDecision, agentId, actionId } : undefined;
}

/** A sign-in card's "New link" `<agentId>:<registrationId>` value (service/connectors/personal-signin.ts), or undefined. */
export function parseSignInLinkValue(value: unknown): { agentId: string; registrationId: string } | undefined {
  if (typeof value !== "string") return undefined;
  const [agentId = "", registrationId = "", ...rest] = value.split(":");
  return rest.length === 0 && agentPattern.test(agentId) && actionPattern.test(registrationId) ? { agentId, registrationId } : undefined;
}

/** A thumbs button's `<up|down>:<agentId>:<replyId>` value (service/token-agent/blocks.ts), or undefined. */
export function parseVoteValue(value: unknown): { vote: "up" | "down"; agentId: string; replyId: string } | undefined {
  if (typeof value !== "string") return undefined;
  const at = value.indexOf(":");
  const vote = value.slice(0, at), target = parseRetryValue(value.slice(at + 1));
  return (vote === "up" || vote === "down") && target !== undefined ? { vote, ...target } : undefined;
}

/** A channel-lesson Undo button's `<agentId>:<lessonId>` value (service/token-agent/blocks.ts), or undefined. */
export function parseLessonUndoValue(value: unknown): { agentId: string; lessonId: string } | undefined {
  if (typeof value !== "string") return undefined;
  const [agentId = "", lessonId = "", ...rest] = value.split(":");
  return rest.length === 0 && agentPattern.test(agentId) && actionPattern.test(lessonId) ? { agentId, lessonId } : undefined;
}

/** The routes setting's overrides, or "unavailable" when it is not a valid map. */
export async function routes(read: IRead): Promise<ReadonlyMap<string, string> | "unavailable"> {
  return parseRoutes(await read.getEnvironmentReader().getSettings().getValueById(settingIds.routes)) ?? "unavailable";
}

interface EntryCheckEvent { kind: "entry-check"; engineId: string; agentId: string; record: object }

/** Signs the event for its fixed engine path with a fresh nonce. */
export async function sendToEngine(read: IRead, http: IHttp, event: RelayEvent | EntryCheckEvent): Promise<{ statusCode: number; answer: Record<string, unknown> } | undefined> {
  const settings = read.getEnvironmentReader().getSettings();
  const [url, secret] = await Promise.all([settings.getValueById(settingIds.engineUrl), settings.getValueById(settingIds.relaySecret)]) as unknown[];
  if (typeof url !== "string" || !/^https?:\/\//.test(url) || typeof secret !== "string" || secret === "") return undefined;
  const path = event.kind === "entry-check" ? "/v1/entry-check" : "/relay";
  try {
    const nonce = randomUUID();
    // Older engines refuse an unknown field before consuming the nonce or dispatching the event.
    for (const version of path === "/relay" ? [appVersion, undefined] : [undefined]) {
      const body = JSON.stringify({ ...event, nonce, appVersion: version });
      // Omit the version before sending if it would push the event past the engine limit.
      if (version !== undefined && Buffer.byteLength(body, "utf8") > relayBodyBytes) continue;
      const response = await http.post(`${url.replace(/\/$/, "")}${path}`, { headers: signedHeaders(secret, body), content: body, timeout: 10_000 });
      const answer: unknown = typeof response.content === "string" ? JSON.parse(response.content) : {};
      if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return undefined;
      const result = { statusCode: response.statusCode, answer: answer as Record<string, unknown> };
      if (version !== undefined && result.statusCode === 400 && result.answer["error"] === "shape") continue;
      return result;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Sends the event to the engine's /relay, signed; any failure to get an answer is "unavailable". */
export async function forward(read: IRead, http: IHttp, event: RelayEvent): Promise<ForwardResult> {
  const sent = await sendToEngine(read, http, event);
  if (sent === undefined) return { outcome: "unavailable" };
  const { statusCode } = sent;
  const answer = sent.answer as { outcome?: unknown; reason?: unknown; botUserId?: unknown; hint?: unknown; status?: unknown; error?: unknown; recorded?: unknown };
  const bot = typeof answer.botUserId === "string" && idPattern.test(answer.botUserId) ? { botUserId: answer.botUserId } : {};
  if (statusCode === 200 && answer.outcome === "accepted") {
    const recorded = event.kind === "vote" && typeof answer.recorded === "string" && recordedWords.includes(answer.recorded) ? { recorded: answer.recorded as Recorded } : {};
    return { outcome: "accepted", ...bot, ...recorded };
  }
  if (event.kind === "status" && statusCode === 200 && answer.outcome === "status") return { outcome: "status", status: answer.status };
  // statusFor sends only what the engine's status shape takes, so a shape refusal means an engine from before ADR 0076.
  if (event.kind === "status" && statusCode === 400 && answer.error === "shape") return { outcome: "status-unsupported" };
  // A refusal is the engine's own word whatever its status: an unknown or ambiguous name comes back as 400.
  if ((statusCode === 200 || statusCode === 400) && answer.outcome === "refused" && typeof answer.reason === "string") {
    const hint = answer.hint === undefined ? undefined : parseHint(answer.hint);
    return { outcome: answer.reason, ...bot, ...(hint === undefined ? {} : { hint }) };
  }
  return { outcome: "unavailable" };
}

/**
 * A status check (ADR 0076) for the agent named, sent only when it is a shape the engine takes: a person's id and a
 * username of 1 to 120 characters that is not a federated one (it has a colon), else the asker notice; a room id and a
 * channel, group or DM, else the room notice. Nothing is sent for a refusal made here.
 */
export function statusFor(read: IRead, http: IHttp, agentId: string, room: { id: string; type: string }, user: { id: string; username: unknown }): Promise<ForwardResult> {
  const { username } = user;
  if (typeof username !== "string" || username.length === 0 || username.length > 120 || username.includes(":") || !idPattern.test(user.id)) return Promise.resolve({ outcome: "asker" });
  if (!idPattern.test(room.id) || (room.type !== "c" && room.type !== "p" && room.type !== "d")) return Promise.resolve({ outcome: "room" });
  return forward(read, http, { kind: "status", agentId, roomId: room.id, roomType: room.type, userId: user.id, username });
}

/** C0 controls, DEL, C1 controls and the line and paragraph separators. */
const isControl = (char: string): boolean => {
  const code = char.codePointAt(0) ?? 0;
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
};

/** An agent's name a notice may show: 1 to 80 characters, no control characters, brackets, backticks or link markers. */
export function validAgentName(name: unknown): name is string {
  if (typeof name !== "string") return false;
  const chars = Array.from(name);
  if (name.trim() === "" || chars.length > maxNameChars || name.includes("://")) return false;
  return !chars.some((char) => isControl(char) || char === "[" || char === "]" || char === "`");
}

/**
 * An agent's name as a notice shows it (ADR 0037): an inline code span. Rocket.Chat's parser
 * (@rocket.chat/message-parser 0.33.0, grammar.pegjs:900) reads "`" [^`\n]+ "`" as INLINE_CODE and never parses its
 * text again, so no link, mention, emphasis, emoji or KaTeX forms from the name. validAgentName refuses backticks and
 * line breaks, and every caller checks the name with it first. One grammar rule replaces a tokenizer that had to predict
 * every token the parser can start.
 */
export const shownName = (name: string): string => `\`${name}\``;

/** Where a person refused for the room may ask instead, as the engine says it. */
export type { Hint };

/** A hint from the engine, exactly these fields with valid values, or undefined. */
export function parseHint(value: unknown): Hint | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => key !== "agentName" && key !== "roomIds" && key !== "dmAllowed" && key !== "notJoined")) return undefined;
  const { agentName, roomIds, dmAllowed, notJoined } = body;
  if (!validAgentName(agentName) || typeof dmAllowed !== "boolean" || !Array.isArray(roomIds) || roomIds.length > maxHintRooms) return undefined;
  if (notJoined !== undefined && typeof notJoined !== "boolean") return undefined;
  if (roomIds.some((id) => typeof id !== "string" || !idPattern.test(id))) return undefined;
  return { agentName, roomIds: roomIds as string[], dmAllowed, ...(notJoined === true ? { notJoined: true } : {}) };
}

/** A private notice: Rocket.Chat shows it to this one person and stores it nowhere; with a thread, in that thread. */
export async function notify(read: IRead, modify: IModify, user: IUser, room: IRoom, text: string, threadId?: string): Promise<void> {
  const sender = await read.getUserReader().getAppUser();
  if (sender === undefined) return;
  const notice: IMessage = { room, sender, text, parseUrls: false, groupable: false, ...(threadId === undefined ? {} : { threadId }) };
  await modify.getNotifier().notifyUser(user, notice);
}
