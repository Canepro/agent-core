// Replaces this release file with the latest release, downloaded with the
// person's own gh login (the repository is private) and checked against the
// release's SHA256SUMS before anything is replaced (ADR 0033).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bundled, version } from "../files.ts";
import { type Answer, type Planned, Problem } from "../output.ts";
import { latest, RELEASE_REPO } from "./self-version.ts";

export function plan(): Promise<Planned | Answer> {
  if (!bundled) return Promise.resolve({ state: "BLOCKED", answer: "This is a checkout, not a release file: update it with git pull" });
  const tag = latest();
  if (tag === undefined) throw new Problem("ERROR", "The latest release is unreadable with this machine's gh login");
  if (tag === `v${version}`) return Promise.resolve({ state: "OK", answer: `agent-core v${version} is already the latest release` });
  const file = resolve(process.argv[1] ?? "");
  return Promise.resolve({
    summary: `update agent-core from v${version} to ${tag}`,
    lines: [`download agent-core.js and SHA256SUMS of ${tag} from ${RELEASE_REPO} with your gh login`, "check the file's SHA-256 against SHA256SUMS", `replace ${file}`],
    apply() {
      const scratch = mkdtempSync(join(tmpdir(), "agent-core-update-"));
      try {
        try {
          execFileSync("gh", ["release", "download", tag, "--repo", RELEASE_REPO, "--pattern", "agent-core.js", "--pattern", "SHA256SUMS", "--dir", scratch], { stdio: "ignore", timeout: 300_000 });
        } catch { throw new Problem("ERROR", `Downloading ${tag} failed; nothing replaced`); }
        let sums: string, data: Buffer;
        try { sums = readFileSync(join(scratch, "SHA256SUMS"), "utf8"); data = readFileSync(join(scratch, "agent-core.js")); } catch { throw new Problem("ERROR", `${tag} has no agent-core.js or SHA256SUMS; nothing replaced`); }
        const expected = /^([0-9a-f]{64})\s+\*?agent-core\.js$/m.exec(sums)?.[1];
        const actual = createHash("sha256").update(data).digest("hex");
        if (expected !== actual) throw new Problem("ERROR", `The checksum of ${tag}'s agent-core.js did not match SHA256SUMS; nothing replaced`);
        copyFileSync(join(scratch, "agent-core.js"), `${file}.update`);
        chmodSync(`${file}.update`, 0o755);
        renameSync(`${file}.update`, file);
        return Promise.resolve({ state: "OK", answer: `Updated agent-core to ${tag}`, evidence: [`sha256 ${actual}`, `file ${file}`] });
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  });
}
