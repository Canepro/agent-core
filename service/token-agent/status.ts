import { isConnectorToolId } from "../connectors/tool-id.ts";
import { MAX_MEMORY_RETENTION_DAYS } from "../seats/record.ts";
import type { commandsSelf } from "../workspace/command-off.ts";
import type { FilesReach } from "../workspace/workspace.ts";
import type { WithheldTool } from "./connectors.ts";
import { type MetricsBinding, metricsRouteId } from "./metrics.ts";
import { effectiveMemoryRetentionDays, type HostEntry } from "./model.ts";
import type { ModelRouteSet } from "./model-routes.ts";
import { agentRefusal, type AskerFacts, askerRefusal, type Refusal } from "./policy.ts";
import type { Presence } from "./presence.ts";
import { hintsRoom, type RoomHint } from "./presence-types.ts";
import type { HostRoles } from "./relay-roles.ts";
import type { RouteDownReason, RouteState } from "./route-health.ts";
import { agentName } from "./spec.ts";
import { type BudgetScope, type BudgetState, computeStatusBudget, type StatusBudget, type StatusMetrics, statusMetrics } from "./status-budget.ts";

export type { BudgetScope, BudgetState, StatusBudget, StatusMetrics };

// Deterministic, read-only, zero-LLM-spend agent status handler for signed POST /relay (ADR 0076).
// Runs in five fixed steps: agent resolution (ingress.ts), two-tier in-memory rate limiting before any
// network or DB call, caller identity + online/offline role verification (with mid-check 401 fallback),
// privileged vs regular branching (askerRefusal before !listening to prevent an askerScope oracle), and
// fixed-field audit logging (token-agent-status).

export interface StatusEvent { kind: "status"; nonce: string; agentId: string; roomId: string; roomType: string; userId: string; username: string }
export type StatusState = "listening" | "degraded" | "stopped" | "needs_token" | "disabled" | "draft";
export type StatusReason = Refusal | "dm-not-joined" | "not-listening" | "status-rate-limit";

export interface AgentStatusPayload {
  agentName: string; state: StatusState; modelRoute: string; routeState: RouteState;
  toolsActive: number; files: FilesReach; commands: "off" | "ask" | "allow"; connectorActions: boolean;
  memoryRetentionDays: number; questionLimits: { perHour: number; perDay: number }; serviceVersion?: string;
  toolsWithheld?: number; commandsRoomRestricted?: boolean; routeReason?: RouteDownReason;
  withheldReasons?: string[]; budget?: StatusBudget; metrics?: StatusMetrics;
}

export type StatusOutcome =
  | { outcome: "status"; status: AgentStatusPayload }
  | { outcome: "refused"; reason: StatusReason; hint?: RoomHint; botUserId?: string }
  | { outcome: "unavailable"; reason: "asker-roles-unavailable" | "not-listening" };

export interface StatusAgentSummary {
  toolsActive: number; withheld: readonly WithheldTool[]; files: FilesReach;
  commandsPolicy: ReturnType<typeof commandsSelf>; connectorActions: boolean;
}

export type StatusPresence = Pick<Presence, "state" | "askerFacts" | "check" | "hintFor" | "current">;

export interface StatusDeps {
  personKey(userId: string): string;
  agentUsers(): ReadonlySet<string>;
  roles: Pick<HostRoles, "resolve">;
  routes: Pick<ModelRouteSet, "routeIdOf" | "status" | "capOf" | "keyMetrics">;
  hostMemoryRetentionDays: number;
  defaultUserLimits: { perHour: number; perDay: number };
  hostDailyBudgetNanoUsd(): number | undefined;
  serviceVersion?: string | undefined;
  metricsBind?: MetricsBinding | undefined;
  statusAgent(entry: HostEntry): StatusAgentSummary;
  todaySpendRows(day: string, rowIds: readonly string[]): Promise<ReadonlyMap<string, { spentNano: number; reservedNano: number }>>;
  log(line: Record<string, unknown>): void;
}

const rateWindowMs = 60_000;
const perAgentLimit = 10;
const perPersonLimit = 30;
const maxRateEntries = 10_000;
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]{1,32})?$/;
const allowedRoomTypes = new Set(["c", "p", "d"]);

interface RateBucket { windowStart: number; count: number }

