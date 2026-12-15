import { browserHealthSchema } from "../../service/workspace/browser-state.ts";
// Small helpers the commands share: the team they act for, release ids, and
// the relay app this CLI packages.

import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { AdminClient } from "../../service/admin-client/client.ts";
import { loadTeam, type Team } from "../../service/team.ts";
import type { Context, Driver, Health } from "./catalogue.ts";
import { Problem, Usage } from "./output.ts";
import { teamNames } from "./targets.ts";

/** The team a command acts for: the target's, or --team for a command with no target (the only team when there is one). */
export function teamOf(context: Context): Team {
  let name = context.driver?.team ?? (typeof context.flags["team"] === "string" ? context.flags["team"] : undefined);
  if (name === undefined) {
    const names = teamNames(context.root);
    if (names.length !== 1) throw new Usage(`pass --team <team>; teams: ${names.join(", ")}`);
    name = names[0];
  }
  try {
    return loadTeam(join(context.root, "teams"), name);
  } catch (error) {
    // loadTeam's messages name the file and field, never a value.
    throw new Problem("BLOCKED", `Team folder invalid: ${error instanceof Error ? error.message : "unreadable"}`);
  }
}

/** The command's driver and the step it needs; a driver without the step cannot do it. */
export function driverOf(context: Context): Driver {
  if (context.driver === undefined) throw new Problem("ERROR", "This command needs a target");
  return context.driver;
}

export function step<K extends "ledger" | "receipt" | "usage" | "sandboxDoctor">(driver: Driver, name: K): NonNullable<Driver[K]> {
  const found = driver[name];
  if (found === undefined) throw new Problem("BLOCKED", `The ${driver.name} driver cannot ${name}`);
  return found;
}

/** The target's admin API client, opened once per command run. */
export async function adminOf(context: Context): Promise<AdminClient> {
  const driver = driverOf(context);
  if (driver.admin === undefined) throw new Problem("BLOCKED", `The ${driver.name} driver cannot reach the engine's admin API`);
  return driver.admin();
}

/** An operator's file of at most 64 KiB, as text or as JSON; a refusal names the file, never its content. */
export function fileText(path: string): string {
  let text: string;
  try { text = readFileSync(resolve(path), "utf8"); } catch { throw new Problem("BLOCKED", `Could not read ${basename(path)}`); }
  if (Buffer.byteLength(text) > 64 * 1024) throw new Problem("BLOCKED", `${basename(path)} is over 64 KiB`);
  return text;
}
export function jsonFile(path: string): unknown {
  const text = fileText(path);
  try { return JSON.parse(text) as unknown; } catch { throw new Problem("BLOCKED", `${basename(path)} is not JSON`); }
}

/** The release in an image name such as agent-core:<sha>, shortened. */
export const short = (image: string | undefined): string => image === undefined || image === "" ? "none" : (image.split(":").at(-1) ?? image).slice(0, 7);

/** The relay app's manifest (tools/token-app/app.json) at this checkout or in the release file. */
export function relayManifest(root: string): { id: string; name: string; version: string } {
  const file = join(root, "tools", "token-app", "app.json");
  if (!existsSync(file)) throw new Problem("ERROR", "tools/token-app/app.json is missing");
  return JSON.parse(readFileSync(file, "utf8")) as { id: string; name: string; version: string };
}

export const where = (context: Context): string => context.target === undefined ? "" : ` --target ${context.target.name}`;

