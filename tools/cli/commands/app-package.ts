// Builds the token relay app zip (tools/token-app/package.ts) with its slash command and shortcuts.

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Context } from "../catalogue.ts";
import { bundled } from "../files.ts";
import type { Answer } from "../output.ts";

export async function run(context: Context): Promise<Answer> {
  // The packager reads tools/token-app/ beside it, which only a checkout has; each release attaches the zip.
  if (bundled) return { state: "BLOCKED", answer: "The release attaches the relay app zip; app package builds it from a checkout" };
  const { packageTokenApp } = await import("../../token-app/package.ts");
  const command = typeof context.flags["command"] === "string" ? context.flags["command"] : undefined;
  const shortcuts = typeof context.flags["shortcuts"] === "string" ? context.flags["shortcuts"].split(",") : undefined;
  let pkg: ReturnType<typeof packageTokenApp>;
  try {
    pkg = packageTokenApp({ ...(command === undefined ? {} : { command }), ...(shortcuts === undefined ? {} : { shortcuts }) });
  } catch (error) {
    return { state: "BLOCKED", answer: `The relay app cannot be packaged: ${error instanceof Error ? error.message : "unknown error"}` };
  }
  const file = resolve(context.args[0] ?? `${pkg.manifest.nameSlug}_${pkg.manifest.version}.zip`);
  writeFileSync(file, pkg.zip);
  return { state: "OK", answer: `Packaged ${pkg.manifest.nameSlug} ${pkg.manifest.version} with /${command ?? "agent"}${shortcuts === undefined ? "" : ` and /${shortcuts.join(", /")}`}`, evidence: [`zip ${file}`, `sha256 ${pkg.sha256}`], next: `agent-core app install --zip ${file} --sha256 ${pkg.sha256}` };
}
