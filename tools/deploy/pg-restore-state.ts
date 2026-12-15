import {
  assertBoolean,
  assertEpochUs,
  assertHex,
  assertInt32,
  assertSchemaName,
  assertSequenceValue,
  assertSignedBigInt,
  assertUuid,
  DATE_RE,
  ISO_UTC_RE,
  PgDeployError,
  type SequenceManifest,
} from "./pg-backup-receipt.ts";
import type { AgentSource } from "../../service/token-agent/place-store.ts";

// Single-transaction REPEATABLE READ READ ONLY JSON-per-line capture and strict parser
// for all 7 safety carry-forward tables, the agent id ledger and tombstone sources, and both engine sequences (ADR 0077, P2-3, R4-P3-1, Obs 2).

export interface RetiredRow {
  readonly agentIdHex: string; readonly botUserIdHex: string; readonly retiredAtUs: string;
  readonly operationIdHex: string | null; readonly releasedAtUs: string | null; readonly releaseAckedAtUs: string | null;
  /** The tombstone's source; null when the live schema predates the column (every tombstone then was a page one). */
  readonly source: AgentSource | null;
}
/** A row of the agent id ledger (ADR 0079 section 3), so an id used after the backup stays used. */
export interface AgentIdRow {
  readonly agentIdHex: string; readonly source: AgentSource; readonly botUserIdHex: string | null; readonly firstStartedAtUs: string;
}
export interface WithdrawnStandingRow {
  readonly standingIdHex: string; readonly withdrawnAtUs: string; readonly withdrawnReason: string | null;
}
export interface RoomCursorRow {
  readonly agentIdHex: string; readonly roomIdHex: string; readonly lastSeen: string;
}
export interface CursorRow {
  readonly agentIdHex: string; readonly lastSeen: string; readonly active: boolean;
  readonly catchUpFloor: string; readonly admittedQuestionSeen: boolean; readonly tokenState: "present" | "needs-token" | null;
}
export interface EventRow {
  readonly agentIdHex: string; readonly eventIdHex: string; readonly claimedAtUs: string;
  readonly replyIdHex: string | null; readonly roomIdHex: string | null; readonly threadIdHex: string | null;
  readonly askedIdHex: string | null; readonly askerIdHex: string | null;
  /**
   * The follow-ons the answer listed, for Retry (`asked_messages`). A missing column, a NULL and an empty list
   * all capture as null and restore as NULL, which every reader treats as an empty list.
   */
  readonly askedMessagesHex: readonly string[] | null;
}
export interface SpendRow {
  readonly agentIdHex: string; readonly day: string; readonly spentNano: string;
  readonly reservedNano: string; readonly carriedUsed: string;
}
export interface LedgerRow {
  readonly id: string; readonly atUs: string; readonly callId: string; readonly toolHex: string;
  readonly systemHex: string; readonly identityHex: string; readonly recordTypeHex: string | null;
  readonly recordIdHex: string | null; readonly outcome: "ok" | "error" | "refused" | "unknown";
  readonly status: number | null; readonly excluded: number; readonly userIdHex: string;
  readonly usernameHex: string; readonly via: "asker" | "trigger"; readonly roomIdHex: string | null;
  readonly threadIdHex: string | null; readonly runIdHex: string | null; readonly agentIdHex: string;
  readonly actionIdHex: string | null;
}
/** A row of `token_agent_taint` (ADR 0083), carried forward alongside working files and chat messages on restore. */
export interface TaintRow {
  readonly scopeKind: "run" | "thread" | "thread-files" | "room-files" | "chat-message";
  readonly agentIdHex: string;
  readonly scopeIdHex: string;
  readonly sourcesHex: readonly string[];
  readonly personal: boolean;
  readonly updatedAtUs: string;
}
export interface CapturedSafetyState {
  readonly retired: readonly RetiredRow[];
  readonly agentIds: readonly AgentIdRow[];
  readonly taint: readonly TaintRow[];
  readonly withdrawnStanding: readonly WithdrawnStandingRow[];
  readonly roomCursors: readonly RoomCursorRow[];
  readonly cursors: readonly CursorRow[];
  readonly events: readonly EventRow[];
  readonly spend: readonly SpendRow[];
  readonly ledger: readonly LedgerRow[];
  readonly sequences: {
    readonly agent_core_access_ledger_id_seq: SequenceManifest;
    readonly agent_core_vote_revision: SequenceManifest;
  };
}

