// Lockfile and npm configuration checks. Runs on plain Node before anything
// is installed, so it depends on nothing in node_modules.
//
// - npm ci installs whatever URL an entry resolves to, so every entry must
//   come from the npm registry under its own name with a sha512 integrity.
// - Each manifest pins exact versions that its lockfile records.
// - npm-shrinkwrap.json would replace package-lock.json for npm ci.
// - .npmrc can preload code or redirect the registry, so only a fixed set
//   of keys is allowed.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface Entry { name?: string; version?: string; resolved?: string; integrity?: string; link?: boolean }

for (const directory of [".", "deploy/engine/browser-session"]) {
  const root = resolve(import.meta.dirname, "..", "..", directory);
  const read = (file: string): unknown => JSON.parse(readFileSync(join(root, file), "utf8"));
  const problems: string[] = [];

  const lock = read("package-lock.json") as { lockfileVersion: number; packages: Record<string, Entry> };
  const manifest = read("package.json") as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; workspaces?: unknown };

  if (lock.lockfileVersion !== 3) problems.push(`lockfileVersion is ${String(lock.lockfileVersion)}, expected 3`);
  if (existsSync(join(root, "npm-shrinkwrap.json"))) problems.push("npm-shrinkwrap.json must not exist");
  if (manifest.workspaces !== undefined) problems.push("package.json must not declare workspaces");

  const lockRoot = lock.packages[""] as Entry & { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  for (const field of ["dependencies", "devDependencies"] as const) {
    for (const [name, version] of Object.entries(manifest[field] ?? {})) {
      if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push(`${field}.${name} is ${version}; pin an exact version`);
      if (lockRoot[field]?.[name] !== version) problems.push(`${field}.${name} ${version} is not what package-lock.json records`);
      if (lock.packages[`node_modules/${name}`]?.version !== version) problems.push(`node_modules/${name} in package-lock.json is not ${version}`);
    }
  }

  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === "") continue;
    if (entry.link === true) { problems.push(`${path} is a link; this repository has no workspaces`); continue; }
    const folder = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    const name = entry.name ?? folder;
    // An entry installed under another name is allowed only as a versioned
    // alias of the same package (@ai-sdk/provider-v5 -> @ai-sdk/provider).
    if (name !== folder && !new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}-v[0-9_]+$`).test(folder)) problems.push(`${path} installs ${name} under another name`);
    let url: URL;
    try { url = new URL(entry.resolved ?? ""); } catch { problems.push(`${path} has no resolved URL`); continue; }
    const file = `${name.split("/").at(-1) ?? name}-${entry.version ?? ""}.tgz`;
    if (url.origin !== "https://registry.npmjs.org" || url.pathname !== `/${name}/-/${file}` || url.search !== "" || url.hash !== "") problems.push(`${path} resolves outside the npm registry or under another name: ${url.href}`);
    if (!entry.integrity?.startsWith("sha512-")) problems.push(`${path} has no sha512 integrity`);
  }

  const allowedNpmrc = new Set(["engine-strict", "save-exact", "fund", "audit"]);
  if (existsSync(join(root, ".npmrc"))) {
    for (const line of readFileSync(join(root, ".npmrc"), "utf8").split("\n")) {
      const key = line.trim().split("=")[0]?.trim() ?? "";
      if (key !== "" && !key.startsWith("#") && !key.startsWith(";") && !allowedNpmrc.has(key)) problems.push(`.npmrc key ${key} is not allowed`);
    }
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`lockfile: ${directory}: ${problem}`);
    process.exitCode = 1;
    continue;
  }
  console.log(`lockfile: ${directory}: ${String(Object.keys(lock.packages).length - 1)} entries from the npm registry, root pins match`);
}
