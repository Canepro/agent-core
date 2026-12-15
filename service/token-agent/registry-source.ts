import type { AgentIds } from "./agent-ids.ts";
import type { ReloadOutcome } from "./host.ts";
import { type HostEntry, parseRegistry, type Registry } from "./model.ts";
import { HARD_MAX_PLACES, selectFileEntries, selectFreeSeats } from "./places.ts";
import type { Presence } from "./presence.ts";
import type { Retirement, Settled } from "./retire.ts";

// Where a token host's agents come from, apart from the host that runs them
// (host.ts): the operator's JSON file (below), or the Agents page
// (page-source.ts). A source gives the starting registry, then each new one
// while the host runs; the host applies it whole or refuses it whole and
// says which. A source that reports back to where its records came from
// reads each agent's state after every change it applies and between them.

/** Each agent's id, whether it listens, its token state and whether it has completed a real answer; and whether askers' roles cannot be read now. */
export interface HostSnapshot {
  listening: boolean;
  agents: { agentId: string; listening: boolean; tokenState: string; admittedQuestionSeen?: boolean | undefined }[];
  /** The relay's role lookup is failing (relay-roles.ts): no asker can be checked, so no seat is ready. */
  roleLookupFailing?: boolean | undefined;
}

/**
 * Live snapshot of the host's presences for page reports, including each agent's admitted-question proof and the role
 * lookup's state. `toolHealth`, when given, is asked for each agent, so a change in its withheld connector tools is
 * logged by the time the report goes (host.ts).
 */
export function hostSnapshot(presences: ReadonlyMap<string, Presence>, roles?: { failing(): boolean }, toolHealth?: (agentId: string) => unknown): HostSnapshot {
  for (const agentId of presences.keys()) toolHealth?.(agentId);
  const agents = [...presences].map(([agentId, presence]) => ({
    agentId,
    listening: presence.state.listening,
    tokenState: presence.state.tokenState,
    admittedQuestionSeen: presence.state.admittedQuestionSeen,
  }));
  return { listening: agents.some((agent) => agent.listening), agents, ...(roles?.failing() === true && { roleLookupFailing: true }) };
}

/**
 * A new registry for the host, or undefined for one that could not be read (refused as invalid); `retire` names the
 * agents leaving for good, whose tokens end once they have drained, and `via` what asked. Resolves with what the host
 * did, before any retirement settles: `settled` hears each one later (retire.ts).
 */
export type RegistryChange = (next: Registry | undefined, options: { via: "signal" | "request" | "source"; retire?: ReadonlySet<string>; settled?: Settled; pause?: ReadonlySet<string> }) => Promise<ReloadOutcome>;

export interface RegistrySource {
  /** The registry the host starts with; a source that cannot give one stops the start. */
  initial(): Promise<Registry>;
  /** On a page host, the file list before the page record supplied the agent's room scope. */
  fileRooms?(agentId: string): readonly string[] | undefined;
  /** Gives each new registry to `onChange` until `signal` aborts; resolves then. */
  watch(onChange: RegistryChange, signal: AbortSignal): Promise<void>;
  /**
   * For a source that reports back: how to read the host's state, given at start and on the host's report timer
   * (main.ts). The source reports then, and itself after each change it applies.
   */
  report?(snapshot: () => HostSnapshot): Promise<void>;
}

/**
 * TOKEN_AGENT_REGISTRY's JSON (or one agent from TOKEN_AGENT_RECORD and TOKEN_AGENT_TOKEN_FILE), read again on
 * SIGHUP and on a signed POST /reload (`request`). A file that cannot be read or parsed is refused as invalid, and
 * the running agents keep going.
 */
