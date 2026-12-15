// Removes an admin agent through the engine's admin API (ADR 0079, amendment of 11 December 2026). The agent stops at
// once; its token is logged out and its slot erased once Rocket.Chat answers that the token is dead, and its id is
// never used again. A file or page agent is its owner's to remove, and the engine refuses it with that owner's code.

import type { Context } from "../catalogue.ts";
import type { Answer, Planned } from "../output.ts";
import { agentLine, agentsOf, explainWrite, writeLines } from "../agents.ts";
import { where } from "../shared.ts";

export async function plan(context: Context): Promise<Planned | Answer> {
  const id = context.args[0] ?? "";
  const api = await agentsOf(context);
  const current = await api.show(id).catch(explainWrite);
  const checked = await api.remove(id, current.revision, true).catch(explainWrite);
  return {
    summary: `remove agent ${id}`,
    lines: [
      `remove agent ${agentLine(current)}`, "it stops at once, and its token is logged out and erased once Rocket.Chat says the token is dead",
      `the id ${id} is never used again, by any agent`, ...writeLines(checked, true),
    ],
    async apply() {
      const done = await api.remove(id, current.revision, false).catch(explainWrite);
      return { state: "OK", answer: `Removed agent ${id} on ${context.where}`, evidence: writeLines(done, false), next: `agent-core agents list${where(context)}` };
    },
  };
}
