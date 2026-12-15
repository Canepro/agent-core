import type { IModify, IRead } from "@rocket.chat/apps-engine/definition/accessors";
import type { IRoom } from "@rocket.chat/apps-engine/definition/rooms";
import { ROOM_MEMBERSHIP_PERMISSIONS, type RoomMembershipPermissions } from "../../../service/token-agent/room-scope.ts";
import { accountFacts } from "./asker-roles.ts";

// Room membership sync for /agent-admin (D6/D7): reads visible bot rooms, verifies Rocket.Chat's effective
// permissions (from GET /api/v1/permissions.listAll via the engine) against global + room-scoped roles, and
// applies joins (extendRoom + addMember) and leaves (removeUsersFromRoom) independently with privacy-safe errors.

const found = async <T>(read: Promise<T | undefined> | T | undefined): Promise<T | undefined> => { try { return await read; } catch { return undefined; } };
const roomLabel = (room: IRoom): string => typeof room.slugifiedName === "string" && room.slugifiedName !== "" ? `#${room.slugifiedName}` : "that room";
const nonPersonRoles: readonly string[] = ["bot", "guest", "anonymous", "app"];
const grants = (perms: RoomMembershipPermissions, key: keyof RoomMembershipPermissions, roles: ReadonlySet<string>): boolean => perms[key].some((role) => roles.has(role));

export interface BotRoomSnapshot { readonly ok: boolean; readonly allBotRoomIds: ReadonlySet<string>; readonly visibleBotRoomIds: string[]; readonly actorRoomIds: ReadonlySet<string>; readonly labels: ReadonlyMap<string, string> }
export interface MembershipSyncResult { readonly joined: string[]; readonly left: string[]; readonly failures: string[] }

const failedSnapshot = (): BotRoomSnapshot => ({ ok: false, allBotRoomIds: new Set(), visibleBotRoomIds: [], actorRoomIds: new Set(), labels: new Map() });

/** Reads the bot's current joined channels and visible private groups for the acting user. */
export async function visibleBotRooms(read: IRead, botUserId: string, actorId: string): Promise<BotRoomSnapshot> {
  try {
    const users = read.getUserReader(), rooms = read.getRoomReader();
    const [botIds, actorIds] = await Promise.all([users.getUserRoomIds(botUserId), users.getUserRoomIds(actorId)]);
    if (!Array.isArray(botIds) || !Array.isArray(actorIds)) return failedSnapshot();
    const allBotRoomIds = new Set(botIds), actorRoomIds = new Set(actorIds), visibleBotRoomIds: string[] = [], labels = new Map<string, string>();
    for (const roomId of allBotRoomIds) {
      const room = await rooms.getById(roomId), type = room?.type as string | undefined;
      if (room !== undefined && (type === "c" || (type === "p" && actorRoomIds.has(roomId)))) { visibleBotRoomIds.push(roomId); labels.set(roomId, roomLabel(room)); }
    }
    return { ok: true, allBotRoomIds, visibleBotRoomIds, actorRoomIds, labels };
  } catch { return failedSnapshot(); }
}

/** Splits stored room IDs into those the acting user may see and private rooms they do not belong to. */
export async function partitionRoomIds(read: IRead, roomIds: readonly string[], actorRoomIds: ReadonlySet<string>): Promise<{ visible: string[]; hidden: string[] }> {
  const rooms = read.getRoomReader(), visible: string[] = [], hidden: string[] = [];
  for (const roomId of roomIds) (((await found(rooms.getById(roomId)))?.type as string | undefined) === "p" && !actorRoomIds.has(roomId) ? hidden : visible).push(roomId);
  return { visible, hidden };
}

/** Parses a `room-permissions` response from the engine; fails closed (undefined) on any missing grant. */
export function parseRoomPermissions(raw: unknown): RoomMembershipPermissions | undefined {
  const map = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["permissions"] : undefined;
  if (typeof map !== "object" || map === null) return undefined;
  const record = map as Record<string, unknown>;
  for (const key of ROOM_MEMBERSHIP_PERMISSIONS) {
    const roles = record[key];
    if (!Array.isArray(roles) || !roles.every((item): item is string => typeof item === "string")) return undefined;
  }
  return record as unknown as RoomMembershipPermissions;
}

