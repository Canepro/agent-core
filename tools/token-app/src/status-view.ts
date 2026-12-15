import { modelIdPattern, providerIdPattern, providerKindPattern } from "./model-views.ts";
import { shownName, validAgentName } from "./relay.ts";

// The private status notice for `/agent <name> status` (ADR 0076): the
// engine's `status` answer (service/token-agent/status.ts), checked field by
// field against the closed words and bounds the engine sends, and written as
// fixed lines. The model route is inline code, so no host in it becomes a
// link (ADR 0037). A known field with a value outside its set fails the whole
// answer, and the person gets the unavailable notice instead; a field this
// relay does not know is never shown.

const states = ["listening", "degraded", "stopped", "needs_token", "disabled", "draft"] as const;
const routeStates = ["available", "unavailable"] as const;
const filesReach = ["none", "thread", "room"] as const;
const commandModes = ["off", "ask", "allow"] as const;
const routeReasons = ["route-auth-failed", "route-key-unreadable", "model-route-unavailable"] as const;
const withheldReasons = ["tool-needs-reapproval", "connector-unreachable", "connector-unverified", "connector-drops-unavailable", "tool-unapproved", "connector-registry-unreadable", "connector-actions-disabled"] as const;
const budgetStates = ["ok", "warning", "critical", "exhausted"] as const;
const budgetScopes = ["agent", "route", "host", "calls", "key"] as const;
const resets = ["00:00 UTC", "none"] as const;
const binds = ["loopback", "network"] as const;
const maxRouteIdLength = 128;
/** service/token-agent/status.ts versionPattern. */
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]{1,32})?$/;
const maxRetentionDays = 3650;

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const oneOf = <T extends string>(set: readonly T[], value: unknown): value is T => typeof value === "string" && (set as readonly string[]).includes(value);
const count = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max;
/** Mirrors service/token-agent/metrics-catalog.ts metricsRouteId, plus `"unassigned"`. */
function routeId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value === "unassigned") return true;
  if (value.length < 3 || value.length > maxRouteIdLength) return false;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return false;
  const prefix = value.slice(0, slash);
  const model = value.slice(slash + 1);
  if (!modelIdPattern.test(model)) return false;
  return prefix.startsWith("@") ? providerIdPattern.test(prefix.slice(1)) : providerKindPattern.test(prefix);
}
const absentOr = (value: unknown, check: (value: unknown) => boolean): boolean => value === undefined || check(value);

function validBudget(value: unknown): boolean {
  if (!isFields(value)) return false;
  return count(value["percentUsed"], 100) && oneOf(budgetStates, value["state"]) && oneOf(budgetScopes, value["scope"]) && oneOf(resets, value["resetsAt"]);
}

function validMetrics(value: unknown): boolean {
  if (!isFields(value)) return false;
  if (value["enabled"] === false) return true;
  return value["enabled"] === true && oneOf(binds, value["bind"]) && count(value["port"], 65_535) && value["port"] !== 0;
}

/** The engine's status answer once checked: what the notice may show. */
interface View {
  agentName: string; state: string; modelRoute: string; routeState: string; toolsActive: number; files: string; commands: string;
  connectorActions: boolean; memoryRetentionDays: number; questionLimits: { perHour: number; perDay: number }; serviceVersion?: string;
  toolsWithheld?: number; commandsRoomRestricted?: boolean; routeReason?: string; withheldReasons?: string[];
  budget?: { percentUsed: number; state: string; scope: string; resetsAt: string }; metrics?: { enabled: false } | { enabled: true; bind: string; port: number };
}

/** Every field the engine's status answer carries, each within its set or bounds; or false. */
function validStatus(status: unknown): status is View {
  if (!isFields(status)) return false;
  const s = status, limits = s["questionLimits"], reasons = s["withheldReasons"];
  return validAgentName(s["agentName"]) && oneOf(states, s["state"]) && routeId(s["modelRoute"]) && oneOf(routeStates, s["routeState"])
    && count(s["toolsActive"]) && oneOf(filesReach, s["files"]) && oneOf(commandModes, s["commands"]) && typeof s["connectorActions"] === "boolean"
    && count(s["memoryRetentionDays"], maxRetentionDays) && isFields(limits) && count(limits["perHour"]) && count(limits["perDay"])
    && absentOr(s["serviceVersion"], (v) => typeof v === "string" && versionPattern.test(v))
    && absentOr(s["toolsWithheld"], (v) => count(v)) && absentOr(s["commandsRoomRestricted"], (v) => typeof v === "boolean")
    && absentOr(s["routeReason"], (v) => oneOf(routeReasons, v))
    && absentOr(reasons, (v) => Array.isArray(v) && v.length <= withheldReasons.length && v.every((one) => oneOf(withheldReasons, one)))
    && absentOr(s["budget"], validBudget) && absentOr(s["metrics"], validMetrics);
}

const onOff = (value: boolean): string => value ? "on" : "off";

/** The notice for an engine's status answer, or undefined when any field is not one the engine may send. */
export function statusNotice(status: unknown): string | undefined {
  if (!validStatus(status)) return undefined;
  const s = status;
  const route = s.modelRoute === "unassigned" ? "none assigned" : `\`${s.modelRoute}\``;
  const routeReason = s.routeReason === undefined ? "" : `: ${s.routeReason}`;
  const withheld = s.toolsWithheld === undefined ? "" : `, ${s.toolsWithheld} withheld`;
  const restricted = s.commandsRoomRestricted === true ? " (some rooms only)" : "";
  const lines = [
    `Status for ${shownName(s.agentName)}: ${s.state === "needs_token" ? "needs token" : s.state}`,
    `Model route: ${route} (${s.routeState}${routeReason})`,
    `Tools: ${s.toolsActive} active${withheld} | Files: ${s.files} | Commands: ${s.commands}${restricted} | Acting connectors: ${onOff(s.connectorActions)}`,
    `Memory retention: ${s.memoryRetentionDays} days | Question limits: ${s.questionLimits.perHour}/hour, ${s.questionLimits.perDay}/day`,
  ];
  if (s.withheldReasons !== undefined && s.withheldReasons.length > 0) lines.push(`Withheld because: ${s.withheldReasons.join(", ")}`);
  const { budget, metrics } = s;
  if (budget !== undefined) lines.push(`Daily budget (${budget.scope}): ${budget.percentUsed}% used (${budget.state}, ${budget.resetsAt === "none" ? "no daily reset" : `resets ${budget.resetsAt}`})`);
  if (metrics !== undefined) lines.push(`Metrics: ${metrics.enabled ? `on (${metrics.bind}, port ${metrics.port})` : "off"}`);
  if (s.serviceVersion !== undefined) lines.push(`Service version: ${s.serviceVersion}`);
  return lines.join("\n");
}
