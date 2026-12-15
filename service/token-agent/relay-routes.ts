import type { HostEntry } from "./model.ts";

// The relay app's optional `routes_json` overrides (tools/token-app), made from the token agents the host runs and
// the shortcuts given, so the administrator copies them instead of typing ids. Without an override the relay sends
// the typed name and the engine resolves it (ingress.ts), so only a name that must point at another agent needs one.
// Keys are sorted, so the same input always gives the same text. An override names an agent the host runs; it may
// repeat that agent's own name or id, never another agent's. tools/token-app/routes.ts prints it from a registry file.

/** The relay's name rule (tools/token-app/src/relay.ts parseRoutes). */
const namePattern = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface RelayRoutes { routes_json: string }

const sorted = (pairs: Iterable<readonly [string, string]>): string => JSON.stringify(Object.fromEntries([...pairs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));

/**
 * The CLI's `--shortcut <name>=<agentId>` flags as a Map, so every name reaches the checks (a plain object would
 * drop `__proto__`); the same name for two agents is refused here, before a later flag could replace an earlier one.
 */
export function shortcutFlags(flags: readonly string[]): Map<string, string> {
  if (flags.length % 2 !== 0) throw new Error("relay-route-usage");
  const shortcuts = new Map<string, string>();
  for (let at = 0; at < flags.length; at += 2) {
    const [name, agentId, ...rest] = (flags[at + 1] ?? "").split("=");
    if (flags[at] !== "--shortcut" || name === undefined || agentId === undefined || rest.length > 0) throw new Error("relay-route-usage");
    if (!namePattern.test(name)) throw new Error("relay-route-invalid");
    const known = shortcuts.get(name);
    if (known !== undefined && known !== agentId) throw new Error("relay-route-conflict");
    shortcuts.set(name, agentId);
  }
  return shortcuts;
}

/** The overrides for these shortcuts; throws a fixed code for an unknown agent, another agent's name, or a bad name. */
export function relayRoutes(agents: readonly Pick<HostEntry, "agent" | "slashAlias">[], shortcuts: ReadonlyMap<string, string> | Readonly<Record<string, string>> = new Map()): RelayRoutes {
  // Each agent's own alias and id: a shortcut may repeat its own agent's, never take another's.
  const names = new Map<string, string>();
  // Ids go in last, so an exact id wins over another agent's alias whatever the registry's order.
  for (const { agent, slashAlias } of agents) names.set(slashAlias, agent.agentId);
  for (const { agent } of agents) names.set(agent.agentId, agent.agentId);
  const ids = new Set(names.values());
  const routes = new Map<string, string>();
  const isMap = (value: typeof shortcuts): value is ReadonlyMap<string, string> => value instanceof Map;
  for (const [name, agentId] of isMap(shortcuts) ? [...shortcuts] : Object.entries(shortcuts)) {
    if (!namePattern.test(name)) throw new Error("relay-route-invalid");
    if (!ids.has(agentId)) throw new Error("relay-route-unknown-agent");
    const known = names.get(name) ?? routes.get(name);
    if (known !== undefined && known !== agentId) throw new Error("relay-route-conflict");
    routes.set(name, agentId);
  }
  return { routes_json: sorted(routes) };
}
