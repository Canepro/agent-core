// Changes an admin agent through the engine's admin API (ADR 0079, amendment of 11 December 2026): its fields, added skills or token.
// The plan reads the agent's revision and asks the engine's dry run with it; the
// apply sends the change for that revision only, so a change made in between is refused, never overwritten.

import { completeAgent } from "../../../service/admin-client/agent-fields.ts";
import { agentsApi } from "../../../service/admin-client/agents.ts";
import { AdminError } from "../../../service/admin-client/client.ts";
import { editAgent, resolveSkillEdit } from "../../../service/admin-client/skills.ts";
import type { Context } from "../catalogue.ts";
import type { Answer, Planned } from "../output.ts";
import { agentInput, agentLine, explainWrite, parseSkillEdit, writeLines } from "../agents.ts";
import { adminOf, where } from "../shared.ts";

export async function plan(context: Context): Promise<Planned | Answer> {
  const id = context.args[0] ?? "";
  const skillEdit = parseSkillEdit(context.flags);
  const client = await adminOf(context);
  const api = agentsApi(client);
  const input = await agentInput(context, api, id, false, skillEdit !== undefined).catch(explainWrite);
  const { view: current, agent, addedSkills } = await editAgent(client, id, skillEdit !== undefined).catch(explainWrite);
  const patch = completeAgent(input.body, agent);
  const lines = [...input.lines];
  if (skillEdit !== undefined) {
    if (current.source === "admin" && current.revision === 0) explainWrite(new AdminError("revision-invalid"));
    const resolved = await resolveSkillEdit(client, id, current.source, addedSkills, skillEdit).catch(explainWrite);
    patch["addedSkills"] = resolved.addedSkills;
    lines.push(...resolved.lines);
  }
  const checked = await api.set(id, patch, current.revision, true).catch(explainWrite);
  return {
    summary: `change agent ${id}`,
    lines: [`change agent ${agentLine(current)}`, ...lines, ...writeLines(checked, true)],
    async apply() {
      const done = await api.set(id, patch, current.revision, false).catch(explainWrite);
      return { state: "OK", answer: `Changed agent ${id} on ${context.where}`, evidence: writeLines(done, false), next: `agent-core agents show ${id}${where(context)}` };
    },
  };
}
