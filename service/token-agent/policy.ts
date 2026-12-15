import type { TokenAgent } from "./model.ts";
import { isRoomListRestricted } from "./room-scope.ts";
export { isRoomListRestricted } from "./room-scope.ts";

// The engine's own room and asker checks, run in code on every event before
// anything reaches the model: a live message, a catch-up message, a slash
// command, a button click, and every thread and file read. Rocket.Chat
// refuses private groups and DMs the bot is not in, but lets it read any
// public channel through chat.syncMessages (spike row 9), and it does not yet
// check who may use an agent. Each refusal is a fixed code, safe to log.

export type Refusal =
  | "draft" | "disabled" | "needs-token"
  | "room-type" | "room-not-allowed" | "room-not-listed" | "room-not-joined" | "room-dm-members"
  | "asker-not-allowed" | "asker-guest" | "asker-federated" | "asker-not-person" | "asker-inactive" | "asker-no-allowed-room"
  | "asker-roles-unavailable";

/** A room as the engine knows it: its Rocket.Chat type (c, p, d, l, ...) and whether the bot is subscribed to it. */
export interface RoomFacts { id: string; type: string; joined: boolean }

/**
 * The asker as Rocket.Chat reports them: roles, user type, whether the account is active and whether it is federated.
 * `roles` is undefined when the read carried none: a bot token's users.info of another person leaves them out unless
 * the bot holds view-full-other-user-info, and the role ladder (relay-roles.ts) fills them in or refuses.
 */
export interface AskerFacts { id: string; username: string; roles: readonly string[] | undefined; type: string; active: boolean; federated: boolean }

/** Why the agent may not act at all now, or undefined when it may. A `refused` agent acts only to say it is off (presence.ts). */
export function agentRefusal(agent: Pick<TokenAgent, "status" | "tokenState">): Refusal | undefined {
  if (agent.status === "draft") return "draft";
  if (agent.status === "disabled") return "disabled";
  if (agent.tokenState === "needs-token") return "needs-token";
  return undefined;
}

/** Why the agent may not act in this room, or undefined when it may. */
export function roomRefusal(agent: Pick<TokenAgent, "roomScope">, room: RoomFacts, ceiling?: readonly string[]): Refusal | undefined {
  // Membership first: a room the bot is not in is refused whatever its type, which the engine may not even know.
  if (!room.joined) return "room-not-joined";
  const { mode, roomIds } = agent.roomScope;
  if (room.type === "d") {
    if (mode === "channels_only") return "room-type";
  } else if (room.type === "c" || room.type === "p") {
    if (ceiling !== undefined && !ceiling.includes(room.id)) return "room-not-allowed";
    if (mode === "dm_only") return "room-type";
    if (isRoomListRestricted(agent.roomScope) && !roomIds.includes(room.id)) return "room-not-listed";
  } else {
    // Omnichannel, discussions of unknown type and anything newer: never.
    return "room-type";
  }
  return undefined;
}

/** Why this person may not ask the agent, or undefined when they may. */
export function askerRefusal(agent: Pick<TokenAgent, "askerScope" | "userId">, asker: AskerFacts): Refusal | undefined {
  if (asker.id === agent.userId || asker.type !== "user") return "asker-not-person";
  // Roles that could not be read are never taken as none: a guest or another bot would then pass.
  if (asker.roles === undefined) return "asker-roles-unavailable";
  // A bot made through REST has the bot role but type "user", so the role decides: two bots never answer each other.
  if (asker.roles.includes("bot")) return "asker-not-person";
  if (!asker.active) return "asker-inactive";
  if (asker.roles.includes("guest") || asker.roles.includes("anonymous")) return "asker-guest";
  if (asker.federated) return "asker-federated";
  const { mode, userIds } = agent.askerScope;
  const listed = userIds.includes(asker.id);
  if (mode === "selected_users" && !listed) return "asker-not-allowed";
  if (mode === "all_except_selected" && listed) return "asker-not-allowed";
  return undefined;
}
