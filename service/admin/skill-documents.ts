import { randomUUID } from "node:crypto";
import { z } from "zod";
import { skillArchiveRefusals, skillLimits, skillName, type SkillPinRef } from "../skill-package.ts";
import { maxDeclaredNeeds, type SkillNeeds } from "../skill-state.ts";
import { identifier, type Queryable } from "../token-agent/state.ts";
import { unpack } from "../tools/unpack.ts";
import { ChangeRefused, type ChangeRequest, type ChangeResult, type Coordinator, type DocumentSpec } from "./coordinator.ts";
import { digest, installFiles, shaPattern, sweepSkills, verifyFiles } from "./skill-files.ts";
import { insertAudit, type AdminStore } from "./store.ts";

export const addedPin = z.strictObject({ name: z.string().regex(skillName), sha256: z.string().regex(shaPattern) });
const needs = z.array(z.string().max(128)).max(maxDeclaredNeeds);
const document = addedPin.extend({
  files: z.array(z.strictObject({ path: z.string(), sha256: z.string().regex(shaPattern) })).min(1).max(skillLimits.entries),
  bytes: z.int().min(1).max(skillLimits.total), needs, betterWith: needs, stated: z.boolean(),
  origin: z.strictObject({ surface: z.string(), auditId: z.uuid() }), addedAt: z.string(),
});
type Document = z.infer<typeof document>;
export interface PublishedSkill extends Document { revision: number }
type Handoff = Pick<ChangeRequest, "caller" | "condition">;
const key = (name: string) => `skill:${name}`;
const empty = z.strictObject({});
const invalid = { ok: false, code: "skill-invalid" } as const;
const permanentRefusals: ReadonlySet<string> = new Set(skillArchiveRefusals);