function createStatusLimiter() {
  const perAgent = new Map<string, RateBucket>();
  const perPerson = new Map<string, RateBucket>();
  const atLimit = (map: Map<string, RateBucket>, key: string, limit: number, now: number): boolean => {
    const hit = map.get(key);
    return hit !== undefined && now - hit.windowStart < rateWindowMs && hit.count >= limit;
  };
  const record = (map: Map<string, RateBucket>, key: string, now: number): void => {
    const hit = map.get(key);
    if (hit !== undefined && now - hit.windowStart < rateWindowMs) { hit.count += 1; return; }
    if (hit !== undefined) map.delete(key);
    if (map.size >= maxRateEntries) {
      for (const [entryKey, item] of map) if (now - item.windowStart >= rateWindowMs) map.delete(entryKey);
      if (map.size >= maxRateEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    }
    map.set(key, { windowStart: now, count: 1 });
  };
  return (agentId: string, personKey: string, now = Date.now()): boolean => {
    const pair = `${agentId}\0${personKey}`;
    if (atLimit(perAgent, pair, perAgentLimit, now) || atLimit(perPerson, personKey, perPersonLimit, now)) return false;
    record(perAgent, pair, now);
    record(perPerson, personKey, now);
    return true;
  };
}

const isListening = (presence: StatusPresence | undefined): presence is StatusPresence => presence?.state.listening === true;

function statusStateOf(entry: HostEntry, presence: StatusPresence | undefined, withheldCount: number): StatusState {
  if (entry.agent.status === "draft") return "draft";
  // A refused agent (model.ts) listens only to say it is off: off, as a disabled one is.
  if (entry.agent.status === "disabled" || entry.agent.status === "refused") return "disabled";
  if ((presence?.state.tokenState ?? entry.agent.tokenState) === "needs-token") return "needs_token";
  if (!isListening(presence)) return "stopped";
  return withheldCount > 0 ? "degraded" : "listening";
}

async function buildStatusPayload(entry: HostEntry, presence: StatusPresence | undefined, roomId: string, ownerView: boolean, deps: StatusDeps): Promise<AgentStatusPayload> {
  const summary = deps.statusAgent(entry);
  const withheldCount = Math.max(0, Math.trunc(summary.withheld.length));
  const state = statusStateOf(entry, presence, withheldCount);
  const rawRoute = deps.routes.routeIdOf(entry.profile?.model);
  const modelRoute = rawRoute !== undefined && metricsRouteId(rawRoute) ? rawRoute : "unassigned";
  const liveRoute = modelRoute === "unassigned" ? undefined : deps.routes.status().find((one) => one.routeId === modelRoute);
  const routeState: RouteState = liveRoute?.state === "available" ? "available" : "unavailable";
  const routeReason: RouteDownReason | undefined = routeState === "available" ? undefined : modelRoute === "unassigned" ? "model-route-unavailable" : liveRoute?.reason ?? "model-route-unavailable";
  const cmdInfo = summary.commandsPolicy;
  const roomIds = entry.agent.approvalPolicy.computerRoomIds;
  const fenced = cmdInfo?.connectors === true || entry.profile?.tools?.some(isConnectorToolId) === true;
  const commands: "off" | "ask" | "allow" = cmdInfo === undefined || (!ownerView && roomIds !== undefined && !roomIds.includes(roomId))
    ? "off"
    : fenced && cmdInfo.mode === "allow"
      ? "ask"
      : cmdInfo.mode;
  const limits = entry.limits ?? deps.defaultUserLimits;
  const memoryRetentionDays = Math.max(0, Math.min(MAX_MEMORY_RETENTION_DAYS, Math.trunc(effectiveMemoryRetentionDays(entry, deps.hostMemoryRetentionDays))));
  const serviceVersion = deps.serviceVersion !== undefined && versionPattern.test(deps.serviceVersion) ? deps.serviceVersion : undefined;
  const base: AgentStatusPayload = {
    agentName: agentName(entry),
    state,
    modelRoute,
    routeState,
    toolsActive: Math.max(0, Math.trunc(summary.toolsActive)),
    files: summary.files,
    commands,
    connectorActions: summary.connectorActions,
    memoryRetentionDays,
    questionLimits: { perHour: Math.max(0, Math.trunc(limits.perHour)), perDay: Math.max(0, Math.trunc(limits.perDay)) },
    ...(serviceVersion === undefined ? {} : { serviceVersion }),
  };
  if (!ownerView) return base;
  const withheldReasons = withheldCount > 0 ? [...new Set(summary.withheld.map((one) => one.reason))].sort() : undefined;
  const budget = await computeStatusBudget(entry, modelRoute, deps);
  return {
    ...base,
    toolsWithheld: withheldCount,
    ...(commands !== "off" && cmdInfo?.someRooms === true ? { commandsRoomRestricted: true } : {}),
    ...(routeReason === undefined ? {} : { routeReason }),
    ...(withheldReasons === undefined ? {} : { withheldReasons }),
    ...(budget === undefined ? {} : { budget }),
    metrics: statusMetrics(deps.metricsBind),
  };
}

/** Creates the signed POST /relay `kind: "status"` handler (ADR 0076). */
export function createStatusHandler(deps: StatusDeps) {
  const allowRate = createStatusLimiter();
  return async (event: StatusEvent, entry: HostEntry, presence: StatusPresence | undefined): Promise<StatusOutcome> => {
    const { agentId } = entry.agent;
    const audit = (outcome: "ok" | "refused" | "unavailable", ownerView: boolean, reason?: StatusReason): void => {
      deps.log({ event: "token-agent-status", agentId, roomId: event.roomId, outcome, ...(reason === undefined ? {} : { reason }), ownerView });
    };
    const refused = (reason: StatusReason, hint?: RoomHint, botUserId?: string): StatusOutcome => {
      audit("refused", false, reason);
      return hint !== undefined && botUserId !== undefined ? { outcome: "refused", reason, hint, botUserId } : { outcome: "refused", reason };
    };
    const unavailable = (reason: "asker-roles-unavailable" | "not-listening"): StatusOutcome => {
      audit("unavailable", false, reason);
      return { outcome: "unavailable", reason };
    };

    // Step 2: Two-tier in-memory rate limit before any role, authority, or DB call.
    if (!allowRate(agentId, deps.personKey(event.userId))) return refused("status-rate-limit");

    // Step 3: Caller identity and online/offline role verification (fail-closed).
    if (deps.agentUsers().has(event.userId)) return refused("asker-not-person");
    if (event.username.includes(":")) return refused("asker-federated");
    let asker: AskerFacts | undefined | "asker-roles-unavailable";
    if (isListening(presence)) {
      try {
        asker = await presence.askerFacts(event.userId);
      } catch {
        if (!isListening(presence)) asker = await deps.roles.resolve(event.userId, event.username);
        else return unavailable("asker-roles-unavailable");
      }
    } else {
      asker = await deps.roles.resolve(event.userId, event.username);
    }
    if (asker === "asker-roles-unavailable") return unavailable("asker-roles-unavailable");
    if (asker === undefined) return refused("asker-not-allowed");
    const accountRefused = askerRefusal({ userId: entry.agent.userId, askerScope: { mode: "all_users", userIds: [] } }, asker);
    if (accountRefused === "asker-roles-unavailable") return unavailable("asker-roles-unavailable");
    if (accountRefused !== undefined) return refused(accountRefused);

    // Step 4: Privileged vs regular caller branching (zero askerScope oracle).
    const isPrivileged = asker.roles?.includes("admin") === true
      || (event.userId === entry.agent.ownerUserId && entry.agent.ownerUserId !== entry.agent.userId);
    if (isPrivileged) {
      if (!allowedRoomTypes.has(event.roomType)) return refused("room-type");
      const status = await buildStatusPayload(entry, presence, event.roomId, true, deps);
      audit("ok", true);
      return { outcome: "status", status };
    }
    const scopeRefused = askerRefusal(entry.agent, asker);
    if (scopeRefused !== undefined) return refused(scopeRefused);
    if (!isListening(presence) || agentRefusal(entry.agent) !== undefined) return unavailable("not-listening");
    if (!allowedRoomTypes.has(event.roomType)) return refused("room-type");
    let checked: Refusal | undefined;
    try { checked = await presence.check(event.roomId, event.userId); } catch { return unavailable("not-listening"); }
    if (!isListening(presence)) return unavailable("not-listening");
    if (checked === "asker-roles-unavailable") return unavailable("asker-roles-unavailable");
    if (checked === "draft" || checked === "disabled" || checked === "needs-token") return unavailable("not-listening");
    if (checked !== undefined) {
      const reason: StatusReason = checked === "room-not-joined" && event.roomType === "d" ? "dm-not-joined" : checked;
      if (hintsRoom(reason, event.roomType)) {
        const hint = await presence.hintFor(event.roomId, event.userId, reason).catch(() => undefined);
        if (hint !== undefined && isListening(presence)) return refused(reason, hint, presence.current().userId);
      }
      return refused(reason);
    }
    const status = await buildStatusPayload(entry, presence, event.roomId, false, deps);
    audit("ok", false);
    return { outcome: "status", status };
  };
}
