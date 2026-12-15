import { AsyncLocalStorage } from "node:async_hooks";
import type { TokenAgent } from "./model.ts";
import { type AskerFacts, agentRefusal, askerRefusal, isRoomListRestricted, type Refusal, roomRefusal } from "./policy.ts";
import type { AskerRoles } from "./relay-roles.ts";
import type { RocketChatTransport } from "./transport.ts";

// Who may ask the agent in which room, read fresh enough to act on. The
// asker is checked before the room, so only a person who may ask is told the
// agent works elsewhere (presence.ts and the relay's POST /notify). Every
// fact has an age limit, for a fact that allows and one that refuses alike:
// the bot's rooms, a DM's members and whether a person is in one of the
// agent's channels for 10 s, a person's account (active, roles, type) for
// 30 s. When check() misses in a fresh room-list cache, it refreshes
// subscriptions once (coalesced across concurrent callers and fenced by epoch),
// clears the pending slot in the same synchronous completion step as cache
// publication, and records still-absent rooms in negative cache for that 10 s
// TTL (capped at maxAbsentRooms). For a retained negative entry while no
// invalidate() (membership/subscription event, reconnect, scope change, or
// failed room read) occurs, extra subscriptions.get calls are bounded to at most
// one per unknown room per 10 s after asker checks pass (public channels
// delivered on __my_messages__ can each trigger at most one refresh per TTL);
// eviction under the cap or an invalidation allows a room to refresh again.
// check() discards superseded results across invalidations or scope changes and
// rechecks (failing closed after bounded retries). cached(dms) fences DM room
// lookups by epoch, dmRefusal checks epoch and agent record before consuming
// dms or entering inAllowedRoom, belongs is fenced by epoch and agent record,
// and roomHint retries under epoch and agent fencing so superseded hints are
// dropped or recomputed. A membership or subscription
// change, a reconnect, a scope change or a current-epoch failed read forgets
// the room facts at once. A fact that cannot be read
// is never guessed: the read throws and the caller refuses. A person's roles
// come down the role ladder (relay-roles.ts) when users.info leaves them
// out; a relay that cannot answer refuses them as asker-roles-unavailable,
// which is never cached. The checks run
// when an event arrives, again when a queued answer starts, and on every
// thread or file read (scoped-read.ts).
//
// ADR 0030's rule for DMs holds here too: a DM never counts as an allowed
// room, it must have exactly two members (the asker and this bot), and when
// the agent also works in channels the DM asker must belong to one of them
// now, which is checked against Rocket.Chat, never assumed.

/** What connector data has entered an answer (ADR 0083). */
export interface TurnTaintSnapshot {
  readonly tainted: boolean;
  readonly sources: readonly string[];
  readonly personal: boolean;
  readonly fromMemory: boolean;
  readonly fromFiles: boolean;
  readonly fromChat?: boolean | undefined;
}

/** Per-answer taint handle attached to `turnScope` for one answer leg (data-guard.ts). */
export interface TurnTaint {
  readonly runId: string;
  readonly agentId: string;
  readonly roomId: string;
  readonly threadId: string;
  readonly memoryEnabled: boolean;
  snapshot(): TurnTaintSnapshot;
  mark(sources: readonly string[], options?: { readonly personal?: boolean; readonly fromMemory?: boolean; readonly fromFiles?: boolean; readonly fromChat?: boolean; readonly persistThread?: boolean }): Promise<void>;
  isCrossConnector(connector: string): boolean;
}

/** The answer a tool call runs in: who asked, in which room, and the answer's stop signal. The presence sets it. */
export interface TurnScope {
  userId: string; roomId: string; signal: AbortSignal;
  /** The asked message, and the follow-ons its question listed, the only other messages whose files a read takes (scoped-read.ts). */
  askedId?: string; askedMessages?: readonly string[];
  personalDirect?: boolean;
  personalStop?: () => void;
  personalNotice?: "invalid" | "unavailable";
  taint?: TurnTaint;
}
export const turnScope = new AsyncLocalStorage<TurnScope>();

