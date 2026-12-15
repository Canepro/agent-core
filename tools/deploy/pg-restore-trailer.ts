import { assertSchemaName, assertSequenceValue, type BackupManifest, type SequenceManifest } from "./pg-backup-receipt.ts";
import { buildCatalogueLinesSql, catalogueHashSql } from "./pg-client.ts";
import type { CapturedSafetyState } from "./pg-restore-state.ts";
import { agentIdsTableSql, retiredSourceSql } from "../../service/token-agent/place-store.ts";

// Pure post-restore SQL trailer builder (security revokes, card expiration, 7 hex/NULL/us-safe
// carry-forwards, monotonic sequence floors, and in-transaction verify-db checks before COMMIT).

const sqlHex = (hex: string | null): string =>
  hex === null ? "NULL::text" : `convert_from(decode('${hex}', 'hex'), 'UTF8')`;
const sqlUs = (us: string | null): string =>
  us === null ? "NULL::timestamptz" : `timestamptz 'epoch' + ${us} * interval '1 microsecond'`;
const sqlReasonHex = (text: string | null): string =>
  text === null ? "NULL::text" : sqlHex(Buffer.from(text, "utf8").toString("hex"));

export function effectiveSeq(seq: SequenceManifest): bigint {
  const val = assertSequenceValue(seq.lastValue, "verify-db");
  return seq.isCalled ? val : 0n;
}

export function targetLedgerFloor(
  captured: CapturedSafetyState,
  sequenceFloors?: BackupManifest["sequences"],
): bigint {
  let floor = effectiveSeq(captured.sequences.agent_core_access_ledger_id_seq);
  if (sequenceFloors !== undefined) {
    const manifestFloor = effectiveSeq(sequenceFloors.agent_core_access_ledger_id_seq);
    if (manifestFloor > floor) floor = manifestFloor;
  }
  for (const row of captured.ledger) {
    const id = BigInt(row.id);
    if (id > floor) floor = id;
  }
  return floor;
}

export function targetVoteFloor(
  captured: CapturedSafetyState,
  sequenceFloors?: BackupManifest["sequences"],
): bigint {
  const capFloor = effectiveSeq(captured.sequences.agent_core_vote_revision);
  if (sequenceFloors === undefined) return capFloor;
  const manifestFloor = effectiveSeq(sequenceFloors.agent_core_vote_revision);
  return manifestFloor > capFloor ? manifestFloor : capFloor;
}

/**
 * Builds the in-transaction post-restore SQL trailer + Step 4 `verify-db` checks (before `COMMIT;`,
 * `R4-P3-5`). Uses `EXCLUDED.token_state` and `EXCLUDED.active` on `token_agent_cursor` (`R4-P3-2`),
 * floors sequences against both safety state and `sequenceFloors` (`P2-1`), and counts actual inserted
 * or skipped `agent_core_access_ledger` rows (`R4-P3-1`, `Obs 1`).
 */
