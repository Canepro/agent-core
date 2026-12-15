// The admin API's skill routes (ADR 0079): the `GET /skills` report, and the added-skill pins an agent edit carries.
// Replies are checked whole: a report of another shape is `reply-invalid`, never an empty list. An added-skill edit is
// resolved against the report here, so every caller pins the same SHA-256 and refuses a stale or missing skill alike.

import { z } from "zod";
import { agentIdPattern } from "../agent-id.ts";
import { skillName, type SkillPinRef } from "../skill-package.ts";
import { maxReason } from "../skill-state.ts";
import { agentIdProblem, editView, Malformed, wordShape } from "./agent-views.ts";
import { writeProblem } from "./agents.ts";
import { type AdminClient, AdminError } from "./client.ts";

export const shaShape = /^[a-f0-9]{64}$/;
const ids = z.array(z.string().regex(wordShape));
const verdict = z.object({
  skill: z.string().regex(wordShape), state: z.enum(["ready", "ready-partial", "greyed", "needs-not-stated"]),
  reason: z.string().max(maxReason).regex(/^[^\p{C}\p{Zl}\p{Zp}]*$/u).optional(), uses: z.array(z.string().regex(/^[a-z0-9:-]+$/)),
});
export const added = z.object({
  name: z.string().regex(wordShape), sha256: z.string().regex(shaShape), notice: z.literal("shadowed-by-source").optional(),
  agents: z.array(verdict.omit({ skill: true }).extend({ id: z.string().regex(agentIdPattern), selected: z.boolean() })),
});
const report = z.object({
  addEnabled: z.boolean().optional(), added: z.array(added.extend({ revision: z.int().positive() })).default([]),
  commit: z.union([z.literal(""), z.string().regex(/^[a-f0-9]{40}$/)]), healthy: z.boolean(), teamPinned: z.boolean(), defaults: ids, names: ids,
  agents: z.array(z.object({ id: z.string().regex(agentIdPattern), selected: ids.nullable(), gone: ids, skills: z.array(verdict) })),
});

export async function readSkills(client: AdminClient) {
  const reply = await client.get(["skills"]);
  const parsed = report.safeParse(reply.body);
  if (!parsed.success) throw new AdminError("reply-invalid", { status: reply.status });
  const { names, agents, defaults, commit, added: packages } = parsed.data;
  if ((names.length === 0) !== (commit === "") || defaults.some((id) => !names.includes(id))
    || new Set(packages.map((one) => one.name)).size !== packages.length
    || agents.some(({ skills }) => skills.length !== names.length || skills.some((one, i) => one.skill !== names[i]))) {
    throw new AdminError("reply-invalid", { status: reply.status });
  }
  return parsed.data;
}

export const maxAddedSkills = 32;
const addedPinShape = z.strictObject({ name: z.string().regex(skillName), sha256: z.string().regex(shaShape) });
const addedPinsShape = z.array(addedPinShape).max(maxAddedSkills)
  .refine((items) => new Set(items.map((one) => one.name)).size === items.length);

const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

export interface SkillSpec { name: string; sha256?: string }
export interface SkillEdit { add?: SkillSpec[]; remove?: SkillSpec[]; replace?: SkillSpec[] }
/** An added-skill edit refused before any write, with a message safe to show: names and digests only. */
export class SkillEditRefused extends Error {}

/** Read the agent's editable subobjects and, when changing added skills, its stored addedSkills pins. */
export async function editAgent(client: AdminClient, id: string, needAdded: boolean) {
  const problem = agentIdProblem(id);
  if (problem !== undefined) throw new AdminError(problem);
  const { status, body } = await client.get(["agents", id]);
  let edited: ReturnType<typeof editView>;
  try { edited = editView(body, id); } catch (error) {
    if (error instanceof Malformed) throw new AdminError("reply-invalid", { status });
    throw error;
  }
  let addedSkills: SkillPinRef[] = [];
  if (needAdded && edited.view.source === "admin") {
    const rawAdded = record(record(body)["agent"])["addedSkills"];
    if (rawAdded !== undefined) {
      const parsed = addedPinsShape.safeParse(rawAdded);
      if (!parsed.success) throw new AdminError("reply-invalid", { status });
      addedSkills = parsed.data;
    }
  }
  return { ...edited, addedSkills };
}