export interface AuthorityOptions {
  transport: RocketChatTransport;
  /** The agent's record now: a registry reload can change its scope at any time. */
  agent(): TokenAgent;
  /** Runs one Rocket.Chat call, so a 401 stops the agent (presence.ts). */
  call: <T>(work: () => Promise<T>) => Promise<T>;
  /** How long the bot's rooms, a DM's members and a person's channel membership are trusted; default 10 s. */
  roomTtlMs?: number | undefined;
  /** How long a person's account facts are trusted; default 30 s. */
  userTtlMs?: number | undefined;
  roomCeiling?: (() => readonly string[] | undefined) | undefined;
  /** The user ids of every agent the host runs now: one agent's token never asks another as a person (policy.ts). */
  agentUsers?: (() => ReadonlySet<string>) | undefined;
  /** The host's role ladder: users.info's roles, else the relay's, else the missing-roles policy (relay-roles.ts). */
  roles: AskerRoles;
  /** The presence's own stop: a relay lookup in flight ends with it. */
  signal?: AbortSignal | undefined;
}

interface Entry<T> { value: T; at: number }

/** The most rooms a hint names; the relay's POST /notify takes no more. */
export const maxHintRooms = 50;
/** Cap on per-TTL negative entries remembered for unjoined rooms. */
const maxAbsentRooms = 1024;

