// Declarative expectation list for the token engine's PostgreSQL schema
// (deploy/shared-postgres/schema.sql): 32 engine tables, 25 named indexes, and
// 2 sequences, cross-checked against schema.sql in tools/deploy/postgres-schema.test.ts.
// `createOnStart` marks the tables, columns and indexes a newer engine creates on its own
// start (the admin and personal-token tables and the agent id ledger, ADR 0079, the quality tables,
// ADR 0078, and every column the engine adds to an older table, with an index on such a column),
// which a check on an active schema may find absent.
// tools/deploy/postgres-schema.test.ts proves each mark against the engine's own start.

export interface ExpectedColumn {
  readonly name: string;
  readonly dataType: string;
  readonly nullable: boolean;
  readonly dynamicAgentDefault?: boolean;
  readonly createOnStart?: boolean;
}

export interface ExpectedTable {
  readonly name: string;
  readonly columns: readonly ExpectedColumn[];
  readonly createOnStart?: boolean;
}

export interface ExpectedIndex {
  readonly name: string;
  readonly table: string;
  readonly createOnStart?: boolean;
}

export interface ObservedColumn {
  readonly tableName: string;
  readonly columnName: string;
  readonly dataType: string;
  readonly nullable: boolean;
  readonly columnDefault: string | null;
}

export interface ObservedSchema {
  readonly tables: ReadonlySet<string>;
  readonly columns: readonly ObservedColumn[];
  readonly indexes: readonly { readonly tableName: string; readonly indexName: string }[];
  readonly sequences: ReadonlySet<string>;
}

export interface SchemaDiff {
  readonly ok: boolean;
  readonly engineTables: number;
  readonly engineSequences: number;
  readonly missingTables: number;
  readonly missingColumns: number;
  readonly mismatchedColumns: number;
  readonly extraColumns: number;
  readonly missingIndexes: number;
  readonly missingSequences: number;
}

const col = (name: string, dataType: string, nullable = false, dynamicAgentDefault = false): ExpectedColumn =>
  dynamicAgentDefault ? { name, dataType, nullable, dynamicAgentDefault } : { name, dataType, nullable };
const ts = "timestamp with time zone";
/** A column an older table lacks and the engine adds at start (`add column if not exists`, or after a catalogue read). */
const onStart = (column: ExpectedColumn): ExpectedColumn => ({ ...column, createOnStart: true });