const WITHDRAWN_REASONS = new Set([
  "user-withdrawn", "approver-dropped", "class-changed",
  "tool-changed", "credential-changed", "policy-changed",
]);
const SOURCES = new Set(["page", "file", "admin"]);
const TAINT_SCOPE_KINDS = new Set(["run", "thread", "thread-files", "room-files", "chat-message"]);
const LEDGER_OUTCOMES = new Set(["ok", "error", "refused", "unknown"]);
const LEDGER_VIAS = new Set(["asker", "trigger"]);

const usExpr = (col: string): string =>
  `CASE WHEN ${col} IS NULL THEN NULL ELSE (extract(epoch FROM ${col}) * 1000000)::bigint::text END`;
const hexExpr = (col: string): string =>
  `CASE WHEN ${col} IS NULL THEN NULL ELSE encode(convert_to(${col}, 'UTF8'), 'hex') END`;

/**
 * Builds the single `REPEATABLE READ READ ONLY` JSON-per-line capture script for all 7 tables
 * and both sequences. Captures `agent_core_access_ledger` by time margin (`createdAtUtc - 15m`,
 * `R4-P3-1`) instead of sequence ID so concurrent pre-allocated IDs are never dropped.
 */
export function buildCaptureSql(schema: string, manifestCreatedAtUtc: string, hasAgentIds = false, hasTaint = false): string {
  const s = assertSchemaName(schema, "safety-snapshot");
  if (!ISO_UTC_RE.test(manifestCreatedAtUtc)) throw new PgDeployError("usage", "safety-snapshot", "refused");
  const ledgerWhere = `at >= timestamptz '${manifestCreatedAtUtc}' - interval '15 minutes'`;
  const spendWhere = `day >= (now() AT TIME ZONE 'UTC')::date - 1`;
  return [
    "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;",
    `SELECT 'COUNT:retired=' || count(*)::text FROM "${s}".token_agent_retired;`,
    `SELECT 'ROW:retired=' || json_build_object('agentIdHex', ${hexExpr("agent_id")}, 'botUserIdHex', ${hexExpr("bot_user_id")}, 'retiredAtUs', ${usExpr("retired_at")}, 'operationIdHex', ${hexExpr("operation_id")}, 'releasedAtUs', ${usExpr("released_at")}, 'releaseAckedAtUs', ${usExpr("release_acked_at")}, 'source', to_jsonb(t)->>'source')::text FROM "${s}".token_agent_retired t ORDER BY agent_id;`,
    // The ledger only when the live schema has it (`hasAgentIds`, read under the same fence before this script).
    `SELECT 'COUNT:ids=' || ${hasAgentIds ? `count(*)::text FROM "${s}".token_agent_ids` : "'0'"};`,
    ...(hasAgentIds ? [`SELECT 'ROW:ids=' || json_build_object('agentIdHex', ${hexExpr("agent_id")}, 'source', source, 'botUserIdHex', ${hexExpr("bot_user_id")}, 'firstStartedAtUs', ${usExpr("first_started_at")})::text FROM "${s}".token_agent_ids ORDER BY agent_id;`] : []),
    // Data-guard taint (ADR 0083) carried forward alongside surviving working files and chat rooms when present.
    `SELECT 'COUNT:taint=' || ${hasTaint ? `count(*)::text FROM "${s}".token_agent_taint` : "'0'"};`,
    ...(hasTaint ? [`SELECT 'ROW:taint=' || json_build_object('scopeKind', scope_kind, 'agentIdHex', ${hexExpr("agent_id")}, 'scopeIdHex', ${hexExpr("scope_id")}, 'sourcesHex', (SELECT coalesce(json_agg(encode(convert_to(src, 'UTF8'), 'hex') ORDER BY ord), '[]'::json) FROM unnest(sources) WITH ORDINALITY AS u(src, ord)), 'personal', personal, 'updatedAtUs', ${usExpr("updated_at")})::text FROM "${s}".token_agent_taint ORDER BY scope_kind, agent_id, scope_id;`] : []),
    `SELECT 'COUNT:standing=' || count(*)::text FROM "${s}".workspace_standing_approvals WHERE withdrawn_at IS NOT NULL;`,
    `SELECT 'ROW:standing=' || json_build_object('standingIdHex', ${hexExpr("standing_id")}, 'withdrawnAtUs', ${usExpr("withdrawn_at")}, 'withdrawnReason', withdrawn_reason)::text FROM "${s}".workspace_standing_approvals WHERE withdrawn_at IS NOT NULL ORDER BY standing_id;`,
    `SELECT 'COUNT:room_cursor=' || count(*)::text FROM "${s}".token_agent_room_cursor;`,
    `SELECT 'ROW:room_cursor=' || json_build_object('agentIdHex', ${hexExpr("agent_id")}, 'roomIdHex', ${hexExpr("room_id")}, 'lastSeen', last_seen::text)::text FROM "${s}".token_agent_room_cursor ORDER BY agent_id, room_id;`,
    `SELECT 'COUNT:cursor=' || count(*)::text FROM "${s}".token_agent_cursor;`,
    `SELECT 'ROW:cursor=' || json_build_object('agentIdHex', ${hexExpr("agent_id")}, 'lastSeen', last_seen::text, 'active', active, 'catchUpFloor', catch_up_floor::text, 'admittedQuestionSeen', admitted_question_seen, 'tokenState', token_state)::text FROM "${s}".token_agent_cursor ORDER BY agent_id;`,
    `SELECT 'COUNT:events=' || count(*)::text FROM "${s}".token_agent_events;`,
    `SELECT 'ROW:events=' || json_build_object('agentIdHex', ${hexExpr("agent_id")}, 'eventIdHex', ${hexExpr("event_id")}, 'claimedAtUs', ${usExpr("claimed_at")}, 'replyIdHex', ${hexExpr("reply_id")}, 'roomIdHex', ${hexExpr("room_id")}, 'threadIdHex', ${hexExpr("thread_id")}, 'askedIdHex', ${hexExpr("asked_id")}, 'askerIdHex', ${hexExpr("asker_id")}, 'askedMessagesHex', (SELECT json_agg(encode(convert_to(m.id, 'UTF8'), 'hex') ORDER BY m.n) FROM jsonb_array_elements_text(COALESCE(NULLIF(to_jsonb(t)->'asked_messages', 'null'::jsonb), '[]'::jsonb)) WITH ORDINALITY AS m(id, n)))::text FROM "${s}".token_agent_events t ORDER BY agent_id, event_id;`,
    `SELECT 'COUNT:spend=' || count(*)::text FROM "${s}".token_agent_spend WHERE ${spendWhere};`,
    `SELECT 'ROW:spend=' || json_build_object('agentIdHex', ${hexExpr("agent_id")}, 'day', to_char(day, 'YYYY-MM-DD'), 'spentNano', spent_nano::text, 'reservedNano', reserved_nano::text)::text FROM "${s}".token_agent_spend WHERE ${spendWhere} ORDER BY agent_id, day;`,
    `SELECT 'COUNT:ledger=' || count(*)::text FROM "${s}".agent_core_access_ledger WHERE ${ledgerWhere};`,
    `SELECT 'ROW:ledger=' || json_build_object('id', id::text, 'atUs', ${usExpr("at")}, 'callId', call_id::text, 'toolHex', ${hexExpr("tool")}, 'systemHex', ${hexExpr("system")}, 'identityHex', ${hexExpr("identity")}, 'recordTypeHex', ${hexExpr("record_type")}, 'recordIdHex', ${hexExpr("record_id")}, 'outcome', outcome, 'status', status, 'excluded', excluded, 'userIdHex', ${hexExpr("user_id")}, 'usernameHex', ${hexExpr("username")}, 'via', via, 'roomIdHex', ${hexExpr("room_id")}, 'threadIdHex', ${hexExpr("thread_id")}, 'runIdHex', ${hexExpr("run_id")}, 'agentIdHex', ${hexExpr("agent_id")}, 'actionIdHex', ${hexExpr("action_id")})::text FROM "${s}".agent_core_access_ledger WHERE ${ledgerWhere} ORDER BY id;`,
    `SELECT 'SEQ:ledger=' || json_build_object('lastValue', last_value::text, 'isCalled', is_called)::text FROM "${s}".agent_core_access_ledger_id_seq;`,
    `SELECT 'SEQ:vote=' || json_build_object('lastValue', last_value::text, 'isCalled', is_called)::text FROM "${s}".agent_core_vote_revision;`,
    "COMMIT;",
  ].join("\n") + "\n";
}

