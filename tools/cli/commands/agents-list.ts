// Each list row shows the state and next step. The JSON rows retain the recorded fields.

import { agentNeedsAttention, agentSummary } from "../../../service/admin-client/agent-state.ts";
import type { Context } from "../catalogue.ts";
import type { Answer } from "../output.ts";
import { agentRow, agentsOf, explainRead } from "../agents.ts";

export async function run(context: Context): Promise<Answer> {
  const agents = await agentsOf(context).then((api) => api.list()).catch(explainRead);
  const held = agents.filter((agent) => agent.held !== undefined);
  const answer = `${String(agents.length)} agent${agents.length === 1 ? "" : "s"} on ${context.where}${held.length === 0 ? "" : `, ${String(held.length)} held`}`;
  return { state: agents.length === 0 || agents.some(agentNeedsAttention) ? "ATTENTION" : "OK", answer, evidence: agents.map((agent) => agentSummary(agent).join(" ")), rows: agents.map(agentRow) };
}
