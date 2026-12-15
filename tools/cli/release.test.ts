import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packageTokenApp } from "../token-app/package.ts";
import { cleanup, cli, type Fixture, fixture, read, repo } from "./test/harness.ts";

// The release file: tools/release/build.ts bundles the CLI with teams/ and
// the relay app's manifest at the fixture's commit, and the tests run it from
// an empty folder with no checkout, as ADR 0033's release check does. self
// update gets its release from a fake gh. skills fetch runs from the checkout copy.

let f: Fixture;
let dist: string;
let file: string;
// The release file carries this checkout's version.txt; the fake latest release is one minor version on, so a release-please bump never changes what the test means.
const running = `v${readFileSync(join(repo, "version.txt"), "utf8").trim()}`;
const newer = running.replace(/^v(\d+)\.(\d+)\.\d+$/, (_all, major: string, minor: string) => `v${major}.${String(Number(minor) + 1)}.0`);
if (newer === running) throw new Error("version.txt is not X.Y.Z");
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

beforeAll(() => {
  f = fixture();
  dist = join(f.root, "dist");
  execFileSync(process.execPath, [join(f.checkout, "tools", "release", "build.ts"), dist], { cwd: f.checkout, stdio: "pipe" });
  mkdirSync(join(f.root, "empty"));
  file = join(f.root, "bin", "agent-core.js");
  mkdirSync(join(f.root, "bin"));
  copyFileSync(join(dist, "agent-core.js"), file);
  // Bundling TypeScript into the release file takes several seconds on a busy host.
}, 120_000);
afterAll(() => { cleanup(f); });

const run = (args: string[]) => cli(f, args, { entry: file, cwd: join(f.root, "empty") });

describe("the release files", () => {
  it("lists every file it attaches in SHA256SUMS: the CLI and the relay app zip the packager builds", () => {
    const relay = packageTokenApp();
    const zip = `${relay.manifest.nameSlug}_${relay.manifest.version}.zip`;
    const sums = readFileSync(join(dist, "SHA256SUMS"), "utf8").trim().split("\n").map((line) => line.split(/\s+/));
    expect(sums.map(([, name]) => name).sort()).toEqual(["agent-core.js", zip].sort());
    for (const [hash, name] of sums) expect(sha(join(dist, name ?? ""))).toBe(hash);
    expect(sha(join(dist, zip))).toBe(relay.sha256);
    expect(read(join(f.root, "notes.md"))).toContain(`agent-core app install --zip ${zip} --sha256 ${relay.sha256}`);
  });
});

describe("self version and self update", () => {
  it("names the running and latest versions with the person's gh login", async () => {
    writeFileSync(join(f.fake, "gh-latest"), `${running}\n`);
    const same = await run(["self", "version"]);
    expect(same.code).toBe(0);
    expect(same.stdout).toContain(`agent-core ${running} is the latest release`);
    writeFileSync(join(f.fake, "gh-latest"), `${newer}\n`);
    const behind = await run(["self", "version"]);
    expect(behind.code).toBe(1);
    expect(behind.stdout).toContain("Next      agent-core self update");
  });

  it("replaces nothing when the checksum does not match, and replaces the file when it does", async () => {
    writeFileSync(join(f.fake, "gh-latest"), `${newer}\n`);
    mkdirSync(join(f.fake, "release"), { recursive: true });
    const next = `#!/usr/bin/env node\nconsole.log('OK        agent-core ${newer}');\n`;
    writeFileSync(join(f.fake, "release", "agent-core.js"), next);
    writeFileSync(join(f.fake, "release", "SHA256SUMS"), `${"0".repeat(64)}  agent-core.js\n`);
    const before = sha(file);
    const planned = await run(["self", "update"]);
    expect(planned.code).toBe(0);
    expect(planned.stdout).toContain(`Plan only, nothing changed: update agent-core from ${running} to ${newer} on this machine`);
    const refused = await run(["self", "update", "--apply", "--yes"]);
    expect(refused.code).toBe(3);
    expect(refused.stdout).toContain("did not match SHA256SUMS; nothing replaced");
    expect(sha(file)).toBe(before);
    writeFileSync(join(f.fake, "release", "SHA256SUMS"), `${createHash("sha256").update(next).digest("hex")}  agent-core.js\n`);
    const updated = await run(["self", "update", "--apply", "--yes"]);
    expect(updated.code, updated.stdout).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(next);
    expect(read(join(f.fake, "gh.log"))).toContain(`release download ${newer} --repo Canepro/agent-core`);
  });

  it("answers BLOCKED from a checkout, which updates with git", async () => {
    const result = await cli(f, ["self", "update"]);
    expect(result.code).toBe(2);
  });
});

