import { hostRow, routeCallsRow, routeRow } from "./accounting.ts";
import type { MetricsBinding } from "./metrics.ts";
import type { HostEntry } from "./model.ts";
import type { ModelRouteSet } from "./model-routes.ts";

// Owner/admin budget headroom and Prometheus metrics visibility helpers for
// deterministic agent status checks (ADR 0076). Never exposes raw USD figures
// or raw bind hosts/IPs.

export type BudgetState = "ok" | "warning" | "critical" | "exhausted";
export type BudgetScope = "agent" | "route" | "host" | "calls" | "key";
export interface StatusBudget { percentUsed: number; state: BudgetState; scope: BudgetScope; resetsAt: "00:00 UTC" | "none" }
export type StatusMetrics = { enabled: false } | { enabled: true; bind: "loopback" | "network"; port: number };

export interface BudgetDeps {
  routes: Pick<ModelRouteSet, "capOf" | "keyMetrics">;
  hostDailyBudgetNanoUsd(): number | undefined;
  todaySpendRows(day: string, rowIds: readonly string[]): Promise<ReadonlyMap<string, { spentNano: number; reservedNano: number }>>;
}

const bandRank: Record<BudgetState, number> = { ok: 0, warning: 1, critical: 2, exhausted: 3 };

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

/** Reports whether Prometheus metrics are enabled plus bind class and port, never the raw bind host or IP. */
export function statusMetrics(binding: MetricsBinding | undefined): StatusMetrics {
  if (binding === undefined) return { enabled: false };
  return { enabled: true, bind: isLoopbackHost(binding.host) ? "loopback" : "network", port: binding.port };
}

function bandOf(percentUsed: number, exhausted: boolean): BudgetState {
  return exhausted ? "exhausted" : percentUsed >= 90 ? "critical" : percentUsed >= 80 ? "warning" : "ok";
}

function tighter(best: StatusBudget | undefined, next: StatusBudget): StatusBudget {
  if (best === undefined) return next;
  const diff = bandRank[next.state] - bandRank[best.state];
  if (diff !== 0) return diff > 0 ? next : best;
  return next.percentUsed > best.percentUsed ? next : best;
}

const configuredCap = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value) && value >= 0;
const usedNanoOf = (rows: ReadonlyMap<string, { spentNano: number; reservedNano: number }>, id: string): number => {
  const row = rows.get(id);
  return row === undefined ? 0 : Math.max(0, row.spentNano + row.reservedNano);
};

/**
 * Evaluates the tightest applicable daily spend, call-cap, or OpenRouter total-key budget band for an owner/admin
 * status check, gated strictly by `cap?.class` so `local`/`unassigned` skip reads and `unmetered` ignores peer USD.
 */
export async function computeStatusBudget(entry: HostEntry, modelRoute: string, deps: BudgetDeps): Promise<StatusBudget | undefined> {
  if (modelRoute === "unassigned") return undefined;
  const cap = deps.routes.capOf(entry.profile?.model);
  if (cap?.class === "local") return undefined;
  const day = new Date().toISOString().slice(0, 10);
  const agentLimit = entry.dailyBudgetNanoUsd;
  const hostLimit = deps.hostDailyBudgetNanoUsd();
  let best: StatusBudget | undefined;
  if (cap?.class === "unmetered") {
    const dbRowIds: string[] = [routeCallsRow(modelRoute)];
    if (configuredCap(agentLimit)) dbRowIds.push(entry.agent.agentId);
    if (configuredCap(hostLimit)) dbRowIds.push(hostRow);
    let rows: ReadonlyMap<string, { spentNano: number; reservedNano: number }>;
    try { rows = await deps.todaySpendRows(day, dbRowIds); } catch { return undefined; }
    if (configuredCap(cap.dailyCallCap)) {
      const used = usedNanoOf(rows, routeCallsRow(modelRoute));
      const percentUsed = cap.dailyCallCap === 0 ? 100 : Math.min(100, Math.floor((used * 100) / cap.dailyCallCap));
      best = tighter(best, { percentUsed, state: bandOf(percentUsed, used + 1 > cap.dailyCallCap), scope: "calls", resetsAt: "00:00 UTC" });
    }
    if (configuredCap(agentLimit) && usedNanoOf(rows, entry.agent.agentId) > agentLimit) {
      best = tighter(best, { percentUsed: 100, state: "exhausted", scope: "agent", resetsAt: "00:00 UTC" });
    }
    if (configuredCap(hostLimit) && usedNanoOf(rows, hostRow) > hostLimit) {
      best = tighter(best, { percentUsed: 100, state: "exhausted", scope: "host", resetsAt: "00:00 UTC" });
    }
    return best;
  }
  const routeLimit = cap?.class === "priced" ? cap.dailyCapNanoUsd : undefined;
  const keyBalance = deps.routes.keyMetrics().find((one) => one.routeId === modelRoute && one.limitNano > 0n);
  const dbRowIds: string[] = [];
  if (configuredCap(agentLimit) && agentLimit > 0) dbRowIds.push(entry.agent.agentId);
  if (configuredCap(routeLimit) && routeLimit > 0) dbRowIds.push(routeRow(modelRoute));
  if (configuredCap(hostLimit) && hostLimit > 0) dbRowIds.push(hostRow);
  let spendRows: ReadonlyMap<string, { spentNano: number; reservedNano: number }> = new Map();
  if (dbRowIds.length > 0) {
    try { spendRows = await deps.todaySpendRows(day, dbRowIds); } catch { return undefined; }
  }
  const checkUsd = (scope: "agent" | "route" | "host", rowId: string, limit: number | undefined): void => {
    if (!configuredCap(limit)) return;
    if (limit === 0) {
      best = tighter(best, { percentUsed: 100, state: "exhausted", scope, resetsAt: "00:00 UTC" });
      return;
    }
    const used = usedNanoOf(spendRows, rowId);
    const percentUsed = Math.min(100, Math.floor((used * 100) / limit));
    best = tighter(best, { percentUsed, state: bandOf(percentUsed, used + entry.turnReserveNanoUsd > limit), scope, resetsAt: "00:00 UTC" });
  };
  checkUsd("agent", entry.agent.agentId, agentLimit);
  checkUsd("route", routeRow(modelRoute), routeLimit);
  checkUsd("host", hostRow, hostLimit);
  if (keyBalance !== undefined) {
    const remaining = keyBalance.remainingNano < 0n ? 0n : keyBalance.remainingNano;
    const used = keyBalance.limitNano > remaining ? keyBalance.limitNano - remaining : 0n;
    const percentUsed = Math.min(100, Number((used * 100n) / keyBalance.limitNano));
    best = tighter(best, { percentUsed, state: bandOf(percentUsed, keyBalance.remainingNano < BigInt(entry.turnReserveNanoUsd)), scope: "key", resetsAt: "none" });
  }
  return best;
}
