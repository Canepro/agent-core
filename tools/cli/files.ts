// Where the CLI finds teams/ and the relay app's manifest, and which version
// it is. From a checkout, that is the checkout and version.txt. The release
// file carries those files at its own commit (tools/release/build.ts embeds
// them) and writes them to a private temporary folder for the run, so the
// team checks and `app show` call the same code with no checkout (ADR 0033).

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

declare const AGENT_CORE_EMBEDDED: { version: string; commit: string; files: Record<string, string> } | undefined;

const embedded = typeof AGENT_CORE_EMBEDDED === "undefined" ? undefined : AGENT_CORE_EMBEDDED;

/** True when this is the release file, not a checkout. */
export const bundled = embedded !== undefined;

export const checkout = resolve(import.meta.dirname, "..", "..");

export const version = embedded?.version ?? readFileSync(join(checkout, "version.txt"), "utf8").trim();

export const commit = embedded?.commit;

let extracted: string | undefined;

export function root(): string {
  if (embedded === undefined) return checkout;
  if (extracted !== undefined) return extracted;
  const dir = mkdtempSync(join(tmpdir(), "agent-core-"));
  process.on("exit", () => { rmSync(dir, { recursive: true, force: true }); });
  // Ctrl-C ends through process.exit, so the folder is removed then too.
  process.once("SIGINT", () => { process.exit(130); });
  for (const [path, data] of Object.entries(embedded.files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), Buffer.from(data, "base64"));
  }
  extracted = dir;
  return dir;
}
