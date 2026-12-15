// Installs or upgrades the token relay app from an exact zip with a token (ADR 0033, option 1).
// The zip's SHA-256 and app id are checked before any workspace call. Its settings stay as they are:
// they are set on the app's settings page (tools/token-app/README.md).

import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Context } from "../catalogue.ts";
import type { Answer, Planned } from "../output.ts";
import { driverOf, relayManifest, where } from "../shared.ts";
import { type Reply, refused, workspace } from "../workspace.ts";

interface Manifest { id: string; name: string; nameSlug: string; version: string; permissions: unknown[] }

/** The bytes of a stored (uncompressed) entry, the only kind tools/token-app/package.ts writes. */
function storedEntry(archive: Buffer, entry: string): Buffer | undefined {
  for (let at = 0; at + 30 <= archive.length && archive.readUInt32LE(at) === 0x04034b50;) {
    const size = archive.readUInt32LE(at + 18), nameEnd = at + 30 + archive.readUInt16LE(at + 26), start = nameEnd + archive.readUInt16LE(at + 28);
    if (start + size > archive.length) return undefined;
    if (archive.subarray(at + 30, nameEnd).toString("utf8") === entry) return archive.readUInt16LE(at + 8) === 0 ? archive.subarray(start, start + size) : undefined;
    at = start + size;
  }
  return undefined;
}

function load(path: string, expected: string): { manifest: Manifest; zip: Buffer; sha256: string } | string {
  if (!/^[0-9a-f]{64}$/.test(expected)) return "--sha256 must be a 64-character lowercase hex digest";
  let zip: Buffer;
  try { zip = readFileSync(path); } catch { return `could not read ${basename(path)}`; }
  const sha256 = createHash("sha256").update(zip).digest("hex");
  if (!timingSafeEqual(Buffer.from(sha256), Buffer.from(expected))) return `sha256 mismatch for ${basename(path)}: expected ${expected.slice(0, 16)}…, got ${sha256.slice(0, 16)}…`;
  let manifest: Partial<Manifest> | undefined;
  try { manifest = JSON.parse(storedEntry(zip, "app.json")?.toString("utf8") ?? "") as Partial<Manifest>; } catch { manifest = undefined; }
  if (typeof manifest?.id !== "string" || typeof manifest.name !== "string" || typeof manifest.nameSlug !== "string" || typeof manifest.version !== "string" || !Array.isArray(manifest.permissions)) return `${basename(path)} has no readable app.json`;
  return { manifest: manifest as Manifest, zip, sha256 };
}

export async function plan(context: Context): Promise<Planned | Answer> {
  const zipFlag = context.flags["zip"], shaFlag = context.flags["sha256"];
  if (typeof zipFlag !== "string" || typeof shaFlag !== "string") return { state: "BLOCKED", answer: "Pass --zip and --sha256 to install an exact package", next: "agent-core app package" };
  const pkg = load(resolve(zipFlag), shaFlag);
  if (typeof pkg === "string") return { state: "BLOCKED", answer: pkg };
  const relay = relayManifest(context.root);
  if (pkg.manifest.id !== relay.id) return { state: "BLOCKED", answer: `Zip app id ${pkg.manifest.id} is not the relay app's ${relay.id}` };
  const ws = workspace(driverOf(context).workspace);
  const installed = await ws.call("GET", "/api/apps/installed");
  if (installed.status === 401 || installed.status === 403) return { state: "BLOCKED", answer: `${refused("Reading the installed apps", installed)}: the token lacks the right to manage apps` };
  if (installed.status !== 200) return { state: "ERROR", answer: refused("Reading the installed apps", installed) };
  const current = (Array.isArray(installed.json["apps"]) ? installed.json["apps"] as { id?: string; version?: string }[] : []).find((app) => app.id === pkg.manifest.id);
  const id = pkg.manifest.id, show = `agent-core app show${where(context)}`;
  return {
    summary: `${current === undefined ? "install" : "upgrade"} ${pkg.manifest.name} ${pkg.manifest.version}`,
    lines: [
      `${current === undefined ? "install" : `upgrade ${current.version ?? "?"} to`} ${pkg.manifest.nameSlug} ${pkg.manifest.version}, package sha256 ${pkg.sha256.slice(0, 16)}`,
      "keep the app's settings as they are", "enable the app",
    ],
    async apply() {
      const attempt = (method: string, path: string, body?: FormData | object) => ws.call(method, path, body).catch((): Reply => ({ status: 0, json: {} }));
      if (current !== undefined) await attempt("POST", `/api/apps/${id}/status`, { status: "manually_disabled" });
      const form = new FormData();
      form.append("app", new Blob([new Uint8Array(pkg.zip)], { type: "application/zip" }), `${pkg.manifest.nameSlug}_${pkg.manifest.version}.zip`);
      form.append("permissions", JSON.stringify(pkg.manifest.permissions));
      const upload = await attempt("POST", current === undefined ? "/api/apps" : `/api/apps/${id}`, form);
      const enable = async () => { const reply = await attempt("POST", `/api/apps/${id}/status`, { status: "manually_enabled" }); return reply.status === 200 || String(reply.json["error"]).includes("already enabled") ? undefined : reply; };
      if (upload.status !== 200) {
        const back = current === undefined ? undefined : await enable();
        return { state: "ERROR", answer: `${refused(`App ${current === undefined ? "install" : "upgrade"}`, upload)}${current === undefined ? "" : back === undefined ? `; ${current.version ?? "the old version"} is enabled again` : "; the old version is still disabled"}`, next: show };
      }
      const failed = await enable();
      if (failed !== undefined) return { state: "ERROR", answer: `${refused("Enabling the app", failed)}: the app is installed and disabled`, next: show };
      const status = await ws.call("GET", `/api/apps/${id}/status`);
      const state = typeof status.json["status"] === "string" && /^[a-z]+(_[a-z]+){0,4}$/.test(status.json["status"]) ? status.json["status"] : "unknown";
      return { state: "OK", answer: `${current === undefined ? "Installed" : "Upgraded"} ${pkg.manifest.name} ${pkg.manifest.version} on ${context.where}, enabled`, evidence: [`app ${id} ${pkg.manifest.version} ${state}`, `sha256 ${pkg.sha256}`], next: show };
    },
  };
}