/** Adds and removes the bot in requested rooms after checking effective Rocket.Chat permissions for each room. */
export async function syncRoomMemberships(
  read: IRead,
  modify: IModify | undefined,
  change: { actorId: string; botUserId: string; toJoin: readonly string[]; toLeave: readonly string[]; permissions: RoomMembershipPermissions | undefined },
): Promise<MembershipSyncResult> {
  const joined: string[] = [], left: string[] = [], failures: string[] = [];
  const ops = [...change.toJoin.map((roomId) => ({ kind: "join" as const, roomId })), ...change.toLeave.map((roomId) => ({ kind: "leave" as const, roomId }))];
  if (ops.length === 0) return { joined, left, failures };
  const failAll = (reason: string): MembershipSyncResult => ({ joined, left, failures: [`Could not update room memberships: ${reason}`] });
  if (modify === undefined) return failAll("Rocket.Chat room modification is unavailable.");
  if (change.permissions === undefined) return failAll("Rocket.Chat permissions could not be verified.");
  const users = read.getUserReader(), rooms = read.getRoomReader();
  const [actor, bot, actorIds] = await Promise.all([found(users.getById(change.actorId)), found(users.getById(change.botUserId)), found(users.getUserRoomIds(change.actorId))]);
  if (actor?.id !== change.actorId) return failAll("your account could not be verified.");
  if (bot?.id !== change.botUserId) return failAll("the bot account could not be loaded.");
  const actorRoomIds = new Set(actorIds ?? []), facts = accountFacts(actor), globalRoles = new Set(facts?.roles ?? []);
  const isLocalPerson = facts !== undefined && facts.active && facts.type === "user" && !facts.federated && !facts.roles.some((role) => nonPersonRoles.includes(role));

  for (const { kind, roomId } of ops) {
    const verb = kind === "join" ? "add the agent to" : "remove the agent from";
    const room = await found(rooms.getById(roomId));
    if (room === undefined) { failures.push(`Could not ${verb} a ${kind === "join" ? "selected " : ""}room: it was not found.`); continue; }
    const type = room.type as string, isPublic = type === "c", isPrivate = type === "p";
    if (!isPublic && !isPrivate) { failures.push(`Could not ${verb} a ${kind === "join" ? "selected " : ""}room: only channels and private groups are supported.`); continue; }
    const inRoom = actorRoomIds.has(room.id), visible = isPublic || inRoom, label = visible ? roomLabel(room) : "a private room";
    const effectiveRoles = new Set(globalRoles);
    if (isLocalPerson && inRoom) {
      const [owners, moderators, leaders] = await Promise.all([found(rooms.getOwners(room.id)), found(rooms.getModerators(room.id)), found(rooms.getLeaders(room.id))]);
      if (Array.isArray(owners) && owners.some((m) => m.id === actor.id)) effectiveRoles.add("owner");
      if (Array.isArray(moderators) && moderators.some((m) => m.id === actor.id)) effectiveRoles.add("moderator");
      if (Array.isArray(leaders) && leaders.some((m) => m.id === actor.id)) effectiveRoles.add("leader");
    }
    const allowed = isLocalPerson && (kind === "join"
      ? (inRoom && grants(change.permissions, "add-user-to-joined-room", effectiveRoles))
        || (isPublic && grants(change.permissions, "add-user-to-any-c-room", globalRoles))
        || (isPrivate && grants(change.permissions, "add-user-to-any-p-room", globalRoles))
      : visible && grants(change.permissions, "remove-user", effectiveRoles));
    if (!allowed) {
      failures.push(!visible ? `Could not ${verb} a private room: you do not have access to that room.` : `Could not ${verb} ${label}: you do not have permission to ${kind === "join" ? "add" : "remove"} members there.`);
      continue;
    }
    try {
      if (kind === "join") { const ext = await modify.getExtender().extendRoom(roomId, actor); ext.addMember(bot); await modify.getExtender().finish(ext); joined.push(roomId); }
      else { await modify.getDeleter().removeUsersFromRoom(roomId, [bot.username]); left.push(roomId); }
    } catch { failures.push(`Could not ${verb} ${label}: Rocket.Chat could not complete the change.`); }
  }
  return { joined, left, failures };
}
