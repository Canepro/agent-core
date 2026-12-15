import { createServer, type Server } from "node:http";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import { classifyError, type FailureCategory } from "../failures.ts";
import type { RouteCap } from "./accounting.ts";
import {
  type AgentState, agentStates, answerDurationBuckets, type AnswerOutcome, answerOutcomes, answerVias, type ApprovalDecision, approvalDecisions,
  claimRefusalLabel, claimRefusalReasons, classifySpendRow, connectorDecision, connectorDecisions, type ConnectorOutcome,
  connectorOutcomes, connectorOutcomeSet, failureLabels, ingressDoors, ingressDoorSet, ingressReasons, ingressReasonSet,
  metricsProvider, metricsRouteId, refusalLabels, scopeOf, type SubjectLabel, subjectLabel, subjectLabels,
  type VoteMetricOutcome, voteOutcomes, type VoteValue, voteValues,
} from "./metrics-catalog.ts";
import type { HostEntry } from "./model.ts";
import type { Reason, Via } from "./presence-types.ts";

// Opt-in Prometheus scrape for the token engine (ADR 0074).
// prom-client owns the text format and the process/nodejs collectors. This
// module only adds engine series, and only with labels from a closed union
// or a validated catalogue route id and provider. A scrape reads memory. Postgres is touched at
// start, on the writes that change the mirrored rows, and on a 60s reconcile.

export { metricsRouteId, type ApprovalDecision };

export interface MetricsBinding { host: string; port: number }
export interface MetricsPresence { state: { listening: boolean; tokenState: string } }
export interface MetricsAgentEntry { agent: Pick<HostEntry["agent"], "agentId" | "status" | "tokenState"> }
export interface MetricsRoute {
  routeId: string;
  provider: string;
  state: "available" | "unavailable";
  cap?: RouteCap | undefined;
}
export interface MetricsKeyBalance {
  routeId: string;
  provider: string;
  remainingNano: bigint;
  limitNano: bigint;
}
export interface LiveReading {
  ownerLockHeld: boolean;
  agents: Record<AgentState, number>;
  withheldTools: number;
  routes: readonly { routeId: string; provider: string; available: boolean }[];
  roleLookupOk: boolean;
  spendLimits: readonly { scope: string; limitNano: number }[];
  routeCallLimits: readonly { routeId: string; limit: number }[];
  keyBalances: readonly { routeId: string; provider: string; remainingNano: number; limitNano: number }[];
}
export interface AggregateSpendRow { agentId: string; spentNano: number; reservedNano: number }
export interface PendingCounts { file: number; command: number; browser: number; connectorTool: number; dataGuard?: number }