export function buildRestoreTrailerSql(params: {
  readonly schema: string;
  readonly captured: CapturedSafetyState;
  readonly sequenceFloors?: BackupManifest["sequences"] | undefined;
  readonly preservePendingCards: boolean;
  readonly skipLedgerRowCarry: boolean;
}): string {
  const s = assertSchemaName(params.schema, "restore");
  const { captured, sequenceFloors, preservePendingCards, skipLedgerRowCarry } = params;
  const out: string[] = [];
  // Only page tombstones withdraw standing approvals: a file or admin agent may run again under its own source (ADR
  // 0079 section 3). Each tombstone's source is the live one where captured, else the restored row's, else page (a
  // schema before the column held only page ones). The column is added after verify-db, so this reads every row's
  // final source before the withdrawal and the check below use it.
  const known = captured.retired.filter((r) => r.source !== null);
  const knownVals = known.map((r) => `(${sqlHex(r.agentIdHex)}, ${sqlReasonHex(r.source)})`).join(", ");
  const pageRetired = `(SELECT r.agent_id FROM "${s}".token_agent_retired r` +
    (known.length === 0 ? "" : ` LEFT JOIN (VALUES ${knownVals}) AS c(agent_id, source) ON c.agent_id = r.agent_id`) +
    ` WHERE coalesce(${known.length === 0 ? "" : "c.source, "}to_jsonb(r)->>'source', 'page') = 'page')`;

  out.push(
    `DO $$ BEGIN IF to_regprocedure('"${s}".agent_core_owner_check(text)') IS NOT NULL THEN ` +
    `EXECUTE 'REVOKE ALL ON FUNCTION "${s}".agent_core_owner_check(text) FROM PUBLIC'; END IF; END $$;`,
  );

  if (preservePendingCards) {
    out.push(
      `DO $$ BEGIN IF EXISTS (SELECT 1 FROM "${s}".workspace_actions WHERE decision = 'pending' ` +
      `AND ((subject_kind = 'connector-tool' AND (outcome IS NULL OR outcome = 'connector-pending')) ` +
      `OR (subject_kind = 'data-guard' AND (outcome IS NULL OR outcome = 'data-guard-pending')))) ` +
      `THEN RAISE EXCEPTION 'preserve-pending-cards-connector-tool'; END IF; END $$;`,
    );
    out.push("SELECT 'EXPIRED_PENDING=0';");
  } else {
    out.push(
      `WITH exp AS (UPDATE "${s}".workspace_actions SET decision = 'expired', decided_at = now(), ` +
      `outcome = CASE WHEN outcome IS NULL OR (subject_kind = 'connector-tool' AND outcome = 'connector-pending') ` +
      `OR (subject_kind = 'data-guard' AND outcome = 'data-guard-pending') ` +
      `THEN 'expired' ELSE outcome END WHERE decision = 'pending' RETURNING 1) ` +
      `SELECT 'EXPIRED_PENDING=' || count(*)::text FROM exp;`,
    );
    out.push(
      `UPDATE "${s}".workspace_actions SET outcome = 'expired' ` +
      `WHERE needs_approval AND decision = 'approved' AND outcome IS NULL;`,
    );
  }

  out.push(
    `WITH unk AS (UPDATE "${s}".workspace_actions SET outcome = 'unknown' ` +
    `WHERE needs_approval = false AND subject_kind = 'connector-tool' AND outcome = 'executing' RETURNING 1) ` +
    `SELECT 'CLOSED_UNCARDED=' || count(*)::text FROM unk;`,
  );

  if (captured.retired.length === 0) {
    out.push("SELECT 'CARRIED_RETIRED=0';");
  } else {
    const idValues = captured.retired.map((r) => `(${sqlHex(r.agentIdHex)})`).join(", ");
    out.push(
      `SELECT 'CARRIED_RETIRED=' || count(*)::text FROM (VALUES ${idValues}) AS s(agent_id) ` +
      `WHERE NOT EXISTS (SELECT 1 FROM "${s}".token_agent_retired r WHERE r.agent_id = s.agent_id);`,
    );
    const vals = captured.retired.map((r) =>
      `(${sqlHex(r.agentIdHex)}, ${sqlHex(r.botUserIdHex)}, ${sqlUs(r.retiredAtUs)}, ` +
      `${sqlHex(r.operationIdHex)}, ${sqlUs(r.releasedAtUs)}, ${sqlUs(r.releaseAckedAtUs)})`,
    ).join(", ");
    out.push(
      `INSERT INTO "${s}".token_agent_retired (agent_id, bot_user_id, retired_at, operation_id, released_at, release_acked_at) ` +
      `VALUES ${vals} ON CONFLICT (agent_id) DO UPDATE SET ` +
      `operation_id = COALESCE(token_agent_retired.operation_id, EXCLUDED.operation_id), ` +
      `released_at = COALESCE(EXCLUDED.released_at, token_agent_retired.released_at), ` +
      `release_acked_at = COALESCE(EXCLUDED.release_acked_at, token_agent_retired.release_acked_at);`,
    );
  }

  if (captured.withdrawnStanding.length === 0) {
    out.push(
      `WITH w2 AS (UPDATE "${s}".workspace_standing_approvals SET withdrawn_at = now(), withdrawn_reason = 'tool-changed' ` +
      `WHERE withdrawn_at IS NULL AND agent_id IN ${pageRetired} RETURNING 1) ` +
      `SELECT 'CARRIED_STANDING=' || count(*)::text FROM w2;`,
    );
  } else {
    const wVals = captured.withdrawnStanding.map((w) =>
      `(${sqlHex(w.standingIdHex)}, ${sqlUs(w.withdrawnAtUs)}, ${sqlReasonHex(w.withdrawnReason)})`,
    ).join(", ");
    out.push(
      `WITH w1 AS (UPDATE "${s}".workspace_standing_approvals AS t ` +
      `SET withdrawn_at = COALESCE(t.withdrawn_at, v.w_at), withdrawn_reason = COALESCE(t.withdrawn_reason, v.w_reason) ` +
      `FROM (VALUES ${wVals}) AS v(sid, w_at, w_reason) WHERE t.standing_id = v.sid AND t.withdrawn_at IS NULL RETURNING 1), ` +
      `w2 AS (UPDATE "${s}".workspace_standing_approvals SET withdrawn_at = now(), withdrawn_reason = 'tool-changed' ` +
      `WHERE withdrawn_at IS NULL AND agent_id IN ${pageRetired} RETURNING 1) ` +
      `SELECT 'CARRIED_STANDING=' || ((SELECT count(*) FROM w1) + (SELECT count(*) FROM w2))::text;`,
    );
  }

  if (captured.roomCursors.length === 0) {
    out.push("SELECT 'ADDED_ROOM_CURSORS=0';");
  } else {
    const keyVals = captured.roomCursors.map((r) => `(${sqlHex(r.agentIdHex)}, ${sqlHex(r.roomIdHex)})`).join(", ");
    out.push(
      `SELECT 'ADDED_ROOM_CURSORS=' || count(*)::text FROM (VALUES ${keyVals}) AS v(a, r) ` +
      `WHERE NOT EXISTS (SELECT 1 FROM "${s}".token_agent_room_cursor t WHERE t.agent_id = v.a AND t.room_id = v.r);`,
    );
    const vals = captured.roomCursors.map((r) => `(${sqlHex(r.agentIdHex)}, ${sqlHex(r.roomIdHex)}, ${r.lastSeen}::bigint)`).join(", ");
    out.push(
      `INSERT INTO "${s}".token_agent_room_cursor (agent_id, room_id, last_seen) VALUES ${vals} ` +
      `ON CONFLICT (agent_id, room_id) DO UPDATE SET last_seen = GREATEST(token_agent_room_cursor.last_seen, EXCLUDED.last_seen);`,
    );
  }

  if (captured.cursors.length === 0) {
    out.push("SELECT 'ADDED_CURSOR_ROWS=0';");
  } else {
    const keyVals = captured.cursors.map((c) => `(${sqlHex(c.agentIdHex)})`).join(", ");
    out.push(
      `SELECT 'ADDED_CURSOR_ROWS=' || count(*)::text FROM (VALUES ${keyVals}) AS v(a) ` +
      `WHERE NOT EXISTS (SELECT 1 FROM "${s}".token_agent_cursor t WHERE t.agent_id = v.a);`,
    );
    const vals = captured.cursors.map((c) =>
      `(${sqlHex(c.agentIdHex)}, ${c.lastSeen}::bigint, ${sqlReasonHex(c.tokenState)}, ${String(c.active)}, ` +
      `${c.catchUpFloor}::bigint, ${String(c.admittedQuestionSeen)})`,
    ).join(", ");
    out.push(
      `INSERT INTO "${s}".token_agent_cursor (agent_id, last_seen, token_state, active, catch_up_floor, admitted_question_seen) ` +
      `VALUES ${vals} ON CONFLICT (agent_id) DO UPDATE SET ` +
      `last_seen = GREATEST(token_agent_cursor.last_seen, EXCLUDED.last_seen), ` +
      `catch_up_floor = GREATEST(token_agent_cursor.catch_up_floor, EXCLUDED.catch_up_floor), ` +
      `admitted_question_seen = token_agent_cursor.admitted_question_seen OR EXCLUDED.admitted_question_seen, ` +
      `token_state = EXCLUDED.token_state, active = EXCLUDED.active;`,
    );
  }

  if (captured.events.length === 0) {
    out.push("SELECT 'CARRIED_EVENTS=0';");
  } else {
    const vals = captured.events.map((e) =>
      `(${sqlHex(e.agentIdHex)}, ${sqlHex(e.eventIdHex)}, ${sqlUs(e.claimedAtUs)}, ${sqlHex(e.replyIdHex)}, ` +
      `${sqlHex(e.roomIdHex)}, ${sqlHex(e.threadIdHex)}, ${sqlHex(e.askedIdHex)}, ${sqlHex(e.askerIdHex)}, ` +
      `${e.askedMessagesHex === null ? "NULL::text[]" : `ARRAY[${e.askedMessagesHex.map(sqlHex).join(", ")}]::text[]`})`,
    ).join(", ");
    out.push(
      // A backup from before the column has none yet; the engine adds the same column when it starts.
      `ALTER TABLE "${s}".token_agent_events ADD COLUMN IF NOT EXISTS asked_messages text[];`,
      `WITH ins AS (INSERT INTO "${s}".token_agent_events ` +
      `(agent_id, event_id, claimed_at, reply_id, room_id, thread_id, asked_id, asker_id, asked_messages) VALUES ${vals} ` +
      `ON CONFLICT (agent_id, event_id) DO NOTHING RETURNING 1) SELECT 'CARRIED_EVENTS=' || count(*)::text FROM ins;`,
    );
  }

  if (captured.spend.length === 0) {
    out.push("SELECT 'ADDED_SPEND_ROWS=0';");
  } else {
    const keyVals = captured.spend.map((sp) => `(${sqlHex(sp.agentIdHex)}, '${sp.day}'::date)`).join(", ");
    out.push(
      `SELECT 'ADDED_SPEND_ROWS=' || count(*)::text FROM (VALUES ${keyVals}) AS v(a, d) ` +
      `WHERE NOT EXISTS (SELECT 1 FROM "${s}".token_agent_spend t WHERE t.agent_id = v.a AND t.day = v.d);`,
    );
    const vals = captured.spend.map((sp) =>
      `(${sqlHex(sp.agentIdHex)}, '${sp.day}'::date, ${sp.carriedUsed}::bigint, 0)`,
    ).join(", ");
    out.push(
      `INSERT INTO "${s}".token_agent_spend (agent_id, day, spent_nano, reserved_nano) VALUES ${vals} ` +
      `ON CONFLICT (agent_id, day) DO UPDATE SET ` +
      `spent_nano = GREATEST(token_agent_spend.spent_nano + token_agent_spend.reserved_nano, EXCLUDED.spent_nano), reserved_nano = 0;`,
    );
  }

  if (skipLedgerRowCarry || captured.ledger.length === 0) {
    out.push("SELECT 'CARRIED_LEDGER=0';");
    if (skipLedgerRowCarry && captured.ledger.length > 0) {
      const idVals = captured.ledger.map((l) => `(${l.id}::bigint)`).join(", ");
      out.push(
        `SELECT 'SKIPPED_LEDGER=' || count(*)::text FROM (VALUES ${idVals}) AS v(id) ` +
        `WHERE NOT EXISTS (SELECT 1 FROM "${s}".agent_core_access_ledger t WHERE t.id = v.id);`,
      );
    } else {
      out.push("SELECT 'SKIPPED_LEDGER=0';");
    }
  } else {
    const vals = captured.ledger.map((l) =>
      `(${l.id}::bigint, ${sqlUs(l.atUs)}, '${l.callId}'::uuid, ${sqlHex(l.toolHex)}, ${sqlHex(l.systemHex)}, ` +
      `${sqlHex(l.identityHex)}, ${sqlHex(l.recordTypeHex)}, ${sqlHex(l.recordIdHex)}, ${sqlReasonHex(l.outcome)}, ` +
      `${l.status === null ? "NULL" : `${String(l.status)}::integer`}, ${String(l.excluded)}::integer, ` +
      `${sqlHex(l.userIdHex)}, ${sqlHex(l.usernameHex)}, ${sqlReasonHex(l.via)}, ${sqlHex(l.roomIdHex)}, ` +
      `${sqlHex(l.threadIdHex)}, ${sqlHex(l.runIdHex)}, ${sqlHex(l.agentIdHex)}, ${sqlHex(l.actionIdHex)})`,
    ).join(", ");
    out.push(
      `WITH ins AS (INSERT INTO "${s}".agent_core_access_ledger ` +
      `(id, at, call_id, tool, system, identity, record_type, record_id, outcome, status, excluded, user_id, username, via, room_id, thread_id, run_id, agent_id, action_id) ` +
      `VALUES ${vals} ON CONFLICT (id) DO NOTHING RETURNING 1) SELECT 'CARRIED_LEDGER=' || count(*)::text FROM ins;`,
    );
    out.push("SELECT 'SKIPPED_LEDGER=0';");
  }

  const ledgerFloor = targetLedgerFloor(captured, sequenceFloors);
  if (ledgerFloor > 0n) {
    out.push(
      `DO $$ DECLARE cur_val bigint; cur_called boolean; BEGIN ` +
      `SELECT last_value, is_called INTO cur_val, cur_called FROM "${s}".agent_core_access_ledger_id_seq; ` +
      `IF ${String(ledgerFloor)} > (CASE WHEN cur_called THEN cur_val ELSE 0 END) THEN ` +
      `PERFORM setval('"${s}".agent_core_access_ledger_id_seq', ${String(ledgerFloor)}, true); END IF; END $$;`,
    );
  }
  const voteFloor = targetVoteFloor(captured, sequenceFloors);
  if (voteFloor > 0n) {
    out.push(
      `DO $$ DECLARE cur_val bigint; cur_called boolean; BEGIN ` +
      `SELECT last_value, is_called INTO cur_val, cur_called FROM "${s}".agent_core_vote_revision; ` +
      `IF ${String(voteFloor)} > (CASE WHEN cur_called THEN cur_val ELSE 0 END) THEN ` +
      `PERFORM setval('"${s}".agent_core_vote_revision', ${String(voteFloor)}, true); END IF; END $$;`,
    );
  }

  out.push(
    `DO $$ BEGIN ` +
    `IF to_regprocedure('"${s}".agent_core_owner_check(text)') IS NOT NULL ` +
    `AND has_function_privilege('public', '"${s}".agent_core_owner_check(text)', 'EXECUTE') THEN ` +
    `RAISE EXCEPTION 'verify-db-public-execute'; END IF; ` +
    `IF EXISTS (SELECT 1 FROM "${s}".workspace_actions WHERE needs_approval = false ` +
    `AND subject_kind = 'connector-tool' AND outcome = 'executing') THEN ` +
    `RAISE EXCEPTION 'verify-db-uncarded-executing'; END IF; ` +
    `IF EXISTS (SELECT 1 FROM "${s}".workspace_standing_approvals WHERE withdrawn_at IS NULL ` +
    `AND agent_id IN ${pageRetired}) THEN ` +
    `RAISE EXCEPTION 'verify-db-retired-standing-active'; END IF; END $$;`,
  );
  out.push(
    `SELECT 'VERIFY_ROWS=' || coalesce((SELECT json_object_agg(tablename, ` +
    `(xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint) ` +
    `FROM pg_tables WHERE schemaname = '${s}'), '{}'::json)::text;`,
  );
  out.push(
    `SELECT 'VERIFY_SEQ=' || json_build_object(` +
    `'ledger', (SELECT json_build_object('lastValue', last_value::text, 'isCalled', is_called) FROM "${s}".agent_core_access_ledger_id_seq), ` +
    `'vote', (SELECT json_build_object('lastValue', last_value::text, 'isCalled', is_called) FROM "${s}".agent_core_vote_revision))::text;`,
  );
  out.push(
    `SELECT 'VERIFY_CAT=' || ${catalogueHashSql(buildCatalogueLinesSql(s))};`,
  );
  out.push(`SELECT 'VERIFY_TEAM=' || coalesce((SELECT team FROM "${s}".agent_core_identity WHERE id = 1), '');`);
  // After verify-db, which checks the backup's catalogue and rows as restored: the ledger and the tombstone sources the
  // live schema held (ADR 0079 section 3), so an id used after the backup stays used. A backup from before them gets
  // the column and the table the engine's start makes, the same way (place-store.ts); the start then fills the ledger
  // from the restored state too, since the table carries no backfill mark. With nothing to carry, nothing changes.
  if (captured.agentIds.length > 0 || known.some((r) => r.source !== "page")) {
    out.push(`${retiredSourceSql(`"${s}".token_agent_retired`)};`, `${agentIdsTableSql(`"${s}"`)};`);
    if (known.length > 0) {
      out.push(`UPDATE "${s}".token_agent_retired AS t SET source = v.source FROM (VALUES ${knownVals}) AS v(agent_id, source) WHERE t.agent_id = v.agent_id;`);
    }
    if (captured.agentIds.length > 0) {
      const vals = captured.agentIds.map((r) => `(${sqlHex(r.agentIdHex)}, ${sqlReasonHex(r.source)}, ${sqlHex(r.botUserIdHex)}, ${sqlUs(r.firstStartedAtUs)})`).join(", ");
      out.push(
        `INSERT INTO "${s}".token_agent_ids (agent_id, source, bot_user_id, first_started_at) VALUES ${vals} ` +
        `ON CONFLICT (agent_id) DO UPDATE SET bot_user_id = COALESCE(token_agent_ids.bot_user_id, EXCLUDED.bot_user_id) ` +
        `WHERE token_agent_ids.source = EXCLUDED.source;`,
      );
    }
  }
  // Carry forward data-guard taint (ADR 0083) alongside surviving working files and chat rooms so restoring an older
  // backup never strips taint from files on disk or messages in Rocket.Chat.
  if (captured.taint.length > 0) {
    out.push(
      `CREATE TABLE IF NOT EXISTS "${s}".token_agent_taint (` +
      `scope_kind text NOT NULL CONSTRAINT token_agent_taint_scope_kind_check CHECK (scope_kind IN ('run', 'thread', 'thread-files', 'room-files', 'chat-message')), ` +
      `agent_id text NOT NULL, scope_id text NOT NULL, sources text[] NOT NULL, personal boolean NOT NULL DEFAULT false, ` +
      `updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (scope_kind, agent_id, scope_id));`,
      `CREATE INDEX IF NOT EXISTS token_agent_taint_updated_idx ON "${s}".token_agent_taint (updated_at);`,
      `CREATE INDEX IF NOT EXISTS token_agent_taint_scope_idx ON "${s}".token_agent_taint (scope_kind, scope_id);`,
    );
    const vals = captured.taint.map((r) =>
      `(${sqlReasonHex(r.scopeKind)}, ${sqlHex(r.agentIdHex)}, ${sqlHex(r.scopeIdHex)}, ` +
      `ARRAY[${r.sourcesHex.map(sqlHex).join(", ")}]::text[], ${String(r.personal)}, ${sqlUs(r.updatedAtUs)})`,
    ).join(", ");
    out.push(
      `INSERT INTO "${s}".token_agent_taint (scope_kind, agent_id, scope_id, sources, personal, updated_at) VALUES ${vals} ` +
      `ON CONFLICT (scope_kind, agent_id, scope_id) DO UPDATE SET ` +
      `sources = (SELECT coalesce(array_agg(DISTINCT src ORDER BY src), '{}'::text[]) FROM unnest("${s}".token_agent_taint.sources || EXCLUDED.sources) AS src), ` +
      `personal = "${s}".token_agent_taint.personal OR EXCLUDED.personal, ` +
      `updated_at = GREATEST("${s}".token_agent_taint.updated_at, EXCLUDED.updated_at);`,
    );
  }
  out.push("SELECT 'VERIFY_DB_READY=1';");
  return `${out.join("\n")}\n`;
}
