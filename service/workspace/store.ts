import type { BrowserError, RunnerReason } from "../sandbox-runner/protocol.ts";
import { randomUUID } from "node:crypto";
import type { ApprovalPolicy } from "./call.ts";
import { alterBriefly } from "../agent-id.ts";
import { noteApproval, notePending, notePendingCreated } from "../token-agent/metrics.ts";
import { identifier, type Queryable } from "../token-agent/state.ts";
import { admitBrowserKind, postgresStandingApprovals } from "./standing.ts";
import { type Offered, offeredValues, type SubjectKind } from "./subject.ts";

// One table, `workspace_actions` (ADR 0070), holds every workspace tool call an
// agent made and each approval card's state, in the token host's schema, so the
// ownership fence (ADR 0050) covers it. A row keeps ids, the tool, the
// workspace-relative path, sizes and digests: never file contents, a host path
// or a secret. Every change of a decision or an outcome is one guarded UPDATE,
// so two clicks, two copies or a replayed resume can each win only once. A
// room-folder save no card was needed for says why: `standing`, with the
// standing approval's id (standing.ts), or `policy` (roomSaves: "allow").
// Each row names its subject (subject.ts): its kind, a connector's definition
// key, and the choices its card offered, fixed when the card was posted. A
// command's row (ADR 0071) also keeps its command line, scrubbed and cut, never
// raw, and how it ended: exit code, time, output size and whether it timed out.

export type Decision = "not-needed" | "pending" | "approved" | "denied" | "expired" | "standing" | "policy";

export interface NewAction {
  agentId: string; roomId: string; threadId: string; replyId: string; runId: string; toolCallId: string;
  requesterUserId: string; toolName: string; targetPath: string; argsSha256: string;
  bytes?: number | undefined; contentSha256?: string | undefined; standingApprovalId?: string | undefined;
  /** The subject (subject.ts): `file` when absent; a connector tool's definition key. */
  subjectKind?: SubjectKind | undefined; subjectKey?: string | undefined;
  /** A command's audit (ADR 0071), only on its row. */
  command?: CommandAudit | undefined;
  /**
   * The row's id when the engine chose it before the call went out (ADR 0072), so an uncarded call's access ledger row
   * carries the same id; a new UUID when absent.
   */
  actionId?: string | undefined;
}

/** What a command's row keeps: its command line, already scrubbed and at most 512 characters, and how it ended. */
export interface CommandAudit { commandLine?: string | undefined; exitCode?: number | undefined; durationMs?: number | undefined; outputBytes?: number | undefined; timedOut?: boolean | undefined }
const audit = (command: CommandAudit | undefined) => [command?.commandLine?.slice(0, 512) ?? null, command?.exitCode ?? null, command?.durationMs ?? null, command?.outputBytes ?? null, command?.timedOut ?? null];
const commandColumns = "command_line, exit_code, duration_ms, output_bytes, timed_out";
export interface ActionRow extends NewAction { actionId: string; subjectKind: SubjectKind; offeredScopes: Offered; decision: Decision; outcome: string | undefined; expired: boolean }

/** A card's row, as the click names it: the agent, the room and the answer message it was posted on. */
export interface CardKey { actionId: string; agentId: string; roomId: string; replyId: string }

/**
 * What the single-use guard found for a call: its approved card, once, with the digest of the content the card showed
 * when it stored one; a card it must refuse; or no card at all.
 */
export type Consumed = { status: "approved"; actionId: string; contentSha256?: string; subjectKey?: string } | { status: "refused" } | { status: "no-card" };

export type Decided ={ status: "decided"; row: ActionRow } | { status: "not-found" } | { status: "expired"; row: ActionRow } | { status: "already-decided"; decision: Decision };

