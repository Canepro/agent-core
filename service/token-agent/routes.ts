import { type DataPolicy, dataPolicySummary, type DeclaredDataPolicy, type ModelRoute, type ModelSettings, openRouterNative } from "../config.ts";
import { probeRouteKey } from "../consumers/model.ts";
import { nativeProviderBase, unpaidProbeUrl } from "../model-destinations.ts";
import { KeyReadCapability, OPENROUTER_KEY_LIMIT_URL } from "../spend/capability.ts";
import type { RouteCap, SpendBook, SpendReserve } from "./accounting.ts";
import type { RouteStatus } from "./route-health.ts";

// What the token host (main.ts) decides about its one model route before it serves (R1, R2, R6, Slice A): the
// route's own spend cap, whether the OpenRouter key-limit read applies to it, the unpaid probe it is checked with,
// the gate that refuses turns while its key is refused, and the line the Agents page shows for it.

/**
 * The route's cap for the spend book, or undefined for the legacy route (no declared class), which keeps the agent and
 * host rows alone. A priced route needs a daily dollar cap: its own AGENT_CORE_MODEL_DAILY_CAP_USD or the host's day
 * budget; with neither, the start stops with `model-route-cap-required`.
 */
export function routeCap(model: Pick<ModelSettings, "routeClass" | "dailyCapNanoUsd" | "dailyCallCap">, routeId: string, hostBudget: number | undefined, adminDayCalls?: number): RouteCap | undefined {
  // An administrator's route also takes a call on the host's admin day row (accounting.ts adminCallsRow).
  const admin = adminDayCalls === undefined ? {} : { adminDayCalls };
  switch (model.routeClass) {
    case undefined: return undefined;
    case "priced":
      if (model.dailyCapNanoUsd === undefined && hostBudget === undefined) throw new Error("model-route-cap-required");
      return { id: routeId, class: "priced", dailyCapNanoUsd: model.dailyCapNanoUsd, ...(model.dailyCallCap === undefined ? {} : { dailyCallCap: model.dailyCallCap }), ...admin };
    case "unmetered":
      if (model.dailyCallCap === undefined) throw new Error("model-route-cap-required");
      return { id: routeId, class: "unmetered", dailyCallCap: model.dailyCallCap, ...admin };
    case "local": return { id: routeId, class: "local", ...admin };
  }
}

/** Whether the route's spend can be counted for a budget: an unmetered or local route charges nothing, so it always can. */
export function routeCounted(model: Pick<ModelSettings, "routeClass">, priced: boolean): boolean {
  return model.routeClass === "unmetered" || model.routeClass === "local" || priced;
}

/**
 * Whether TOKEN_AGENT_KEY_READ_SECONDS applies: `off` when it is unset; `skip` when the route is not OpenRouter-native,
 * since only OpenRouter's own key has a limit its GET /api/v1/key reads (a Groq or OpenAI route never fails for it);
 * else the ceiling the key's limit is held to, the host's day budget or else the route's own cap. An OpenRouter-native
 * route with neither stops the start with `token-agent-key-ceiling-unavailable`.
 */
export function keyCeilingPlan(model: Pick<ModelSettings, "provider" | "url" | "dataPolicy" | "dailyCapNanoUsd">, keySeconds: number | undefined, hostBudget: number | undefined): { kind: "off" } | { kind: "skip" } | { kind: "poll"; ceilingNano: number } {
  if (keySeconds === undefined) return { kind: "off" };
  if (!openRouterNative(model)) return { kind: "skip" };
  const ceilingNano = hostBudget ?? model.dailyCapNanoUsd;
  if (ceilingNano === undefined) throw new Error("token-agent-key-ceiling-unavailable");
  return { kind: "poll", ceilingNano };
}

/** The book with the route's key check first: no hold while the provider refuses the route's key, so the asker hears the agent is unavailable. */
export function routeGatedSpend(book: SpendBook, route: { available(): boolean }): SpendBook {
  return {
    reserve: (agentId, agentBudget, amount, cap) => route.available() ? book.reserve(agentId, agentBudget, amount, cap) : Promise.resolve<SpendReserve>("spend-unavailable"),
    charge: (agentId, at, amount, cap) => book.charge(agentId, at, amount, cap),
  };
}

/**
 * The route's unpaid probe: OpenRouter's key read on its own address, else GET <base>/models on the address the route
 * sends to, each under a single-use pinned capability (consumers/model.ts probeRouteKey); undefined when the route has
 * no address to probe (an unknown provider without a URL).
 */
export function routeProbe(model: Pick<ModelSettings, "provider" | "url">, route: ModelRoute, env: Readonly<Record<string, string | undefined>>, transport: typeof fetch): ((timeoutMs?: number) => Promise<number>) | undefined {
  const url = unpaidProbeUrl(model.provider, model.url ?? nativeProviderBase(model.provider, env));
  if (url === undefined) return undefined;
  return (timeoutMs = 5000) => {
    const ms = Math.max(100, Math.min(5000, timeoutMs));
    return probeRouteKey({
      route, transport, signal: AbortSignal.timeout(ms),
      capability: new KeyReadCapability({ purpose: url === OPENROUTER_KEY_LIMIT_URL ? "key-limit-read" : "health-models", url, expiresAt: performance.now() + ms }),
    });
  };
}

/** Whole nano-USD as an exact dollar figure, without trailing zeros. */
function dollars(nano: number): string {
  const whole = Math.floor(nano / 1e9);
  const fraction = String(nano % 1e9).padStart(9, "0").replace(/0+$/, "");
  return fraction === "" ? String(whole) : `${String(whole)}.${fraction}`;
}

/** One configured route as report contract 1.4.0 and later carries it in `setup.modelRoutes` (fork recordContract validateSetupModelRoute). */
export interface SetupModelRoute { id: string; provider: string; class: "priced" | "unmetered" | "local"; capLabel?: string; dataPolicySummary?: string }

/**
 * The route's row on the Agents page's Engine Setup (R6): its class, its cap ("unavailable" while its key is
 * refused), and its data policy in one fixed line. The legacy route without a declared class shows only when it is
 * priced; it has no other class to name.
 */
export function setupModelRoute(model: Pick<ModelSettings, "provider" | "routeClass" | "dailyCapUsd" | "dailyCallCap" | "dataPolicy">, routeId: string, priced: boolean, hostBudget: number | undefined, status: RouteStatus | undefined): SetupModelRoute | undefined {
  const routeClass = model.routeClass ?? (priced ? "priced" : undefined);
  if (routeClass === undefined) return undefined;
  const cap = status?.state === "unavailable" ? "unavailable"
    : routeClass === "local" ? "local"
    : routeClass === "unmetered" ? (model.dailyCallCap === undefined ? undefined : `${String(model.dailyCallCap)} calls/day`)
    : model.dailyCapUsd !== undefined ? `$${model.dailyCapUsd}/day` : hostBudget !== undefined ? `$${dollars(hostBudget)}/day` : undefined;
  const policy: DataPolicy | DeclaredDataPolicy | undefined = model.dataPolicy;
  return { id: routeId, provider: model.provider, class: routeClass, ...(cap === undefined ? {} : { capLabel: cap }), ...(policy === undefined ? {} : { dataPolicySummary: dataPolicySummary(policy) }) };
}