/** `TOKEN_AGENT_METRICS_PORT` unset disables the listener. A bad port or a clash with `TOKEN_AGENT_PORT` fails configuration and names no value. */
export function metricsBinding(env: NodeJS.ProcessEnv): MetricsBinding | undefined {
  const raw = env["TOKEN_AGENT_METRICS_PORT"];
  if (raw === undefined || raw === "") return undefined;
  const mainRaw = env["TOKEN_AGENT_PORT"];
  const mainPort = mainRaw === undefined || mainRaw === "" ? 8090 : Number(mainRaw);
  if (!/^[0-9]+$/.test(raw)) throw new Error("setting-invalid: TOKEN_AGENT_METRICS_PORT");
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || port === mainPort) throw new Error("setting-invalid: TOKEN_AGENT_METRICS_PORT");
  const hostRaw = env["TOKEN_AGENT_METRICS_HOST"];
  const host = hostRaw === undefined || hostRaw === "" ? "127.0.0.1" : hostRaw;
  if (host.length > 253 || /[\s/@?#\\]/.test(host)) throw new Error("setting-invalid: TOKEN_AGENT_METRICS_HOST");
  return { host, port };
}

/** Counts from the same in-memory objects `/healthz` and the route set read. Agent ids stay out of the labels. */
export function liveReading(input: {
  ownerLockHeld: boolean;
  entries: readonly MetricsAgentEntry[];
  presences: ReadonlyMap<string, MetricsPresence>;
  withheld: (agentId: string) => number;
  routes: readonly MetricsRoute[];
  roleLookupFailing: boolean;
  hostDailyBudgetNanoUsd?: number | undefined;
  keyBalances?: readonly MetricsKeyBalance[] | undefined;
}): LiveReading {
  const agents: Record<AgentState, number> = { listening: 0, stopped: 0, needs_token: 0, degraded: 0, disabled: 0 };
  let withheldTools = 0;
  for (const entry of input.entries) {
    const { agentId, status, tokenState } = entry.agent;
    const presence = input.presences.get(agentId);
    const withheld = input.withheld(agentId);
    withheldTools += withheld;
    const state: AgentState = status === "draft" || status === "disabled" || status === "refused"
      ? "disabled"
      : (presence?.state.tokenState ?? tokenState) === "needs-token"
        ? "needs_token"
        : !presence?.state.listening
          ? "stopped"
          : withheld > 0
            ? "degraded"
            : "listening";
    agents[state] += 1;
  }
  const routes: { routeId: string; provider: string; available: boolean }[] = [];
  const spendLimits: { scope: string; limitNano: number }[] = [];
  const routeCallLimits: { routeId: string; limit: number }[] = [];
  if (input.hostDailyBudgetNanoUsd !== undefined && Number.isFinite(input.hostDailyBudgetNanoUsd) && input.hostDailyBudgetNanoUsd > 0) {
    spendLimits.push({ scope: "_host", limitNano: input.hostDailyBudgetNanoUsd });
  }
  for (const route of input.routes) {
    if (!metricsRouteId(route.routeId) || !metricsProvider(route.provider)) continue;
    routes.push({ routeId: route.routeId, provider: route.provider, available: route.state === "available" });
    if (route.cap?.class === "priced" && route.cap.dailyCapNanoUsd !== undefined && Number.isFinite(route.cap.dailyCapNanoUsd) && route.cap.dailyCapNanoUsd > 0) {
      spendLimits.push({ scope: `_route:${route.routeId}`, limitNano: route.cap.dailyCapNanoUsd });
    } else if (route.cap?.class === "unmetered" && Number.isFinite(route.cap.dailyCallCap) && route.cap.dailyCallCap > 0) {
      routeCallLimits.push({ routeId: route.routeId, limit: route.cap.dailyCallCap });
    }
  }
  const keyBalances: { routeId: string; provider: string; remainingNano: number; limitNano: number }[] = [];
  for (const key of input.keyBalances ?? []) {
    if (!metricsRouteId(key.routeId) || !metricsProvider(key.provider) || key.limitNano <= 0n) continue;
    const remainingNano = Number(key.remainingNano < 0n ? 0n : key.remainingNano);
    const limitNano = Number(key.limitNano);
    if (!Number.isFinite(remainingNano) || !Number.isFinite(limitNano) || limitNano <= 0) continue;
    keyBalances.push({ routeId: key.routeId, provider: key.provider, remainingNano, limitNano });
  }
  return { ownerLockHeld: input.ownerLockHeld, agents, withheldTools, routes, roleLookupOk: !input.roleLookupFailing, spendLimits, routeCallLimits, keyBalances };
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** How often the in-memory spend and pending-card mirrors are read back from Postgres. A scrape never waits for it. */
const metricsReconcileMs = 60_000;

/** Reads the mirrors back from Postgres on a timer. A tick that is still reading is skipped, so a slow database does not queue another. */
export function startMetricsReconcile(load: () => Promise<void>, intervalMs = metricsReconcileMs): () => void {
  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void load().catch(() => undefined).finally(() => { inFlight = false; });
  }, intervalMs);
  timer.unref();
  return () => { clearInterval(timer); };
}

/** A failure line of class and code only, never the error's message or a path. */
function fixedErrorLog<Event extends string>(event: Event, error: unknown): { event: Event; errorClass?: string; errorCode?: string } {
  const fields = classifyError(error).log;
  const errorClass = fields["errorClass"];
  const errorCode = fields["errorCode"];
  return { event, ...(typeof errorClass === "string" ? { errorClass } : {}), ...(typeof errorCode === "string" ? { errorCode } : {}) };
}