export function fileRegistrySource(read: () => unknown, options?: {
  /** New file entries past this stay out. Already-bound entries stay. Default is the structural ceiling. */
  maxAgents?: number;
  envRooms?: readonly string[] | undefined;
  reconcileRooms?: (rooms: readonly string[] | undefined) => Promise<boolean>;
  maxFreeSeats?: number;
  boundIds?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  log?: (line: Record<string, unknown>) => void;
  /**
   * Whether a file with no runnable entry, every one held or none listed, is given on: for a source the admin agents
   * join (joinAdminAgents), where the admin agents may be the only ones. Unset, such a file is invalid. A reload with
   * an entry held because the ledger could not be read is refused either way.
   */
  allowEmpty?: boolean;
  /**
   * The id ledger (agent-ids.ts): each entry recorded before it runs, or held (`agent-id-retired`,
   * `agent-id-unrecorded`) and left out; each applied file writes a `file` tombstone for an agent that ran and left it.
   */
  ids?: { admitFile(entries: readonly HostEntry[]): Promise<{ kept: HostEntry[]; held: ReadonlyMap<string, string> }>; retireFiles: AgentIds["retireFiles"] };
}) {
  let change: RegistryChange | undefined;
  let noted = "";
  const maxAgents = options?.maxAgents ?? HARD_MAX_PLACES;
  const maxFreeSeats = options?.maxFreeSeats ?? HARD_MAX_PLACES;
  const heldNoted = new Map<string, string>();
  // Every id the file read last names, kept or held: an agent that ran and is not among them left the file.
  let lastIds: ReadonlySet<string> = new Set();
  const parse = async (reload = false): Promise<Registry> => {
    const registry = parseRegistry(read(), options?.envRooms);
    lastIds = new Set(registry.agents.map((entry) => entry.agent.agentId));
    const bound = new Set(await options?.boundIds?.() ?? []);
    const agents = selectFileEntries(registry.agents, maxAgents, bound);
    const free = selectFreeSeats(registry.freeSeats ?? [], maxFreeSeats);
    if (agents.refused.length > 0 || free.refused > 0) {
      const line = { event: "token-agent-over-capacity", activePlaces: registry.agents.length, maxPlaces: maxAgents, source: "operator" as const };
      const key = JSON.stringify(line);
      if (key !== noted) options?.log?.(line);
      noted = key;
    }
    let kept = agents.kept;
    if (options?.ids !== undefined) {
      const admitted = await options.ids.admitFile(kept);
      kept = admitted.kept;
      for (const [agentId, reason] of admitted.held) if (heldNoted.get(agentId) !== reason) options.log?.({ event: "token-agent-file-entry-held", agentId, reason });
      heldNoted.clear();
      for (const [agentId, reason] of admitted.held) heldNoted.set(agentId, reason);
      // A reload the ledger could not record is refused: applied, it would stop each running agent held for it.
      if (reload && [...admitted.held.values()].includes("agent-id-unrecorded")) throw new Error("agent-id-unrecorded");
    }
    if (kept.length === 0 && options?.allowEmpty !== true) throw emptyRegistry();
    return { ...registry, agents: kept, ...(free.kept.length === 0 ? {} : { freeSeats: free.kept }) };
  };
  /** The `file` tombstones of agents that left the file, once a registry without them applies. A failure is logged and tried at the next. */
  const retireLeft = async (): Promise<void> => {
    if (options?.ids !== undefined && !await options.ids.retireFiles(lastIds)) options.log?.({ event: "token-agent-file-retire-failed" });
  };
  const reread = (via: "signal" | "request"): Promise<ReloadOutcome> | undefined => {
    const apply = change;
    if (apply === undefined) return undefined;
    return parse(true).then(async (next) => {
      const outcome = await apply(next, { via });
      if (outcome.outcome === "applied") {
        // The host already swapped the registry and enforces its limit. A failed store write cannot undo that.
        if (options?.reconcileRooms !== undefined) {
          let saved = false;
          try { saved = await options.reconcileRooms(next.roomCeiling); } catch { /* retry on the next reload */ }
          if (!saved) options.log?.({ event: "room-ceiling-reconcile-failed", via, version: next.version });
        }
        await retireLeft();
      }
      return outcome;
    }).catch(() => apply(undefined, { via }));
  };
  return {
    initial: async () => {
      const registry = await parse();
      await retireLeft();
      return registry;
    },
    watch(onChange: RegistryChange, signal: AbortSignal): Promise<void> {
      change = onChange;
      const hangup = (): void => { void reread("signal"); };
      process.on("SIGHUP", hangup);
      return new Promise<void>((resolve) => {
        const end = (): void => { process.off("SIGHUP", hangup); change = undefined; resolve(); };
        if (signal.aborted) end();
        else signal.addEventListener("abort", end, { once: true });
      });
    },
    /** The signed POST /reload: undefined before the host watches. */
    request: (): Promise<ReloadOutcome> | undefined => reread("request"),
  } satisfies RegistrySource & { request(): Promise<ReloadOutcome> | undefined };
}

