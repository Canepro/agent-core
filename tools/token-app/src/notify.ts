import { HttpStatusCode, type ILogger, type IRead } from "@rocket.chat/apps-engine/definition/accessors";
import type { IApiEndpoint } from "@rocket.chat/apps-engine/definition/api";
import type { IRoom } from "@rocket.chat/apps-engine/definition/rooms";
import type { IUser } from "@rocket.chat/apps-engine/definition/users";
import { perQuestionNotice, type RelayNotice } from "../../../service/token-agent/wire.ts";
import { agentPattern, type Hint, idPattern, liveNotices, maxHintRooms, notify, parseHint, shownName, validAgentName } from "./relay.ts";
import { answer, signedEndpoint } from "./signed-endpoint.ts";

// POST /notify: the engine asks the relay to tell one person privately about
// a wait, a refusal under the limits or where to ask instead (service/token-agent/relay-notify.ts).
// The request must carry the relay secret's signature, a fresh
// timestamp and a nonce taken once. The relay checks again that the bot is a
// bot, that the person is an active person (never a bot, guest or anonymous
// user), and that the room is a channel, private group or DM the person is in
// (never livechat). The line is written here from fixed words: the agent's
// name, only the rooms the bot is in now, a private group only when the person
// is in it too, and a DM when the engine says one would do. A hint that would
// show the person nowhere to go (no room they can see, no DM) is not sent at
// all: the route answers no-visible-destination. One person hears from one
// agent at most once a minute per outcome, except for DM routing. The route posts nothing to the room and
// answers with fixed words, never names.

const maxCooldowns = 10_000;
const cooldownMs = 60_000;
/** The most rooms the line shows by name. */
const shownRooms = 5;

/** That bot user with the bot role: `type: "bot"` when the Agents page made it, `"user"` when REST did. Never a person or an app. */
export function isBot(user: unknown, botUserId: string): boolean {
  if (typeof user !== "object" || user === null) return false;
  const { id, type, roles } = user as { id?: unknown; type?: unknown; roles?: unknown };
  return id === botUserId && (type === "bot" || type === "user") && Array.isArray(roles) && roles.includes("bot");
}

/** A reader's answer, or undefined when it is missing or the read fails. */
async function found<T>(read: Promise<T | undefined> | T | undefined): Promise<T | undefined> {
  try { return await read; } catch { return undefined; }
}

/**
 * The one line a person gets when an agent does not answer in a room: the agent's name, then the rooms it does
 * work in (only those the bot is in now, a private group only when the person is in it too, five by name at most)
 * and a DM when one would do; and whether it names anywhere at all. A room that cannot be shown is left out, never guessed.
 */
export async function roomHint(read: IRead, facts: { userId: string; botUserId: string } & Hint): Promise<{ text: string; hasDestination: boolean }> {
  if (facts.notJoined === true) {
    return {
      text: `${shownName(facts.agentName)} isn't in this room yet. Anyone who can add members here can add it, then ask again.`,
      hasDestination: true,
    };
  }
  const users = read.getUserReader();
  const botRooms = new Set(await found(users.getUserRoomIds(facts.botUserId)) ?? []);
  let personRooms: Set<string> | undefined;
  const names: string[] = [];
  for (const id of [...new Set(facts.roomIds)].slice(0, maxHintRooms)) {
    if (!botRooms.has(id)) continue;
    const room = await found(read.getRoomReader().getById(id));
    const name = typeof room?.slugifiedName === "string" ? room.slugifiedName : "";
    if (room === undefined || name === "") continue;
    const type = room.type as string;
    if (type === "p") {
      personRooms ??= new Set(await found(users.getUserRoomIds(facts.userId)) ?? []);
      if (!personRooms.has(id)) continue;
    } else if (type !== "c") continue;
    names.push(`#${name}`);
  }
  const shown = names.slice(0, shownRooms).join(", ");
  const list = names.length > shownRooms ? `${shown} and ${String(names.length - shownRooms)} more` : shown;
  const opening = `${shownName(facts.agentName)} does not answer in this room.`;
  const hasDestination = names.length > 0 || facts.dmAllowed;
  if (list !== "" && facts.dmAllowed) return { text: `${opening} Ask it in ${list} or in a direct message.`, hasDestination };
  if (list !== "") return { text: `${opening} Ask it in ${list}.`, hasDestination };
  if (facts.dmAllowed) return { text: `${opening} Ask it in a direct message.`, hasDestination };
  return { text: opening, hasDestination };
}

/** The line alone (roomHint): with nowhere to name, only its opening, which /agent's own refusal still shows. */
export async function formatRoomHint(read: IRead, facts: { userId: string; botUserId: string } & Hint): Promise<string> {
  return (await roomHint(read, facts)).text;
}

type Notice = RelayNotice & { agentId: string; botUserId: string };

