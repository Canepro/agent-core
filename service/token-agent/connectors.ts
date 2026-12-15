import { createHash } from "node:crypto";
import type { ToolsInput } from "@mastra/core/agent";
import type { RequestContext } from "@mastra/core/request-context";
import { mintRunAttemptAuthority } from "../connections/authority.ts";
import { type Connection, type DataZone, dataZone } from "../connections/profile.ts";
import { compileConnectionTools, type ConnectorCallGate } from "../connections/runtime-tools.ts";
import { ownDirect, type PersonalSignInFlow } from "../connectors/personal-signin.ts";
import type { RocketChatTransport } from "./transport.ts";
import type { ConnectorRuntime, WithheldReason } from "../connectors/runtime.ts";
import { connectorToolId, connectorToolLabel, isConnectorToolId } from "../connectors/tool-id.ts";
import type { Ledger } from "../ledger.ts";
import type { GitHubMode } from "../tools/catalogue.ts";
import { type Conversation, conversationKey } from "../tools/rocketchat.ts";
import type { OutboundDataGuard } from "./data-guard.ts";
import { turnScope } from "./authority.ts";
import { tokenRunId } from "./runner.ts";

// The operator's approved read-only MCP connectors (decisions 446, 455, 461,
// 462) for token agents. Off unless TOKEN_AGENT_CONNECTORS_FILE names the
// connector registry (main.ts); then the same runtime the shared engine reads
// (service/connectors/runtime.ts) decides, live, which `connection_*` tools are
// approved and in which data zone. An agent runs one only when its own tools
// list it (spec.ts refuses that entry alone otherwise). Each answer compiles
// the agent's connector tools again from the runtime as it is then, so an
// unapproval, a dropped definition or a zone change reaches the next answer
// without a restart, and each call checks again before anything leaves. An
// agent's memory is one thread per conversation whatever its zone (decision
// 654): an edit to its zone, or to its tools, keeps what it remembers. A zone
// that keeps no memory requires effective memory retention 0 for that agent,
// and an answer whose zone changes after it compiled loses its connector tools.
// A listed tool that is not open now (dropped for a changed definition, its
// connector unreachable or not yet listed, the drop file unhealthy,
// unapproved, or the connector file unreadable) is withheld: never compiled,
// never called, and named to the model by a fixed engine notice. The zone
// check counts every connector the agent was admitted with
// (admitted-entries.ts), so withholding or unapproving a tool never widens
// what its built-in data tools may carry out of remembered connector data;
// while the file cannot be read, those tools are left out of new answers and
// refused live in answers already running (`checkGrant`). With connector
// actions on (ADR 0072 P3), every compiled tool also passes the agent's
// approval gate (connector-gate.ts), whatever its class.

const tokenRunOwner = Symbol("token-run-authority");
/** Only this module mints a token agent's attempt authority (service/connections/authority.ts). */
export function isTokenRunOwner(token: unknown): boolean { return token === tokenRunOwner; }

export interface TokenConnectors {
  runtime: ConnectorRuntime;
  /** The installation the incarnation hash names: one per token host. */
  installationId: string;
  /** The agents the runtime's fence opens connectors to; each agent adds itself when it is built. */
  agents: string[];
  /** The host's default and ceiling memory retention (AGENT_CORE_MEMORY_RETENTION_DAYS); zone checks use each agent's effective value, and a zone without memory needs 0. */
  retentionDays: number;
  githubMode: GitHubMode;
}

/** A data zone as one value: its name, members, tools, memory and rooms; any change to them is another zone. */
function zoneKey(zone: DataZone | undefined): string {
  if (zone === undefined) return "unzoned";
  const rooms = zone.rooms ?? "none";
  return createHash("sha256").update(JSON.stringify([zone.name, [...zone.connectors].sort(), [...zone.groups].sort(),
    zone.publicTools, zone.memory, ...(rooms === "none" ? [] : [rooms]), ...(zone.sandbox === true ? [true] : [])])).digest("hex");
}