/** The reconcile failure line: class and code only, never the database's text. */
export function metricsReconcileLog(error: unknown): { event: "token-agent-metrics-reconcile-failed"; errorClass?: string; errorCode?: string } {
  return fixedErrorLog("token-agent-metrics-reconcile-failed", error);
}

/** After the scrape socket is listening, an accept error is this line only: the event, the error's class and its code. */
export function metricsServerErrorLog(error: unknown): { event: "token-agent-metrics-server-error"; errorClass?: string; errorCode?: string } {
  return fixedErrorLog("token-agent-metrics-server-error", error);
}

export class EngineMetrics {
  readonly register = new Registry();
  private readonly answers: Counter<"via" | "outcome">;
  private readonly answerDuration: Histogram<"via" | "outcome">;
  private readonly votes: Counter<"vote" | "outcome">;
  private readonly failures: Counter<"category">;
  private readonly refusals: Counter<"reason">;
  private readonly ingress: Counter<"door" | "reason">;
  private readonly approvalDecisions: Counter<"subject_kind" | "decision">;
  private readonly connectorCalls: Counter<"decision" | "outcome">;
  private readonly captures: Counter;
  private readonly spendFailures: Counter;
  private readonly claimRefusals: Counter<"reason">;
  private readonly relayVersion: Gauge<"source" | "part">;
  private readonly relaySeen: Gauge<"matches_shipped">;
  private readonly owner: Gauge;
  private readonly agents: Gauge<"state">;
  private readonly withheld: Gauge;
  private readonly personalSweepFailures: Gauge;
  private readonly routes: Gauge<"route_id" | "provider">;
  private readonly role: Gauge;
  private readonly pending: Gauge<"subject_kind">;
  private readonly spendToday: Gauge<"scope">;
  private readonly spendReserved: Gauge<"scope">;
  private readonly routeCalls: Gauge<"route_id">;
  private readonly spendLimit: Gauge<"scope">;
  private readonly routeCallsLimit: Gauge<"route_id">;
  private readonly keyRemaining: Gauge<"route_id" | "provider">;
  private readonly keyLimit: Gauge<"route_id" | "provider">;
  private reader: () => LiveReading = () => ({
    ownerLockHeld: false,
    agents: { listening: 0, stopped: 0, needs_token: 0, degraded: 0, disabled: 0 },
    withheldTools: 0,
    routes: [],
    roleLookupOk: true,
    spendLimits: [],
    routeCallLimits: [],
    keyBalances: [],
  });
  private pendingCounts: Record<SubjectLabel, number> = { file: 0, command: 0, browser: 0, connector_tool: 0, data_guard: 0 };
  private spendDay = "";
  private spendGen = 0;
  private pendingGen = 0;
  private readonly spent = new Map<string, number>();
  private readonly reserved = new Map<string, number>();
  private readonly calls = new Map<string, number>();
  private renderQueue: Promise<void> = Promise.resolve();
  private server: Server | undefined;
  private defaults = false;