export function skillDocuments(root: string | undefined, source: readonly string[], requireStatedNeeds: boolean) {
  const live = new Map<string, PublishedSkill>();
  const retained = new Set<WeakRef<PublishedSkill>>();
  const pending = new Set<string>();
  let cleaning: Promise<void> = Promise.resolve();
  const spec = (name: string): DocumentSpec => ({
    name: key(name), kind: "skill", namespace: "skill", key: name,
    prepare(payload) {
      const parsed = document.safeParse(payload);
      return (parsed.success && parsed.data.name === name) || empty.safeParse(payload).success ? { ok: true, payload } : invalid;
    },
    async publish({ payload, revision }) {
      if (empty.safeParse(payload).success) { live.delete(name); return { outcome: "applied" }; }
      const parsed = document.safeParse(payload);
      if (!parsed.success || parsed.data.name !== name || !root) return { outcome: "refused", code: "skill-invalid" };
      await verifyFiles(root, parsed.data);
      const item = { ...parsed.data, revision };
      live.set(name, item);
      retained.add(new WeakRef(item));
      pending.delete(item.sha256);
      return { outcome: "applied" };
    },
  });
  return {
    root, requireStatedNeeds,
    async load(db: Queryable, schema: string) {
      const { rows } = await db.query(`select e.entry_key, e.payload_json, e.revision, g.payload_json as good
        from ${identifier(schema)}.admin_config_entries e left join ${identifier(schema)}.admin_config_entries g
        on g.namespace = 'skill' and g.entry_key = e.entry_key || '@good'
        where e.namespace = 'skill' and e.entry_key not like '%@%'`);
      const specs = [];
      for (const row of rows) {
        const name = String(row["entry_key"]);
        if (!skillName.test(name)) throw new Error("skill-invalid");
        specs.push(spec(name));
        const saved = document.safeParse(row["payload_json"]);
        if (saved.success) pending.add(saved.data.sha256);
        // The host builds its first generation before the coordinator connects. Only matching good rows qualify.
        const good = z.object({ revision: z.int(), payload: document }).safeParse(row["good"]);
        if (root && saved.success && good.success && good.data.revision === Number(row["revision"]) &&
            good.data.payload.name === name && saved.data.sha256 === good.data.payload.sha256) {
          const item = { ...good.data.payload, revision: good.data.revision };
          try { await verifyFiles(root, item); } catch { continue; }
          live.set(name, item);
          retained.add(new WeakRef(item));
        }
      }
      return specs;
    },
    resolve(pin: SkillPinRef) {
      const item = live.get(pin.name);
      return item?.sha256 === pin.sha256 ? item : undefined;
    },
    list: () => [...live.values()].sort((a, b) => a.name.localeCompare(b.name)),
    shadowed: (name: string) => source.includes(name),
    sweep() {
      if (root) cleaning = cleaning.then(() => sweepSkills(root, (name, sha) => {
        for (const ref of retained) if (!ref.deref()) retained.delete(ref);
        return live.get(name)?.sha256 === sha || pending.has(sha) || [...retained].some((ref) => ref.deref()?.sha256 === sha);
      })).catch(() => undefined);
      return cleaning;
    },
    async add(coordinator: Coordinator, store: AdminStore, handoff: Handoff, bytes: Uint8Array, dryRun: boolean): Promise<ChangeResult & { skill?: SkillPinRef & SkillNeeds }> {
      if (!root) return { ok: false, status: 409, code: "skills-add-disabled" };
      const archive = await unpack({ bytes, skill: true });
      if ("error" in archive) {
        if (!permanentRefusals.has(archive.error)) return { ok: false, status: 503, code: "skill-check-unavailable" };
        await store.withFence((tx) => insertAudit(tx, store.schema, { auditId: randomUUID(), actor: handoff.caller.by, surface: handoff.caller.surface,
          target: "skill", key: "_archive", action: "skill-add", outcome: "refused", reason: archive.error }));
        return { ok: false, status: 400, code: archive.error };
      }
      const { name, files } = archive;
      const skill = { name, sha256: digest(bytes), ...archive.needs };
      const manifest = { ...skill, files: files.map(({ path, bytes }) => ({ path, sha256: digest(bytes) })),
        bytes: files.reduce((sum, file) => sum + file.bytes.length, 0) };
      const result = await coordinator.change({
        ...handoff, document: key(name), skillSpec: spec(name), action: "skill-add", dryRun,
        next: (current, { auditId }) => {
          if (source.includes(name)) throw new ChangeRefused("skill-name-taken", 409, { audited: true });
          if (current !== undefined && !empty.safeParse(current).success) throw new ChangeRefused("already-exists");
          return { ...manifest, origin: { surface: handoff.caller.surface, auditId }, addedAt: new Date().toISOString() };
        },
        async stage() {
          pending.add(skill.sha256);
          await cleaning;
          try { await installFiles(root, manifest, files); } catch { throw new ChangeRefused("skill-storage-unavailable", 503); }
        },
      }).finally(() => { pending.delete(skill.sha256); });
      return result.ok ? { ...result, skill } : result;
    },
    async remove(coordinator: Coordinator, handoff: Handoff, name: string, ifRevision: number, dryRun: boolean) {
      if (!live.has(name)) return { ok: false, status: 409, code: source.includes(name) ? "skill-from-source" : "skill-not-added" } as const;
      const affected = new Set<string>();
      const result = await coordinator.change({
        ...handoff, document: key(name), action: "skill-remove", ifRevision, dryRun,
        next: (current) => {
          if (!document.safeParse(current).success) throw new ChangeRefused("skill-not-added");
          return {};
        },
        unpin: (id, value) => {
          const payload = value as { addedSkills?: SkillPinRef[] } | undefined;
          if (!payload?.addedSkills?.some((one) => one.name === name)) return undefined;
          affected.add(id);
          return { ...payload, addedSkills: payload.addedSkills.filter((one) => one.name !== name) };
        },
      });
      return result.ok ? { ...result, affected: [...affected] } : result;
    },
  };
}
export type SkillDocuments = ReturnType<typeof skillDocuments>;
