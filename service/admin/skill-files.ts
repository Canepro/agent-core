import { createHash } from "node:crypto";
import { constants, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { skillLimits, skillName, skillSegment, type SkillFile, type SkillPinRef } from "../skill-package.ts";
import { verifyWorkspaceMount } from "../workspace/config.ts";

export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const shaPattern = /^[a-f0-9]{64}$/;

/** An explicit root must already exist. Only the reserved workspace child may be created here. */
export function addedSkillsDir(raw: string | undefined, workspace: string | undefined, separate: (string | undefined)[]): string | undefined {
  const explicit = raw === "" ? undefined : raw;
  const base = workspace === "" ? undefined : workspace;
  if (explicit === undefined && base === undefined) return undefined;
  const invalid = new Error("setting-invalid: TOKEN_AGENT_SKILLS_ADDED_DIR");
  try {
    const reserved = base === undefined ? undefined : join(realpathSync(base), "_skills");
    const path = explicit ?? reserved;
    if (path === undefined || !isAbsolute(path)) throw invalid;
    if (explicit === undefined && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
    verifyWorkspaceMount(resolve(path));
    const root = realpathSync(path);
    const inside = (a: string, b: string) => !relative(a, b).split("/").includes("..");
    for (const dir of [...separate, root === reserved ? undefined : base]) {
      if (!dir) continue;
      const real = lstatSync(dir, { throwIfNoEntry: false }) ? realpathSync(dir) : resolve(dir);
      if (inside(real, root) || inside(root, real)) throw invalid;
    }
    return root;
  } catch { throw invalid; }
}

export interface Manifest extends SkillPinRef { files: { path: string; sha256: string }[]; bytes: number }

function checkedDirectory(root: string, doc: Manifest): string {
  const invalid = new Error("skill-invalid");
  if (!skillName.test(doc.name) || !shaPattern.test(doc.sha256) || doc.files.length > skillLimits.entries ||
      doc.bytes < 1 || doc.bytes > skillLimits.total) throw invalid;
  const seen = new Set<string>();
  for (const file of doc.files) {
    const parts = file.path.split("/");
    if (!shaPattern.test(file.sha256) || seen.has(file.path) || parts.length >= skillLimits.depth ||
        !parts.every((part) => skillSegment.test(part))) throw invalid;
    seen.add(file.path);
  }
  if (!seen.has("SKILL.md")) throw invalid;
  return join(root, doc.name, doc.sha256);
}

const limit = (path: string) => path === "SKILL.md" ? skillLimits.markdown : skillLimits.file;

/** Check every parent without following a link, including on recovery and reuse of the same zip. */
export async function verifyFiles(root: string, doc: Manifest): Promise<void> {
  const dir = checkedDirectory(root, doc);
  for (const path of [root, dirname(dir), dir]) verifyWorkspaceMount(path);
  let total = 0;
  for (const file of doc.files) {
    const parts = file.path.split("/");
    let parent = dir;
    for (const part of parts.slice(0, -1)) { parent = join(parent, part); verifyWorkspaceMount(parent); }
    const handle = await open(join(dir, file.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      total += stat.size;
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o644 ||
        stat.size > limit(file.path) || total > skillLimits.total || digest(await handle.readFile()) !== file.sha256) throw new Error("skill-invalid");
    } finally { await handle.close(); }
  }
  if (total !== doc.bytes) throw new Error("skill-invalid");
}

export async function installFiles(root: string, doc: Manifest, files: SkillFile[]): Promise<void> {
  verifyWorkspaceMount(root);
  const dest = checkedDirectory(root, doc), parent = dirname(dest);
  if (files.length !== doc.files.length || files.reduce((sum, file) => sum + file.bytes.length, 0) !== doc.bytes) throw new Error("skill-invalid");
  for (const [index, { path, bytes }] of files.entries()) {
    const expected = doc.files[index];
    if (expected === undefined) throw new Error("skill-invalid");
    if (path !== expected.path || bytes.length > limit(path) || digest(bytes) !== expected.sha256) throw new Error("skill-invalid");
  }
  await mkdir(parent, { mode: 0o700, recursive: true });
  verifyWorkspaceMount(parent);
  if (lstatSync(dest, { throwIfNoEntry: false })) return verifyFiles(root, doc);
  const temp = await mkdtemp(join(parent, ".install-"));
  try {
    for (const { path, bytes } of files) {
      const target = join(temp, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
      try { await handle.writeFile(bytes); await handle.chmod(0o644); } finally { await handle.close(); }
    }
    await chmod(temp, 0o700);
    await rename(temp, dest);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

/** Only the dedicated root's own version trees and interrupted stages are eligible. */
export async function sweepSkills(root: string, retained: (name: string, sha: string) => boolean): Promise<void> {
  verifyWorkspaceMount(root);
  const cutoff = Date.now() - 3_600_000;
  for (const name of await readdir(root)) {
    if (!skillName.test(name)) continue;
    const parent = join(root, name);
    verifyWorkspaceMount(parent);
    for (const sha of await readdir(parent)) {
      if (!shaPattern.test(sha) && !/^\.install-[A-Za-z0-9]{6}$/.test(sha)) continue;
      const dir = join(parent, sha), stat = await lstat(dir);
      if (stat.isDirectory() && stat.uid === process.getuid?.() && stat.mtimeMs < cutoff && !retained(name, sha)) {
        await rm(dir, { recursive: true });
      }
    }
  }
}
