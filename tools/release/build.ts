// Builds a release's files (ADR 0033, "Distribution"):
//   agent-core.js        the operator CLI as one file for Node 22, carrying
//                        teams/, the relay app's app.json and version.txt
//                        at this commit
//   <slug>_<version>.zip the token relay app (tools/token-app/package.ts),
//                        with the /agent command and no shortcuts
//   SHA256SUMS           the SHA-256 of each file above
// and notes.md, the release-notes section that names them.
//
//   node tools/release/build.ts <out dir>
//
// Use a dedicated output directory. This builds no container images.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { build } from "esbuild";
import { packageTokenApp } from "../token-app/package.ts";

const root = resolve(import.meta.dirname, "..", "..");
const out = resolve(process.argv[2] ?? "dist");
const version = readFileSync(join(root, "version.txt"), "utf8").trim();
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }).toString().trim();

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]);
}

const carried = [...walk(join(root, "teams")), join(root, "tools", "token-app", "app.json"), join(root, "version.txt")];
const files = Object.fromEntries(carried.map((file) => [relative(root, file), readFileSync(file).toString("base64")]));

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [join(root, "tools", "cli", "main.ts")],
  outfile: join(out, "agent-core.js"),
  bundle: true, platform: "node", format: "esm", target: "node22", legalComments: "eof", logLevel: "warning",
  define: { AGENT_CORE_EMBEDDED: JSON.stringify({ version, commit, files }) },
  // TypeScript, bundled for the relay packager, is CommonJS and calls require().
  banner: { js: "import { createRequire as __agentCoreRequire } from 'node:module'; import { fileURLToPath as __agentCorePath } from 'node:url'; const require = __agentCoreRequire(import.meta.url); const __filename = __agentCorePath(import.meta.url); const __dirname = __agentCorePath(new URL('.', import.meta.url));" },
});

const relay = packageTokenApp();
const zip = `${relay.manifest.nameSlug}_${relay.manifest.version}.zip`;
writeFileSync(join(out, zip), relay.zip);

const listed = ["agent-core.js", zip];
writeFileSync(join(out, "SHA256SUMS"), listed.map((file) => `${createHash("sha256").update(readFileSync(join(out, file))).digest("hex")}  ${file}\n`).join(""));
writeFileSync(join(out, "..", "notes.md"), [
  "## Files",
  "",
  `- \`agent-core.js\` ${version} at ${commit}: the operator CLI for Node 22. Verify the files from this directory with \`sha256sum -c SHA256SUMS\`.`,
  `- \`${zip}\`: the token relay app ${relay.manifest.version}, id \`${relay.manifest.id}\`, SHA-256 \`${relay.sha256}\`. Install it with \`agent-core app install --zip ${zip} --sha256 ${relay.sha256}\`.`,
  "",
].join("\n"));
console.log(`release ${version}: ${listed.join(", ")} and SHA256SUMS in ${out}`);
