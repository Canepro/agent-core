import { z } from "zod";
import { agentIdPattern } from "../agent-id-pattern.ts";
import { toolName } from "../contract/connections.ts";

export const MAX_ZONE_PREVIEW_AGENTS = 25;
export const MAX_ZONE_PREVIEW_TOOLS = 20;

/** Both commands send the same candidate to the registry's strict zone parser. */
export function zoneFromFlags(flags: Record<string, string | boolean | undefined>) {
  const list = (value: unknown) => typeof value === "string" && value !== "" ? value.split(",") : [];
  const rooms = flags["rooms"];
  return {
    name: flags["zone"], connectors: list(flags["connectors"]), groups: [...new Set(list(flags["groups"]))],
    publicTools: flags["public"] === true, memory: flags["memory"] === true,
    ...(rooms !== undefined && rooms !== "none" && { rooms }), ...(flags["sandbox"] === true && { sandbox: true }),
  };
}

const affected = z.strictObject({
  agentId: z.string().regex(agentIdPattern), reason: z.enum(["connector-memory-off", "connector-zone-mixed"]),
  memoryBlocked: z.boolean(), blockedTools: z.array(toolName).max(MAX_ZONE_PREVIEW_TOOLS), blockedToolsTruncated: z.int().positive().optional(),
});
export type ZoneAffectedAgent = z.infer<typeof affected>;

export const zoneImpact = z.strictObject({
  checkedAgents: z.int().nonnegative(), affectedAgents: z.array(affected).max(MAX_ZONE_PREVIEW_AGENTS),
  affectedAgentsTruncated: z.int().positive().optional(),
}).refine((impact) => impact.affectedAgents.length + (impact.affectedAgentsTruncated ?? 0) <= impact.checkedAgents);
export type ZoneImpact = z.infer<typeof zoneImpact>;
