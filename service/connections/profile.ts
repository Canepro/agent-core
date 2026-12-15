import { createHash } from "node:crypto";
import { z } from "zod";
import { agentIdPattern } from "../agent-id.ts";
import { connectionId, recordConnections, uniqueIds, type Connection } from "../contract/connections.ts";
import { type CredentialGroup, isSwitchTool, isToolName, type ToolPolicy, toolGroup, toolReaches, workspaceFilesTool } from "../tools/catalogue.ts";
import { selfToolNames } from "../tools/self.ts";
export type { Connection } from "../contract/connections.ts";
// Accept only canonical ASCII hosts and unescaped path segments. Compare the raw
// text before URL can erase dot segments, alternate IPv4 spellings or a port.
const endpoint = z.strictObject({ origin: z.string().max(512), path: z.string().max(512) }).refine(({ origin, path }) => {
  if (!/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]+)?$/.test(origin) ||
      !/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/.test(path) ||
      path.split("/").some(s => s === "." || s === "..")) return false;
  const url = URL.parse(origin + path);
  return url !== null && url.origin === origin && url.pathname === path &&
    (url.hostname.startsWith("[") || url.hostname.split(".").every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) && !label.startsWith("xn--")));
});
const cidr = z.union([z.cidrv4(), z.cidrv6()]);
const identity = z.union([z.literal("anonymous"), z.string().regex(/^agent-slot\/[a-z][a-z0-9-]{1,62}$/)]);
const destination = z.strictObject({
  id: connectionId, generation: z.int().positive(), agents: z.array(z.string().regex(agentIdPattern)).min(1).max(200),
  mcp: endpoint, privateRanges: z.array(cidr).max(64), identity,
  readOnlyByContract: z.strictObject({ mcp: endpoint, signIn: z.literal("none"), identity, slotGeneration: z.int().positive().optional() }).optional(),
  /** Plain `http:` to this endpoint, only ever to addresses inside its `privateRanges` (ADR 0072 P2). */
  plaintextInPrivateRange: z.literal(true).optional(),
}).refine(d => !d.mcp.origin.startsWith("http:") || (d.plaintextInPrivateRange === true && d.privateRanges.length > 0));
export const connectionFence = z.strictObject({
  enabled: z.boolean(), denyRanges: z.array(cidr).max(256).default([]),
  destinations: z.array(destination).max(200).refine(uniqueIds),
});
export type ConnectionFence = z.infer<typeof connectionFence>;
export type Destination = z.infer<typeof destination>;
export interface Scope { installationId: string; agentId: string; connection: Connection }
/** Supplied by the slot owner. Absence of a generation never admits a slot. */
export type SlotGeneration = (scope: Scope, identity: string) => number | undefined;

/** Default fail-closed fence when no connection fence is configured for an agent. */
export const closedConnectionFence: ConnectionFence = Object.freeze({
  enabled: false,
  denyRanges: Object.freeze([]) as unknown as string[],
  destinations: Object.freeze([]) as unknown as Destination[],
});

// Local-only companion tools derived from the self-tool registry; catalogue data tools are always refused.
const connectionCompanions = new Set(Object.keys(selfToolNames));

/**
 * A data zone (decision 462): a named set of connectors and credential groups, optionally the public read tools, whose
 * data the operator says may meet in one agent, and whether that agent may keep conversation memory. A connector in
 * no zone is alone in its own zone, with no other data tool and memory off.
 */
export interface DataZone {
  readonly name: string;
  readonly connectors: readonly string[];
  readonly groups: readonly CredentialGroup[];
  readonly publicTools: boolean;
  readonly memory: boolean;
  /**
   * Which Rocket.Chat room tools may join this zone (decision 535): `thread` the current thread and its files, `listed`
   * those and the rooms the seat's record lists. `none`, the default, keeps room text away from the zone's connectors.
   */
  readonly rooms?: ZoneRooms;
  /**
   * Whether agents in this zone may use the browser and internet-enabled command sandbox; off when omitted.
   * Independent of `publicTools` and `memory`: neither implies sandbox opt-in.
   */
  readonly sandbox?: boolean;
}

export const zoneRoomModes = ["none", "thread", "listed"] as const;
export type ZoneRooms = typeof zoneRoomModes[number];
const roomToolsFor: Readonly<Record<ZoneRooms, readonly string[]>> = {
  none: [],
  thread: ["rocketchat_thread_read", "rocketchat_attachment_read"],
  listed: ["rocketchat_thread_read", "rocketchat_attachment_read", "rocketchat_room_read", "rocketchat_room_search"],
};

