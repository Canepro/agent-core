// Reads and writes on the team's Rocket.Chat workspace with a personal access
// token: AGENT_CORE_RC_USER_ID and AGENT_CORE_RC_TOKEN in the environment
// (ADR 0033, option 1). A failed call is reported by its HTTP status and
// Rocket.Chat's error type only, because a reply body can echo user data or
// a secret. Setting values are never returned: only whether each is set.

import { Problem } from "./output.ts";

export interface Reply { status: number; json: Record<string, unknown> }

export interface Workspace { call(method: string, path: string, body?: FormData | object): Promise<Reply> }

export function workspace(url: string | undefined): Workspace {
  const user = process.env["AGENT_CORE_RC_USER_ID"], token = process.env["AGENT_CORE_RC_TOKEN"];
  if (url === undefined) throw new Problem("ERROR", "The target has no workspace setting; set it with agent-core self targets add");
  if (user === undefined || user === "" || token === undefined || token === "") throw new Problem("ERROR", "AGENT_CORE_RC_USER_ID and AGENT_CORE_RC_TOKEN must be set to read the workspace");
  const base = url.replace(/\/+$/, "");
  return {
    async call(method, path, body) {
      const json = body !== undefined && !(body instanceof FormData);
      let response: Response;
      try {
        response = await fetch(`${base}${path}`, { method, headers: { "X-User-Id": user, "X-Auth-Token": token, ...(json ? { "content-type": "application/json" } : {}) }, ...(body === undefined ? {} : { body: json ? JSON.stringify(body) : body }), signal: AbortSignal.timeout(60_000) });
      } catch {
        throw new Problem("ERROR", "The workspace is unreachable");
      }
      const text = await response.text();
      try { return { status: response.status, json: JSON.parse(text) as Record<string, unknown> }; } catch { return { status: response.status, json: {} }; }
    },
  };
}

/** A refused call, by status and error type only. */
export function refused(what: string, reply: Reply): string {
  const type = reply.json["errorType"];
  // Rocket.Chat's error types are lower-case words joined by dashes, such as error-unauthorized; anything else is not printed.
  return `${what} failed: HTTP ${String(reply.status)}${typeof type === "string" && /^[a-z]+(-[a-z]+){0,6}$/.test(type) ? ` (${type})` : ""}`;
}

// The relay app's settings (tools/token-app/README.md, "Settings"). The first
// two connect it to the engine; routes_json optionally overrides agent names.
export const relaySettings = { required: ["engine_url", "relay_secret"], routing: ["routes_json"] } as const;

interface AppState { installed: boolean; version?: string; enabled: boolean; unset: string[]; invalidRouting: string[] }

// The relay's alias and agent id grammar (tools/token-app/src/relay.ts).
const agentPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Which routing settings the relay would refuse, by name only. Matches parseRoutes in
 * tools/token-app/src/relay.ts: empty or absent routes_json is valid, and anything else
 * must be a JSON object mapping alias to agent id, where {} is valid too.
 */
export function invalidRoutingSettings(routes: unknown): string[] {
  if (routes === undefined || routes === "") return [];
  if (typeof routes !== "string") return ["routes_json"];
  let parsed: unknown;
  try { parsed = JSON.parse(routes); } catch { return ["routes_json"]; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return ["routes_json"];
  return Object.entries(parsed).some(([alias, agentId]) => !agentPattern.test(alias) || typeof agentId !== "string" || !agentPattern.test(agentId)) ? ["routes_json"] : [];
}

/** The installed relay app, which required settings are unset, and whether routes_json is invalid; no value is returned. */
export async function readApp(ws: Workspace, id: string): Promise<AppState> {
  const installed = await ws.call("GET", "/api/apps/installed");
  if (installed.status === 401 || installed.status === 403) throw new Problem("ERROR", `${refused("Reading the installed apps", installed)}: the token has no right to read apps`);
  if (installed.status !== 200) throw new Problem("ERROR", refused("Reading the installed apps", installed));
  const app = (Array.isArray(installed.json["apps"]) ? installed.json["apps"] as { id?: string; version?: string; status?: string }[] : []).find((entry) => entry.id === id);
  if (app === undefined) return { installed: false, enabled: false, unset: [], invalidRouting: [] };
  const reply = await ws.call("GET", `/api/apps/${id}/settings`);
  if (reply.status !== 200) throw new Problem("ERROR", refused("Reading the app's settings", reply));
  const raw = (reply.json["settings"] ?? {}) as Record<string, { id?: string; value?: unknown; packageValue?: unknown }> | { id?: string; value?: unknown; packageValue?: unknown }[];
  // A setting never saved reads as value null; the relay then uses its packageValue default.
  const values = new Map((Array.isArray(raw) ? raw : Object.values(raw)).map((setting) => [setting.id ?? "", setting.value ?? setting.packageValue]));
  const blank = (setting: string) => { const value = values.get(setting); return typeof value !== "string" || value.trim() === ""; };
  const unset = relaySettings.required.filter(blank);
  const invalidRouting = invalidRoutingSettings(values.get("routes_json"));
  return {
    installed: true, enabled: typeof app.status === "string" && app.status.endsWith("enabled") && !app.status.includes("disabled"),
    ...(typeof app.version === "string" ? { version: app.version } : {}), unset, invalidRouting,
  };
}