/**
 * Why these tools cannot run together under the operator's zones and the agent's effective memory retention, as a fixed
 * code; undefined when they can. `provenance` adds the connectors an admitted entry was admitted with (admitted-entries.ts).
 */
export function connectorZoneRefusal(connectors: TokenConnectors, tools: readonly string[], provenance?: Iterable<string>, retentionDays = connectors.retentionDays): string | undefined {
  return connectors.runtime.zoneRefusal(tools, retentionDays, provenance);
}

/**
 * One tool an agent lists that is withheld from its answers now, with the fixed reason: a connector tool (its
 * connector named when known), or a built-in tool the offline profile holds back (no connector).
 */
export type WithheldTool =
  | { readonly tool: string; readonly connector: string | undefined; readonly reason: WithheldReason }
  | { readonly tool: string; readonly connector: undefined; readonly reason: "not-available-offline" };

/**
 * The tools in `tools` withheld now, the one list every surface reports (/healthz, the status check, the Agents page):
 * each in `offlineHeld` (team.ts, the offline profile), and each connector tool the runtime withholds; `connectorOf`
 * names the connector of one the runtime no longer does.
 */
export function withheldTools(connectors: TokenConnectors | undefined, tools: readonly string[], connectorOf?: ReadonlyMap<string, string>, offlineHeld: readonly string[] = []): WithheldTool[] {
  return tools.flatMap((tool): WithheldTool[] => {
    if (offlineHeld.includes(tool)) return [{ tool, connector: undefined, reason: "not-available-offline" }];
    const reason = connectors !== undefined && isConnectorToolId(tool) ? connectors.runtime.withheldReason(tool) : undefined;
    return connectors === undefined || reason === undefined ? [] : [{ tool, connector: connectors.runtime.connectorOf(tool) ?? connectorOf?.get(tool), reason }];
  });
}

/**
 * One answer's view of the agent's connector tools, read once from the runtime: `ok` with the open tools, their
 * connections and the zone; `empty` with none open and the zone holding; `registry-unreadable` while the operator's file
 * cannot be read; `zone-broken` when the tools and the connectors the agent was admitted with no longer fit one zone.
 * Each names the tools withheld now.
 */
export type ConnectorSnapshot =
  | { readonly kind: "ok"; readonly tools: string[]; readonly connections: Connection[]; readonly zone: DataZone | undefined; readonly withheld: WithheldTool[] }
  | { readonly kind: "empty" | "registry-unreadable" | "zone-broken"; readonly withheld: WithheldTool[] };
type Now = Extract<ConnectorSnapshot, { kind: "ok" }>;

/** Each approved tool in `live`, bound to its exact approval: the connection and its incarnation, the approved
 * definition's digest, the scope note, the argument narrowing and who attested it. A refresh and a new approval under
 * the same tool id is a new binding, so an answer compiled under the old one cannot call or release with it. */
function approvalBindings(live: Now): Map<string, string> {
  return new Map(live.connections.flatMap((connection) => connection.tools.map((tool) => [connectorToolId(connection.destination, tool.name),
    JSON.stringify([connection.id, connection.destination, tool.incarnation, tool.digest, tool.modelDescription, tool.arguments, tool.attestedBy ?? null])] as const)));
}

/** The fixed notice an answer's instructions carry for its withheld tools: labels only, never a server's text. */
const reapprovalNotice = (labels: string) => `These tools are unavailable right now because the operator must approve them again: ${labels}. If answering needs one of them, tell the person it is unavailable right now. Otherwise do not mention it.`;
const unavailableNotice = (labels: string) => `These tools are unavailable right now: ${labels}. If answering needs one of them, tell the person it is unavailable right now. Otherwise do not mention it.`;
export const policyUnreadableNotice = "Tools that read external data are unavailable right now because their access policy cannot be checked. If answering needs one of them, tell the person it is unavailable right now. Otherwise do not mention it.";

/**
 * One agent's connector tools; `tools` is the agent's own list now (its profile, or the host team's), and `provenance`
 * the connectors its entry was admitted with (admitted-entries.ts), counted in every zone check.
 */