export const TOKEN_ENGINE_TABLES: readonly ExpectedTable[] = Object.freeze([
  { name: "agent_core_identity", columns: [col("id", "integer"), col("team", "text"), col("since", ts)] },
  { name: "agent_core_owner", columns: [col("id", "integer"), col("epoch", "bigint"), col("acquisition_hash", "text", true), col("since", ts)] },
  {
    name: "agent_core_access_ledger",
    columns: [
      col("id", "bigint"), col("at", ts), col("call_id", "uuid"), col("tool", "text"),
      col("system", "text"), col("identity", "text"), col("record_type", "text", true), col("record_id", "text", true),
      col("outcome", "text"), col("status", "integer", true), col("excluded", "integer"),
      col("user_id", "text"), col("username", "text"), col("via", "text"),
      col("room_id", "text", true), col("thread_id", "text", true), col("run_id", "text", true),
      onStart(col("agent_id", "text", false, true)), onStart(col("action_id", "text", true)),
    ],
  },
  { name: "agent_core_questions", columns: [col("reply_id", "text"), col("user_key", "text"), col("asked_at", ts), onStart(col("agent_id", "text", false, true))] },
  {
    name: "agent_core_votes",
    columns: [
      col("reply_id", "text"), col("user_key", "text"), col("room_id", "text"), col("thread_id", "text"),
      col("vote", "text"), col("voted_at", ts), onStart(col("agent_id", "text", false, true)),
    ],
  },
  { name: "agent_core_vote_clicks", columns: [col("user_key", "text"), col("clicked_at", ts), onStart(col("agent_id", "text", false, true))] },
  {
    name: "agent_core_vote_triage",
    createOnStart: true,
    columns: [
      col("agent_id", "text"), col("reply_id", "text"), col("status", "text"),
      col("category", "text", true), col("reference", "text", true), col("triaged_at", ts),
      onStart(col("revision", "bigint")),
    ],
  },
  {
    name: "token_agent_usage",
    columns: [
      col("agent_id", "text"), col("day", "date"), col("model", "text"), col("purpose", "text"),
      col("input_tokens", "bigint"), col("cached_input_tokens", "bigint"), col("output_tokens", "bigint"),
      col("calls", "bigint"), col("unreported_calls", "bigint"),
    ],
  },
  {
    name: "token_agent_usage_totals",
    columns: [
      col("agent_id", "text"), col("model", "text"), col("purpose", "text"),
      col("input_tokens", "bigint"), col("cached_input_tokens", "bigint"), col("output_tokens", "bigint"),
      col("calls", "bigint"), col("unreported_calls", "bigint"),
    ],
  },
  { name: "token_agent_spend", columns: [col("agent_id", "text"), col("day", "date"), col("spent_nano", "bigint"), col("reserved_nano", "bigint")] },
  {
    name: "token_agent_cursor",
    columns: [
      col("agent_id", "text"), col("last_seen", "bigint"), col("token_state", "text", true),
      onStart(col("active", "boolean")), onStart(col("catch_up_floor", "bigint")), onStart(col("admitted_question_seen", "boolean")),
    ],
  },
  {
    name: "token_agent_events",
    columns: [
      col("agent_id", "text"), col("event_id", "text"), col("claimed_at", ts), col("reply_id", "text", true),
      col("room_id", "text", true), col("thread_id", "text", true), col("asked_id", "text", true), col("asker_id", "text", true),
      onStart(col("asked_messages", "ARRAY", true)), onStart(col("origin_room_id", "text", true)), onStart(col("origin_thread_id", "text", true)),
    ],
  },
  { name: "token_agent_room_cursor", columns: [col("agent_id", "text"), col("room_id", "text"), col("last_seen", "bigint")] },
  {
    name: "workspace_actions",
    columns: [
      col("action_id", "text"), col("agent_id", "text"), col("room_id", "text"), col("thread_id", "text"),
      col("reply_id", "text"), col("run_id", "text"), col("tool_call_id", "text"), col("requester_user_id", "text"),
      col("subject_kind", "text"), col("subject_key", "text", true), col("tool_name", "text"), col("target_path", "text"),
      col("bytes", "bigint", true), col("content_sha256", "text", true), col("args_sha256", "text"),
      col("offered_scopes", "text"), col("needs_approval", "boolean"), col("decision", "text"),
      col("approver_user_id", "text", true), col("decided_at", ts, true), col("outcome", "text", true),
      col("created_at", ts), col("standing_approval_id", "text", true), onStart(col("command_line", "text", true)),
      onStart(col("exit_code", "integer", true)), onStart(col("duration_ms", "integer", true)), onStart(col("output_bytes", "bigint", true)),
      onStart(col("timed_out", "boolean", true)),
    ],
  },
  { name: "workspace_browser_policy", createOnStart: true, columns: [col("agent_id", "text"), col("level", "text"), col("rooms", "ARRAY", true)] },
  { name: "workspace_internet_policy", createOnStart: true, columns: [col("agent_id", "text"), col("digest", "text"), col("epoch", "bigint"), col("pending", "boolean")] },
  {
    name: "workspace_standing_approvals",
    columns: [
      col("standing_id", "text"), col("agent_id", "text"), col("room_id", "text"), col("thread_id", "text", true),
      col("requester_user_id", "text"), col("approver_user_id", "text"), col("kind", "text"), col("subject_key", "text", true),
      col("scope", "text"), col("expires_at", ts, true), col("created_at", ts), col("withdrawn_at", ts, true),
      col("withdrawn_reason", "text", true), onStart(col("registration_id", "text", true)),
    ],
  },
  {
    name: "token_agent_retired",
    columns: [
      col("agent_id", "text"), col("bot_user_id", "text"), col("retired_at", ts),
      col("operation_id", "text", true), col("released_at", ts, true), col("release_acked_at", ts, true),
      { ...col("source", "text"), createOnStart: true },
    ],
  },
  {
    name: "token_agent_ids",
    columns: [col("agent_id", "text"), col("source", "text"), col("bot_user_id", "text", true), col("first_started_at", ts)],
    createOnStart: true,
  },
  { name: "token_agent_bindings", columns: [col("agent_id", "text"), col("bound_at", ts)] },
  {
    name: "token_agent_peer_state",
    columns: [
      col("engine_id", "text"), col("page_origin", "text"), col("accepted_report_versions", "ARRAY"),
      col("max_report_body_bytes", "integer"), col("max_report_seats", "integer"), col("max_model_routes", "integer"),
      col("admin_max_places", "integer", true), col("admin_max_model_routes", "integer", true), col("updated_at", ts),
    ],
  },
  {
    name: "admin_config_entries",
    createOnStart: true,
    columns: [
      col("namespace", "text"), col("entry_key", "text"), col("revision", "bigint"), col("source", "text"),
      col("payload_json", "jsonb"), col("payload_sha256", "text"), col("bootstrap_sha256", "text", true), col("disk_sha256", "text", true),
      col("updated_at", ts), col("updated_by_kind", "text"), col("updated_by_id", "text"),
    ],
  },
  {
    name: "admin_secrets",
    createOnStart: true,
    columns: [
      col("slot_kind", "text"), col("slot_id", "text"), col("registration_id", "uuid", true), col("custody_mode", "text"),
      col("secret_ref", "text", true), col("key_id", "text", true), col("nonce_hex", "text", true), col("ciphertext_b64", "text", true),
      col("tag_hex", "text", true), col("fingerprint_hmac", "text"), col("generation", "integer"), col("updated_at", ts),
    ],
  },
  {
    name: "admin_tokens",
    createOnStart: true,
    columns: [
      col("token_id", "uuid"), col("label", "text"), col("token_hash", "text"), col("idempotency_hash", "text", true),
      col("created_audit_id", "uuid", true), col("scopes", "ARRAY"), col("created_at", ts), col("expires_at", ts, true),
      col("revoked_at", ts, true), col("last_used_at", ts, true),
    ],
  },
  {
    name: "admin_audit_events",
    createOnStart: true,
    columns: [
      col("audit_id", "uuid"), col("at", ts), col("actor_kind", "text"), col("actor_id", "text"), col("surface", "text"),
      col("action", "text"), col("target_namespace", "text"), col("target_key", "text"), col("from_revision", "bigint", true),
      col("to_revision", "bigint", true), col("outcome", "text"), col("reason_code", "text", true),
    ],
  },
  {
    name: "connector_personal_tokens",
    createOnStart: true,
    columns: [
      col("token_id", "uuid"), col("registration_id", "uuid"), col("user_id", "text"), col("allowed_agent_ids", "ARRAY"), col("issuer", "text"),
      col("scopes", "ARRAY"), onStart(col("policy_sha256", "text", true)), col("key_id", "text", true), col("access_nonce_hex", "text", true), col("access_ct_b64", "text", true),
      col("access_tag_hex", "text", true), col("refresh_nonce_hex", "text", true), col("refresh_ct_b64", "text", true), col("refresh_tag_hex", "text", true),
      col("expires_at", ts, true), col("created_at", ts), col("last_used_at", ts, true), col("revoked_at", ts, true), col("revoked_reason", "text", true),
    ],
  },
  {
    name: "personal_answer_shares",
    createOnStart: true,
    columns: [
      col("share_id", "uuid"), col("agent_id", "text"), col("user_id", "text"), col("room_id", "text"), col("thread_id", "text", true),
      col("dm_room_id", "text"), col("answer_message_id", "text"), col("share_message_id", "text"), col("answer_sha256", "text"),
      col("created_at", ts), col("expires_at", ts), col("used_at", ts, true),
    ],
  },
  {
    name: "connector_oauth_states",
    createOnStart: true,
    columns: [
      col("state_sha256", "text"), col("user_id", "text"), onStart(col("username", "text")), col("agent_id", "text"),
      onStart(col("agent_name", "text")), onStart(col("room_id", "text")),
      onStart(col("message_id", "text", true)), col("registration_id", "uuid"), col("issuer", "text"),
      col("key_id", "text"), col("verifier_nonce_hex", "text"), col("verifier_ct_b64", "text"), col("verifier_tag_hex", "text"),
      col("created_at", ts), col("expires_at", ts),
    ],
  },
  {
    name: "token_agent_daily_stats",
    createOnStart: true,
    columns: [
      col("agent_id", "text"), col("day", "date"), col("via", "text"), col("outcome", "text"),
      col("answers", "bigint"), col("duration_ms_sum", "bigint"), col("duration_ms_count", "bigint"),
      col("b_le_5s", "bigint"), col("b_5_15s", "bigint"), col("b_15_30s", "bigint"),
      col("b_30_60s", "bigint"), col("b_60_120s", "bigint"), col("b_gt_120s", "bigint"),
    ],
  },
  {
    name: "token_agent_capability_daily",
    createOnStart: true,
    columns: [
      col("agent_id", "text"), col("day", "date"), col("kind", "text"), col("name", "text"),
      col("calls", "bigint"), col("failures", "bigint"),
    ],
  },
  {
    name: "token_agent_taint",
    createOnStart: true,
    columns: [
      col("scope_kind", "text"), col("agent_id", "text"), col("scope_id", "text"),
      col("sources", "ARRAY"), col("personal", "boolean"), col("updated_at", ts),
    ],
  },
  {
    name: "agent_core_lessons",
    createOnStart: true,
    columns: [
      col("lesson_id", "uuid"), col("agent_id", "text"), col("scope", "text"), col("room_id", "text", true),
      col("user_key", "text", true), col("text", "text"), col("source", "text"), col("source_reply_id", "text", true),
      col("taint_sources", "ARRAY"), col("taint_personal", "boolean"),
      col("use_count", "integer"), col("revision", "bigint"), col("created_at", ts), col("updated_at", ts), col("last_used_at", ts),
    ],
  },
]);

