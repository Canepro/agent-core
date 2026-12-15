import { MAX_ZONE_PREVIEW_AGENTS, MAX_ZONE_PREVIEW_TOOLS, type ZoneAffectedAgent, type ZoneImpact } from "../admin-client/zone-preview.ts";
import { dataZone, type DataZone } from "../connections/profile.ts";
import type { GitHubMode } from "../tools/catalogue.ts";
import { isConnectorToolId } from "./tool-id.ts";

export interface ZoneAgent {
  agentId: string;
  tools: readonly string[];
  retentionDays: number;
  provenance?: Iterable<string> | undefined;
  admittedTools?: ReadonlyMap<string, string> | undefined;
}

/** Admission, live answers, previews and refusal advice all ignore built-ins withheld offline. */
export function zoneTools(tools: readonly string[], offlineHeld: readonly string[] = []): readonly string[] {
  return offlineHeld.length === 0 ? tools : tools.filter(id => !offlineHeld.includes(id));
}

type Owner = (id: string) => string | undefined;

/** Admission and both previews count current owners first, then connectors whose data the agent may still hold. */
export function zoneCheck(tools: readonly string[], owner: Owner, provenance: Iterable<string> = [], githubMode?: GitHubMode) {
  const connectors = new Set<string>();
  const builtIns: string[] = [];
  for (const id of tools) {
    if (!isConnectorToolId(id)) { builtIns.push(id); continue; }
    const name = owner(id);
    if (name !== undefined) connectors.add(name);
  }
  for (const name of provenance) connectors.add(name);
  return {
    connectors,
    refusal(zones: readonly DataZone[], days: number): ZoneAffectedAgent["reason"] | undefined {
      try { dataZone([...connectors], builtIns, days, zones, { githubMode }); return undefined; }
      catch (error) { return error instanceof Error && error.message === "connection-needs-memory-off" ? "connector-memory-off" : "connector-zone-mixed"; }
    },
  };
}

export function blockedZoneTools(zone: DataZone, tools: readonly string[], githubMode: GitHubMode, owner?: Owner): string[] {
  const anchor = zone.connectors[0];
  if (anchor === undefined) return [];
  return tools.filter((id) => {
    if (isConnectorToolId(id)) {
      const other = owner?.(id);
      return other !== undefined && !zone.connectors.includes(other);
    }
    try { dataZone([anchor], [id], 0, [zone], { githubMode }); return false; }
    catch { return true; }
  }).sort();
}

/** Only a transition from allowed to refused counts. Replacing a zone can also split two of its old members. */
export function zoneImpactOf(agents: readonly ZoneAgent[], owner: Owner, githubMode: GitHubMode, zone: DataZone, before: readonly DataZone[], after: readonly DataZone[]): ZoneImpact {
  const affected: ZoneAffectedAgent[] = [];
  let checkedAgents = 0;
  for (const agent of agents) {
    const check = zoneCheck(agent.tools, owner, agent.provenance, githubMode);
    if (!zone.connectors.some((name) => check.connectors.has(name))) continue;
    checkedAgents++;
    if (check.refusal(before, agent.retentionDays) !== undefined) continue;
    const reason = check.refusal(after, agent.retentionDays);
    if (reason === undefined) continue;
    const blocked = blockedZoneTools(zone, agent.tools, githubMode, (id) => owner(id) ?? agent.admittedTools?.get(id));
    const extra = blocked.length - MAX_ZONE_PREVIEW_TOOLS;
    affected.push({ agentId: agent.agentId, reason, memoryBlocked: reason === "connector-memory-off",
      blockedTools: blocked.slice(0, MAX_ZONE_PREVIEW_TOOLS), ...(extra > 0 && { blockedToolsTruncated: extra }) });
  }
  affected.sort((a, b) => a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0);
  const extra = affected.length - MAX_ZONE_PREVIEW_AGENTS;
  return { checkedAgents, affectedAgents: affected.slice(0, MAX_ZONE_PREVIEW_AGENTS), ...(extra > 0 && { affectedAgentsTruncated: extra }) };
}