  constructor() {
    const register = this.register;
    const on = <T extends string>(name: string, help: string, labelNames: readonly T[]): Counter<T> => new Counter<T>({ name, help, labelNames: [...labelNames], registers: [register] });
    const gauge = <T extends string>(name: string, help: string, labelNames: readonly T[] = []): Gauge<T> => new Gauge<T>({ name, help, ...(labelNames.length === 0 ? {} : { labelNames: [...labelNames] }), registers: [register] });
    this.answers = on("agent_core_answers_total", "Answers the token engine finished.", ["via", "outcome"]);
    this.answerDuration = new Histogram({ name: "agent_core_answer_duration_seconds", help: "Terminal answer duration in seconds.", labelNames: ["via", "outcome"], buckets: [...answerDurationBuckets], registers: [register] });
    this.votes = on("agent_core_votes_total", "Answer votes by direction and outcome.", ["vote", "outcome"]);
    this.failures = on("agent_core_answer_failures_total", "Answer failures by category.", ["category"]);
    this.refusals = on("agent_core_refusals_total", "Events refused before an answer.", ["reason"]);
    this.ingress = on("agent_core_ingress_refusals_total", "Signed doors that refused a request.", ["door", "reason"]);
    this.approvalDecisions = on("agent_core_approval_decisions_total", "Approval card decisions.", ["subject_kind", "decision"]);
    this.connectorCalls = on("agent_core_connector_calls_total", "Connector calls by how they were allowed and how they ended.", ["decision", "outcome"]);
    this.captures = new Counter({ name: "agent_core_connector_captures_evicted_total", help: "Connector call captures dropped past the gate's cap.", registers: [register] });
    this.spendFailures = new Counter({ name: "agent_core_spend_write_failures_total", help: "Day-spend writes that failed.", registers: [register] });
    this.claimRefusals = on("agent_core_claim_refusals_total", "Dynamic-place token claim refusals by reason.", ["reason"]);
    this.relayVersion = gauge("agent_core_relay_version", "Numeric components of the shipped and last verified relay app versions.", ["source", "part"]);
    this.relaySeen = gauge("agent_core_relay_last_seen_timestamp_seconds", "Unix time of the last verified versioned relay event.", ["matches_shipped"]);
    this.owner = gauge("agent_core_owner_lock_held", "1 while this process holds the Postgres ownership lock.");
    this.agents = gauge("agent_core_agents", "Agents by current state.", ["state"]);
    this.withheld = gauge("agent_core_withheld_tools", "Withheld connector tools across agents.");
    this.personalSweepFailures = gauge("agent_core_personal_token_sweep_failures", "Personal-token leaver sweeps failed in a row; 3 or more needs an operator.");
    this.routes = gauge("agent_core_model_route_available", "1 when an enabled model route can take calls.", ["route_id", "provider"]);
    this.role = gauge("agent_core_role_lookup_ok", "1 when relay role lookup is healthy or unused.");
    this.pending = gauge("agent_core_approvals_pending", "Approval cards still open.", ["subject_kind"]);
    this.spendToday = gauge("agent_core_spend_today_nano_usd", "Today's UTC spent nano-USD for the host or one route.", ["scope"]);
    this.spendReserved = gauge("agent_core_spend_reserved_nano_usd", "Today's UTC reserved nano-USD for the host or one route.", ["scope"]);
    this.routeCalls = gauge("agent_core_route_calls_today", "Today's UTC calls on an unmetered route.", ["route_id"]);
    this.spendLimit = gauge("agent_core_spend_limit_nano_usd", "Configured UTC daily spend cap in nano-USD for the host or one route.", ["scope"]);
    this.routeCallsLimit = gauge("agent_core_route_calls_limit", "Configured UTC daily call cap for an enabled unmetered route.", ["route_id"]);
    this.keyRemaining = gauge("agent_core_key_remaining_nano_usd", "Remaining nano-USD on a total-limit OpenRouter key.", ["route_id", "provider"]);
    this.keyLimit = gauge("agent_core_key_limit_nano_usd", "Configured total limit in nano-USD on a total-limit OpenRouter key.", ["route_id", "provider"]);
    this.seedCounters();
  }

  /** Zero series for every closed label, so a scrape lists the catalogue before the first event. */
  private seedCounters(): void {
    for (const via of Object.values(answerVias)) for (const outcome of answerOutcomes) {
      this.answers.inc({ via, outcome }, 0);
      this.answerDuration.zero({ via, outcome });
    }
    for (const vote of voteValues) for (const outcome of voteOutcomes) this.votes.inc({ vote, outcome }, 0);
    for (const category of Object.values(failureLabels)) this.failures.inc({ category }, 0);
    for (const reason of Object.values(refusalLabels)) this.refusals.inc({ reason }, 0);
    for (const door of ingressDoors) for (const reason of ingressReasons) this.ingress.inc({ door, reason }, 0);
    for (const subjectKind of subjectLabels) for (const decision of approvalDecisions) this.approvalDecisions.inc({ subject_kind: subjectKind, decision }, 0);
    for (const decision of connectorDecisions) for (const outcome of connectorOutcomes) this.connectorCalls.inc({ decision, outcome }, 0);
    this.captures.inc(0);
    this.spendFailures.inc(0);
    for (const reason of claimRefusalReasons) this.claimRefusals.inc({ reason }, 0);
  }

