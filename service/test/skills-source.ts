import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkills, readSource } from "../skills.ts";
import { skillUnion, type Team } from "../team.ts";

/**
 * A deployment's skills source (skills.ts) in a throwaway folder: one SKILL.md per skill with these `metadata` lines,
 * (and this description, when given), and the sidecar beside them; read as start-up reads it, onto `team`. The caller removes `dir`. Synthetic throughout.
 */
export async function skillsSource(team: Team, skills: Readonly<Record<string, readonly string[]>>, sidecar: Record<string, unknown> = {}, requireStatedNeeds = false, descriptions: Readonly<Record<string, string>> = {}): Promise<{ team: Team; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "skills-source-"));
  for (const [name, metadata] of Object.entries(skills)) {
    mkdirSync(join(dir, "skills", name), { recursive: true });
    const meta = metadata.length === 0 ? "" : `metadata:\n${metadata.map((line) => `  ${line}`).join("\n")}\n`;
    writeFileSync(join(dir, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${JSON.stringify(descriptions[name] ?? `A synthetic skill called ${name}.`)}\n${meta}---\n\nFollow the synthetic steps.\n`);
  }
  writeFileSync(join(dir, "skills-needs.json"), JSON.stringify(sidecar));
  const pin = readSource(dir);
  if (pin === undefined) throw new Error("no skills source");
  const loaded = await loadSkills(dir, skillUnion(pin), undefined, requireStatedNeeds);
  return { team: { ...team, skills: pin, skillCatalogue: loaded.catalogue }, dir };
}