function asObj(jsonText: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(jsonText); }
  catch { throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed"); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
  }
  return parsed as Record<string, unknown>;
}

const optHex = (v: unknown): string | null => (v === null ? null : assertHex(v, "safety-snapshot"));
const optHexList = (v: unknown): string[] | null => {
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v)) throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
  return v.map((one) => assertHex(one, "safety-snapshot"));
};
const source = (v: unknown): AgentSource => {
  if (typeof v !== "string" || !SOURCES.has(v)) throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
  return v as AgentSource;
};
const optUs = (v: unknown): string | null => (v === null ? null : assertEpochUs(v, "safety-snapshot"));

/** Parses and strictly validates every captured row, nullable column, scalar, and SQL count parity. */
export function parseCapturedState(stdout: string): CapturedSafetyState {
  const counts = new Map<string, number>();
  const rawRows = new Map<string, Record<string, unknown>[]>();
  const seqs = new Map<string, SequenceManifest>();
  for (const key of ["retired", "ids", "taint", "standing", "room_cursor", "cursor", "events", "spend", "ledger"]) rawRows.set(key, []);

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    if (line.startsWith("COUNT:")) {
      const val = Number(line.slice(eq + 1));
      if (!Number.isSafeInteger(val) || val < 0) throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
      counts.set(line.slice(6, eq), val);
    } else if (line.startsWith("ROW:")) {
      const bucket = rawRows.get(line.slice(4, eq));
      if (bucket === undefined) throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
      bucket.push(asObj(line.slice(eq + 1)));
    } else if (line.startsWith("SEQ:")) {
      const obj = asObj(line.slice(eq + 1));
      assertSequenceValue(obj["lastValue"], "safety-snapshot");
      seqs.set(line.slice(4, eq), { lastValue: obj["lastValue"] as string, isCalled: assertBoolean(obj["isCalled"], "safety-snapshot") });
    }
  }
  for (const [key, list] of rawRows) {
    const expected = key === "taint" && !counts.has("taint") ? 0 : counts.get(key);
    if (expected !== list.length) throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
  }
  const ledgerSeq = seqs.get("ledger");
  const voteSeq = seqs.get("vote");
  if (ledgerSeq === undefined || voteSeq === undefined) throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");

  const retired: RetiredRow[] = (rawRows.get("retired") ?? []).map((o) => ({
    agentIdHex: assertHex(o["agentIdHex"], "safety-snapshot"),
    botUserIdHex: assertHex(o["botUserIdHex"], "safety-snapshot"),
    retiredAtUs: assertEpochUs(o["retiredAtUs"], "safety-snapshot"),
    operationIdHex: optHex(o["operationIdHex"]),
    releasedAtUs: optUs(o["releasedAtUs"]),
    releaseAckedAtUs: optUs(o["releaseAckedAtUs"]),
    source: o["source"] === null ? null : source(o["source"]),
  }));
  const agentIds: AgentIdRow[] = (rawRows.get("ids") ?? []).map((o) => ({
    agentIdHex: assertHex(o["agentIdHex"], "safety-snapshot"), source: source(o["source"]),
    botUserIdHex: optHex(o["botUserIdHex"]), firstStartedAtUs: assertEpochUs(o["firstStartedAtUs"], "safety-snapshot"),
  }));
  const taint: TaintRow[] = (rawRows.get("taint") ?? []).map((o) => {
    const scopeKind = o["scopeKind"];
    if (typeof scopeKind !== "string" || !TAINT_SCOPE_KINDS.has(scopeKind)) {
      throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
    }
    const sourcesHex = optHexList(o["sourcesHex"]);
    if (sourcesHex === null) throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
    return {
      scopeKind: scopeKind as TaintRow["scopeKind"],
      agentIdHex: assertHex(o["agentIdHex"], "safety-snapshot"),
      scopeIdHex: assertHex(o["scopeIdHex"], "safety-snapshot"),
      sourcesHex,
      personal: assertBoolean(o["personal"], "safety-snapshot"),
      updatedAtUs: assertEpochUs(o["updatedAtUs"], "safety-snapshot"),
    };
  });
  const withdrawnStanding: WithdrawnStandingRow[] = (rawRows.get("standing") ?? []).map((o) => {
    const reason = o["withdrawnReason"];
    if (reason !== null && (typeof reason !== "string" || !WITHDRAWN_REASONS.has(reason))) {
      throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
    }
    return { standingIdHex: assertHex(o["standingIdHex"], "safety-snapshot"), withdrawnAtUs: assertEpochUs(o["withdrawnAtUs"], "safety-snapshot"), withdrawnReason: reason };
  });
  const roomCursors: RoomCursorRow[] = (rawRows.get("room_cursor") ?? []).map((o) => ({
    agentIdHex: assertHex(o["agentIdHex"], "safety-snapshot"),
    roomIdHex: assertHex(o["roomIdHex"], "safety-snapshot"),
    lastSeen: String(assertSignedBigInt(o["lastSeen"], "safety-snapshot")),
  }));
  const cursors: CursorRow[] = (rawRows.get("cursor") ?? []).map((o) => {
    const ts = o["tokenState"];
    if (ts !== null && ts !== "present" && ts !== "needs-token") throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
    return {
      agentIdHex: assertHex(o["agentIdHex"], "safety-snapshot"),
      lastSeen: String(assertSignedBigInt(o["lastSeen"], "safety-snapshot")),
      active: assertBoolean(o["active"], "safety-snapshot"),
      catchUpFloor: String(assertSignedBigInt(o["catchUpFloor"], "safety-snapshot")),
      admittedQuestionSeen: assertBoolean(o["admittedQuestionSeen"], "safety-snapshot"),
      tokenState: ts,
    };
  });
  const events: EventRow[] = (rawRows.get("events") ?? []).map((o) => ({
    agentIdHex: assertHex(o["agentIdHex"], "safety-snapshot"),
    eventIdHex: assertHex(o["eventIdHex"], "safety-snapshot"),
    claimedAtUs: assertEpochUs(o["claimedAtUs"], "safety-snapshot"),
    replyIdHex: optHex(o["replyIdHex"]), roomIdHex: optHex(o["roomIdHex"]),
    threadIdHex: optHex(o["threadIdHex"]), askedIdHex: optHex(o["askedIdHex"]), askerIdHex: optHex(o["askerIdHex"]),
    askedMessagesHex: optHexList(o["askedMessagesHex"]),
  }));
  const spend: SpendRow[] = (rawRows.get("spend") ?? []).map((o) => {
    const day = o["day"];
    if (typeof day !== "string" || !DATE_RE.test(day)) throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
    const spent = assertSignedBigInt(o["spentNano"], "safety-snapshot", true);
    const reserved = assertSignedBigInt(o["reservedNano"], "safety-snapshot", true);
    const carried = assertSignedBigInt(String(spent + reserved), "safety-snapshot", true);
    return { agentIdHex: assertHex(o["agentIdHex"], "safety-snapshot"), day, spentNano: String(spent), reservedNano: String(reserved), carriedUsed: String(carried) };
  });
  const ledger: LedgerRow[] = (rawRows.get("ledger") ?? []).map((o) => {
    const outcome = o["outcome"];
    const via = o["via"];
    if (typeof outcome !== "string" || !LEDGER_OUTCOMES.has(outcome)) throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
    if (typeof via !== "string" || !LEDGER_VIAS.has(via)) throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
    return {
      id: String(assertSignedBigInt(o["id"], "safety-snapshot", true)),
      atUs: assertEpochUs(o["atUs"], "safety-snapshot"),
      callId: assertUuid(typeof o["callId"] === "string" ? o["callId"] : "", "safety-snapshot"),
      toolHex: assertHex(o["toolHex"], "safety-snapshot"), systemHex: assertHex(o["systemHex"], "safety-snapshot"),
      identityHex: assertHex(o["identityHex"], "safety-snapshot"), recordTypeHex: optHex(o["recordTypeHex"]),
      recordIdHex: optHex(o["recordIdHex"]), outcome: outcome as LedgerRow["outcome"],
      status: o["status"] === null ? null : assertInt32(o["status"], "safety-snapshot"),
      excluded: assertInt32(o["excluded"], "safety-snapshot"),
      userIdHex: assertHex(o["userIdHex"], "safety-snapshot"), usernameHex: assertHex(o["usernameHex"], "safety-snapshot"),
      via: via as LedgerRow["via"], roomIdHex: optHex(o["roomIdHex"]), threadIdHex: optHex(o["threadIdHex"]),
      runIdHex: optHex(o["runIdHex"]), agentIdHex: assertHex(o["agentIdHex"], "safety-snapshot"), actionIdHex: optHex(o["actionIdHex"]),
    };
  });
  return {
    retired, agentIds, taint, withdrawnStanding, roomCursors, cursors, events, spend, ledger,
    sequences: { agent_core_access_ledger_id_seq: ledgerSeq, agent_core_vote_revision: voteSeq },
  };
}