const columns = "action_id, agent_id, room_id, thread_id, reply_id, run_id, tool_call_id, requester_user_id, tool_name, target_path, bytes, content_sha256, args_sha256, subject_kind, subject_key, decision, outcome";
const returned = `${columns}, offered_scopes`;
const decisions = "('not-needed', 'pending', 'approved', 'denied', 'expired', 'standing', 'policy')";
const kinds = "('file', 'command', 'browser', 'connector-tool', 'data-guard')";
const offers = `(${offeredValues.map((one) => `'${one}'`).join(", ")})`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The row's id: the one the engine chose, which must be a lower-case UUID as randomUUID makes and the card's buttons accept, or a new one. */
function idOf(action: NewAction): string {
  if (action.actionId !== undefined && !uuid.test(action.actionId)) throw new Error("workspace-action-id-invalid");
  return action.actionId ?? randomUUID();
}
const values = (action: NewAction) => [action.agentId, action.roomId, action.threadId, action.replyId, action.runId, action.toolCallId, action.requesterUserId, action.toolName, action.targetPath, action.bytes ?? null, action.contentSha256 ?? null, action.argsSha256, action.subjectKind ?? "file", action.subjectKey ?? null];

function rowOf(row: Record<string, unknown>): ActionRow {
  const text = (name: string): string => String(row[name]);
  return {
    actionId: text("action_id"), agentId: text("agent_id"), roomId: text("room_id"), threadId: text("thread_id"), replyId: text("reply_id"), runId: text("run_id"),
    toolCallId: text("tool_call_id"), requesterUserId: text("requester_user_id"), toolName: text("tool_name"), targetPath: text("target_path"), argsSha256: text("args_sha256"),
    subjectKind: text("subject_kind") as SubjectKind, ...(row["subject_key"] === null ? {} : { subjectKey: text("subject_key") }), offeredScopes: text("offered_scopes") as Offered,
    ...(row["bytes"] === null ? {} : { bytes: Number(row["bytes"]) }), ...(row["content_sha256"] === null ? {} : { contentSha256: text("content_sha256") }),
    decision: text("decision") as Decision, outcome: row["outcome"] === null ? undefined : text("outcome"), expired: row["expired"] === true,
  };
}

/**
 * The outcome a connector tool's pending card is written with (ADR 0072 P3b), in place of none. 0.10.1 and earlier read
 * a pending card as open only while its outcome is empty, so they refuse a click on this card ('approval-decided') by
 * construction, and a rollback cannot approve or run a connector call it does not know. No column changes.
 */
export const PENDING_CONNECTOR_OUTCOME = "connector-pending";
/** Pending outcome for per-answer data-guard cards (ADR 0083) so older engines refuse clicks on rollback. */
export const PENDING_DATA_GUARD_OUTCOME = "data-guard-pending";

/** Whether a pending card is still open to a click: no outcome yet, or a connector/data-guard card's own pending outcome. */
export const isPendingOpen = (row: Pick<ActionRow, "subjectKind" | "decision" | "outcome">): boolean =>
  row.decision === "pending" && (
    row.outcome === undefined
    || (row.subjectKind === "connector-tool" && row.outcome === PENDING_CONNECTOR_OUTCOME)
    || (row.subjectKind === "data-guard" && row.outcome === PENDING_DATA_GUARD_OUTCOME)
  );

/** Past its expiry, whether the hourly sweep marked it yet or not; a card a replay refused keeps that outcome. */
export const lapsed = (row: ActionRow): boolean => row.decision === "expired" || (isPendingOpen(row) && row.expired);

/** SQL for an open pending card's outcome, as isPendingOpen reads it. */
const openOutcome = `(outcome is null or (subject_kind = 'connector-tool' and outcome = '${PENDING_CONNECTOR_OUTCOME}') or (subject_kind = 'data-guard' and outcome = '${PENDING_DATA_GUARD_OUTCOME}'))`;
/** SQL that marks an open card's outcome and keeps any other one. */
const closeOpen = (to: string) => `case when ${openOutcome} then '${to}' else outcome end`;

// Save only the last fully applied browser level and room scope. NULL rooms means all rooms.
function browserPolicies(db: Queryable, schema: string) {
  const table = `${schema}.workspace_browser_policy`;
  return {
    init: () => db.query(`create table if not exists ${table} (agent_id text primary key, level text not null check (level in ('off','ask','allow')), rooms text[])`),
    async narrowed(agentId: string, policy: ApprovalPolicy) {
      const { rows } = await db.query(`select (level = 'allow' and $2 = 'ask') or
        ($3::text[] is not null and (rooms is null or not (rooms <@ $3))) as narrowed from ${table} where agent_id = $1`,
      [agentId, policy.browser, policy.computerRoomIds]);
      return rows[0]?.["narrowed"] !== false;
    },
    save: (agentId: string, policy: ApprovalPolicy) => db.query(`insert into ${table} values ($1,$2,$3)
      on conflict (agent_id) do update set level = excluded.level, rooms = excluded.rooms`, [agentId, policy.browser, policy.computerRoomIds]),
  };
}