describe("skills fetch", () => {
  it("replaces the out folder with the team's pinned skills and its pin", async () => {
    const out = join(f.root, "work", "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "keep.txt"), "old\n");
    const result = await cli(f, ["skills", "fetch", "--team", "ledger", out, f.skills]);
    expect(result.code, result.stdout).toBe(0);
    expect(existsSync(join(out, "skills", "ledger-skill", "SKILL.md"))).toBe(true);
    expect(existsSync(join(out, "keep.txt"))).toBe(false);
    expect(JSON.parse(readFileSync(join(out, "pin.json"), "utf8"))).toMatchObject({ repository: "synthetic/skills", skills: ["ledger-skill"] });
  });

  it("fetches an available-only skill with empty defaults, copies its category and refuses a missing available skill before replacing output", async () => {
    const g = fixture();
    try {
      const file = join(g.checkout, "teams", "ledger", "skills.json");
      const pin = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      writeFileSync(file, JSON.stringify({ ...pin, skills: [], available: ["ledger-skill"] }));
      const out = join(g.root, "out");
      const fetched = await cli(g, ["skills", "fetch", "--team", "ledger", out, g.skills]);
      expect(fetched.code, fetched.stdout).toBe(0);
      expect(existsSync(join(out, "skills", "ledger-skill", "SKILL.md"))).toBe(true);
      expect(JSON.parse(readFileSync(join(out, "pin.json"), "utf8"))).toMatchObject({ skills: [], available: ["ledger-skill"] });
      writeFileSync(file, JSON.stringify({ ...pin, skills: ["ledger-skill"], available: ["absent-guide"] }));
      const missing = await cli(g, ["skills", "fetch", "--team", "ledger", out, g.skills]);
      expect(missing.code).toBe(2);
      expect(missing.stdout).toContain("pinned skills are missing");
      expect(JSON.parse(readFileSync(join(out, "pin.json"), "utf8"))).toMatchObject({ skills: [], available: ["ledger-skill"] });
    } finally { cleanup(g); }
  });

  it("refuses a source git would read as an option, and a commit the source lacks, deleting nothing", async () => {
    const out = join(f.root, "work", "kept");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "keep.txt"), "old\n");
    expect((await cli(f, ["skills", "fetch", "--team", "ledger", out, "-uevil"])).code).toBe(64);
    const empty = join(f.root, "work", "empty-source");
    mkdirSync(empty);
    execFileSync("git", ["init", "--quiet"], { cwd: empty });
    execFileSync("git", ["-c", "user.name=f", "-c", "user.email=f@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "empty"], { cwd: empty });
    const missing = await cli(f, ["skills", "fetch", "--team", "ledger", out, empty]);
    expect(missing.code).toBe(2);
    expect(existsSync(join(out, "keep.txt"))).toBe(true);
  });

  it("keeps the previous out folder when a pinned skill fails its checks", async () => {
    // Its own fixture: the pin moves to a commit whose skill holds a symlink.
    const g = fixture();
    try {
      symlinkSync("../../..", join(g.skills, "skills", "ledger-skill", "escape"));
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=f", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: g.skills }).toString().trim();
      git("add", ".");
      git("commit", "--quiet", "-m", "a symlink");
      writeFileSync(join(g.checkout, "teams", "ledger", "skills.json"), JSON.stringify({ repository: "synthetic/skills", commit: git("rev-parse", "HEAD"), skills: ["ledger-skill"] }));
      const out = join(g.root, "out");
      mkdirSync(join(out, "skills", "ledger-skill"), { recursive: true });
      writeFileSync(join(out, "skills", "ledger-skill", "SKILL.md"), "the previous build's skill\n");
      const result = await cli(g, ["skills", "fetch", "--team", "ledger", out, g.skills]);
      expect({ code: result.code, answer: result.stdout.split("\n")[0] }).toEqual({ code: 2, answer: "BLOCKED   Skill ledger-skill contains a symlink" });
      expect(readFileSync(join(out, "skills", "ledger-skill", "SKILL.md"), "utf8")).toBe("the previous build's skill\n");
    } finally {
      cleanup(g);
    }
  });

  it("checks the sidecar beside a --pin file before copying it, keeping the previous out folder when it is wrong", async () => {
    const g = fixture();
    try {
      const pinFile = join(g.checkout, "teams", "ledger", "skills.json");
      const sidecar = join(g.checkout, "teams", "ledger", "skills-needs.json");
      const out = join(g.root, "out");
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "keep.txt"), "old\n");
      writeFileSync(sidecar, JSON.stringify({ "ledger-skill": { needs: "commands" } }));
      const refused = await cli(g, ["skills", "fetch", "--pin", pinFile, out, g.skills]);
      expect({ code: refused.code, answer: refused.stdout.split("\n")[0] }).toEqual({ code: 2, answer: "BLOCKED   skills-needs.json needs must be a list of capability ids" });
      expect(existsSync(join(out, "keep.txt"))).toBe(true);
      writeFileSync(sidecar, JSON.stringify({ "ledger-skill": { needs: ["commands"] } }));
      const fetched = await cli(g, ["skills", "fetch", "--pin", pinFile, out, g.skills]);
      expect(fetched.code, fetched.stdout).toBe(0);
      expect(JSON.parse(readFileSync(join(out, "skills-needs.json"), "utf8"))).toEqual({ "ledger-skill": { needs: ["commands"] } });
    } finally {
      cleanup(g);
    }
  });

  it("answers ERROR with git's exit code when the source fails while fetching the files, not BLOCKED", async () => {
    // A source that serves the partial clone's commits and trees, then refuses every later fetch,
    // as a credential helper that stops working does when checkout fetches the files lazily.
    const source = join(f.root, "work", "flaky-source.git");
    execFileSync("git", ["clone", "--quiet", "--bare", f.skills, source]);
    execFileSync("git", ["-C", source, "config", "uploadpack.allowFilter", "true"]);
    const home = join(f.root, "flaky-home");
    mkdirSync(home);
    const hook = join(home, "serve-once");
    writeFileSync(hook, `#!/usr/bin/env bash\n[ ! -e "${home}/served" ] || exit 1\ntouch "${home}/served"\nexec "$@"\n`);
    chmodSync(hook, 0o755);
    // uploadpack.packObjectsHook is honoured only from protected config, such as the global file.
    writeFileSync(join(home, ".gitconfig"), `[uploadpack]\n\tpackObjectsHook = ${hook}\n`);
    const out = join(f.root, "work", "flaky-out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "keep.txt"), "old\n");
    const result = await cli(f, ["skills", "fetch", "--team", "ledger", out, `file://${source}`], { env: { HOME: home } });
    expect({ code: result.code, served: existsSync(join(home, "served")) }, result.stdout).toEqual({ code: 3, served: true });
    expect(result.stdout).toMatch(/^ERROR +The skills source is unreadable: git checkout exited [1-9]\d*;/m);
    expect(existsSync(join(out, "keep.txt"))).toBe(true);
  });
});