export const TOKEN_ENGINE_TABLE_NAMES: readonly string[] = Object.freeze(TOKEN_ENGINE_TABLES.map((t) => t.name));

export const TOKEN_ENGINE_INDEXES: readonly ExpectedIndex[] = Object.freeze([
  { name: "agent_core_access_ledger_record", table: "agent_core_access_ledger" },
  { name: "agent_core_access_ledger_username", table: "agent_core_access_ledger" },
  { name: "agent_core_access_ledger_at", table: "agent_core_access_ledger" },
  { name: "agent_core_questions_user_asked", table: "agent_core_questions" },
  { name: "agent_core_votes_user_voted", table: "agent_core_votes" },
  { name: "agent_core_votes_agent_voted", table: "agent_core_votes", createOnStart: true },
  { name: "agent_core_vote_clicks_user", table: "agent_core_vote_clicks" },
  { name: "agent_core_vote_triage_at", table: "agent_core_vote_triage", createOnStart: true },
  { name: "token_agent_events_reply", table: "token_agent_events" },
  { name: "workspace_actions_pending_idx", table: "workspace_actions" },
  { name: "workspace_actions_thread_idx", table: "workspace_actions" },
  { name: "workspace_actions_created_idx", table: "workspace_actions", createOnStart: true },
  { name: "workspace_actions_run_call_idx", table: "workspace_actions" },
  { name: "workspace_standing_active_idx", table: "workspace_standing_approvals" },
  { name: "workspace_standing_registration_idx", table: "workspace_standing_approvals", createOnStart: true },
  { name: "admin_tokens_active_idx", table: "admin_tokens", createOnStart: true },
  { name: "admin_audit_events_at_idx", table: "admin_audit_events", createOnStart: true },
  { name: "admin_audit_events_target_idx", table: "admin_audit_events", createOnStart: true },
  { name: "connector_personal_tokens_active_idx", table: "connector_personal_tokens", createOnStart: true },
  { name: "personal_answer_shares_expires_idx", table: "personal_answer_shares", createOnStart: true },
  { name: "connector_oauth_states_expires_idx", table: "connector_oauth_states", createOnStart: true },
  { name: "token_agent_taint_updated_idx", table: "token_agent_taint", createOnStart: true },
  { name: "token_agent_taint_scope_idx", table: "token_agent_taint", createOnStart: true },
  { name: "agent_core_lessons_agent_scope_idx", table: "agent_core_lessons", createOnStart: true },
  { name: "agent_core_lessons_last_used_idx", table: "agent_core_lessons", createOnStart: true },
]);