  setLiveReader(read: () => LiveReading): void { this.reader = read; }

  setRelayVersion(source: "shipped" | "seen", version: string): void {
    const values = version.split(".");
    for (const [i, part] of ["major", "minor", "patch"].entries()) this.relayVersion.set({ source, part }, Number(values[i]));
  }
  noteRelaySeen(matchesShipped: boolean, seconds: number): void {
    this.relaySeen.reset();
    this.relaySeen.set({ matches_shipped: String(matchesShipped) }, seconds);
  }
  noteAnswer(via: Via, outcome: AnswerOutcome): void { this.answers.inc({ via: answerVias[via], outcome }); }
  observeAnswerDuration(via: Via, outcome: AnswerOutcome, seconds: number): void {
    if (Number.isFinite(seconds) && seconds >= 0) this.answerDuration.observe({ via: answerVias[via], outcome }, seconds);
  }
  noteVote(vote: VoteValue, outcome: VoteMetricOutcome): void { this.votes.inc({ vote, outcome }); }
  noteFailure(category: FailureCategory): void { this.failures.inc({ category: failureLabels[category] }); }
  noteRefusal(reason: Reason): void { this.refusals.inc({ reason: refusalLabels[reason] }); }
  noteIngress(door: string, reason: string): void {
    const mapped = reason.replaceAll("-", "_");
    if (!ingressDoorSet.has(door) || !ingressReasonSet.has(mapped)) return;
    this.ingress.inc({ door, reason: mapped });
  }
  noteApproval(kind: string, decision: ApprovalDecision, pendingDelta: number): void {
    const subjectKind = subjectLabel(kind);
    if (subjectKind === undefined) return;
    if (pendingDelta !== 0) {
      this.pendingCounts[subjectKind] = Math.max(0, this.pendingCounts[subjectKind] + pendingDelta);
      this.pendingGen += 1;
    }
    this.approvalDecisions.inc({ subject_kind: subjectKind, decision });
  }
  notePending(kind: string, delta: number): void {
    const subjectKind = subjectLabel(kind);
    if (subjectKind === undefined) return;
    this.pendingCounts[subjectKind] = Math.max(0, this.pendingCounts[subjectKind] + delta);
    this.pendingGen += 1;
  }
  noteConnector(decision: string | undefined, outcome: string): void {
    const mapped = outcome.replaceAll("-", "_");
    const known: ConnectorOutcome = connectorOutcomeSet.has(mapped) ? mapped as ConnectorOutcome : "other";
    this.connectorCalls.inc({ decision: connectorDecision(decision, known), outcome: known });
  }
  noteCapturesEvicted(lost: number): void { if (Number.isSafeInteger(lost) && lost > 0) this.captures.inc(lost); }
  notePersonalSweepFailures(inARow: number): void { if (Number.isSafeInteger(inARow) && inARow >= 0) this.personalSweepFailures.set(inARow); }
  noteSpendFailure(): void { this.spendFailures.inc(); }
  noteClaimRefusal(reason: string): void { this.claimRefusals.inc({ reason: claimRefusalLabel(reason) }); }

  spendGeneration(): number { return this.spendGen; }
  pendingGeneration(): number { return this.pendingGen; }

