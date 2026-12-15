import { execFileSync } from "node:child_process";
import { bundled, commit, version } from "../files.ts";
import type { Answer } from "../output.ts";

export const RELEASE_REPO = "Canepro/agent-core";

/** The latest release's tag, read with the person's own gh login; undefined when unreadable. */
export function latest(): string | undefined {
  try {
    const tag = execFileSync("gh", ["release", "view", "--repo", RELEASE_REPO, "--json", "tagName", "--jq", ".tagName"], { stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).toString().trim();
    return /^v\d+\.\d+\.\d+$/.test(tag) ? tag : undefined;
  } catch {
    return undefined;
  }
}

export function run(): Promise<Answer> {
  const running = `v${version}`, newest = latest();
  const evidence = [`${bundled ? `release file at ${commit?.slice(0, 7) ?? "unknown"}` : "checkout"} · latest ${newest ?? "unreadable"}`];
  if (newest === undefined) return Promise.resolve({ state: "ATTENTION", answer: `agent-core ${running}; the latest release is unreadable with this machine's gh login`, evidence });
  if (newest !== running) return Promise.resolve({ state: "ATTENTION", answer: `agent-core ${running}; the latest release is ${newest}`, evidence, next: bundled ? "agent-core self update" : "git pull" });
  return Promise.resolve({ state: "OK", answer: `agent-core ${running} is the latest release`, evidence });
}
