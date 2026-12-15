import { createHash } from "node:crypto";
import { z } from "zod";
import { AdminError } from "../../../service/admin-client/client.ts";
import { packSkill } from "../../../service/admin-client/skill-package.ts";
import { added } from "../../../service/admin-client/skills.ts";
import type { Context } from "../catalogue.ts";
import { type Planned, Problem } from "../output.ts";
import { where } from "../shared.ts";
import { skillsClient } from "./skills-list.ts";

export async function plan(context: Context): Promise<Planned> {
  const client = await skillsClient(context);
  let folder;
  try { folder = packSkill(context.args[0] ?? ""); } catch (error) {
    const code = error instanceof Error ? error.message : "";
    throw new Problem("BLOCKED", code === "skill-holds-secret"
      ? "Check the skill for credentials before uploading it."
      : code === "skill-hidden-entry"
        ? "Remove hidden files or folders (entries starting with '.') from the skill folder before uploading it."
        : "Choose a readable skill folder with SKILL.md and regular files within the package limits.");
  }
  const { name, bytes, count } = folder, sha256 = createHash("sha256").update(bytes).digest("hex");
  const send = async (dryRun: boolean) => {
    const reply = await client.write("POST", ["skills"], { body: bytes, contentType: "application/zip", dryRun });
    const checked = z.object({ applied: z.literal(!dryRun), skill: added }).safeParse(reply.body);
    if (!checked.success || checked.data.skill.name !== name || checked.data.skill.sha256 !== sha256) throw new AdminError("reply-invalid");
    return checked.data.skill.agents.map((agent) => [agent.id, agent.state, agent.reason].filter(Boolean).join(" · "));
  };
  return {
    summary: `add skill ${name}`,
    lines: [`${name} · ${String(count)} files · SHA-256 ${sha256}`, "This text becomes instructions for every agent it is assigned to.", ...await send(true)],
    async apply() {
      const states = await send(false);
      return { state: "OK", answer: `Added skill ${name} on ${context.where}`, evidence: [sha256, ...states], next: `agent-core skills list${where(context)}` };
    },
  };
}
