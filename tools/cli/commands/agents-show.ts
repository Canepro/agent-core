// Shows one agent through the engine's admin API (ADR 0079, amendment of 11 December 2026): its owner, revision,
// bot user, token state, model, room count, tools and skills. Never its instructions, a room id or a token reference.

import { agentDetails, agentNeedsAttention, agentSummary } from "../../../service/admin-client/agent-state.ts";
import type { Context } from "../catalogue.ts";
import type { Answer } from "../output.ts";
import { agentRow, agentsOf, explainRead } from "../agents.ts";

export async function run(context: Context): Promise<Answer> {
  const id = context.args[0] ?? "";
  const view = await agentsOf(context).then((api) => api.show(id)).catch(explainRead);
  return {
    state: agentNeedsAttention(view) ? "ATTENTION" : "OK",
    answer: agentSummary(view).join(" "),
    evidence: [`Target: ${context.where}`, ...agentDetails(view)],
    rows: [agentRow(view)],
  };
}
