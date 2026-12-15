import type { AdminClient } from "../../../service/admin-client/client.ts";
import { readSkills } from "../../../service/admin-client/skills.ts";
import type { Context } from "../catalogue.ts";
import { type Answer, Problem } from "../output.ts";
import { driverOf } from "../shared.ts";

export async function skillsClient(context: Context): Promise<AdminClient> {
  const admin = driverOf(context).admin;
  if (admin === undefined) throw new Problem("BLOCKED", "Choose a remote target with an admin listener");
  return admin();
}

export async function run(context: Context): Promise<Answer> {
  const { agents, names, defaults, commit, added: packages, addEnabled } = await readSkills(await skillsClient(context));
  const evidence = agents.flatMap(({ id, selected, skills, gone }) => [
    ...skills.map((one) => [id, one.skill, one.state, (selected ?? defaults).includes(one.skill) ? "selected" : "unticked", one.reason].filter(Boolean).join(" · ")),
    ...gone.map((skill) => `${id} · ${skill} · gone`),
    ...(skills.length + gone.length + packages.length === 0 ? [`${id}: no skills`] : []),
  ]);
  if (addEnabled === false) evidence.push("To add skills, set TOKEN_AGENT_SKILLS_ADDED_DIR on the host.");
  for (const item of packages) {
    evidence.push([item.name, "added", item.sha256, item.notice].filter(Boolean).join(" · "));
    for (const agent of item.agents) evidence.push([agent.id, item.name, agent.state, agent.selected ? "selected" : "unticked", agent.reason].filter(Boolean).join(" · "));
  }
  return { state: "OK", answer: `${context.where} · skills ${commit || "none"} · ${String(names.length + packages.length)} skills for ${String(agents.length)} agents`, evidence, rows: agents, added: packages };
}
