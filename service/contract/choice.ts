import { createHash } from "node:crypto";

/** App-owned settings snapshot, never supplied by chat text or a button. */
export interface ChoiceLists { toolsOff: readonly string[]; skillsOff: readonly string[]; extraSkills: readonly string[] }
export interface Choice extends ChoiceLists { fingerprint: string; observedAt: string }

export const emptyChoice: ChoiceLists = { toolsOff: [], skillsOff: [], extraSkills: [] };
export const choiceFields = ["toolsOff", "skillsOff", "extraSkills"] as const;

/** Sets have a canonical order; saving the same ids in another order is the same choice. */
export function checkedLists(value: unknown): ChoiceLists {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("settings unavailable");
  const input = value as Record<string, unknown>;
  return Object.fromEntries(choiceFields.map((field) => {
    const list = input[field];
    const pattern = field === "toolsOff" ? /^[a-z][a-z0-9_]{0,63}$/ : /^[a-z0-9][a-z0-9-]{0,63}$/;
    if (!Array.isArray(list) || list.length > 128 || list.some((id: unknown) => typeof id !== "string" || !pattern.test(id)) || new Set(list).size !== list.length) throw new Error("settings unavailable");
    return [field, [...list as string[]].sort()];
  })) as unknown as ChoiceLists;
}

export function fingerprint(lists: ChoiceLists): string {
  const checked = checkedLists(lists);
  return createHash("sha256").update(JSON.stringify(choiceFields.map((field) => checked[field]))).digest("hex");
}