export function postgresWorkspaceActionStore(db: Queryable, schema: string) {
  const s = identifier(schema);
  const table = `${s}.workspace_actions`;
  const expiredAt = (hours: string) => `created_at <= now() - make_interval(hours => ${hours})`;
  const find = async (key: CardKey, expiryHours: number): Promise<ActionRow | undefined> => {
    const { rows } = await db.query(`select ${returned}, (${expiredAt("$5")}) as expired from ${table} where action_id = $1 and agent_id = $2 and room_id = $3 and reply_id = $4 and needs_approval`, [key.actionId, key.agentId, key.roomId, key.replyId, expiryHours]);
    return rows[0] === undefined ? undefined : rowOf(rows[0]);
  };
  const noteExpiredNow = (rows: Record<string, unknown>[]): void => {
    for (const row of rows) {
      if (String(row["outcome"]) !== "expired") continue;
      noteApproval(String(row["subject_kind"]), "expired", -1);
    }
  };
  const expire = async (actionId: string): Promise<void> => {
    const updated = await db.query(`update ${table} set decision = 'expired', decided_at = now(), outcome = ${closeOpen("expired")} where action_id = $1 and decision = 'pending' returning subject_kind, outcome`, [actionId]);
    noteExpiredNow(updated.rows);
  };
  const cancelled = (rows: Record<string, unknown>[]): ActionRow[] => {
    const mapped = rows.map(rowOf);
    for (const row of mapped) noteApproval(row.subjectKind, "cancelled", -1);
    return mapped;
  };
  const cancelOne = async (actionId: string, kind: "file" | "command" | "browser" | "data-guard", outcome: "files-disabled" | "files-changed" | "commands-disabled" | "browser-disabled"): Promise<boolean> => {
    const { rowCount } = await db.query(`update ${table} set outcome = $3 where action_id = $1 and needs_approval and subject_kind = $2 and decision = 'pending' and ${openOutcome}`, [actionId, kind, outcome]);
    if ((rowCount ?? 0) === 0) return false;
    noteApproval(kind, "cancelled", -1);
    return true;
  };
  const applyDecision = async (key: CardKey, decision: "approved" | "denied", approverUserId: string, expiryHours: number, consent = false): Promise<Decided> => {
    const { rows } = await db.query(`update ${table} set decision = $5, approver_user_id = $6, decided_at = now(), outcome = ${consent ? "'consent-recorded'" : "case when $5 = 'denied' then 'denied' else null end"}
      where action_id = $1 and agent_id = $2 and room_id = $3 and reply_id = $4 and needs_approval${consent ? " and subject_kind = 'data-guard'" : ""} and decision = 'pending' and ${openOutcome} and created_at > now() - make_interval(hours => $7)
      returning ${returned}, false as expired`, [key.actionId, key.agentId, key.roomId, key.replyId, decision, approverUserId, expiryHours]);
    if (rows[0] !== undefined) {
      const row = rowOf(rows[0]);
      noteApproval(row.subjectKind, decision, -1);
      return { status: "decided", row };
    }
    const row = await find(key, expiryHours);
    if (row === undefined) return { status: "not-found" };
    // Past its expiry, whether the hourly sweep marked it yet or not: the click closes the card either way. A card a
    // replay refused keeps that outcome for good.
    if (lapsed(row)) { await expire(row.actionId); return { status: "expired", row }; }
    return { status: "already-decided", decision: row.decision };
  };
  const standing = postgresStandingApprovals(db, schema), browserPolicy = browserPolicies(db, s);
  return {
    ...standing, browserPolicy,
    async init(): Promise<void> {
      await db.query(`create table if not exists ${table} (
        action_id text primary key, agent_id text not null, room_id text not null, thread_id text not null, reply_id text not null,
        run_id text not null, tool_call_id text not null, requester_user_id text not null,
        subject_kind text not null default 'file' constraint workspace_actions_subject_kind_check check (subject_kind in ${kinds}), subject_key text,
        tool_name text not null, target_path text not null default '', bytes bigint, content_sha256 text, args_sha256 text not null,
        offered_scopes text not null default 'once' constraint workspace_actions_offered_scopes_check check (offered_scopes in ${offers}),
        needs_approval boolean not null,
        decision text not null constraint workspace_actions_decision_check check (decision in ${decisions}),
        approver_user_id text, decided_at timestamptz, outcome text, created_at timestamptz not null default now(), standing_approval_id text,
        command_line text, exit_code integer, duration_ms integer, output_bytes bigint, timed_out boolean)`);
      await admitBrowserKind(db, table, "workspace_actions_subject_kind_check", `check (subject_kind in ${kinds})`, "data-guard");
      // A table an older release made gains the command columns, each one it lacks, so a table missing only some is
      // mended too; one that has all five takes no lock (agent-id.ts alterBriefly).
      const { rows: has } = await db.query(`select 1 from information_schema.columns where table_schema = $1 and table_name = 'workspace_actions'
        and column_name in ('command_line', 'exit_code', 'duration_ms', 'output_bytes', 'timed_out')`, [schema]);
      if (has.length < 5) await alterBriefly((query) => db.query(query), `alter table ${table} add column if not exists command_line text, add column if not exists exit_code integer, add column if not exists duration_ms integer, add column if not exists output_bytes bigint, add column if not exists timed_out boolean`);
      await db.query(`create index if not exists workspace_actions_pending_idx on ${table} (agent_id, reply_id) where decision = 'pending'`);
      await db.query(`create index if not exists workspace_actions_thread_idx on ${table} (agent_id, thread_id, created_at)`);
      await db.query(`create index if not exists workspace_actions_created_idx on ${table} (created_at)`);
      await db.query(`create unique index if not exists workspace_actions_run_call_idx on ${table} (agent_id, run_id, tool_call_id) where needs_approval = true`);
      await standing.initStanding();
      await browserPolicy.init();
    },
    /**
     * A call that waited on no card, with how it ended (`ok`, `error`, `unknown`, `quota-exceeded`, `path-refused` or
     * `replay-refused`), or `executing` for a connector call written before it is sent (ADR 0072 P3) and finished after,
     * and the decision, including denial before a card.
     */
    async record(action: NewAction, outcome: string, decision: "not-needed" | "standing" | "policy" | "denied" = "not-needed"): Promise<string> {
      const actionId = idOf(action);
      await db.query(`insert into ${table} (${columns}, needs_approval, standing_approval_id, ${commandColumns}) values ($15, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $17, $16, false, $18, $19, $20, $21, $22, $23)`,
        [...values(action), actionId, outcome, decision, action.standingApprovalId ?? null, ...audit(action.command)]);
      return actionId;
    },
    /** The pending card of one paused call, with the choices it offers; the same call again keeps the first row, whose id comes back. */
    async createPending(action: NewAction, offered: Offered): Promise<string> {
      const kind = action.subjectKind ?? "file";
      const pendingOutcome = kind === "connector-tool" ? PENDING_CONNECTOR_OUTCOME : kind === "data-guard" ? PENDING_DATA_GUARD_OUTCOME : null;
      const inserted = await db.query(`insert into ${table} (${columns}, offered_scopes, needs_approval, command_line) values ($15, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'pending', $17, $16, true, $18) on conflict (agent_id, run_id, tool_call_id) where needs_approval = true do nothing`, [...values(action), idOf(action), offered, pendingOutcome, audit(action.command)[0]]);
      if ((inserted.rowCount ?? 0) > 0) notePendingCreated(action.subjectKind ?? "file");
      const { rows } = await db.query(`select action_id from ${table} where agent_id = $1 and run_id = $2 and tool_call_id = $3 and needs_approval`, [action.agentId, action.runId, action.toolCallId]);
      return String(rows[0]?.["action_id"]);
    },
    find,
    expire,
    /** Claims a pending card for one decision, once: a late, repeated or expired click, or one on a card a replay refused, wins nothing. */
    decide: (key: CardKey, decision: "approved" | "denied", approverUserId: string, expiryHours: number): Promise<Decided> =>
      applyDecision(key, decision, approverUserId, expiryHours),
    /** Claims a Stage 1 `data-guard` consent card as `approved` with `outcome = 'consent-recorded'`, once (ADR 0083 D1). */
    recordDataGuardConsent: (key: CardKey, approverUserId: string, expiryHours: number): Promise<Decided> =>
      applyDecision(key, "approved", approverUserId, expiryHours, true),
    /** True when the asker already recorded Stage 1 `data-guard` consent for this exact call digest (ADR 0083 D1). */
    async hasDataGuardConsent(agentId: string, runId: string, toolCallId: string, argsSha256: string, requesterUserId: string): Promise<boolean> {
      const { rows } = await db.query(
        `select 1 from ${table} where agent_id = $1 and run_id = $2 and tool_call_id = $3 and args_sha256 = $4 and subject_kind = 'data-guard' and needs_approval and decision = 'approved' and approver_user_id = $5 and outcome = 'consent-recorded' limit 1`,
        [agentId, runId, `${toolCallId}:data-guard`, argsSha256, requesterUserId],
      );
      return rows.length > 0;
    },
    /** A refused fresh lookup closes only this unspent approval, including on a resume after restart. */
    async refusePersonal(agentId: string, runId: string, toolCallId: string, requester: string, tool: string): Promise<boolean> {
      const result = await db.query(`update ${table} set outcome='personal-token-refused'
        where agent_id=$1 and run_id=$2 and tool_call_id=$3 and requester_user_id=$4 and tool_name=$5 and subject_kind='connector-tool'
          and needs_approval and decision='approved' and outcome is null`, [agentId, runId, toolCallId, requester, tool]);
      return result.rowCount === 1;
    },
    /**
     * The single-use guard before a guarded call runs: `approved` only for the approved call with these exact
     * arguments, once. A call that has a card but fails that (a replay, a resume after a crash, changed arguments, a
     * card still pending, denied or expired) is `refused` for good: an unfinished card is marked so, a finished one
     * keeps its outcome. Only a call with no card at all is `no-card`, which a policy or standing approval may cover.
     */
    async consumeApproved(agentId: string, runId: string, toolCallId: string, argsSha256: string): Promise<Consumed> {
      const { rows } = await db.query(`update ${table} set outcome = 'executing' where agent_id = $1 and run_id = $2 and tool_call_id = $3 and args_sha256 = $4 and needs_approval and decision = 'approved' and outcome is null returning action_id, content_sha256, subject_key`, [agentId, runId, toolCallId, argsSha256]);
      const approved = rows[0];
      if (approved !== undefined) return { status: "approved", actionId: String(approved["action_id"]), ...(typeof approved["content_sha256"] === "string" ? { contentSha256: approved["content_sha256"] } : {}),
        ...(typeof approved["subject_key"] === "string" ? { subjectKey: approved["subject_key"] } : {}) };
      const closed = await db.query(`update ${table} as fresh set outcome = case
        when fresh.subject_kind = 'browser' and fresh.decision = 'approved' and fresh.outcome is null then 'approval-expired'
        when fresh.outcome is null or (fresh.subject_kind = 'connector-tool' and fresh.outcome = '${PENDING_CONNECTOR_OUTCOME}') or (fresh.subject_kind = 'data-guard' and fresh.outcome = '${PENDING_DATA_GUARD_OUTCOME}') then 'replay-refused' else fresh.outcome end
        from (select action_id, subject_kind, decision, outcome as prior_outcome from ${table} where agent_id = $1 and run_id = $2 and tool_call_id = $3 and needs_approval) as prior
        where fresh.action_id = prior.action_id and fresh.agent_id = $1 and fresh.run_id = $2 and fresh.tool_call_id = $3 and fresh.needs_approval
        returning prior.subject_kind, prior.decision, prior.prior_outcome`, [agentId, runId, toolCallId]);
      for (const row of closed.rows) {
        const kind = String(row["subject_kind"]);
        const prior = row["prior_outcome"];
        const open = prior === null
          || (kind === "connector-tool" && prior === PENDING_CONNECTOR_OUTCOME)
          || (kind === "data-guard" && prior === PENDING_DATA_GUARD_OUTCOME);
        if (String(row["decision"]) === "pending" && open) notePending(kind, -1);
      }
      return closed.rows.length > 0 ? { status: "refused" } : { status: "no-card" };
    },
    /** How an approved call ended, with what it left and a command's audit; `path-refused` when its path no longer passed the fence. */
    async finish(actionId: string, outcome: BrowserError["reason"] | RunnerReason | "action-failed" | "gate-refused" | "browser-disabled" | "page-changed" | "element-changed" | "post-failed" | "arguments-refused" | "typed-text-refused" | "approval-expired" | "ok" | "error" | "unknown" | "edit-refused" | "quota-exceeded" | "quota-unreadable" | "path-refused" | "replay-refused" | "unavailable" | "refused" | "timed-out", bytes?: number, contentSha256?: string, command?: CommandAudit): Promise<void> {
      await db.query(`update ${table} set outcome = $2, bytes = coalesce($3, bytes), content_sha256 = coalesce($4, content_sha256), command_line = coalesce($5, command_line), exit_code = coalesce($6, exit_code),
        duration_ms = coalesce($7, duration_ms), output_bytes = coalesce($8, output_bytes), timed_out = coalesce($9, timed_out) where action_id = $1 and outcome = 'executing'`, [actionId, outcome, bytes ?? null, contentSha256 ?? null, ...audit(command)]);
    },
    /**
     * Marks every pending card past its expiry as expired, and closes an approved card whose call never ran (the engine
     * stopped between the click and the run) as `expired` once its approval is that old; returns how many it changed.
     */
    async sweepExpired(expiryHours: number): Promise<number> {
      const pending = await db.query(`update ${table} set decision = 'expired', decided_at = now(), outcome = ${closeOpen("expired")} where decision = 'pending' and ${expiredAt("$1")} returning subject_kind, outcome`, [expiryHours]);
      noteExpiredNow(pending.rows);
      const unrun = await db.query(`update ${table} set outcome = 'expired' where needs_approval and decision = 'approved' and outcome is null and decided_at <= now() - make_interval(hours => $1) returning subject_kind`, [expiryHours]);
      for (const row of unrun.rows) noteApproval(String(row["subject_kind"]), "expired", 0);
      return (pending.rowCount ?? 0) + (unrun.rowCount ?? 0);
    },
    /**
     * At start-up, before any click or turn: closes every approved card whose call had not finished when the service
     * stopped (its resumed turn lived in memory only) as `interrupted`, and returns them so their cards can say so. No
     * tool runs, a pending card is left to be decided, and a finished one keeps its outcome. The approval stays used:
     * consumeApproved needs no outcome and decide a pending card, so neither the old run nor a late click can use it.
     */
    async sweepInterrupted(): Promise<ActionRow[]> {
      const { rows } = await db.query(`update ${table} set outcome = 'interrupted' where needs_approval and decision = 'approved' and (outcome is null or outcome = 'executing') returning ${returned}, false as expired`);
      const mapped = rows.map(rowOf);
      for (const row of mapped) noteApproval(row.subjectKind, "interrupted", 0);
      return mapped;
    },
    /**
     * At start-up: a connector call that needed no card (ADR 0072 P3) is written `executing` before it is sent and
     * finished after; one still `executing` was cut off by the stop, and whether the connected system acted is unknown.
     * Each is marked `unknown`, never run again, and returned for its log line.
     */
    async sweepUncardedExecuting(): Promise<{ actionId: string; agentId: string; roomId: string; threadId: string; toolName: string }[]> {
      const { rows } = await db.query(`update ${table} set outcome = 'unknown' where needs_approval = false and subject_kind = 'connector-tool' and outcome = 'executing' returning action_id, agent_id, room_id, thread_id, tool_name`);
      return rows.map((row) => ({ actionId: String(row["action_id"]), agentId: String(row["agent_id"]), roomId: String(row["room_id"]), threadId: String(row["thread_id"]), toolName: String(row["tool_name"]) }));
    },
    /** Unticking Files (host.ts): marks open file cards `files-disabled` for good and returns them so the host can close them. */
    async cancelPendingFiles(agentId: string): Promise<ActionRow[]> {
      const { rows } = await db.query(`update ${table} set outcome = 'files-disabled' where agent_id = $1 and needs_approval and subject_kind = 'file' and decision = 'pending' and outcome is null returning ${returned}, false as expired`, [agentId]);
      return cancelled(rows);
    },
    /** One file card written after Files was unticked meanwhile (approval.ts); true when it was still open. */
    cancelPendingById: (actionId: string, kind: "file" | "data-guard" = "file"): Promise<boolean> => cancelOne(actionId, kind, "files-disabled"),
    /** Commands off or rooms narrowed (ADR 0071; host.ts): marks open command cards outside `keepRoomIds` `commands-disabled`. */
    async cancelPendingCommands(agentId: string, keepRoomIds: readonly string[], kind: "command" | "browser"): Promise<ActionRow[]> {
      const { rows } = await db.query(`update ${table} set outcome = $4 where agent_id = $1 and needs_approval and subject_kind = $3 and decision = 'pending' and outcome is null
        and not (room_id = any($2::text[])) returning ${returned}, false as expired`, [agentId, [...keepRoomIds], kind, kind === "browser" ? "browser-disabled" : "commands-disabled"]);
      return cancelled(rows);
    },
    /** One card written after its tool was turned off meanwhile (paused-cards.ts); true when it was still open. */
    cancelPendingBrowserById: (id: string, kind: "browser" | "data-guard" = "browser") => cancelOne(id, kind, "browser-disabled"),
    cancelPendingCommandById: (actionId: string, reason: "commands-disabled" | "files-changed" = "commands-disabled", kind: "command" | "data-guard" = "command"): Promise<boolean> => cancelOne(actionId, kind, reason),
    /** Bot left or was removed from a room at `before`: expires open pending cards created at or before that leave. */
    async expirePendingInRoom(agentId: string, roomId: string, before: Date): Promise<ActionRow[]> {
      const { rows } = await db.query(
        `update ${table} set decision = 'expired', decided_at = now(), outcome = ${closeOpen("room-left")} where agent_id = $1 and room_id = $2 and needs_approval and decision = 'pending' and ${openOutcome} and created_at <= $3 returning ${returned}, false as expired`,
        [agentId, roomId, before],
      );
      const mapped = rows.map(rowOf);
      for (const row of mapped) noteApproval(row.subjectKind, "expired", -1);
      return mapped;
    },
    /** Agents absent from `keepAgentIds` (removed while down): marks open file and command cards cancelled for good. */
    async cancelPendingRemoved(keepAgentIds: readonly string[]): Promise<ActionRow[]> {
      const { rows } = await db.query(`update ${table} set outcome = case when subject_kind = 'command' then 'commands-disabled' when subject_kind = 'browser' then 'browser-disabled' else 'files-disabled' end where needs_approval and subject_kind in ('file', 'command', 'browser') and decision = 'pending' and outcome is null and not (agent_id = any($1::text[])) returning ${returned}, false as expired`, [[...keepAgentIds]]);
      return cancelled(rows);
    },
    /** Open pending cards still inside the expiry window, by subject. A scrape reads the mirror this seeds, not this query. */
    async pendingCounts(expiryHours: number): Promise<{ file: number; command: number; browser: number; connectorTool: number; dataGuard: number }> {
      const { rows } = await db.query(`select subject_kind, count(*)::text as n from ${table} where needs_approval and decision = 'pending' and ${openOutcome} and created_at > now() - make_interval(hours => $1) group by subject_kind`, [expiryHours]);
      const counts = { file: 0, command: 0, browser: 0, connectorTool: 0, dataGuard: 0 };
      for (const row of rows) {
        const n = Number(row["n"]);
        if (!Number.isSafeInteger(n)) continue;
        if (row["subject_kind"] === "file") counts.file = n;
        else if (row["subject_kind"] === "command") counts.command = n;
        else if (row["subject_kind"] === "browser") counts.browser = n;
        else if (row["subject_kind"] === "connector-tool") counts.connectorTool = n;
        else if (row["subject_kind"] === "data-guard") counts.dataGuard = n;
      }
      return counts;
    },
    /**
     * The threads that wait on a card now: the retention sweeps keep their files, memory and run snapshot. A card past
     * `expiryHours` waits on nothing, whether or not a sweep has marked it yet, so it never keeps a thread past retention.
     */
    async pendingThreads(expiryHours: number): Promise<{ agentId: string; roomId: string; threadId: string }[]> {
      const { rows } = await db.query(`select distinct agent_id, room_id, thread_id from ${table} where decision = 'pending' and created_at > now() - make_interval(hours => $1)`, [expiryHours]);
      return rows.map((row) => ({ agentId: String(row["agent_id"]), roomId: String(row["room_id"]), threadId: String(row["thread_id"]) }));
    },
  };
}

export type WorkspaceActionStore = ReturnType<typeof postgresWorkspaceActionStore>;
