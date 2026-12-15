import { parseInstructions } from "./instruction-template.ts";
import { type EffectiveSet, isReadOnly } from "./capabilities.ts";
import type { ToolName } from "./tools/catalogue.ts";
import { voiceSection } from "./persona.ts";
import { skillUnion, type Team } from "./team.ts";

// The model's standing instructions: the team's own text from
// teams/<team>/instructions.md, then the voice section of the persona
// (ADR 0031). Judgment about a ticket, a customer or an investigation
// belongs to the skills; this text only says how to work here.

/** Every team's last section: questions about the bot itself go to about_me (#220). */
export const aboutYourself = "## About yourself\n\nWhen someone asks about you, such as how to ask you, what you can read or do, your version, what changed in your recent releases, or whether something about you works now, call about_me and answer from its facts. They come from the release that is running, so they are current. When they do not cover the question, say so instead of guessing.\n\nWhen someone asks what another bot on this workspace is for, call about_me and answer from otherBots in one line: what that bot answers and how to ask it. When otherBots does not list it, say in one full sentence that you don't know that bot.\n\nAn answer that comes only from about_me has no Sources list: about_me describes you, and it is not a source to cite. Leave the list out instead of writing that there is no source.";

/**
 * `filesReach` is how far the agent's working files reach for this run (token-agent/host.ts); absent, it keeps none.
 * `connectorActions` is whether a connector tool on it may change something in a connected system now, behind its
 * approval card (ADR 0072 P3); such an agent is never told, and never says, that it is read-only.
 */
export function instructions(team: Pick<Team, "instructions" | "persona"> & Partial<Pick<Team, "skills" | "instructionParts" | "skillCatalogue">>, today: string, set?: EffectiveSet, filesReach?: "none" | "thread" | "room", connectorActions = false, toolWords = ""): string {
  const unavailable = set === undefined || set.dropped.length === 0 ? "" : `\n\nSome configured capabilities are unavailable on this service. Mention this only when it limits the answer.`;
  return `${composeInstructions(team, set, filesReach, connectorActions).replaceAll("{{today}}", today)}${unavailable}${toolWords && `\n\n${toolWords}`}${skillNotice(team, set)}\n\n${voiceSection(team.persona)}\n\n${aboutYourself}`;
}

/** The pin bounds each id at 64 characters. Never copy a description or a verdict's administrative reason. */
function skillNotice(team: Partial<Pick<Team, "skills" | "skillCatalogue">>, set?: EffectiveSet): string {
  if (!set?.skillStates || !team.skillCatalogue) return "";
  const pinned = new Set([...skillUnion(team.skills), ...(set.addedSkills ?? [])]);
  const off = set.skillStates.filter(({ skill, state }) => state === "greyed" && pinned.has(skill) && team.skillCatalogue?.entries.has(skill));
  if (!off.length) return "";
  const shown = off.slice(0, 3).map(({ skill, missingCapability }) => missingCapability ? `${skill} (needs ${missingCapability})` : skill);
  if (off.length > shown.length) shown.push(`and ${off.length - shown.length} more`);
  return `\n\nUnavailable right now: ${shown.join(", ")}. If a request needs one of these, say briefly that you cannot do that part right now, then help with the rest.`;
}

/** Team-owned conditions, including inline clauses; never infer capabilities from prose. */
export function composeInstructions(team: Pick<Team, "instructions"> & Partial<Pick<Team, "skills" | "instructionParts">>, set?: EffectiveSet, filesReach?: "none" | "thread" | "room", connectorActions = false): string {
  const atom = (condition: string): boolean => {
    if (condition.startsWith("!")) return !atom(condition.slice(1));
    if (condition === "anySkills") return set === undefined || set.skills.length > 0;
    if (condition === "defaultSkills") return set === undefined || (set.skills.length === (team.skills?.skills.length ?? 0) && set.skills.every((id) => team.skills?.skills.includes(id)));
    if (condition === "reduced") return set?.reduced === true;
    // The same rule as about_me's access fact (capabilities.ts), so the prompt and about_me never disagree.
    if (condition === "readOnly") return isReadOnly(set?.tools ?? [], filesReach) && !connectorActions;
    if (condition === "files") return filesReach !== undefined && filesReach !== "none";
    if (condition === "connectorActions") return connectorActions;
    if (condition.startsWith("tool:")) return set === undefined || set.tools.includes(condition.slice(5) as ToolName);
    if (condition.startsWith("skill:")) return set === undefined || set.skills.includes(condition.slice(6));
    throw new Error("instructions have an unknown capability condition");
  };
  const stack: boolean[] = [true];
  let result = "";
  for (const part of team.instructionParts ?? parseInstructions(team.instructions)) {
    if (part.kind === "text") { if (stack.every(Boolean)) result += part.text; }
    else if (part.kind === "if") stack.push(part.condition.some((group) => group.every(atom)));
    else if (part.kind === "else") stack[stack.length - 1] = !stack.at(-1);
    else stack.pop();
  }
  return result.trim().replaceAll("{{skillIds}}", set?.skills.join(", ") ?? "");
}