/** /healthz as statuses only: a connection's detail is never printed. */
export function parseHealth(text: string, unavailable = false): Health | undefined {
  let body: unknown;
  try { body = JSON.parse(text); } catch { return undefined; }
  if (typeof body !== "object" || body === null) return undefined;
  const value = body as Record<string, unknown>;
  const str = (key: string) => { const field = value[key]; return typeof field === "string" ? field : undefined; };
  const num = (key: string) => { const field = value[key]; return typeof field === "number" ? field : undefined; };
  // The token engine: whether any agent listens, and each agent's id, listening and token state, printed only when they are plain words.
  const listening = value["listening"];
  if (typeof listening === "boolean" && Array.isArray(value["agents"])) {
    const rawAgents = value["agents"] as unknown[];
    const word = /^[a-z0-9][a-z0-9_-]{0,62}$/;
    const agents = rawAgents.flatMap((entry) => {
      const { agentId, listening: up, tokenState } = (entry ?? {}) as Record<string, unknown>;
      const browser = browserHealthSchema.safeParse((entry as Record<string, unknown> | null)?.["browser"]);
      return typeof agentId === "string" && word.test(agentId) && typeof up === "boolean" && typeof tokenState === "string" && word.test(tokenState) ? [{ agentId, listening: up, tokenState, ...(browser.success && { browser: browser.data }) }] : [];
    });
    // Agents the owner resolver holds, and retirements that wait (ADR 0079 amendment): ids and fixed reasons only.
    const admin = (value["admin"] ?? {}) as { agents?: { held?: unknown; retiring?: unknown } };
    const asList = (list: unknown): unknown[] => Array.isArray(list) ? list as unknown[] : [];
    const holds = (list: unknown[], state: "held" | "retiring") => list.flatMap((entry) => {
      const { agentId, reason } = (entry ?? {}) as Record<string, unknown>;
      return typeof agentId === "string" && word.test(agentId) && typeof reason === "string" && word.test(reason) ? [{ agentId, state, reason }] : [];
    });
    const heldRaw = asList(admin.agents?.held), retiringRaw = asList(admin.agents?.retiring);
    const held = [...holds(heldRaw, "held"), ...holds(retiringRaw, "retiring")];
    // An admin-on empty host waiting for its first agent answers 200 with noAgentYet: true, ok !== false, and no agents or holds.
    const noAgentYet = !unavailable && value["noAgentYet"] === true && value["ok"] !== false && !listening && rawAgents.length === 0 && heldRaw.length + retiringRaw.length === 0;
    return { status: listening ? "ok" : noAgentYet ? "waiting" : "down", listening, agents, connections: {}, ...(noAgentYet ? { noAgentYet: true } : {}), ...(held.length === 0 ? {} : { held }) };
  }
  const connections = Object.fromEntries(Object.entries(typeof value["connections"] === "object" && value["connections"] !== null ? value["connections"] : {})
    .map(([name, connection]) => {
      const { status } = (connection ?? {}) as { status?: unknown };
      return [name, typeof status === "string" ? status : "unknown"];
    }));
  // A copy waiting for ownership (ADR 0050): the holder's team only when it is a plain team name; the service's sentence is not printed.
  const holder = str("holderTeam");
  const waiting = str("ownership") === "waiting";
  const ownership = waiting ? { ownership: "waiting", ...(holder !== undefined && /^[a-z0-9][a-z0-9-]{0,40}$/.test(holder) ? { holderTeam: holder } : {}) } : {};
  return { status: str("status") ?? (waiting ? "waiting for ownership" : "unknown"), team: str("team"), model: str("model"), skillsCommit: str("skillsCommit"), skills: num("skills"), tools: num("tools"), connections, ...ownership };
}

/** What a copy waiting for ownership waits for, or undefined when it is not waiting. ownTeam is the target's team. */
export function waitingFor(context: Context, health: Health | undefined, ownTeam: string): string | undefined {
  if (health?.ownership !== "waiting") return undefined;
  // Another team's: the schema is bound to that team, so this copy never takes it over, held or not (ADR 0050).
  if (health.holderTeam !== undefined && health.holderTeam !== ownTeam) return `The service on ${context.where} is running but not ready: its database and schema belong to the ${health.holderTeam} deployment, so it never takes them over; point it at its own database`;
  const holder = health.holderTeam === undefined ? "another process" : `another copy of the ${ownTeam} deployment`;
  return `The service on ${context.where} is running but not ready: it is waiting for ownership of its database and schema, held by ${holder}`;
}
