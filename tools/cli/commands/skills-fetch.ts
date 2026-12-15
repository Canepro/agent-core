// Copies the skills a pin names into <out>/skills/<name>, and the pin to
// <out>/pin.json: a skills source folder (AGENT_CORE_SKILLS_DIR) for a
// deployment's mounted folder or its skills content image (deploy/skills/).
// The pin is `--pin <file>`, such as /path/to/skills.json, whose
// sidecar skills-needs.json beside it is copied too, or a team folder's own
// skills.json. It checks out the pinned commit from a git source, so git's
// content addressing guarantees the files are exactly that commit's. The
// repository may be private: the source is a local clone, or a URL the
// caller's own git credentials can read. With no pin, <out> is left empty,
// for an engine that serves no skills (#89).

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { maxSourceJson, parseSidecar, readSourceJson } from "../../../service/skill-state.ts";
import { checkedPin, skillUnion, type SkillPin } from "../../../service/team.ts";
import type { Context } from "../catalogue.ts";
import { type Answer, Problem, Usage } from "../output.ts";
import { teamOf } from "../shared.ts";

/** Replaces `out` with an empty folder: the image of a team that pins no skills copies it and finds no pin. */
export function noSkills(out: string): void {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
}

/** Replaces `out` with the pinned skills, only once all of them are copied and checked; returns how many it copied. */
export function fetchSkills(pin: SkillPin, out: string, source = `https://github.com/${pin.repository}.git`, env = process.env, sidecar?: string, carryForward = false): number {
  pin = checkedPin(pin);
  let union = skillUnion(pin);
  const scratch = mkdtempSync(join(tmpdir(), "skills-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "advice.detachedHead=false", ...args], { cwd: scratch, env, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 }).toString().trim();
  const exit = (error: unknown) => { const status = (error as { status?: unknown }).status; return typeof status === "number" ? `exited ${String(status)}` : "failed without a code"; };
  /** Runs git; a failure is the source or the clone failing to read (credentials, network, access), never something missing. */
  const read = (step: string, ...args: string[]) => {
    try { return git(...args); } catch (error) { throw new Problem("ERROR", `The skills source is unreadable: git ${step} ${exit(error)}; check this machine's git credentials for it`); }
  };
  let paths = union.map((name) => `skills/${name}`);
  const stage = join(scratch, "out");
  try {
    read("clone", "clone", "--quiet", "--no-checkout", "--filter=blob:none", "--", source, "repo");
    // A blob-less clone holds every commit and tree on the source's branches and tags, so these
    // checks read only the clone; what is missing is known before any file is fetched.
    if (!read("rev-list", "-C", "repo", "rev-list", "--all").split("\n").includes(pin.commit)) {
      // A commit on no branch or tag may still be fetchable by its SHA.
      try { git("-C", "repo", "fetch", "--quiet", "--filter=blob:none", "origin", pin.commit); } catch (error) {
        throw new Problem("BLOCKED", `Commit ${pin.commit.slice(0, 12)} is on no branch or tag of the skills source, and fetching it by SHA failed (git ${exit(error)})`);
      }
    }
    if (read("cat-file", "-C", "repo", "cat-file", "-t", pin.commit) !== "commit") throw new Problem("BLOCKED", "The skills version must be a commit");
    const found = new Set(read("ls-tree", "-C", "repo", "ls-tree", "--name-only", pin.commit, "--", ...paths).split("\n"));
    const absent = union.filter((name) => !found.has(`skills/${name}`));
    // Only a version move can drop retired skills, and its plan names the losses before applying.
    if (carryForward && absent.length > 0 && absent.length < union.length) {
      const kept = (id: string) => !absent.includes(id);
      pin = { ...pin, skills: pin.skills.filter(kept), available: pin.available?.filter(kept) };
      union = skillUnion(pin);
      paths = union.map((name) => `skills/${name}`);
    } else if (absent.length > 0) throw new Problem("BLOCKED", `${String(absent.length)} of the ${String(union.length)} pinned skills are missing at ${pin.commit.slice(0, 12)}: ${absent.join(", ")}`);
    // Fetches the files themselves.
    read("checkout", "-C", "repo", "checkout", "--quiet", pin.commit, "--", ...paths);
    mkdirSync(join(stage, "skills"), { recursive: true });
    for (const name of union) {
      const from = join(scratch, "repo", "skills", name);
      if (!existsSync(join(from, "SKILL.md"))) throw new Problem("BLOCKED", `Skill ${name} has no SKILL.md at ${pin.commit.slice(0, 12)}`);
      // A symlink could point the skill reader outside the copied tree.
      cpSync(from, join(stage, "skills", name), { recursive: true, filter: (path) => {
        if (lstatSync(path).isSymbolicLink()) throw new Problem("BLOCKED", `Skill ${name} contains a symlink`);
        return true;
      } });
    }
    writeFileSync(join(stage, "pin.json"), `${JSON.stringify(pin, null, 2)}\n`);
    // The sidecar is checked here, so a bad one fails the build that fetches it rather than the engine that reads it.
    if (sidecar !== undefined && existsSync(sidecar)) {
      let needs: unknown;
      try { needs = readSourceJson(sidecar, "skills-needs.json"); parseSidecar(needs); } catch (error) { throw new Problem("BLOCKED", (error as Error).message); }
      // Compact, and held to the engine's own cap on the bytes written, so what passes here also passes at start.
      const text = `${JSON.stringify(needs)}\n`;
      if (Buffer.byteLength(text) > maxSourceJson) throw new Problem("BLOCKED", `skills-needs.json is larger than ${String(maxSourceJson)} bytes`);
      writeFileSync(join(stage, "skills-needs.json"), text);
    }
    // Only a complete, checked copy replaces what was there.
    rmSync(out, { recursive: true, force: true });
    mkdirSync(dirname(out), { recursive: true });
    cpSync(stage, out, { recursive: true });
    return union.length;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function run(context: Context): Promise<Answer> {
  const [outArg = ".skills", source] = context.args;
  // The out directory is deleted, and git would read a source starting with "-" as an option.
  if ([outArg, source].some((arg) => arg?.startsWith("-") === true)) throw new Usage("the out directory and the git source cannot start with -");
  const pinFile = typeof context.flags["pin"] === "string" ? resolve(context.flags["pin"]) : undefined;
  const pin = pinFile === undefined ? teamOf(context).skills : checkedPin(JSON.parse(readFileSync(pinFile, "utf8")));
  const out = resolve(outArg);
  if (pin === undefined) {
    noSkills(out);
    return Promise.resolve({ state: "OK", answer: `No pin names skills; ${out} is empty`, evidence: ["no skills.json"] });
  }
  const count = fetchSkills(pin, out, source, process.env, pinFile === undefined ? undefined : join(dirname(pinFile), "skills-needs.json"));
  return Promise.resolve({ state: "OK", answer: `Copied ${String(count)} skills at ${pin.commit.slice(0, 7)} to ${out}`, evidence: [`${pin.repository}@${pin.commit}`] });
}