  /**
   * Mirrors one spend write onto today's gauges. `day` is the row's UTC day. A write for any other day is ignored,
   * so settling yesterday's hold after midnight cannot change today's mirrors. An unmetered route's call gauge
   * follows spent plus reserved, so a hold shows at once and a settlement keeps or drops it.
   */
  noteSpendWrite(row: string, reservedDelta: number, spentDelta: number, day?: string): void {
    const kind = classifySpendRow(row);
    if (kind === undefined) return;
    this.rollSpendDay();
    if (day !== undefined && day !== this.spendDay) return;
    this.spendGen += 1;
    if (kind.kind === "calls") {
      const delta = reservedDelta + spentDelta;
      if (delta !== 0) this.calls.set(kind.id, Math.max(0, (this.calls.get(kind.id) ?? 0) + delta));
      return;
    }
    const scope = scopeOf(kind);
    if (reservedDelta !== 0) this.reserved.set(scope, Math.max(0, (this.reserved.get(scope) ?? 0) + reservedDelta));
    if (spentDelta !== 0) this.spent.set(scope, Math.max(0, (this.spent.get(scope) ?? 0) + spentDelta));
  }

  /** Replaces the spend mirrors from Postgres. Skips when a live write landed after `expectedGeneration` was read. */
  applySpend(rows: readonly AggregateSpendRow[], day: string, expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.spendGen) return;
    this.spendDay = day;
    this.spent.clear();
    this.reserved.clear();
    this.calls.clear();
    for (const row of rows) {
      const kind = classifySpendRow(row.agentId);
      if (kind === undefined) continue;
      if (kind.kind === "calls") { this.calls.set(kind.id, finite(row.spentNano) + finite(row.reservedNano)); continue; }
      const scope = scopeOf(kind);
      this.spent.set(scope, finite(row.spentNano));
      this.reserved.set(scope, finite(row.reservedNano));
    }
  }

  /** Replaces the pending-card mirrors from Postgres. Skips when a live write landed after `expectedGeneration` was read. */
  applyPending(counts: PendingCounts, expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.pendingGen) return;
    this.pendingCounts = { file: Math.max(0, finite(counts.file)), command: Math.max(0, finite(counts.command)), browser: Math.max(0, finite(counts.browser)), connector_tool: Math.max(0, finite(counts.connectorTool)), data_guard: Math.max(0, finite(counts.dataGuard ?? 0)) };
  }

  private rollSpendDay(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (this.spendDay === today) return;
    this.spendDay = today;
    this.spent.clear();
    this.reserved.clear();
    this.calls.clear();
  }

  private paint(): void {
    const live = this.reader();
    this.owner.set(live.ownerLockHeld ? 1 : 0);
    for (const state of agentStates) this.agents.set({ state }, live.agents[state]);
    this.withheld.set(live.withheldTools);
    this.routes.reset();
    for (const route of live.routes) this.routes.set({ route_id: route.routeId, provider: route.provider }, route.available ? 1 : 0);
    this.role.set(live.roleLookupOk ? 1 : 0);
    for (const subjectKind of subjectLabels) this.pending.set({ subject_kind: subjectKind }, this.pendingCounts[subjectKind]);
    this.rollSpendDay();
    this.spendToday.reset();
    this.spendReserved.reset();
    this.routeCalls.reset();
    const scopes = new Set<string>(["_host", ...this.spent.keys(), ...this.reserved.keys()]);
    for (const scope of scopes) {
      if (scope !== "_host" && !scope.startsWith("_route:")) continue;
      this.spendToday.set({ scope }, this.spent.get(scope) ?? 0);
      this.spendReserved.set({ scope }, this.reserved.get(scope) ?? 0);
    }
    for (const [routeId, value] of this.calls) this.routeCalls.set({ route_id: routeId }, value);
    this.spendLimit.reset();
    this.routeCallsLimit.reset();
    this.keyRemaining.reset();
    this.keyLimit.reset();
    for (const limit of live.spendLimits) this.spendLimit.set({ scope: limit.scope }, limit.limitNano);
    for (const limit of live.routeCallLimits) this.routeCallsLimit.set({ route_id: limit.routeId }, limit.limit);
    for (const key of live.keyBalances) {
      this.keyRemaining.set({ route_id: key.routeId, provider: key.provider }, key.remainingNano);
      this.keyLimit.set({ route_id: key.routeId, provider: key.provider }, key.limitNano);
    }
  }

  render(): Promise<string> {
    const run = this.renderQueue.then(async () => {
      this.paint();
      return this.register.metrics();
    });
    this.renderQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  listen(binding: MetricsBinding, log?: (line: Record<string, unknown>) => void): Promise<{ port: number; close: () => Promise<void> }> {
    if (!this.defaults) { collectDefaultMetrics({ register: this.register }); this.defaults = true; }
    const server = createServer((request, response) => {
      const path = (request.url ?? "/").split("?")[0];
      if (path !== "/metrics") { response.writeHead(404); response.end(); return; }
      if (request.method !== "GET") { response.writeHead(405, { allow: "GET" }); response.end(); return; }
      void this.render().then((body) => {
        response.writeHead(200, { "content-type": this.register.contentType, "cache-control": "no-store" });
        response.end(body);
      }, () => { response.writeHead(500); response.end(); });
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      const fail = (error: Error): void => { reject(error); };
      server.once("error", fail);
      server.listen(binding.port, binding.host, () => {
        server.off("error", fail);
        server.on("error", (error: Error) => {
          const line: Record<string, unknown> = { ...metricsServerErrorLog(error) };
          log?.(line);
        });
        const address = server.address();
        const port = address !== null && typeof address !== "string" ? address.port : binding.port;
        resolve({ port, close: () => this.close() });
      });
    });
  }

  close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server === undefined) return Promise.resolve();
    return new Promise((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); });
  }
}