export const TOKEN_ENGINE_SEQUENCES: readonly string[] = Object.freeze([
  "agent_core_access_ledger_id_seq",
  "agent_core_vote_revision",
]);

/** Accepts NULL (fresh schema.sql) or a plain text literal default set at first engine boot (ADR 0060). */
export function validAgentIdDefault(columnDefault: string | null): boolean {
  return columnDefault === null || /^'(?:[^']|'')*'::text$/.test(columnDefault);
}

/**
 * Compares live schema metadata against the token engine's declarative expectation list. With `allowCreateOnStart`,
 * an absent `createOnStart` table or index is not missing; one that is present is still checked column by column.
 */
export function diffSchemaSpec(observed: ObservedSchema, options: { readonly allowCreateOnStart?: boolean } = {}): SchemaDiff {
  const pending = options.allowCreateOnStart === true;
  const byTable = new Map<string, Map<string, ObservedColumn>>();
  for (const column of observed.columns) {
    let cols = byTable.get(column.tableName);
    if (cols === undefined) {
      cols = new Map();
      byTable.set(column.tableName, cols);
    }
    cols.set(column.columnName, column);
  }
  const indexSet = new Set(observed.indexes.map((i) => `${i.tableName}:${i.indexName}`));
  let engineTables = 0;
  let missingTables = 0;
  let missingColumns = 0;
  let mismatchedColumns = 0;
  let extraColumns = 0;
  for (const table of TOKEN_ENGINE_TABLES) {
    if (!observed.tables.has(table.name)) {
      if (!(pending && table.createOnStart === true)) missingTables += 1;
      continue;
    }
    engineTables += 1;
    const seen = byTable.get(table.name) ?? new Map<string, ObservedColumn>();
    const expectedNames = new Set(table.columns.map((c) => c.name));
    for (const column of table.columns) {
      const actual = seen.get(column.name);
      if (actual === undefined) {
        if (!(pending && column.createOnStart === true)) missingColumns += 1;
      } else if (
        actual.dataType !== column.dataType
        || actual.nullable !== column.nullable
        || (column.dynamicAgentDefault === true && !validAgentIdDefault(actual.columnDefault))
      ) {
        mismatchedColumns += 1;
      }
    }
    for (const name of seen.keys()) {
      if (!expectedNames.has(name)) extraColumns += 1;
    }
  }
  let missingIndexes = 0;
  for (const index of TOKEN_ENGINE_INDEXES) {
    if (!indexSet.has(`${index.table}:${index.name}`) && !(pending && index.createOnStart === true)) missingIndexes += 1;
  }
  let engineSequences = 0;
  let missingSequences = 0;
  for (const seq of TOKEN_ENGINE_SEQUENCES) {
    if (observed.sequences.has(seq)) engineSequences += 1;
    else missingSequences += 1;
  }
  const ok = missingTables === 0 && missingColumns === 0 && mismatchedColumns === 0
    && extraColumns === 0 && missingIndexes === 0 && missingSequences === 0;
  return { ok, engineTables, engineSequences, missingTables, missingColumns, mismatchedColumns, extraColumns, missingIndexes, missingSequences };
}