export function agentConnectors(connectors: TokenConnectors, agentId: string, tools: () => readonly string[], log: (line: Record<string, unknown>) => void,
  provenance: () => Iterable<string> = () => [], gate: () => ConnectorCallGate | undefined = () => undefined,
  retentionDays: () => number = () => connectors.retentionDays,
  personal?: { transport: RocketChatTransport; botUserId: string; channelsOnly(): boolean; signIn?: PersonalSignInFlow | undefined },
  dataGuard?: () => OutboundDataGuard | undefined) {
  const needsDm = new Set<string>();
  const { runtime } = connectors;
  if (!connectors.agents.includes(agentId)) connectors.agents.push(agentId);
  /** Whether the agent holds or names any connector now: only then does the connector file decide its other data tools. */
  const guarded = (): boolean => tools().some(isConnectorToolId) || [...provenance()].length > 0;
  const now = (): ConnectorSnapshot => {
    const all = tools();
    const held = [...provenance()];
    const withheld = withheldTools(connectors, all);
    if (!guarded()) return { kind: "empty", withheld };
    if (!runtime.registryReadable()) return { kind: "registry-unreadable", withheld };
    const ids = all.filter((id) => isConnectorToolId(id) && !withheld.some((one) => one.tool === id));
    const days = retentionDays();
    try {
      if (ids.length === 0) return { kind: runtime.zoneRefusal(all, days, held) === undefined ? "empty" : "zone-broken", withheld };
      const connections = runtime.connections(ids, connectors.installationId, agentId);
      const destinations = [...new Set([...connections.map((connection) => connection.destination), ...held])];
      const zone = dataZone(destinations, all.filter((id) => !isConnectorToolId(id)), days, runtime.zones(), { githubMode: connectors.githubMode });
      return { kind: "ok", tools: ids, connections, zone, withheld };
    } catch {
      return { kind: "zone-broken", withheld };
    }
  };
  // One read of the runtime per answer: the tools it compiles and the notice its instructions carry agree.
  const snapshots = new WeakMap<RequestContext, ConnectorSnapshot>();
  const snapshot = (requestContext: RequestContext): ConnectorSnapshot => {
    const known = snapshots.get(requestContext);
    if (known !== undefined) return known;
    const taken = now();
    snapshots.set(requestContext, taken);
    return taken;
  };
  const compiled = new WeakMap<RequestContext, Promise<ToolsInput>>();

  const compile = async (requestContext: RequestContext, ledger: Ledger): Promise<ToolsInput> => {
    const turn = turnScope.getStore();
    const conversation = requestContext.get<string, Conversation | undefined>(conversationKey);
    const live = snapshot(requestContext);
    if (turn === undefined || conversation?.replyId === undefined || live.kind !== "ok") return {};
    const { signal } = turn;
    const callGate = gate();
    const connections: Connection[] = [];
    let direct: boolean | undefined;
    for (const connection of live.connections) {
      if (connection.signIn !== "person") { connections.push(connection); continue; }
      if (personal?.channelsOnly()) {
        if (!needsDm.has(connection.destination)) log({ event: "connector-personal-needs-dm", agentId, connector: connection.destination });
        needsDm.add(connection.destination);
        continue;
      }
      if (!personal?.signIn || !callGate || !conversation.userId || turn.userId !== conversation.userId || turn.roomId !== conversation.roomId) continue;
      direct ??= await ownDirect(personal.transport, personal.botUserId, conversation.userId, conversation.roomId);
      const tool = connection.tools[0];
      const current = tool && runtime.acting(connectorToolId(connection.destination, tool.name));
      if (!direct || current?.credentialMode !== "personal") continue;
      turn.personalDirect = true;
      if (await personal.signIn.held({ registrationId: current.registrationId, agentId, userId: conversation.userId })) connections.push(connection);
    }
    const mint = (check: () => void) => mintRunAttemptAuthority(tokenRunOwner, check);
    // The answer's own authority, asked first at every call: a stopped answer throws before any tool policy is read.
    const answering = mint(() => { if (signal.aborted) throw new Error("grant-revoked"); });
    // Asked again when compiling and at every wire crossing and result release, so a change while a session is set up
    // or a result is on its way still refuses: the answer's stop, any compiled tool off the agent's list, unapproved,
    // dropped or approved again as another definition, or a zone that changed or no longer holds.
    const held = approvalBindings(live), zone = zoneKey(live.zone);
    let told = false;
    const changed = (): string | undefined => {
      const current = now();
      // Only a zone that changed or no longer holds is a zone change; a tool withdrawn, even the last, is not.
      if (current.kind === "zone-broken" || (current.kind === "ok" && zoneKey(current.zone) !== zone)) {
        if (!told) log({ event: "connector-zone-refused", agentId, reason: "seat-tool-zone-changed" });
        told = true;
        return "seat-tool-zone-changed";
      }
      if (current.kind === "registry-unreadable") return "connector-registry-unreadable";
      const bound = current.kind === "ok" ? approvalBindings(current) : new Map<string, string>();
      const lost = [...held].find(([id, binding]) => bound.get(id) !== binding);
      if (lost === undefined) return undefined;
      return current.withheld.some((one) => one.tool === lost[0] && one.reason === "tool-needs-reapproval") ? "tool-needs-reapproval" : "seat-tool-connector-unapproved";
    };
    const authority = mint(() => { if (signal.aborted || changed() !== undefined) throw new Error("grant-revoked"); });
    const refusal = (toolId: string): string | undefined => {
      if (!tools().includes(toolId)) return "seat-tool-not-published";
      const reason = runtime.withheldReason(toolId);
      // Withdrawn while this answer runs: the model is told why, by a fixed line (runtime-tools.ts).
      if (reason === "tool-unapproved") return "seat-tool-connector-unapproved";
      return reason ?? changed();
    };
    const guard = dataGuard?.();
    return compileConnectionTools({
      installationId: connectors.installationId, agentId, runId: tokenRunId(agentId, conversation.threadId, conversation.replyId),
      connections, policy: runtime.policy, authority: answering, access: { ledger, log }, requestContext, signal,
      connector: {
        ...runtime.runPolicy({ agentId, revision: 0, zone: live.zone?.name ?? "default", authority, refusal, log }),
        callAuthority: authority,
        gate: runtime.actions ? callGate : undefined,
        personalGate: callGate,
        dataGuard: guard,
        onResult: guard === undefined ? undefined : async (destination) => {
          const mode = runtime.credentialModeOf(destination);
          if (mode !== "none") await guard.recordConnectorRead(destination, mode === "personal" ? "personal" : "shared");
        },
      },
    });
  };

  // Save the grant actually used. A change to another zone need not end this agent's session.
  let grantedZone: string | undefined;
  const sandboxZone = (): string | undefined => {
    const live = now();
    if (live.kind !== "ok") return undefined;
    if (live.zone === undefined) return "unzoned";
    return live.zone.sandbox === true ? zoneKey(live.zone) : undefined;
  };
  return {
    /** Exact display labels for this agent's currently approved connector tools, keyed by encoded tool id. */
    names(): Record<string, string> {
      const live = now();
      if (live.kind !== "ok") return {};
      const labels: Record<string, string> = {};
      for (const connection of live.connections) {
        for (const approval of connection.tools) {
          labels[connectorToolId(connection.id, approval.name)] = connectorToolLabel(connection.name, approval.name);
        }
      }
      return labels;
    },
    /** This answer's view of the agent's connector tools, read once per answer. */
    snapshot,
    /**
     * Whether a connector tool open on this agent now may change something in a connected system (ADR 0072 P3): only
     * with connector actions on, for a tool that is not a read the server or the operator calls read-only.
     */
    acts(): boolean {
      const live = now();
      return runtime.actions && live.kind === "ok" && live.tools.some((id) => runtime.acting(id)?.mayAct === true);
    },
    /** Whether the agent holds or names a connector now, so its built-in data tools answer to the connector file too. */
    guarded,
    /** The live, single zone must include the agent's earlier connector sources as well. */
    sandbox(): boolean {
      grantedZone = sandboxZone();
      return grantedZone !== undefined;
    },
    sandboxBlock() {
      const live = now();
      if (live.kind === "ok") return live.zone && !live.zone.sandbox ? "connector-attached" as const : undefined;
      return live.kind !== "registry-unreadable" && live.withheld.some(tool => tool.reason === "connector-unverified")
        ? "connector-unverified" as const : "connector-unavailable" as const;
    },
    sandboxChanged(): boolean {
      if (grantedZone === undefined || grantedZone === sandboxZone()) return false;
      grantedZone = undefined;
      return true;
    },
    /**
     * How far the agent's files may reach under its zone now (ADR 0070). Files outlive a conversation, so they are
     * memory: under a zone without memory, or while the zone cannot be read or no longer holds, none. The room's
     * folder holds what other conversations in the room saved, so only a zone whose connectors may see the room's text
     * (`rooms: listed`) gets it; any other zone leaves its threads' own folders. An agent with no connector is not
     * limited here.
     */
    files(): "none" | "thread" | "room" {
      if (!guarded()) return "room";
      const live = now();
      if (live.kind !== "ok") return "none";
      if (live.zone === undefined) return "room";
      if (!live.zone.memory) return "none";
      return live.zone.rooms === "listed" ? "room" : "thread";
    },
    /** Whether its files may take in a file posted in the thread: unzoned allows; a declared zone requires memory and rooms. */
    pulls(): boolean {
      if (!guarded()) return true;
      const live = now();
      if (live.kind !== "ok") return false;
      if (live.zone === undefined) return true;
      return live.zone.memory && (live.zone.rooms ?? "none") !== "none";
    },
    /**
     * The live guard every built-in data tool of a guarded agent asks before it runs, before anything it reads is
     * released and before web search sends a query (tools/index.ts): it throws a fixed code while the connector file
     * cannot be read or the agent's tools and connectors no longer fit one zone, in an answer already running too.
     */
    checkGrant(): void {
      if (!guarded()) return;
      if (!runtime.registryReadable()) throw new Error("connector-registry-unreadable");
      if (runtime.zoneRefusal(tools(), retentionDays(), provenance()) !== undefined) throw new Error("seat-tool-zone-changed");
    },
    /** The fixed engine notice this answer's instructions carry for its withheld tools, or undefined for none. */
    notice(requestContext: RequestContext): string | undefined {
      const live = snapshot(requestContext);
      if (live.kind === "registry-unreadable") return policyUnreadableNotice;
      const label = (tool: string) => runtime.labelOf(tool) ?? tool;
      const reapproval = live.withheld.filter((one) => one.reason === "tool-needs-reapproval").map((one) => label(one.tool));
      const other = live.withheld.filter((one) => one.reason !== "tool-needs-reapproval").map((one) => label(one.tool));
      const lines = [...(reapproval.length === 0 ? [] : [reapprovalNotice(reapproval.join(", "))]), ...(other.length === 0 ? [] : [unavailableNotice(other.join(", "))])];
      return lines.length === 0 ? undefined : lines.join("\n\n");
    },
    /** This answer's connector tools, compiled once per run; none outside an answer or when anything refuses. */
    tools(requestContext: RequestContext, ledger: Ledger): Promise<ToolsInput> {
      const known = compiled.get(requestContext);
      if (known !== undefined) return known;
      const built = compile(requestContext, ledger).catch((error: unknown) => {
        log({ event: "connector-compile-refused", agentId, reason: error instanceof Error && /^[a-z][a-z0-9-]{1,63}$/.test(error.message) ? error.message : "error" });
        return {};
      });
      compiled.set(requestContext, built);
      return built;
    },
  };
}

export type AgentConnectors = ReturnType<typeof agentConnectors>;
