import { createHash } from "node:crypto";
import type { ConnectorRuntime } from "../connectors/runtime.ts";
import { isConnectorToolId } from "../connectors/tool-id.ts";
import type { HostEntry } from "./model.ts";

// What the engine admitted, for each agent it runs: the connector tools that passed admission and the connectors
// they belong to. Admission (spec.ts specRefusal) asks whether the operator's file approves a connector tool when a
// record version, or a changed file entry, first runs. Once admitted, that exact entry keeps running when a tool is
// dropped for a changed definition, its connector is unreachable or not yet listed, the drop file is unhealthy, the
// operator unapproves or removes it, or the connector file cannot be read: the tool is withheld from answers instead
// (connectors.ts), and the agent keeps answering without it. The connectors it named stay in every data-zone check,
// since the agent's memory may hold their data. Only the engine writes this state; nothing from a page, a file or a
// request is read into it, and a restart starts it empty, so every entry is admitted again on first sight.

export interface AdmittedEntryState {
  readonly agentId: string;
  /** `page:<version>:<toolsSha256>` for a page record, `file:<entryKey>` for an entry of the operator's file. */
  readonly admissionKey: string;
  /** The entry's agent id, sorted tools and sorted credential groups, hashed: what the host matches an entry by. */
  readonly entryKey: string;
  /** Each connector tool id that passed admission, with the connector that owned it then. */
  readonly admittedConnectorTools: ReadonlyMap<string, string>;
  /** The connectors those tools belong to, kept across a drop, an unapproval, a removal or an unreadable file. */
  readonly provenanceConnectors: ReadonlySet<string>;
}

const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sorted = (list: readonly string[]): string[] => [...list].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** What the host matches an entry by: its agent id, its own tool list and its credential groups. */
export function entryKey(entry: HostEntry): string {
  return sha256([entry.agent.agentId, entry.profile?.tools === undefined ? null : sorted(entry.profile.tools), sorted(entry.credentialGroups)]);
}

/** The admission key of one page record version: a new version is admitted again, whatever its tools. */
export function pageAdmissionKey(version: number, entry: HostEntry): string {
  return `page:${String(version)}:${sha256(sorted(entry.profile?.tools ?? []))}`;
}

/** The admission key of an entry of the operator's file: an edit to its tools or credential groups is a new one. */
export function fileAdmissionKey(entry: HostEntry): string {
  return `file:${entryKey(entry)}`;
}

/** The state an entry admitted now records, under `admissionKey`; `prior` names connectors the runtime no longer does. */
export function mintAdmission(entry: HostEntry, admissionKey: string, runtime: Pick<ConnectorRuntime, "connectorOf">, prior?: AdmittedEntryState): AdmittedEntryState {
  const tools = new Map<string, string>();
  for (const id of entry.profile?.tools ?? []) {
    if (!isConnectorToolId(id)) continue;
    const connector = runtime.connectorOf(id) ?? prior?.admittedConnectorTools.get(id);
    if (connector !== undefined) tools.set(id, connector);
  }
  return Object.freeze({
    agentId: entry.agent.agentId, admissionKey, entryKey: entryKey(entry),
    admittedConnectorTools: tools, provenanceConnectors: new Set(tools.values()),
  });
}

/** The host's admitted entries, one per agent, shared by every check of an entry: the page source, reloads and builds. */
export function admittedEntries() {
  const states = new Map<string, AdmittedEntryState>();
  return {
    /** The state admitted for exactly this entry, or undefined: an entry whose tools or groups changed has none. */
    for(entry: HostEntry): AdmittedEntryState | undefined {
      const state = states.get(entry.agent.agentId);
      return state?.entryKey === entryKey(entry) ? state : undefined;
    },
    set(state: AdmittedEntryState): void { states.set(state.agentId, state); },
    /** Keeps only the agents in `agentIds`: an agent that left starts over if it comes back. */
    keep(agentIds: ReadonlySet<string>): void { for (const agentId of [...states.keys()]) if (!agentIds.has(agentId)) states.delete(agentId); },
  };
}

export type AdmittedEntries = ReturnType<typeof admittedEntries>;

/**
 * The host's admitted entries with `admit`, which tokenHost calls for every entry it runs once it has passed `refusal`:
 * an entry that has no admission yet (one of the operator's file, or the first sight of one) is admitted as it is now.
 */
export function hostAdmissions(runtime: Pick<ConnectorRuntime, "connectorOf"> | undefined) {
  const entries = admittedEntries();
  return {
    ...entries,
    admit(entry: HostEntry): void {
      if (runtime === undefined || entries.for(entry) !== undefined) return;
      entries.set(mintAdmission(entry, fileAdmissionKey(entry), runtime));
    },
  };
}