/** The body, exactly these fields and nothing else, or undefined. */
function shape(body: Record<string, unknown>): Notice | undefined {
  const { agentId, botUserId, roomId, userId, reason, threadId, agentName, roomIds, dmAllowed, notJoined } = body;
  if (typeof agentId !== "string" || !agentPattern.test(agentId)) return undefined;
  const validId = (id: unknown): id is string => typeof id === "string" && idPattern.test(id);
  if (!validId(botUserId) || !validId(roomId) || !validId(userId)) return undefined;
  const target = { agentId, botUserId, roomId, userId };
  const fields = reason === undefined
    ? ["agentName", "roomIds", "dmAllowed", "notJoined"]
    : reason === "room-removed"
      ? ["reason", "agentName", "threadId"]
      : ["reason", "threadId"];
  if (Object.keys(body).some((key) => key !== "nonce" && !Object.hasOwn(target, key) && !fields.includes(key))) return undefined;
  if (reason === "room-removed") {
    if (!validAgentName(agentName) || (threadId !== undefined && !validId(threadId))) return undefined;
    return { ...target, reason, agentName, ...(threadId === undefined ? {} : { threadId }) };
  }
  if (reason !== undefined) {
    if (typeof reason !== "string" || !Object.hasOwn(liveNotices, reason) || (threadId !== undefined && !validId(threadId))) return undefined;
    return { ...target, reason: reason as keyof typeof liveNotices, threadId };
  }
  const hint = parseHint({ agentName, roomIds, dmAllowed, ...(notJoined === undefined ? {} : { notJoined }) });
  return hint === undefined ? undefined : { ...target, hint };
}

/** An active person: type user, enabled, and neither a bot, a guest nor an anonymous user. */
export function isPerson(user: IUser | null | undefined): user is IUser {
  if (user === undefined || user === null) return false;
  const roles: unknown = user.roles;
  if (!Array.isArray(roles)) return false;
  const enabled: unknown = user.isEnabled;
  return enabled === true && (user.type as string) === "user" && !roles.includes("bot") && !roles.includes("guest") && !roles.includes("anonymous");
}

/** The POST /notify endpoint, with its replay cache and each person's cooldown for each agent. */
export function notifyEndpoint(logger: () => ILogger): IApiEndpoint {
  const cooldowns = new Map<string, number>();
  return signedEndpoint("notify", logger, 16 * 1024, shape, async (notice, read, refused, modify) => {
    const at = Date.now();
    const users = read.getUserReader();
    if (!isBot(await found(users.getById(notice.botUserId)), notice.botUserId)) return refused(HttpStatusCode.FORBIDDEN, "bot");
    const user = await found(users.getById(notice.userId));
    if (!isPerson(user) || user.id !== notice.userId) return refused(HttpStatusCode.FORBIDDEN, "user");
    const room: IRoom | undefined = await found(read.getRoomReader().getById(notice.roomId));
    const type = room?.type as string | undefined;
    if (room?.id !== notice.roomId || (type !== "c" && type !== "p" && type !== "d")) return refused(HttpStatusCode.FORBIDDEN, "room");
    if (type !== "c" && !new Set(await found(users.getUserRoomIds(notice.userId)) ?? []).has(notice.roomId)) return refused(HttpStatusCode.FORBIDDEN, "room");
    let text: string;
    if ("hint" in notice) {
      const hint = await roomHint(read, { userId: notice.userId, botUserId: notice.botUserId, ...notice.hint });
      // Nowhere this person can see to send them: nothing is sent, and the cooldown is left as it was.
      if (!hint.hasDestination) return answer(HttpStatusCode.OK, { notified: false, reason: "no-visible-destination" });
      text = hint.text;
    } else if (notice.reason === "room-removed") {
      text = `This request ended because ${notice.agentName.replace(/[@#]/g, "").trim() || "this agent"} was removed from this room.`;
    } else text = liveNotices[notice.reason];
    if ("hint" in notice || (notice.reason !== "room-removed" && !perQuestionNotice(notice.reason))) {
      const key = `${notice.agentId}:${notice.userId}:${"hint" in notice ? "room" : notice.reason}`;
      for (const [entry, when] of cooldowns) if (at - when >= cooldownMs) cooldowns.delete(entry);
      const last = cooldowns.get(key);
      if (last !== undefined && at - last < cooldownMs) return answer(HttpStatusCode.OK, { notified: false, reason: "cooldown" });
      if (cooldowns.size >= maxCooldowns) { const oldest = cooldowns.keys().next().value; if (oldest !== undefined) cooldowns.delete(oldest); }
      cooldowns.set(key, at);
    }
    await notify(read, modify, user, room, text, "hint" in notice ? undefined : notice.threadId);
    return answer(HttpStatusCode.OK, { notified: true });
  });
}
