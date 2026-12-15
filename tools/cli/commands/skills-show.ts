import { skillUnion } from "../../../service/team.ts";
import type { Context } from "../catalogue.ts";
import { type Answer, Problem } from "../output.ts";
import { teamOf, driverOf } from "../shared.ts";

export async function run(context: Context): Promise<Answer> {
  const pin = teamOf(context).skills;
  const deployed = (await driverOf(context).show()).health;
  if (deployed === undefined) throw new Problem("ERROR", `/healthz is unreadable on ${context.where}`);
  // A team without skills.json leaves the choice to the deployment's skills source (AGENT_CORE_SKILLS_DIR).
  if (pin === undefined) {
    const evidence = [`pinned by the skills source`, `deployed ${deployed.skillsCommit ?? "none"} · ${String(deployed.skills ?? 0)} skills loaded`];
    if (deployed.skillsCommit === undefined) return { state: "OK", answer: `${context.where} runs no skills: its skills source is empty`, evidence };
    return { state: "OK", answer: `${context.where} runs the skills its skills source holds at ${deployed.skillsCommit.slice(0, 7)}`, evidence };
  }
  if (deployed.skillsCommit === undefined) throw new Problem("ERROR", `/healthz is unreadable on ${context.where}`);
  const evidence = [`pinned ${pin.commit} · ${String(skillUnion(pin).length)} skills`, `deployed ${deployed.skillsCommit} · ${String(deployed.skills ?? 0)} skills loaded`];
  if (deployed.skillsCommit !== pin.commit) return { state: "ATTENTION", answer: `${context.where} runs skills ${deployed.skillsCommit.slice(0, 7)}, and the pin is ${pin.commit.slice(0, 7)}`, evidence };
  return { state: "OK", answer: `${context.where} runs the pinned skills ${pin.commit.slice(0, 7)}`, evidence };
}
