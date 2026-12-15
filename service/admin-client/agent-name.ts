import { agentIdPattern, dynamicAgentIdPattern } from "../agent-id-pattern.ts";

/** A display name as a person types it after /agent: lower case, each run of other characters one dash. */
export const nameSlug = (name: string | undefined): string =>
  (name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const cut = (base: string, suffix: string): string => base.slice(0, 41 - suffix.length).replace(/-+$/, "") + suffix;

/**
 * Up to `count` agent ids to try, in order, for an agent made from a name: its slug, then the slug with -2, -3 and so
 * on, each cut to the id's 41 characters. An id in the Agents page's space (dyn- then letters and digits) gets -agent
 * added, which takes it out: Dyn 7 gives dyn-7-agent, Dyn gives dyn then dyn-2-agent. Empty when the name has no
 * letter or digit. The engine still decides: it refuses an id that is reserved, taken or retired.
 */
export function idsFromName(name: string, count: number): string[] {
  const base = nameSlug(name);
  const ids: string[] = [];
  if (base === "") return ids;
  for (let n = 1; n <= count; n += 1) {
    const suffix = n === 1 ? "" : `-${String(n)}`;
    const id = cut(base, suffix);
    const outside = dynamicAgentIdPattern.test(id) ? cut(base, `${suffix}-agent`) : id;
    if (agentIdPattern.test(outside) && !dynamicAgentIdPattern.test(outside) && !ids.includes(outside)) ids.push(outside);
  }
  return ids;
}