/** A registry with no agent to run, refused as invalid: the host would start, or reload to, nothing. */
const emptyRegistry = (): Error => new Error("token-agent-registry-invalid: agents");

/** The admin agents a joined source adds (admin/agent-documents.ts). */
export interface AdminJoin {
  refresh(): Promise<void>;
  join(registry: Registry, restart?: string): { registry: Registry; retire: ReadonlySet<string> };
  settled(outcome: Retirement): Promise<void>;
}

/**
 * A registry source with the admin agents joined into every registry it gives the host (ADR 0079 amendment, section
 * 3): at the start, at each change the source makes, and when an agent document is published (`rejoin`), always from
 * the source's last registry. The source may give no agent of its own (fileRegistrySource's `allowEmpty`), and the joined
 * registry may hold none either: before the first admin agent, and after the last is retired, the host runs none and
 * waits for the next (main.ts). A pending admin retirement is retired again at every apply, so it is tried each time;
 * its settlement goes to the admin side, every other one to the source's own. `rejoin` with `restart` applies twice:
 * that agent stopped, then running, so a changed token is read when it starts again.
 */
export function joinAdminAgents<S extends RegistrySource>(source: S, admin: AdminJoin): S & { rejoin(restart?: string): Promise<ReloadOutcome | undefined> } {
  let last: Registry | undefined;
  let change: RegistryChange | undefined;
  // One join at a time, each through its apply: a source registry becomes `last` only once its own change, and so its
  // `retire`, has applied, and a rejoin reads `last` in its turn, not when it is asked. A change whose turn fails or is
  // refused leaves `last` as the host runs it; the source sends that change again.
  let turns: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const run = turns.then(work);
    turns = run.catch(() => undefined);
    return run;
  };
  const joined = async (next: Registry | undefined, options: Parameters<RegistryChange>[1], apply: RegistryChange, restart?: string): Promise<ReloadOutcome> => {
    if (next === undefined) return apply(undefined, options);
    await admin.refresh();
    const { registry, retire } = admin.join(next, restart);
    const settled: Settled = (outcome) => { if (retire.has(outcome.agentId)) void admin.settled(outcome); else options.settled?.(outcome); };
    // The host parses what it applies as an operator's file (host.ts), which names neither start-only field: pending
    // retirements reach it as `retire`, and a page source's startup holds stay with the host, which keeps them until a
    // source change passes its own `pause` (host.ts pausedIds). Only a start reads `retiring` and `held` (main.ts).
    const applied: Registry = { ...registry };
    delete applied.retiring;
    delete applied.held;
    const outcome = await apply(applied, { ...options, retire: new Set([...options.retire ?? [], ...retire]), settled });
    if (outcome.outcome === "applied") last = next;
    return outcome;
  };
  return Object.assign(Object.create(source) as S, {
    async initial(): Promise<Registry> {
      last = await source.initial();
      await admin.refresh();
      return admin.join(last).registry;
    },
    watch(onChange: RegistryChange, signal: AbortSignal): Promise<void> {
      change = onChange;
      return source.watch((next, options) => inTurn(() => joined(next, options, onChange)), signal);
    },
    rejoin(restart?: string): Promise<ReloadOutcome | undefined> {
      const apply = change;
      if (apply === undefined) return Promise.resolve(undefined);
      return inTurn(async () => {
        const now = last;
        if (now === undefined) return undefined;
        if (restart !== undefined) {
          const stopped = await joined(now, { via: "request" }, apply, restart);
          if (stopped.outcome === "refused") return stopped;
        }
        return joined(now, { via: "request" }, apply);
      });
    },
  });
}
