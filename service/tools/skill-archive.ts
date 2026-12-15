import { collectSkillForPublish } from "@mastra/core/workspace";
import { validateSkillContent } from "@mastra/core/skills";
import { type SkillArchiveRefusal, type SkillFile, skillLimits, skillName, skillSegment } from "../skill-package.ts";
import { needsOf, type SkillNeeds } from "../skill-state.ts";
import { zipEntries } from "./archive.ts";
import { containsSecretShape } from "./secret-shapes.ts";

export type SkillArchiveResult = { format: "skill"; name: string; files: SkillFile[]; needs: SkillNeeds } | { error: SkillArchiveRefusal };
export type SkillArchive = { format: "skill"; name: string; files: SkillFile[]; needs: SkillNeeds } | { error: string };

const utf8 = new TextDecoder("utf-8", { fatal: false });
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/** Worker only. No files, frontmatter or parser diagnostics leave a refusal. */
export async function skillArchive(bytes: Uint8Array): Promise<SkillArchiveResult> {
  const refused: { error: SkillArchiveRefusal } = { error: "skill-archive-refused" };
  const files: SkillFile[] = [];
  const seen = new Set<string>();
  let name: string | undefined;
  let left: number = skillLimits.total;
  try {
    if (bytes.length > skillLimits.wire) return refused;
    for (const entry of zipEntries(bytes, skillLimits.entries, true)) {
      const parts = entry.path.split("/");
      const root = parts.shift();
      if (!entry.regular || !root || !skillName.test(root) || (name !== undefined && root !== name)
        || !parts.length || parts.length >= skillLimits.depth || !parts.every((part) => skillSegment.test(part))) return refused;
      name = root;
      const path = parts.join("/");
      if (seen.has(path)) return refused;
      seen.add(path);
      const content = entry.unpack(Math.min(left, path === "SKILL.md" ? skillLimits.markdown : skillLimits.file));
      left -= content.length;
      files.push({ path, bytes: content });
    }
  } catch { return refused; }
  if (!name || containsSecretShape(name)) return refused;
  for (const { path, bytes } of files) {
    const parts = path.split("/");
    while (parts.length > 1) { parts.pop(); if (seen.has(parts.join("/"))) return refused; }
    if (containsSecretShape(path) || containsSecretShape(utf8.decode(bytes))) return { error: "skill-holds-secret" };
  }
  const invalid: { error: SkillArchiveRefusal } = { error: "skill-invalid" };
  const markdown = files.find((one) => one.path === "SKILL.md");
  if (!markdown) return invalid;
  try {
    const content = strictUtf8.decode(markdown.bytes);
    const checked = validateSkillContent({ content, directoryName: name });
    const metadata = checked.metadata?.["metadata"];
    if (typeof metadata === "object" && metadata !== null && Object.entries(metadata).some(([key, value]) =>
      (key === "needs" || key === "needs-better-with") && typeof value !== "string")) return { error: "skill-needs-invalid" };
    if (!checked.valid || checked.metadata?.["name"] !== name) return invalid;
    // Mastra exposes parseSkillSnapshotFromFiles through collectSkillForPublish. Project just SKILL.md
    // into that reader so it never builds a second tree of encoded attachments or touches the filesystem.
    const { snapshot } = await collectSkillForPublish({
      readdir: () => Promise.resolve([{ name: "SKILL.md", type: "file" as const }]),
      readFile: () => Promise.resolve(content),
      exists: () => Promise.resolve(true),
      stat: () => Promise.reject(new Error("skill-invalid")),
    }, name);
    if (snapshot.name !== name) return invalid;
    const needs = needsOf(snapshot.metadata, undefined);
    if (needs.refused || [...needs.needs, ...needs.betterWith].some((id) => !/^[a-z0-9][a-z0-9:._-]{0,127}$/.test(id))) return { error: "skill-needs-invalid" };
    return { format: "skill", name, files, needs };
  } catch { return invalid; }
}
