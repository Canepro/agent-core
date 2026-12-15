import type { PublishedSkill } from "./admin/skill-documents.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, relative } from "node:path";
import { skillLimits, skillName } from "./skill-package.ts";
import { requestCapabilities } from "./capabilities.ts";
import { maxSummary, needsOf, parseSidecar, plainText, readSourceJson, type SkillCatalogue, type SkillNeeds } from "./skill-state.ts";
import { checkedPin } from "./team.ts";
import { LocalSkillSource, type SkillSource, Workspace, type WorkspaceConfig } from "@mastra/core/workspace";
import type { SkillPin } from "./team.ts";

// The deployment's skills source (AGENT_CORE_SKILLS_DIR): a folder the image does not carry, filled per deployment, by
// a mounted host folder that `agent-core skills fetch` fills, or by the skills content image an init container copies.
// Mastra Workspace skills discover each one from <dir>/skills/<name>/SKILL.md. The folder's pin.json, when it has one,
// names its commit and which skills are pre-ticked; without one, every skill in it is offered unticked, versioned by a
// digest of its files. Each skill's needs come from its SKILL.md metadata or the sidecar <dir>/skills-needs.json
// (skill-state.ts).
// The workspace has no filesystem and no sandbox, so the agent gets only the
// skill, skill_search and skill_read tools: it can read skills but cannot
// write files or run commands. A token host composes the same skill options
// with a thread's files into one workspace per agent (service/workspace/).

/** The pin `skills fetch` copied next to the skills it fetched. */
export function readPin(dir: string): SkillPin {
  return checkedPin(readSourceJson(join(dir, "pin.json"), "pin.json"));
}

/**
 * The largest file a skill may hold. The biggest in Rocket.Chat's skills is about 413 KiB, so 2 MiB leaves room while
 * keeping one file from filling the engine's memory. A skill holding a larger file is refused (`file-over-limit`):
 * the source's digest reads and hashes its other files up to 2 MiB but never the oversized one, and Mastra never
 * loads the skill.
 */
export const maxSkillFile = skillLimits.file;

/** The skill folders under <dir>/skills, and those holding a file over maxSkillFile, found by lstat without reading. */
function skillFolders(dir: string): { names: string[]; oversized: ReadonlySet<string> } {
  const folder = join(dir, "skills");
  if (!existsSync(folder)) return { names: [], oversized: new Set() };
  const names = readdirSync(folder).filter((name) => lstatSync(join(folder, name)).isDirectory()).sort();
  const oversized = new Set<string>();
  const walk = (path: string, skill: string): void => {
    const info = lstatSync(path);
    if (info.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name), skill);
    else if (info.isFile() && info.size > maxSkillFile) oversized.add(skill);
  };
  for (const name of names) walk(join(folder, name), name);
  return { names, oversized };
}

/**
 * The source's pin, after reading every file it holds so an unreadable one cannot pass preflight (a file over
 * maxSkillFile is counted by its size, never read), or undefined for a source with no skills. A pin.json names its commit and its pre-ticked skills; without one, every skill folder is
 * offered unticked and the version is a SHA-1 of its files.
 */
export function readSource(dir: string): SkillPin | undefined {
  const folder = join(dir, "skills");
  if (!existsSync(folder)) {
    if (existsSync(join(dir, "pin.json"))) throw new Error("the skills source has a pin but no skills folder");
    return undefined;
  }
  const digest = createHash("sha1");
  const readTree = (path: string): void => {
    const info = lstatSync(path);
    if (info.isDirectory()) for (const name of readdirSync(path).sort()) readTree(join(path, name));
    else if (info.isFile() && info.size > maxSkillFile) digest.update(`${relative(folder, path)}\0${String(info.size)}\0`);
    else if (info.isFile()) digest.update(`${relative(folder, path)}\0`).update(readFileSync(path)).update("\0");
    else throw new Error("unsupported skill entry");
  };
  readTree(folder);
  if (existsSync(join(dir, "pin.json"))) return readPin(dir);
  const names = readdirSync(folder).filter((name) => lstatSync(join(folder, name)).isDirectory()).sort();
  return names.length === 0 ? undefined : checkedPin({ repository: "local/skills", commit: digest.digest("hex"), skills: [], available: names });
}

/** The pinned skills as workspace options: read from <dir>, and in each run only the skills its capabilities name. */
export type SkillOptions = Pick<WorkspaceConfig, "skillSource" | "skills">;
function pinnedSkills(dir: string, oversized: ReadonlySet<string>, log?: (line: Record<string, unknown>) => void): SkillOptions {
  // Mastra pins the resolver's path set in a request-scoped view shared by discovery, activation, search and every read.
  // A refused skill is never offered, whichever door named it.
  return { skillSource: new LocalSkillSource({ basePath: dir }), skills: ({ requestContext }) => requestCapabilities(requestContext, log).skills.filter((name) => !oversized.has(name)).map((name) => `skills/${name}`) };
}

