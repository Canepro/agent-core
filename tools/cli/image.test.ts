import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The image's build context against the Dockerfile. .dockerignore is an
// allowlist, so a COPY whose source it leaves out fails `docker build` with
// "not found", and CI builds no image. This reads both files as Docker does
// and checks each COPY source reaches the context without its tests.

const repo = resolve(import.meta.dirname, "..", "..");

/** A .dockerignore pattern as Docker's pattern matcher reads it: `**` spans directories, `*` and `?` stay within one. */
function compile(line: string): { exclude: boolean; regex: RegExp } {
  const exclude = !line.startsWith("!");
  const pattern = (exclude ? line : line.slice(1)).trim().replace(/^(\.?\/)+/, "").replace(/\/+$/, "");
  // Character classes, escapes and `..` need the full matcher; refuse them rather than read them wrongly.
  if (/[[\]\\]|(^|\/)\.\.?(\/|$)/.test(pattern)) throw new Error(`.dockerignore pattern ${line} needs syntax this test does not read`);
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] ?? "";
    if (pattern.startsWith("**/", i)) { source += "(.*/)?"; i += 2; }
    else if (pattern.startsWith("**", i)) { source += ".*"; i += 1; }
    else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return { exclude, regex: new RegExp(`^${source}$`) };
}

const rules = readFileSync(join(repo, ".dockerignore"), "utf8").split("\n")
  .map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#")).map(compile);

/** Whether `docker build` sends this path: the last pattern that matches it or one of its parent folders decides. */
function sent(path: string): boolean {
  const parts = path.split("/");
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  let excluded = false;
  for (const rule of rules) {
    if (rule.regex.test(path) || prefixes.some((prefix) => rule.regex.test(prefix))) excluded = rule.exclude;
  }
  return !excluded;
}

/** The sources of each COPY from the build context, as written. */
function copySources(): string[] {
  const text = readFileSync(join(repo, "Dockerfile"), "utf8").replace(/\\\n/g, " ");
  const copies = text.split("\n").map((line) => line.trim().split(/\s+/)).filter((words) => /^(COPY|ADD)$/i.test(words[0] ?? ""));
  for (const words of copies) {
    if (words[0]?.toUpperCase() !== "COPY" || words[1]?.startsWith("[")) throw new Error(`Dockerfile line ${words.join(" ")} needs syntax this test does not read`);
  }
  return copies.map((words) => words.slice(1)).filter((args) => !args.some((arg) => arg.startsWith("--from=")))
    .flatMap((args) => args.filter((arg) => !arg.startsWith("--")).slice(0, -1).map((arg) => arg.replace(/^\.\//, "")));
}

const isTest = (path: string): boolean => path.endsWith(".test.ts") || path.split("/").includes("test");

describe("the image build context", () => {
  const sources = copySources();

  it("finds the Dockerfile's COPY sources", () => {
    expect(sources).toEqual(expect.arrayContaining(["package.json", "service/", "tools/cli/"]));
  });

  it.each(sources)("sends %s, and no test files under it", (source) => {
    const tracked = execFileSync("git", ["ls-files", "--", source], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean);
    const files = tracked;
    expect(files.length, `${source} has no files to send`).toBeGreaterThan(0);
    expect(files.filter((file) => !isTest(file) && !sent(file))).toEqual([]);
    expect(files.filter((file) => isTest(file) && sent(file))).toEqual([]);
  });
});

// Each deployment supplies its own skills at runtime.
describe.each(["Dockerfile"])("%s", (file) => {
  const lines = readFileSync(join(repo, file), "utf8").replace(/\\\n/g, " ").split("\n").map((line) => line.trim().split(/\s+/));
  const user = lines.findLast((words) => words[0]?.toUpperCase() === "USER")?.[1];

  it("runs as a user of its own", () => {
    expect(user).toMatch(/^[1-9][0-9]*:[1-9][0-9]*$/);
  });

  it("holds no skills, and its build never names the skills key", () => {
    expect(lines.filter((words) => words[0]?.toUpperCase() === "COPY" && words.some((word) => word.includes("skills")))).toEqual([]);
    expect(lines.flat()).not.toContain("SKILLS_REPO_DEPLOY_KEY");
  });
});

describe("operator socket peer-credential runtime in Dockerfile", () => {
  const dockerfile = readFileSync(join(repo, "Dockerfile"), "utf8");
  it("keeps Debian perl-base available for /usr/bin/perl SO_PEERCRED reads", () => {
    expect(dockerfile).toMatch(/^FROM\s+node:22\.\d+\.\d+-bookworm-slim@/m);
    expect(dockerfile).not.toMatch(/\b(apt-get|dpkg)\b[^\n]*\b(remove|purge)\b[^\n]*perl/i);
    expect(dockerfile).not.toMatch(/\brm\b[^\n]*\/usr\/bin\/perl\b/);
  });
});
