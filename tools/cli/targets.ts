// The operator's target list, ~/.config/agent-core/targets.json (ADR 0033).
// It holds each target's name, team, driver and driver settings, and the
// default. Messages name a missing or wrong field, never a value. Inside the
// image there is no list: the CLI acts on the service beside it.

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Context, Driver, Entry } from "./catalogue.ts";
import { adminOrigin } from "../../service/admin-client/client.ts";
import { Problem, Usage } from "./output.ts";

export const targetName = /^[a-z0-9][a-z0-9-]{0,40}$/;
export interface Target { name: string; team: string; driver: string; settings: Record<string, string> }
export interface TargetList { default?: string; targets: Target[] }

export const inImage = process.env["AGENT_CORE_CLI_IMAGE"] === "1";
export const imageOnly = "inside the image agent-core acts only on its own service";

/** Each driver's settings, and the shape of each value. */
export const drivers: Record<string, Record<string, { required: boolean; pattern: { test(value: string): boolean } }>> = {
  workspace: { workspace: { required: true, pattern: /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/?$/ } },
  // The bearer's source, never the bearer: an absolute path, or "-" for stdin.
  remote: { admin: { required: true, pattern: adminOrigin }, "token-file": { required: true, pattern: /^(-|\/[^\0\n]{1,4095})$/ } },
};

export const listFile = (): string => join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "agent-core", "targets.json");

/** The teams this checkout or release file carries: the folders of teams/ with a team.json. */
export const teamNames = (root: string): string[] => readdirSync(join(root, "teams")).filter((name) => existsSync(join(root, "teams", name, "team.json"))).sort();

export function readList(): TargetList {
  const file = listFile();
  if (!existsSync(file)) return { targets: [] };
  let list: unknown;
  try { list = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Problem("ERROR", `The target list ${file} is unreadable or not JSON`); }
  const value = list as Partial<TargetList> | null;
  const shaped = typeof value === "object" && value !== null && Array.isArray(value.targets)
    && value.targets.every((t: unknown) => typeof t === "object" && t !== null && typeof (t as Target).name === "string")
    && (value.default === undefined || typeof value.default === "string");
  if (!shaped) throw new Problem("ERROR", `The target list ${file} is not a target list; add targets with agent-core self targets add`);
  return value as TargetList;
}

export function writeList(list: TargetList): void {
  const file = listFile();
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
  chmodSync(`${file}.tmp`, 0o600); renameSync(`${file}.tmp`, file);
}

/** The fields of an entry that are missing or wrong, by name; empty when it is valid. The check opens no connection. */
export function problems(target: Partial<Target>, root: string): string[] {
  const found: string[] = [];
  if (typeof target.name !== "string" || !targetName.test(target.name)) found.push("name");
  if (typeof target.team !== "string" || !teamNames(root).includes(target.team)) found.push("team");
  const spec = typeof target.driver === "string" && Object.hasOwn(drivers, target.driver) ? drivers[target.driver] : undefined;
  if (spec === undefined) return [...found, "driver"];
  // A hand-edited list can hold anything here, null included.
  const raw: unknown = target.settings;
  const settings = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
  for (const [key, rule] of Object.entries(spec)) {
    const value = settings[key];
    if (value === undefined ? rule.required : typeof value !== "string" || !rule.pattern.test(value)) found.push(key);
  }
  return [...found, ...Object.keys(settings).filter((key) => !Object.hasOwn(spec, key))];
}

/** The target a command acts on: --target, or the default. Anything else is a usage error that lists the known targets. */
export function choose(name: string | undefined, root: string): Target {
  const list = readList();
  const known = list.targets.map((target) => target.name);
  const listed = known.length === 0 ? "no targets yet; add one with agent-core self targets add" : `known targets: ${known.join(", ")}`;
  const chosen = name ?? list.default;
  if (chosen === undefined) throw new Usage(`no target chosen: pass --target <name> or set a default with agent-core self targets use; ${listed}`);
  const target = list.targets.find((entry) => entry.name === chosen);
  if (target === undefined) throw new Usage(`unknown target ${chosen}; ${listed}`);
  const wrong = problems(target, root);
  if (wrong.length > 0) throw new Usage(`target ${chosen} is not valid: ${wrong.join(", ")} missing or wrong; fix it with agent-core self targets add ${chosen}`);
  return target;
}

export async function driverFor(entry: Entry, context: Context): Promise<Driver | undefined> {
  if (!entry.target || (entry.target === "optional" && context.flags["target"] === undefined)) return undefined;
  if (inImage) return (await import("./drivers/image.ts")).imageDriver();
  context.target = choose(typeof context.flags["target"] === "string" ? context.flags["target"] : undefined, context.root);
  return (await import(`./drivers/${context.target.driver}.ts`) as { driver(target: Context["target"]): Driver }).driver(context.target);
}