let current: EngineMetrics | undefined;

/** The process's metrics, set once `TOKEN_AGENT_METRICS_PORT` is configured. Unset, every note is a no-op and no socket opens. */
export function useEngineMetrics(metrics: EngineMetrics): void { current = metrics; }
/** Drops the process metrics after the scrape socket closes, so a late note is a no-op. */
export function releaseEngineMetrics(): void { current = undefined; }
export function createEngineMetrics(): EngineMetrics { return new EngineMetrics(); }
export function metricsSpendGeneration(): number { return current?.spendGeneration() ?? 0; }
export function metricsPendingGeneration(): number { return current?.pendingGeneration() ?? 0; }

export function noteAnswer(via: Via, outcome: AnswerOutcome): void { current?.noteAnswer(via, outcome); }
export function observeAnswerDuration(via: Via, outcome: AnswerOutcome, seconds: number): void { current?.observeAnswerDuration(via, outcome, seconds); }
export function noteVote(vote: VoteValue, outcome: VoteMetricOutcome): void { current?.noteVote(vote, outcome); }
export function noteAnswerFailure(category: FailureCategory): void { current?.noteFailure(category); }
export function noteRefusal(reason: Reason): void { current?.noteRefusal(reason); }
export function noteIngressRefusal(door: string, reason: string): void { current?.noteIngress(door, reason); }
export function noteApproval(kind: string, decision: ApprovalDecision, pendingDelta: number): void { current?.noteApproval(kind, decision, pendingDelta); }
export function notePendingCreated(kind: string): void { current?.notePending(kind, 1); }
export function notePending(kind: string, delta: number): void { current?.notePending(kind, delta); }
export function noteConnectorCall(decision: string | undefined, outcome: string): void { current?.noteConnector(decision, outcome); }
export function noteCapturesEvicted(lost: number): void { current?.noteCapturesEvicted(lost); }
export function notePersonalSweepFailures(inARow: number): void { current?.notePersonalSweepFailures(inARow); }
export function noteSpendWriteFailure(): void { current?.noteSpendFailure(); }
export function noteClaimRefusal(reason: string): void { current?.noteClaimRefusal(reason); }
export function noteSpendWrite(row: string, reservedDelta: number, spentDelta: number, day?: string): void { current?.noteSpendWrite(row, reservedDelta, spentDelta, day); }
export function applySpendSnapshot(rows: readonly AggregateSpendRow[], day: string, expectedGeneration?: number): void { current?.applySpend(rows, day, expectedGeneration); }
export function applyPendingSnapshot(counts: PendingCounts, expectedGeneration?: number): void { current?.applyPending(counts, expectedGeneration); }