/** Resolve added-skill assign/unassign/replace edits against GET /skills while preserving unrelated pins. */
export async function resolveSkillEdit(client: AdminClient, id: string, source: string, existing: readonly SkillPinRef[], edit: SkillEdit) {
  if (source === "file") throw new SkillEditRefused(writeProblem("agent-owned-by-file"));
  if (source === "page") throw new SkillEditRefused(writeProblem("agent-owned-by-page"));
  const needsCatalogue = (edit.add?.length ?? 0) > 0 || (edit.replace?.length ?? 0) > 0;
  const catalogue = needsCatalogue ? await readSkills(client) : undefined;
  const resolvePin = (spec: SkillSpec): { pin: SkillPinRef; shadowed: boolean } => {
    const pkg = catalogue?.added.find((one) => one.name === spec.name);
    if (!pkg) {
      if (catalogue?.names.includes(spec.name)) {
        throw new SkillEditRefused(`${spec.name} is a deployment source skill, not an added skill package; use --skills instead.`);
      }
      throw new SkillEditRefused(catalogue?.addEnabled === false
        ? `Added skill ${spec.name} is not available because added skills are disabled on this engine.`
        : `Added skill ${spec.name} is not available on this engine.`);
    }
    if (spec.sha256 !== undefined && spec.sha256 !== pkg.sha256) {
      throw new SkillEditRefused(`Added skill ${spec.name} is stale: expected SHA-256 ${spec.sha256}, but the engine has ${pkg.sha256}.`);
    }
    return { pin: { name: pkg.name, sha256: pkg.sha256 }, shadowed: pkg.notice === "shadowed-by-source" };
  };
  const label = (pin: SkillPinRef, shadowed = false) => `${pin.name} · SHA-256 ${pin.sha256}${shadowed ? " · shadowed-by-source" : ""}`;
  if (edit.replace !== undefined) {
    const resolved = edit.replace.map(resolvePin);
    const lines = resolved.length === 0 ? ["replace added skills: none"] : resolved.map((one) => `replace added skill: ${label(one.pin, one.shadowed)}`);
    return { addedSkills: resolved.map((one) => one.pin), lines };
  }
  const lines: string[] = [];
  let next = [...existing];
  const touched = new Set<string>();
  for (const spec of edit.remove ?? []) {
    const found = next.find((one) => one.name === spec.name);
    if (!found) throw new SkillEditRefused(`Added skill ${spec.name} is not assigned to agent ${id}.`);
    if (spec.sha256 !== undefined && spec.sha256 !== found.sha256) {
      throw new SkillEditRefused(`Added skill ${spec.name} on agent ${id} is stale: expected SHA-256 ${spec.sha256}, but the agent has ${found.sha256}.`);
    }
    next = next.filter((one) => one.name !== spec.name);
    touched.add(spec.name);
    lines.push(`remove skill: ${label(found)}`);
  }
  for (const spec of edit.add ?? []) {
    const { pin, shadowed } = resolvePin(spec);
    next = [...next.filter((one) => one.name !== pin.name), pin];
    touched.add(pin.name);
    lines.push(`add skill: ${label(pin, shadowed)}`);
  }
  if (next.length > maxAddedSkills) throw new SkillEditRefused(`An agent can have at most ${String(maxAddedSkills)} added skills.`);
  const kept = next.filter((one) => !touched.has(one.name));
  if (kept.length > 0) lines.push(`keep added skills: ${kept.map((one) => one.name).join(", ")}`);
  return { addedSkills: next, lines };
}
