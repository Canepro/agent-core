// Dependency-free room-scope rules shared by the engine, narrowing, admin clients, and the relay app.

export const MAX_ROOM_IDS = 500;
export const ROOM_MEMBERSHIP_PERMISSIONS = ["add-user-to-any-c-room", "add-user-to-any-p-room", "add-user-to-joined-room", "remove-user"] as const;
export type RoomMembershipPermissions = Readonly<Record<(typeof ROOM_MEMBERSHIP_PERMISSIONS)[number], readonly string[]>>;

/** Legacy explicit flag inferred once on load or publish: old `dm_only` + empty list was unrestricted; everything else was restricted. */
export const legacyOnlyListedRooms = (roomScope: { readonly mode?: unknown; readonly roomIds?: readonly unknown[] | undefined }): boolean =>
  roomScope.mode !== "dm_only" || (roomScope.roomIds?.length ?? 0) > 0;

/** Explicit `onlyListedRooms` wins; an absent flag fails closed as restricted. */
export const isRoomListRestricted = (roomScope: { readonly onlyListedRooms?: boolean | undefined }): boolean =>
  roomScope.onlyListedRooms ?? true;

/** Validates up to `max` distinct room IDs matching `shape`, returning a clean string array or undefined. */
export function validateRoomList(value: unknown, shape?: RegExp, max = MAX_ROOM_IDS): string[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const seen = new Set<string>(), out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || (shape !== undefined && !shape.test(item)) || seen.has(item)) return undefined;
    seen.add(item);
    out.push(item);
  }
  return out;
}
