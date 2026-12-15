// Creates an admin agent through the engine's admin API (ADR 0079, amendment of 11 December 2026). The plan is the
// engine's own dry run: it runs every check of a real create, calls Rocket.Chat's /me with the token, and writes
// nothing. The apply sends the same body once more.

import type { Context } from "../catalogue.ts";
import type { Answer, Planned } from "../output.ts";
import { agentInput, agentsOf, explainWrite, writeLines } from "../agents.ts";
import { where } from "../shared.ts";

export async function plan(context: Context): Promise<Planned | Answer> {
  const id = context.args[0] ?? "";
  const api = await agentsOf(context);
  const input = await agentInput(context, api, id, true).catch(explainWrite);
  const checked = await api.create(input.body, true).catch(explainWrite);
  return {
    summary: `create agent ${id}`,
    lines: [`create admin agent ${id}`, ...input.lines, ...writeLines(checked, true)],
    async apply() {
      const done = await api.create(input.body, false).catch(explainWrite);
      return { state: "OK", answer: `Created agent ${id} on ${context.where}`, evidence: writeLines(done, false), next: `agent-core agents show ${id}${where(context)}` };
    },
  };
}
