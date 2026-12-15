import type { AgentIds } from "../token-agent/agent-ids.ts";
import { typedNames } from "../token-agent/ingress.ts";
import type { HostEntry, Registry } from "../token-agent/model.ts";

// The one owner resolver (ADR 0079 amendment, section 3): every agent id and every bot user has exactly one owner,
// whichever of the file, the Agents page and the admin API names it. The rules, in order:
//
//   1. The file wins every id and bot no admin document holds. A create for one is `agent-id-taken` or
//      `identity-taken`; a file entry naming an id or bot an admin document holds is held, never started, as
//      `id-held-by-admin-agent` or `identity-held-by-admin-agent`, and the admin agent runs on unchanged.
//   2. Otherwise the first holder keeps it: a page claim for an admin agent's bot is `seat-collision` (the claim gate
//      holds admin bots), a create for a page seat's id or bot is refused, and of two admin documents on one bot the
//      one whose id was recorded first runs and the later is held as `identity-taken`.
//   3. The source must match: a page claim never renews an admin agent, since the id ledger records it as `admin`.
//   4. A name belongs to one agent: an admin agent whose id, alias, username or page name another agent answers to is
//      refused as `name-taken` (nameRefusal), so `/agent <name>` keeps reaching the agent it reached before.
//
// A held or retiring agent keeps its reservations. An admin agent's bot is free again only once its retirement is
// released (its token proven dead); its id never is, since an id is used once (agent-ids.ts).

/** An admin agent as the resolver sees it: its id, its bot, and whether its retirement was released. */
export interface AdminReservation { readonly agentId: string; readonly botUserId: string; readonly released: boolean }

export type FileHoldReason = "room-not-allowed" | "id-held-by-admin-agent" | "identity-held-by-admin-agent" | "agent-id-retired" | "agent-id-unrecorded";

/** Why a file entry may not run beside these admin agents, or undefined. */
export function fileHold(entry: Pick<HostEntry, "agent">, admin: readonly AdminReservation[]): "id-held-by-admin-agent" | "identity-held-by-admin-agent" | undefined {
  const live = admin.filter((one) => !one.released);
  if (live.some((one) => one.agentId === entry.agent.agentId)) return "id-held-by-admin-agent";
  if (live.some((one) => one.botUserId === entry.agent.userId)) return "identity-held-by-admin-agent";
  return undefined;
}

/** The admin agents held because an earlier one holds their bot (restart after a manual edit): `identity-taken`. */
export function adminHolds(admin: readonly AdminReservation[]): ReadonlySet<string> {
  const first = new Map<string, string>();
  const held = new Set<string>();
  for (const one of admin) {
    if (one.released) continue;
    const holder = first.get(one.botUserId);
    if (holder === undefined) first.set(one.botUserId, one.agentId);
    else held.add(one.agentId);
  }
  return held;
}

/**
 * Who else names ids and bots now: the file's entries (running or held) and the page's seats, each with its bot, and
 * the file entries the resolver holds, with the reason, for a read to show; and the names each of those agents answers
 * to (ingress.ts typedNames), by its id.
 */
export interface OtherOwners {
  readonly file: ReadonlyMap<string, string>; readonly page: ReadonlyMap<string, string>; readonly held?: ReadonlyMap<string, FileHoldReason>;
  readonly fileEntries?: ReadonlyMap<string, HostEntry>;
  readonly names?: ReadonlyMap<string, readonly string[]>;
  /** A reserved id claimed by the same bot appears once, under the page, on reads only. */
  readonly claimedSeats?: ReadonlySet<string>;
}

/**
 * The owners outside the admin API, from the file's whole registry and not only what runs (rule 1): its entries,
 * running, held or over a ceiling, and its free seats' ids and bots; and the page's running seats. `running` is the
 * host's entries other than admin agents, `fromFile` whether the file lists one. The page's recorded seats come from
 * the id ledger, read where a create is judged (agent-documents.ts).
 */
export function otherOwners(parts: { readonly declared: Pick<Registry, "agents" | "freeSeats"> | undefined; readonly running: readonly HostEntry[];
  readonly held: ReadonlyMap<string, { readonly reason: FileHoldReason; readonly entry: HostEntry }>; readonly fromFile: (entry: HostEntry) => boolean }): Required<OtherOwners> {
  const fileEntries = [...parts.declared?.agents ?? [], ...parts.running.filter(parts.fromFile), ...[...parts.held.values()].map((one) => one.entry)];
  const pageEntries = parts.running.filter((entry) => !parts.fromFile(entry));
  const bots = (entries: readonly HostEntry[]) => entries.map((entry) => [entry.agent.agentId, entry.agent.userId] as const);
  const page = new Map(bots(pageEntries));
  const fileIds = new Set(fileEntries.map((entry) => entry.agent.agentId));
  const claimedSeats = new Set((parts.declared?.freeSeats ?? [])
    .filter(({ seatId, botUserId }) => !fileIds.has(seatId) && page.get(seatId) === botUserId).map(({ seatId }) => seatId));
  return {
    file: new Map([...bots(fileEntries), ...(parts.declared?.freeSeats ?? []).map((seat) => [seat.seatId, seat.botUserId] as const)]),
    page, claimedSeats, fileEntries: new Map(fileEntries.map((entry) => [entry.agent.agentId, entry])),
    held: new Map([...parts.held].map(([agentId, one]) => [agentId, one.reason] as const)),
    // A free seat answers to its id once claimed (model.ts), so its id is a name now.
    names: new Map([...(parts.declared?.freeSeats ?? []).map((seat): readonly [string, readonly string[]] => [seat.seatId, [seat.seatId]]),
      ...[...fileEntries, ...pageEntries].map((entry) => [entry.agent.agentId, typedNames(entry)] as const)]),
  };
}

