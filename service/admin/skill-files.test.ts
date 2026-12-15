import { RequestContext } from "@mastra/core/request-context";
import { Workspace } from "@mastra/core/workspace";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { capabilitiesKey, effectiveSet } from "../capabilities.ts";
import { generationSkills } from "../skills.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { addedSkillsDir, digest, installFiles } from "./skill-files.ts";

it("serves only the selected version and manifest, and keeps a greyed skill out of Mastra's request", async () => {
  const root = mkdtempSync(join(tmpdir(), "package-test-"));
  try {
    const dir = addedSkillsDir(undefined, root, [])!;
    const files = [
      { path: "SKILL.md", bytes: Buffer.from("---\nname: guide\ndescription: Look up a topic.\n---\n\nRead the reference.") },
      { path: "references/index.md", bytes: Buffer.from("Published index") },
    ];
    const pin = {
      name: "guide", sha256: "a".repeat(64), revision: 1, stated: false, needs: [], betterWith: [],
      origin: { surface: "api", auditId: "synthetic" }, addedAt: "", bytes: files.reduce((sum, file) => sum + file.bytes.length, 0),
      files: files.map(({ path, bytes }) => ({ path, sha256: digest(bytes) })),
    };
    await installFiles(dir, pin, files);
    writeFileSync(join(dir, "guide", pin.sha256, "references", "extra.md"), "Unpublished index");
    mkdirSync(join(dir, "guide", "b".repeat(64)));
    await expect(installFiles(dir, { ...pin, name: "../escape" }, files)).rejects.toThrow();
    await expect(installFiles(dir, pin, [{ ...files[0]!, path: "../outside" }])).rejects.toThrow();
    const workspace = new Workspace({ id: "skills", name: "Guide", ...generationSkills(undefined, dir, [pin]) });
    await workspace.init();
    const scoped = (skills: string[]) => {
      const requestContext = new RequestContext();
      requestContext.set(capabilitiesKey, { ...effectiveSet(tokenTestTeam()), skills });
      return workspace.skills?.getScoped?.({ requestContext });
    };
    const enabled = await scoped(["guide"]);
    expect(await enabled?.getReference("guide", "references/index.md")).toBe("Published index");
    expect(await enabled?.getReference("guide", "references/extra.md")).toBeNull();
    expect(await (await scoped([]))?.get("guide")).toBeNull();
    const other = join(root, "other");
    mkdirSync(other);
    symlinkSync(other, join(dir, "linked"));
    await expect(installFiles(dir, { ...pin, name: "linked" }, files)).rejects.toThrow();
    expect(() => addedSkillsDir(other, root, [])).toThrow("TOKEN_AGENT_SKILLS_ADDED_DIR");
  } finally { rmSync(root, { force: true, recursive: true }); }
});
