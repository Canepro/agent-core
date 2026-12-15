import type { SkillVerdict } from "./skill-state.ts";
import { checkedLists, emptyChoice, type Choice, type ChoiceLists } from "./contract/choice.ts";
import type { Team } from "./team.ts";
import { skillUnion } from "./team.ts";
import { type ToolName, toolReaches } from "./tools/catalogue.ts";

export const capabilitiesKey = "agent-core-capabilities";
export interface EffectiveSet {
  tools: readonly ToolName[];
  skills: readonly string[];
  mode: "settings" | "legacy";
  choice: Choice | undefined;
  hostOff: readonly ToolName[];
  pageOff: { tools: readonly string[]; skills: readonly string[] };
  inactive: ChoiceLists;
  dropped: readonly string[];
  removed: { tools: readonly string[]; skills: readonly string[] };
  warnings: readonly { skill: string; tools: readonly ToolName[] }[];
  reduced: boolean;
  addedSkills?: readonly string[];
  shadowedSkills?: readonly string[];
  /** Each skill the agent names, judged for this answer (skill-state.ts); a greyed one is not in `skills`. */
  skillStates?: readonly SkillVerdict[] | undefined;
}

/** Intersection only. Category membership comes from this release, never from a saved list. */
export function effectiveSet(team: Team, choice?: Choice): EffectiveSet {
  const lists = choice === undefined ? emptyChoice : checkedLists(choice);
  const ceiling = [...team.tools, ...team.toolsOff];
  const defaults = team.skills?.skills ?? [], extras = team.skills?.available ?? [], union = skillUnion(team.skills);
  const tools = team.tools.filter((id) => !lists.toolsOff.includes(id));
  const skills = [...defaults.filter((id) => !lists.skillsOff.includes(id)), ...extras.filter((id) => lists.extraSkills.includes(id))];
  const removed = { tools: [] as ToolName[], skills: [] as string[] };
  const warnings: { skill: string; tools: ToolName[] }[] = [];
  for (const dependency of team.dependencies ?? []) {
    const missing = dependency.tools.filter((id) => !tools.includes(id));
    if (dependency.hard === true && (missing.length > 0 || !skills.includes(dependency.skill))) {
      for (const id of dependency.tools) if (tools.includes(id)) { tools.splice(tools.indexOf(id), 1); removed.tools.push(id); }
      if (skills.includes(dependency.skill)) { skills.splice(skills.indexOf(dependency.skill), 1); removed.skills.push(dependency.skill); }
    } else if (skills.includes(dependency.skill) && missing.length > 0) warnings.push({ skill: dependency.skill, tools: missing });
  }
  const snapshot = choice === undefined ? undefined : Object.freeze({ ...choice, toolsOff: Object.freeze([...choice.toolsOff]), skillsOff: Object.freeze([...choice.skillsOff]), extraSkills: Object.freeze([...choice.extraSkills]) });
  return Object.freeze({
    tools: Object.freeze(tools), skills: Object.freeze(skills), mode: choice === undefined ? "legacy" : "settings", choice: snapshot,
    hostOff: Object.freeze([...team.toolsOff]),
    pageOff: Object.freeze({ tools: Object.freeze(lists.toolsOff.filter((id) => ceiling.includes(id as ToolName))), skills: Object.freeze(lists.skillsOff.filter((id) => defaults.includes(id))) }),
    inactive: Object.freeze({ toolsOff: Object.freeze(lists.toolsOff.filter((id) => !ceiling.includes(id as ToolName))), skillsOff: Object.freeze(lists.skillsOff.filter((id) => !defaults.includes(id))), extraSkills: Object.freeze(lists.extraSkills.filter((id) => !extras.includes(id))) }),
    dropped: Object.freeze([...new Set([...lists.toolsOff.filter((id) => !ceiling.includes(id as ToolName)), ...[...lists.skillsOff, ...lists.extraSkills].filter((id) => !union.includes(id))])]),
    removed: Object.freeze({ tools: Object.freeze(removed.tools), skills: Object.freeze(removed.skills) }),
    warnings: Object.freeze(warnings.map((warning) => Object.freeze({ ...warning, tools: Object.freeze(warning.tools) }))),
    reduced: tools.length < ceiling.length || defaults.some((id) => !skills.includes(id)),
  });
}

/**
 * The one rule for whether an agent can change nothing: every tool it has reads only (catalogue.ts `writes`), and it
 * keeps no working files now (ADR 0070). about_me's access fact and the instructions' `readOnly` condition both ask it.
 */
export function isReadOnly(tools: readonly ToolName[], files?: "none" | "thread" | "room"): boolean {
  return tools.every((id) => toolReaches(id)?.writes === false) && (files === undefined || files === "none");
}

/** Status computes facts without recording a first use. */
export function capabilityFacts(set: EffectiveSet, firstUsedAt?: string): Record<string, unknown> {
  return { protocol: 2, mode: set.mode, fingerprint: set.choice?.fingerprint ?? null, observedAt: set.choice?.observedAt ?? null, firstUsedAt: firstUsedAt ?? null, savedBy: "not known to the app", tools: set.tools, skills: set.skills, pageOff: set.pageOff, hostOff: set.hostOff, inactive: set.inactive, dropped: set.dropped, removed: set.removed, warnings: set.warnings, probes: "deployment configuration; independent of page exclusions" };
}

const closedSet: EffectiveSet = Object.freeze({
  tools: Object.freeze([]), skills: Object.freeze([]), mode: "legacy", choice: undefined,
  hostOff: Object.freeze([]), pageOff: Object.freeze({ tools: Object.freeze([]), skills: Object.freeze([]) }),
  inactive: Object.freeze({ toolsOff: Object.freeze([]), skillsOff: Object.freeze([]), extraSkills: Object.freeze([]) }),
  dropped: Object.freeze([]), removed: Object.freeze({ tools: Object.freeze([]), skills: Object.freeze([]) }), warnings: Object.freeze([]), reduced: true,
});

/** A callback without the signed run's context has no authority to supply capabilities. */
export function requestCapabilities(context: { get(key: string): unknown } | undefined, log: (line: Record<string, unknown>) => void = (line) => { console.error(line); }): EffectiveSet {
  const set = context?.get(capabilitiesKey) as EffectiveSet | undefined;
  if (set !== undefined) return set;
  log({ event: "capability-context-missing" });
  return closedSet;
}