/** The zone `connector` is in: the operator's, or its own zone by default. */
export function zoneOf(connector: string, zones: readonly DataZone[]): DataZone {
  return zones.find(zone => zone.connectors.includes(connector)) ??
    { name: `connector-${connector}`, connectors: [connector], groups: [], publicTools: false, memory: false };
}

/**
 * The declared data zone an agent's connectors and data tools all sit in, or undefined when none of its connectors
 * belongs to an operator-declared zone (ADR 0083: unzoned connectors use the per-answer data guard instead of setup-time
 * isolation). When any connector sits in a declared zone, every connector and every data tool of the agent must fit that
 * zone and memory must be off unless that zone allows it.
 */
export function dataZone(connectors: readonly string[], tools: readonly string[], retentionDays: number | undefined,
  zones: readonly DataZone[] = [], policy?: ToolPolicy): DataZone | undefined {
  const [first] = connectors;
  if (first === undefined) return undefined;
  const zone = connectors.map((c) => zones.find((z) => z.connectors.includes(c))).find((z): z is DataZone => z !== undefined);
  if (zone === undefined) return undefined;
  const inZone = (id: string) => {
    if (connectionCompanions.has(id)) return true;
    // Files outlive a conversation, so they are memory (ADR 0070): the files switch joins only a zone that keeps it.
    if (id === workspaceFilesTool) return zone.memory;
    // The switches grant no network. Inside a declared zone, commands stay offline and the browser stays off unless --sandbox is set.
    if (isSwitchTool(id)) return true;
    if (!isToolName(id)) return false;
    const group = toolGroup(id, policy);
    if (group !== undefined) return zone.groups.includes(group);
    const reaches = toolReaches(id, policy);
    if (reaches?.room === true) return roomToolsFor[zone.rooms ?? "none"].includes(id);
    return zone.publicTools && reaches !== undefined && !reaches.credential && !reaches.files && !reaches.writes;
  };
  if (retentionDays !== 0 && !zone.memory) throw new Error("connection-needs-memory-off");
  if (connectors.some(c => !zone.connectors.includes(c)) || !tools.every(inZone)) throw new Error("connection-needs-own-agent");
  return zone;
}

export function vettedDestination(fence: ConnectionFence, scope: Scope, currentSlot?: SlotGeneration) {
  if (scope.connection.signIn === "person" && !currentSlot) throw new Error("personal-tools-closed");
  if (!fence.enabled) throw new Error("connections-off");
  const entry = fence.destinations.find(d => d.id === scope.connection.destination && d.agents.includes(scope.agentId));
  if (!entry) throw new Error("connection-not-in-fence");
  const attestation = entry.readOnlyByContract;
  const isSlot = entry.identity !== "anonymous";
  const generation = isSlot ? currentSlot?.(scope, entry.identity) : undefined;
  if (scope.connection.signIn === "person" && (!isSlot || generation === undefined)) throw new Error("personal-tools-closed");
  if (attestation?.mcp.origin !== entry.mcp.origin || attestation.mcp.path !== entry.mcp.path ||
      attestation.identity !== entry.identity || (isSlot && generation === undefined) ||
      attestation.slotGeneration !== generation) throw new Error("destination-not-read-only");
  const incarnation = createHash("sha256").update(JSON.stringify([scope.installationId, scope.agentId,
    scope.connection.id, entry.id, entry.mcp.origin, entry.mcp.path, scope.connection.signIn, entry.identity,
    generation ?? null, entry.generation, [...entry.privateRanges].sort(), [...fence.denyRanges].sort()])).digest("hex");
  return { entry, incarnation };
}

/** Record structure and authority binding only. Exposure must check a fresh complete listing. */
export function admitConnections(record: { connections?: unknown; tools: readonly string[]; memory?: { retentionDays: number } }, fence: ConnectionFence,
  installationId: string, agentId: string, currentSlot?: SlotGeneration, zones: readonly DataZone[] = []) {
  const connections = recordConnections.optional().parse(record.connections) ?? [];
  dataZone(connections.map(c => c.destination), record.tools, record.memory?.retentionDays, zones);
  for (const c of connections) {
    const { incarnation } = vettedDestination(fence, { installationId, agentId, connection: c }, currentSlot);
    if (c.tools.some(ref => ref.incarnation !== incarnation)) throw new Error("approval-stale");
    if (!c.tools.length) throw new Error("tool-not-discovered");
  }
  return connections;
}
