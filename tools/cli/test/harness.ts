// Runs the real CLI as its own process. A test gets a copy of this checkout
// as a git repository with a synthetic team, "ledger", whose skills pin
// points at a local git source, and a fake `gh` first on PATH. Nothing
// reaches the network.

import { execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const repo = resolve(import.meta.dirname, "..", "..", "..");

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

const fakes: Record<string, string> = {
  gh: `#!/usr/bin/env bash
echo "$*" >> "$FAKE/gh.log"
case "$1 $2" in
  "release view") cat "$FAKE/gh-latest" 2>/dev/null || exit 1 ;;
  "release download") shift 3; while [ $# -gt 0 ]; do [ "$1" != --dir ] || { cp "$FAKE"/release/* "$2"/; break; }; shift; done ;;
  *) exit 1 ;;
esac
`,
};

export interface Fixture {
  root: string;
  /** The copy of the checkout, a git repository. */
  checkout: string;
  fake: string;
  home: string;
  skills: string;
  head: string;
  env: Record<string, string>;
}

/** A synthetic /healthz payload. */
export const health = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  ok: true, team: "ledger", model: "openrouter/example/model", skillsCommit: "", skills: 1, tools: 3, runDeadlineSeconds: 240, status: "ok",
  connections: { model: { status: "ok" }, rocketchat: { status: "ok" }, github: { status: "ok" }, database: { status: "ok" } }, ...overrides,
});

export function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "agent-core-cli-"));
  const skills = join(root, "skills-source"), checkout = join(root, "checkout"), fake = join(root, "fake"), home = join(root, "home");
  mkdirSync(join(skills, "skills", "ledger-skill"), { recursive: true });
  writeFileSync(join(skills, "skills", "ledger-skill", "SKILL.md"), "---\nname: ledger-skill\ndescription: A fixture skill.\n---\n\nFixture.\n");
  git(skills, "init", "--quiet");
  git(skills, "add", ".");
  git(skills, "commit", "--quiet", "-m", "fixture");
  const skillsCommit = git(skills, "rev-parse", "HEAD");

  for (const path of ["tools", "service", "teams", "deploy", "Dockerfile", "package.json", "package-lock.json", "version.txt", "CHANGELOG.md"]) {
    cpSync(join(repo, path), join(checkout, path), { recursive: true, filter: (from) => !from.includes("node_modules") });
  }
  symlinkSync(join(repo, "node_modules"), join(checkout, "node_modules"));
  cpSync(join(repo, "service", "test", "teams", "ledger"), join(checkout, "teams", "ledger"), { recursive: true });
  writeFileSync(join(checkout, "teams", "ledger", "skills.json"), JSON.stringify({ repository: "synthetic/skills", commit: skillsCommit, skills: ["ledger-skill"] }));
  writeFileSync(join(checkout, ".gitignore"), "node_modules\n");
  git(checkout, "init", "--quiet", "--initial-branch=main");
  git(checkout, "add", ".");
  git(checkout, "commit", "--quiet", "-m", "fixture");
  const head = git(checkout, "rev-parse", "HEAD");

  mkdirSync(join(fake, "bin"), { recursive: true });
  for (const [name, body] of Object.entries(fakes)) { writeFileSync(join(fake, "bin", name), body); chmodSync(join(fake, "bin", name), 0o755); }

  mkdirSync(home);
  return {
    root, checkout, fake, home, skills, head,
    env: { PATH: `${join(fake, "bin")}:${process.env["PATH"] ?? ""}`, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), FAKE: fake, NO_COLOR: "1", AGENT_CORE_RC_USER_ID: "operator", AGENT_CORE_RC_TOKEN: "synthetic-token-heron" },
  };
}

export const cleanup = (fixture: Fixture) => { rmSync(fixture.root, { recursive: true, force: true }); };

export interface Run { code: number | null; stdout: string; stderr: string }

/** One CLI run: `node <entry> ...args` in `cwd`, with stdin from `input`, under `script` (a terminal) when `tty`. */
export function cli(fixture: Fixture, args: string[], options: { env?: Record<string, string>; input?: string; tty?: boolean; entry?: string; cwd?: string } = {}): Promise<Run> {
  const entry = options.entry ?? join(fixture.checkout, "tools", "cli", "main.ts");
  const argv = [process.execPath, entry, ...args];
  const quoted = argv.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
  const [command, ...rest] = options.tty === true ? ["script", "-qec", quoted, "/dev/null"] : argv;
  const child = spawn(command ?? "", rest, { cwd: options.cwd ?? fixture.root, env: { ...fixture.env, ...options.env }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  // A terminal reads typed input only once the prompt is waiting, so it is sent after a pause.
  if (options.tty === true) setTimeout(() => { child.stdin.write(options.input ?? ""); }, 1500);
  else child.stdin.end(options.input ?? "");
  return new Promise((done) => child.on("close", (code) => { child.stdin.destroy(); done({ code, stdout, stderr }); }));
}

/** Adds the workspace target `test` for team ledger, as the default. */
export async function addTarget(fixture: Fixture, settings: Record<string, string> = {}): Promise<void> {
  const values = { workspace: "http://127.0.0.1:9", ...settings };
  const result = await cli(fixture, ["self", "targets", "add", "test", "--team", "ledger", "--driver", "workspace", ...Object.entries(values).flatMap(([key, value]) => [`--${key}`, value]), "--apply", "--yes"]);
  if (result.code !== 0) throw new Error(`adding the test target failed: ${result.stdout}${result.stderr}`);
}

export const read = (path: string): string => existsSync(path) ? readFileSync(path, "utf8") : "";
