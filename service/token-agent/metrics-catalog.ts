import { providerIdPattern } from "../admin/providers.ts";
import type { FailureCategory } from "../failures.ts";
import { modelIdPattern, providerPattern } from "../model-catalogue.ts";
import type { Reason, Via } from "./presence-types.ts";

// Closed Prometheus label tables and bounded-identifier validators for the
// token engine (ADR 0074). Every label value exported on /metrics comes from
// one of these closed sets or a validated catalogue route id and provider.

const maxRouteIdLength = 128;

/**
 * A route id as the catalogue names it (`<provider>/<model>` or admin `@<providerId>/<model>`),
 * never an agent id or free text.
 */
export function metricsRouteId(id: string): boolean {
  if (id.length < 3 || id.length > maxRouteIdLength) return false;
  const slash = id.indexOf("/");
  if (slash <= 0 || slash === id.length - 1) return false;
  const prefix = id.slice(0, slash);
  const model = id.slice(slash + 1);
  if (!modelIdPattern.test(model)) return false;
  return prefix.startsWith("@") ? providerIdPattern.test(prefix.slice(1)) : providerPattern.test(prefix);
}

/** A provider name matching the model catalogue's bounded slug pattern. */
export function metricsProvider(provider: string): boolean {
  return providerPattern.test(provider);
}

export const answerVias = { live: "live", "catch-up": "catch_up", slash: "slash", retry: "retry", approval: "approval" } as const satisfies Record<Via, string>;
export const answerOutcomes = ["ok", "failed", "aborted", "fallback_plain"] as const;
export type AnswerOutcome = (typeof answerOutcomes)[number];
export const answerDurationBuckets = [1, 2, 5, 10, 15, 30, 60, 120, 300] as const;

export const voteValues = ["up", "down"] as const;
export type VoteValue = (typeof voteValues)[number];
export const voteOutcomes = ["new", "changed", "same", "refused"] as const;
export type VoteMetricOutcome = (typeof voteOutcomes)[number];

export const failureLabels = {
  "queue timeout": "queue_timeout",
  "model timeout": "model_timeout",
  "tool timeout": "tool_timeout",
  "step limit": "step_limit",
  "spend limit": "spend_limit",
  "question too long": "question_too_long",
  "question refused": "question_refused",
  "model did not start": "model_did_not_start",
  "provider error": "provider_error",
  "tool error": "tool_error",
  "ownership lost": "ownership_lost",
  "approval refused": "approval_refused",
  "unexpected error": "unexpected_error",
} as const satisfies Record<FailureCategory, string>;

export const refusalLabels = {
  draft: "draft",
  disabled: "disabled",
  "needs-token": "needs_token",
  "room-type": "room_type",
  "room-not-allowed": "room_not_allowed",
  "room-not-listed": "room_not_listed",
  "room-not-joined": "room_not_joined",
  "room-dm-members": "room_dm_members",
  "asker-not-allowed": "asker_not_allowed",
  "asker-guest": "asker_guest",
  "asker-federated": "asker_federated",
  "asker-not-person": "asker_not_person",
  "asker-inactive": "asker_inactive",
  "asker-no-allowed-room": "asker_no_allowed_room",
  "asker-roles-unavailable": "asker_roles_unavailable",
  "questions-disabled": "questions_disabled",
  user_busy: "user_busy",
  hourly_limit: "hourly_limit",
  daily_limit: "daily_limit",
  "dm-not-joined": "dm_not_joined",
  busy: "busy",
  "spend-limit": "spend_limit",
  "spend-unavailable": "spend_unavailable",
  "settings-held": "settings_held",
  "agent-off": "agent_off",
  duplicate: "duplicate",
  "not-requester": "not_requester",
  "unknown-answer": "unknown_answer",
  "not-listening": "not_listening",
  "unknown-agent": "unknown_agent",
  "ambiguous-agent": "ambiguous_agent",
} as const satisfies Record<Reason, string>;

export const ingressDoors = ["relay", "reload", "usage", "entry-check"] as const;
export const ingressReasons = ["method", "size", "signature", "shape", "replay", "unknown_agent", "ambiguous_agent"] as const;
export const ingressDoorSet = new Set<string>(ingressDoors);
export const ingressReasonSet = new Set<string>(ingressReasons);

export const agentStates = ["listening", "stopped", "needs_token", "degraded", "disabled"] as const;
export type AgentState = (typeof agentStates)[number];

