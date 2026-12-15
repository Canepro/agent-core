import type { SkillDocuments } from "./skill-documents.ts";
import type { SkillNeeds } from "../skill-state.ts";
import type { SkillPinRef } from "../skill-package.ts";
import { skillUnion } from "../team.ts";
import type { AdmittedEntries } from "../token-agent/admitted-entries.ts";
import type { tokenHost } from "../token-agent/host.ts";
import type { HostEntry } from "../token-agent/model.ts";
import { browserCleanupHeld, entrySkills, type ReachSettings, skillsGone } from "../token-agent/spec.ts";

export interface SkillsSource {
  settings: ReachSettings;
  entries: readonly HostEntry[];
  healthy: boolean;
  teamPinned?: boolean;
  admissions?: AdmittedEntries;
  host?: Pick<ReturnType<typeof tokenHost>, "toolHealth" | "filesReach"> & Partial<Pick<ReturnType<typeof tokenHost>, "browserState">>;
}

/** GET /skills (ADR 0079). Only ids, version, health and the engine's own verdicts leave the host. An omitted
 * selection inherits the defaults. Keep saved ids even while absent so a later version can restore them. */
export function skillsResponse(source: SkillsSource | undefined, packages?: SkillDocuments): Response {
  if (source === undefined) return Response.json({ error: "skills-unavailable" }, { status: 503 });
  const { settings, host } = source, { skills } = settings.team;
  const names = skillUnion(skills);
  const agents = source.entries.map((entry) => {
    const id = entry.agent.agentId;
    const withheld = host?.toolHealth(id)?.withheld.map((one) => one.tool);
    const standingHeld = browserCleanupHeld(host?.browserState?.(id));
    const verdicts = entrySkills(entry, settings, names, source.admissions?.for(entry), withheld, {
      files: host?.filesReach(id) ?? "none",
      ...(standingHeld ? { standingHeld } : {}),
    })
      .map(({ skill, state, reason, uses }) => ({ skill, state, ...(reason === undefined ? {} : { reason }), uses }));
    return { id, gone: skillsGone(entry.profile, skills), selected: entry.profile?.skills?.ids ?? null, skills: verdicts };
  });
  const added = packages?.list().map((doc) => ({
    ...addedView(source, packages, doc), files: doc.files.length, bytes: doc.bytes, revision: doc.revision,
    addedAt: doc.addedAt, origin: doc.origin,
  })) ?? [];
  return Response.json({ added, addEnabled: !!packages?.root, ...(!packages?.root && { enableWith: "TOKEN_AGENT_SKILLS_ADDED_DIR" }), commit: skills?.commit ?? "", defaults: skills?.skills ?? [], names, agents, healthy: source.healthy, teamPinned: source.teamPinned === true });
}

export function addedView(source: SkillsSource, packages: SkillDocuments, doc: SkillPinRef & SkillNeeds) {
  const { name, sha256, needs, betterWith, stated } = doc;
  const { settings, host } = source;
  const skillCatalogue = { entries: new Map([[name, { needs: doc, summary: "" }]]), requireStatedNeeds: packages.requireStatedNeeds };
  const agents = source.entries.map((entry) => {
    const id = entry.agent.agentId;
    const selected = entry.addedSkills?.some((pin) => pin.name === name && pin.sha256 === sha256) ?? false;
    const [verdict] = entrySkills(entry, { ...settings, team: { ...settings.team, skillCatalogue } }, [name], source.admissions?.for(entry),
      host?.toolHealth(id)?.withheld.map((one) => one.tool), {
        files: host?.filesReach(id) ?? "none", standingHeld: browserCleanupHeld(host?.browserState?.(id)),
      });
    return { id, selected, state: verdict?.state, reason: verdict?.reason, uses: verdict?.uses };
  });
  return { name, sha256, needs, betterWith, stated, agents, ...(packages.shadowed(name) && { notice: "shadowed-by-source" }) };
}