export function createAuthority(options: AuthorityOptions) {
  const roomTtl = options.roomTtlMs ?? 10_000, userTtl = options.userTtlMs ?? 30_000;
  const { transport, call } = options;
  let rooms: Entry<Map<string, string>> | undefined;
  let pendingRooms: { promise: Promise<ReadonlyMap<string, string>> } | undefined;
  let roomEpoch = 0;
  const pendingMissing = new Set<string>();
  const absent = new Map<string, number>();
  const users = new Map<string, Entry<AskerFacts | undefined>>();
  const pendingUsers = new Map<string, Promise<AskerFacts | undefined | "asker-roles-unavailable">>();
  const dms = new Map<string, Entry<{ t: string; uids: string[] } | undefined>>();
  const belongs = new Map<string, Entry<boolean> & { agent: TokenAgent }>();
  const fresh = <T>(entry: Entry<T> | undefined, ttl: number): entry is Entry<T> => entry !== undefined && Date.now() - entry.at < ttl;

  /** Forgets every room fact: on a membership or subscription change, a reconnect, a new scope or a current-epoch failed read. */
  const invalidate = (): void => { roomEpoch += 1; rooms = undefined; pendingRooms = undefined; pendingMissing.clear(); absent.clear(); dms.clear(); belongs.clear(); };
  const markAbsent = (roomId: string, at: number): void => {
    absent.delete(roomId);
    if (absent.size >= maxAbsentRooms) {
      for (const [id, when] of absent) if (at - when >= roomTtl) absent.delete(id);
      if (absent.size >= maxAbsentRooms) {
        const oldest = absent.keys().next().value;
        if (oldest !== undefined) absent.delete(oldest);
      }
    }
    absent.set(roomId, at);
  };
  /** A room fact, kept for `ttl`; a failed read from the current epoch forgets every room fact. */
  const cached = async <T>(map: Map<string, Entry<T>>, key: string, ttl: number, read: () => Promise<T>, expectedEpoch?: number): Promise<T> => {
    const epoch = expectedEpoch ?? roomEpoch;
    const hit = map.get(key);
    if (epoch === roomEpoch && fresh(hit, ttl)) return hit.value;
    if (epoch === roomEpoch) map.delete(key);
    try {
      const value = await call(read);
      if (epoch === roomEpoch) map.set(key, { value, at: Date.now() });
      return value;
    } catch (error) {
      if (epoch === roomEpoch) invalidate();
      throw error;
    }
  };

  /**
   * The person's account facts, read through the role ladder and trusted for 30 s; undefined when there is no such
   * person. Concurrent reads for the same user on this presence share one in-flight lookup; a relay that cannot answer,
   * or a policy that refuses, gives asker-roles-unavailable, which is not kept.
   */
  const askerFacts = async (agent: TokenAgent, userId: string): Promise<AskerFacts | undefined | "asker-roles-unavailable"> => {
    const hit = users.get(userId);
    if (fresh(hit, userTtl)) return hit.value;
    const pending = pendingUsers.get(userId);
    if (pending !== undefined) return pending;
    users.delete(userId);
    const read = (async (): Promise<AskerFacts | undefined | "asker-roles-unavailable"> => {
      const info = await call(() => transport.userInfo(userId));
      const value = info === undefined ? undefined : await options.roles.complete(info, { self: userId === agent.userId, signal: options.signal });
      if (value === "asker-roles-unavailable") return value;
      users.set(userId, { value, at: Date.now() });
      return value;
    })();
    pendingUsers.set(userId, read);
    try {
      return await read;
    } finally {
      if (pendingUsers.get(userId) === read) pendingUsers.delete(userId);
    }
  };

  /** The bot's rooms by id with their types, from its subscriptions; `force` reads them again whatever their age. */
  const roomTypes = (force = false, missRoomId?: string): Promise<ReadonlyMap<string, string>> => {
    if (!force && fresh(rooms, roomTtl)) return Promise.resolve(rooms.value);
    if (missRoomId !== undefined) pendingMissing.add(missRoomId);
    if (pendingRooms !== undefined) return pendingRooms.promise;
    const epoch = roomEpoch;
    const slot: { promise: Promise<ReadonlyMap<string, string>> } = { promise: Promise.resolve(new Map<string, string>()) };
    pendingRooms = slot;
    slot.promise = (async (): Promise<ReadonlyMap<string, string>> => {
      try {
        const value = new Map((await call(() => transport.subscriptions())).map((row) => [row.rid, row.t]));
        if (epoch === roomEpoch) {
          const now = Date.now();
          rooms = { value, at: now };
          for (const rid of value.keys()) absent.delete(rid);
          for (const rid of pendingMissing) if (!value.has(rid)) markAbsent(rid, now);
          pendingMissing.clear();
        }
        return value;
      } catch (error) {
        if (epoch === roomEpoch) invalidate();
        throw error;
      } finally {
        if (pendingRooms === slot) pendingRooms = undefined;
      }
    })();
    return slot.promise;
  };

  /** Looks up one room's type, refreshing subscriptions once on a cache miss unless it was already confirmed absent within `roomTtl`. */
  const roomTypeFor = async (roomId: string): Promise<string | undefined> => {
    const roomCache = fresh(rooms, roomTtl) ? rooms : undefined;
    const initial = roomCache !== undefined ? roomCache.value : await roomTypes(false, roomId);
    const hit = initial.get(roomId);
    if (hit !== undefined) return hit;
    if (roomCache !== undefined) {
      const checkedAt = absent.get(roomId);
      if (checkedAt !== undefined && Date.now() - checkedAt < roomTtl) return undefined;
      const refreshed = await roomTypes(true, roomId);
      return refreshed.get(roomId);
    }
    return undefined;
  };

  /** Whether the person is in one of the agent's channels or groups now; a DM never counts, and what cannot be shown is false. */
  const inAllowedRoom = async (agent: TokenAgent, asker: AskerFacts, expectedEpoch: number): Promise<boolean> => {
    if (expectedEpoch !== roomEpoch || options.agent() !== agent) return false;
    const hit = belongs.get(asker.id);
    if (hit?.agent === agent && fresh(hit, roomTtl)) return hit.value;
    belongs.delete(asker.id);
    try {
      const value = await call(async () => {
        const types = await roomTypes();
        if (expectedEpoch !== roomEpoch || options.agent() !== agent) return false;
        for (const roomId of agent.roomScope.roomIds) {
          const type = types.get(roomId);
          if ((type === "c" || type === "p") && await transport.isMember(roomId, type, asker)) return true;
        }
        return false;
      });
      if (expectedEpoch === roomEpoch && options.agent() === agent) belongs.set(asker.id, { value, at: Date.now(), agent });
      return value;
    } catch (error) {
      if (expectedEpoch === roomEpoch) invalidate();
      throw error;
    }
  };

  const dmRefusal = async (agent: TokenAgent, roomId: string, asker: AskerFacts, expectedEpoch: number): Promise<Refusal | undefined> => {
    const room = await cached(dms, roomId, roomTtl, () => transport.roomInfo(roomId), expectedEpoch);
    if (expectedEpoch !== roomEpoch || options.agent() !== agent) return "asker-no-allowed-room";
    const members = room?.t === "d" ? room.uids : [];
    if (members.length !== 2 || asker.id === agent.userId || !members.includes(asker.id) || !members.includes(agent.userId)) return "room-dm-members";
    if (!isRoomListRestricted(agent.roomScope)) return undefined;
    return await inAllowedRoom(agent, asker, expectedEpoch) ? undefined : "asker-no-allowed-room";
  };

  /**
   * Every check for one person asking in one room now; throws when a fact cannot be read, which the caller refuses.
   * Discards superseded results if the cache is invalidated or agent scope changes mid-check and retries briefly before
   * failing closed. The asker comes before the room: a person who may not ask the agent anywhere is refused as such,
   * and never learns from the refusal where the agent works (the room hint below follows only a room refusal).
   */
  const check = async (roomId: string, userId: string): Promise<Refusal | undefined> => {
    for (let pass = 0; pass < 3; pass += 1) {
      const epoch = roomEpoch;
      const agent = options.agent();
      const state = agentRefusal(agent);
      if (state !== undefined) return state;
      if (options.agentUsers?.().has(userId) === true) return "asker-not-person";
      const asker = await askerFacts(agent, userId);
      if (roomEpoch !== epoch || options.agent() !== agent) continue;
      if (asker === "asker-roles-unavailable") return asker;
      if (asker === undefined) return "asker-not-allowed";
      const refused = askerRefusal(agent, asker);
      if (refused !== undefined) return refused;
      const type = await roomTypeFor(roomId);
      if (roomEpoch !== epoch || options.agent() !== agent) continue;
      const room = roomRefusal(agent, { id: roomId, type: type ?? "unknown", joined: type !== undefined }, options.roomCeiling?.());
      if (room !== undefined || type !== "d") return room;
      const dm = await dmRefusal(agent, roomId, asker, epoch);
      if (roomEpoch !== epoch || options.agent() !== agent) continue;
      return dm;
    }
    throw new Error("authority-invalidated");
  };

  /**
   * Where a person `check` refused for the room may ask instead: when room-list restriction is off and the refusal is
   * `room-not-joined` in a channel-capable mode, returns `notJoined: true` so the relay tells them anyone who can add
   * members can add the agent; otherwise the channels and groups it works in and whether a DM would pass. Called only
   * after a room refusal, so the asker already passed; retries across epoch or scope changes and fails closed if
   * continually superseded.
   */
  const roomHint = async (userId: string, reason?: string, askedRoom?: string): Promise<{ roomIds: string[]; dmAllowed: boolean; notJoined?: boolean }> => {
    for (let pass = 0; pass < 3; pass += 1) {
      const epoch = roomEpoch;
      const agent = options.agent();
      // A refused agent (model.ts) answers nowhere, so it sends no one elsewhere.
      if (agentRefusal(agent) !== undefined || agent.status === "refused") return { roomIds: [], dmAllowed: false };
      const { mode, roomIds: listed } = agent.roomScope;
      const restricted = isRoomListRestricted(agent.roomScope);
      const types = await roomTypes();
      if (roomEpoch !== epoch || options.agent() !== agent) continue;
      const asker = await askerFacts(agent, userId);
      if (roomEpoch !== epoch || options.agent() !== agent) continue;
      if (asker === undefined || asker === "asker-roles-unavailable" || askerRefusal(agent, asker) !== undefined) return { roomIds: [], dmAllowed: false };
      const dmAllowed = mode !== "channels_only" && (!restricted || await inAllowedRoom(agent, asker, epoch));
      if (roomEpoch !== epoch || options.agent() !== agent) continue;
      const ceiling = options.roomCeiling?.();
      if (!restricted && reason === "room-not-joined" && mode !== "dm_only" && (ceiling === undefined || (askedRoom !== undefined && ceiling.includes(askedRoom)))) return { roomIds: [], dmAllowed: false, notJoined: true };
      const candidates = restricted ? listed : [...types.keys()];
      const roomIds = mode === "dm_only" ? [] : candidates.filter((id) => (ceiling === undefined || ceiling.includes(id)) && (types.get(id) === "c" || types.get(id) === "p")).slice(0, maxHintRooms);
      return { roomIds, dmAllowed };
    }
    throw new Error("authority-invalidated");
  };

  /** A thread or file read's check: only inside an answer, only in that answer's room, for that answer's asker. */
  const readAllowed = async (roomId: string): Promise<Refusal | undefined> => {
    const turn = turnScope.getStore();
    if (turn?.roomId !== roomId || turn.signal.aborted) return "asker-not-allowed";
    return check(roomId, turn.userId);
  };

  /**
   * A person's roles as the role ladder gives them now, for a connector card's `role:<name>` approvers (ADR 0072 P3);
   * none when they cannot be read, which names nobody by role.
   */
  const rolesOf = async (userId: string): Promise<readonly string[]> => {
    const facts = await askerFacts(options.agent(), userId).catch(() => undefined);
    return facts === undefined || facts === "asker-roles-unavailable" ? [] : facts.roles ?? [];
  };

  return { check, roomHint, readAllowed, roomTypes, invalidate, rolesOf, askerFacts: (userId: string) => askerFacts(options.agent(), userId) };
}

export type Authority = ReturnType<typeof createAuthority>;
