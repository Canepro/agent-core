import { z } from "zod";
import { AdminError } from "../../../service/admin-client/client.ts";
import { readSkills } from "../../../service/admin-client/skills.ts";
import { agentIdPattern } from "../../../service/agent-id.ts";
import type { Context } from "../catalogue.ts";
import { type Planned, Problem } from "../output.ts";
import { where } from "../shared.ts";
import { skillsClient } from "./skills-list.ts";

export async function plan(context: Context): Promise<Planned> {
  const client = await skillsClient(context);
  const report = await readSkills(client);
  const item = report.added.find((one) => one.name === context.args[0]);
  if (!item) throw new Problem("BLOCKED", report.names.includes(context.args[0] ?? "")
    ? "Remove this skill from the deployment's source." : "No added skill has that name.");
  const { name, sha256, revision } = item;
  const send = async (dryRun: boolean) => {
    const reply = await client.write("DELETE", ["skills", name], { ifMatch: revision, dryRun });
    const checked = z.object({ applied: z.literal(!dryRun), affected: z.array(z.string().regex(agentIdPattern)) }).safeParse(reply.body);
    if (!checked.success) throw new AdminError("reply-invalid");
    return [`Agents losing this skill · ${checked.data.affected.join(", ") || "none"}`];
  };
  return {
    summary: `remove skill ${name}`, lines: [`SHA-256 ${sha256}`, ...await send(true)],
    async apply() {
      return { state: "OK", answer: `Removed skill ${name} on ${context.where}`, evidence: await send(false), next: `agent-core skills list${where(context)}` };
    },
  };
}