export const subjectLabels = ["file", "command", "browser", "connector_tool", "data_guard"] as const;
export type SubjectLabel = (typeof subjectLabels)[number];

export const approvalDecisions = ["approved", "denied", "expired", "cancelled", "interrupted", "refused"] as const;
export type ApprovalDecision = (typeof approvalDecisions)[number];

export const connectorDecisions = ["read_only", "free_read", "approved", "standing", "refused"] as const;
export type ConnectorDecision = (typeof connectorDecisions)[number];

export const connectorOutcomes = [
  "ok", "error", "tool_error", "tool_changed", "tool_unavailable", "connection_refused", "connection_outcome_unknown", "connection_result_withheld",
  "connection_reply_too_large", "auth_required_before_call", "grant_revoked", "operation_refused", "content_withheld", "connection_not_in_fence",
  "credential_changed", "credential_key_unreadable", "connector_drops_unwritable", "tool_needs_reapproval", "arguments_refused", "approval_check_failed",
  "no_approvers", "too_large_to_show", "class_changed", "standing_withdrawn", "replay_refused", "seat_tool_connector_unapproved", "seat_tool_not_published",
  "connector_unreachable", "connector_unverified", "connector_drops_unavailable", "connector_registry_unreadable", "seat_tool_zone_changed",
  "connector_secret_missing", "connector_secret_outside", "connector_secret_not_file", "connector_secret_open", "connector_secret_too_large", "connector_secret_unusable",
  "other",
] as const;
export type ConnectorOutcome = (typeof connectorOutcomes)[number];
export const connectorOutcomeSet = new Set<string>(connectorOutcomes);

const gateRefusalOutcomes = new Set<ConnectorOutcome>([
  "tool_needs_reapproval", "arguments_refused", "approval_check_failed", "no_approvers", "too_large_to_show", "class_changed", "standing_withdrawn",
  "replay_refused", "seat_tool_connector_unapproved", "seat_tool_not_published", "grant_revoked", "content_withheld", "operation_refused", "auth_required_before_call",
]);

export const claimRefusalReasons = [
  "capacity_full",
  "seat_collision",
  "seat_retired",
  "seat_id_invalid",
  "agent_not_bot",
  "retired_store_unavailable",
  "token_file_unsafe",
  "token_file_mismatch",
  "identity_unconfirmed",
  "identity_mismatch",
  "listing_mismatch",
  "decrypt_failed",
  "claim_not_found",
  "claim_already_consumed",
  "answer_invalid",
  "payload_invalid",
  "claim_rate_limited",
  "other",
] as const;
export type ClaimRefusalReason = (typeof claimRefusalReasons)[number];
const claimRefusalSet = new Set<string>(claimRefusalReasons);

export function claimRefusalLabel(reason: string): ClaimRefusalReason {
  const mapped = reason.replaceAll("-", "_");
  return claimRefusalSet.has(mapped) ? mapped as ClaimRefusalReason : "other";
}

export function subjectLabel(kind: string): SubjectLabel | undefined {
  if (kind === "file") return "file";
  if (kind === "command" || kind === "browser") return kind;
  if (kind === "connector-tool") return "connector_tool";
  if (kind === "data-guard") return "data_guard";
  return undefined;
}

export function classifySpendRow(row: string): { kind: "host" } | { kind: "route"; id: string } | { kind: "calls"; id: string } | undefined {
  if (row === "_host") return { kind: "host" };
  if (row.startsWith("_route_calls:")) {
    const id = row.slice("_route_calls:".length);
    return metricsRouteId(id) ? { kind: "calls", id } : undefined;
  }
  if (row.startsWith("_route:")) {
    const id = row.slice("_route:".length);
    return metricsRouteId(id) ? { kind: "route", id } : undefined;
  }
  return undefined;
}

export function scopeOf(kind: { kind: "host" } | { kind: "route"; id: string }): string {
  return kind.kind === "host" ? "_host" : `_route:${kind.id}`;
}

export function connectorDecision(decision: string | undefined, outcome: ConnectorOutcome): ConnectorDecision {
  if (decision === "free-read") return "free_read";
  if (decision === "approved") return "approved";
  if (decision === "standing") return "standing";
  if (gateRefusalOutcomes.has(outcome)) return "refused";
  return "read_only";
}