/**
 * Whether `entry` would answer to a name another agent answers to (rule 4): `/agent <name>` takes an exact id first,
 * so an id equal to another's alias, username or page name would take that agent's door, and any other shared name
 * would make it ambiguous. `names` is every other agent's, by id.
 */
export function nameRefusal(entry: Pick<HostEntry, "agent" | "slashAlias" | "profile">, names: ReadonlyMap<string, readonly string[]>): "name-taken" | undefined {
  const mine = new Set(typedNames(entry).filter((name) => name !== ""));
  for (const [agentId, theirs] of names) if (agentId !== entry.agent.agentId && theirs.some((name) => mine.has(name))) return "name-taken";
  return undefined;
}

/**
 * Why a create of `agentId` on `botUserId` is refused by the owners it would meet, or undefined: the file's and the
 * page's ids and bots, and every admin agent's unreleased bot. The id ledger's single use is checked after this.
 */
export function createRefusal(agentId: string, botUserId: string, others: OtherOwners, admin: readonly AdminReservation[]): "agent-id-taken" | "identity-taken" | undefined {
  for (const named of [others.file, others.page]) {
    if (named.has(agentId)) return "agent-id-taken";
    if ([...named.values()].includes(botUserId)) return "identity-taken";
  }
  return admin.some((one) => !one.released && one.agentId !== agentId && one.botUserId === botUserId) ? "identity-taken" : undefined;
}

/**
 * The id ledger as both registry sources call it, with the resolver's file rule in front: an entry an admin agent's
 * id or bot holds is held with that reason and never recorded, and the rest go to the ledger. `changed` hears each
 * entry that becomes held or stops being held, so its start and end are audited once.
 */
export function withAdminOwners<I extends Pick<AgentIds, "admitFile">>(ids: I, admin: () => readonly AdminReservation[], changed: (agentId: string, reason: FileHoldReason | undefined) => void): Omit<I, "admitFile"> & {
  admitFile(entries: readonly HostEntry[]): Promise<{ kept: HostEntry[]; held: ReadonlyMap<string, FileHoldReason> }>;
  /** The file entries held now, with their reasons and entries, for /healthz and for token equality. */
  readonly heldNow: () => ReadonlyMap<string, { readonly reason: FileHoldReason; readonly entry: HostEntry }>;
} {
  let heldNow = new Map<string, { reason: FileHoldReason; entry: HostEntry }>();
  return {
    ...ids,
    async admitFile(entries) {
      const reservations = admin();
      const held = new Map<string, FileHoldReason>();
      const free: HostEntry[] = [];
      for (const entry of entries) {
        const reason = fileHold(entry, reservations);
        if (reason === undefined) free.push(entry);
        else held.set(entry.agent.agentId, reason);
      }
      const admitted = await ids.admitFile(free);
      for (const [agentId, reason] of admitted.held) held.set(agentId, reason);
      const next = new Map(entries.flatMap((entry) => {
        const reason = held.get(entry.agent.agentId);
        return reason === undefined ? [] : [[entry.agent.agentId, { reason, entry }] as const];
      }));
      for (const [agentId, now] of next) if (heldNow.get(agentId)?.reason !== now.reason) changed(agentId, now.reason);
      for (const agentId of heldNow.keys()) if (!next.has(agentId)) changed(agentId, undefined);
      heldNow = next;
      return { kept: admitted.kept, held };
    },
    heldNow: () => heldNow,
  };
}

/** Keep the source registry intact so an admin can release a hold without rereading the file or retiring an id. */
export function fileRoomHolds(fileRooms: (entry: HostEntry) => readonly string[] | undefined, changed: (id: string, held: boolean) => void) {
  interface Hold { reason: "room-not-allowed"; entry: HostEntry }
  let current = new Map<string, Hold>();
  return {
    current: () => current,
    prepare(registry: Registry, rooms: readonly string[] | undefined) {
      const held = new Map<string, Hold>();
      const agents = registry.agents.filter((entry) => {
        if (!rooms || !fileRooms(entry)?.some((id) => !rooms.includes(id))) return true;
        held.set(entry.agent.agentId, { reason: "room-not-allowed", entry });
        return false;
      });
      return {
        registry: { ...registry, agents },
        applied() {
          for (const id of held.keys()) if (!current.has(id)) changed(id, true);
          for (const id of current.keys()) if (!held.has(id)) changed(id, false);
          current = held;
        },
      };
    },
  };
}
