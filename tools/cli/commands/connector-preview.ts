import { AdminError } from "../../../service/admin-client/client.ts";
import { zoneFromFlags, zoneImpact } from "../../../service/admin-client/zone-preview.ts";
import type { Context } from "../catalogue.ts";
import { type Answer, Usage } from "../output.ts";
import { adminOf } from "../shared.ts";

export async function run(context: Context): Promise<Answer> {
  const body = zoneFromFlags(context.flags);
  if (!body.name || !body.connectors.length) throw new Usage("connector preview needs --zone <name> and --connectors <a,b>");
  const client = await adminOf(context);
  const reply = await client.write("POST", ["connectors", "zone-preview"], { body });
  const result = zoneImpact.safeParse(reply.body);
  if (!result.success) throw new AdminError("reply-invalid", { status: reply.status });
  const { checkedAgents, affectedAgents: rows, affectedAgentsTruncated: omitted = 0 } = result.data;
  const counts = { checkedAgents, affectedAgents: rows.length + omitted, affectedAgentsTruncated: omitted };
  const evidence = rows.map(({ agentId, reason, blockedTools, blockedToolsTruncated }) =>
    [agentId, reason, blockedTools.join(", "), blockedToolsTruncated && `${blockedToolsTruncated} more tools omitted`].filter(Boolean).join(" · "));
  if (omitted) evidence.push(`${omitted} more agents omitted`);
  return {
    state: counts.affectedAgents ? "ATTENTION" : "OK", counts, rows, truncated: omitted > 0, evidence,
    answer: `${context.where} · ${counts.affectedAgents} of ${checkedAgents} running agents using these connectors would be newly refused. Nothing changed.`,
  };
}