export async function loadSkills(dir: string, expected: string[], log?: (line: Record<string, unknown>) => void, requireStatedNeeds = false): Promise<{ workspace: Workspace; names: string[]; options: SkillOptions; catalogue: SkillCatalogue }> {
  // Mastra reads each SKILL.md whole, so a skill holding a file over the cap is left out of discovery and refused.
  const folders = skillFolders(dir);
  const workspace = new Workspace({ id: "skills", name: "Pinned skills", skills: folders.names.filter((name) => !folders.oversized.has(name)).map((name) => `skills/${name}`), skillSource: new LocalSkillSource({ basePath: dir }) });
  await workspace.init();
  const listed = await workspace.skills?.list() ?? [];
  const names = [...listed.map((skill) => skill.name), ...folders.oversized].sort();
  // Discovery logs and skips a skill it cannot parse. Refuse to start
  // without one we pinned instead of answering without its judgment, and
  // with one we did not pin, which the team never chose.
  const missing = expected.filter((name) => !names.includes(name));
  if (missing.length > 0) throw new Error(`skills not discovered in ${dir}: ${missing.join(", ")}`);
  if (names.some((name) => !expected.includes(name))) throw new Error("the skills directory holds a skill the team does not pin");
  // Each skill's needs: its own metadata, else the sidecar (skill-state.ts).
  const sidecarFile = join(dir, "skills-needs.json");
  const sidecar = existsSync(sidecarFile) ? parseSidecar(readSourceJson(sidecarFile, "skills-needs.json")) : new Map<string, never>();
  const entries = new Map<string, { summary: string; needs: SkillNeeds }>([
    ...listed.map((skill) => [skill.name, { summary: plainText(skill.description, maxSummary), needs: needsOf(skill.metadata, sidecar.get(skill.name)) }] as const),
    ...[...folders.oversized].map((name) => [name, { summary: "", needs: { needs: [], betterWith: [], stated: true, refused: "file-over-limit" } }] as const),
  ]);
  const options = pinnedSkills(dir, folders.oversized, log);
  const scoped = new Workspace({ id: "skills", name: "Pinned skills", ...options });
  await scoped.init();
  return { workspace: scoped, names, options, catalogue: { entries, requireStatedNeeds } };
}

/**
 * One immutable generation. Mastra sees a folder ending in the skill's name. Only a selected version's
 * manifest maps that folder to disk. A missing added file never falls through to a same-named source.
 */
export function generationSkills(source: SkillOptions | undefined, root: string, pins: readonly PublishedSkill[]): SkillOptions {
  const added = new LocalSkillSource({ basePath: root });
  const held = new Map(pins.map((doc) => [doc.name, doc]));
  const locate = async (path: string) => {
    const [prefix, name, ...parts] = path.split("/");
    if (prefix !== "skills" || !name || parts.some((part) => !part || part === "." || part === "..")) throw new Error("skill-invalid");
    const doc = held.get(name);
    if (!doc) {
      if (!source?.skillSource || !skillName.test(name)) throw new Error("skill-invalid");
      return { source: source.skillSource, path, doc, file: undefined };
    }
    const sub = parts.join("/");
    const file = doc.files.find((one) => one.path === sub);
    if (sub && !file && !doc.files.some((one) => one.path.startsWith(sub + "/"))) throw new Error("skill-invalid");
    const target = join(name, doc.sha256, sub);
    if (await added.realpath(target) !== join(root, target)) throw new Error("skill-invalid");
    const stat = await lstat(join(root, target));
    if (stat.uid !== process.getuid?.() || (file
      ? !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o644 || stat.size > maxSkillFile
      : !stat.isDirectory() || (stat.mode & 0o022) !== 0)) throw new Error("skill-invalid");
    return { source: added, path: target, doc, file };
  };
  const skillSource: SkillSource = {
    async exists(path) {
      try { const item = await locate(path); return await item.source.exists(item.path); } catch { return false; }
    },
    async stat(path) { const item = await locate(path); return item.source.stat(item.path); },
    async readdir(path) {
      const item = await locate(path);
      const entries = await item.source.readdir(item.path);
      if (!item.doc) return entries;
      const prefix = path.split("/").slice(2).join("/");
      const allowed = new Set(item.doc.files.map((file) => file.path.split("/").slice(0, prefix ? prefix.split("/").length + 1 : 1).join("/")));
      return entries.filter((entry) => !entry.isSymlink && allowed.has(prefix ? prefix + "/" + entry.name : entry.name));
    },
    async readFile(path) {
      const item = await locate(path);
      if (item.doc && !item.file) throw new Error("skill-invalid");
      const contents = await item.source.readFile(item.path);
      if (item.file && createHash("sha256").update(contents).digest("hex") !== item.file.sha256) throw new Error("skill-invalid");
      return contents;
    },
  };
  const pinned = source?.skills;
  return { skillSource, skills: async (context) => {
    const names = requestCapabilities(context.requestContext).skills;
    const existing = typeof pinned === "function" ? await pinned(context) : [];
    return [...existing.filter((path) => !held.has(path.slice("skills/".length))), ...names.filter((name) => held.has(name)).map((name) => `skills/${name}`)];
  } };
}
