import { z } from "zod";
import { alterBriefly } from "./agent-id.ts";
import { isPlainName } from "./sql-name.ts";
import { containsSecretShape } from "./tools/secret-shapes.ts";
import type { Queryable } from "./token-agent/state.ts";

// Thumbs-down vote queue and triage store (ADR 0043, ADR 0078).
// Never projects user_key, user_id, username, asker_id, requester_user_id,
// approver_user_id, target_path, command_line, or Mastra memory. Masks 1:1 DM
// room_id values as "[dm]" so voter anonymity holds for static and active
// dynamically-claimed agents alike.

export const triageStatuses = ["open", "test-added", "skill-pr", "wontfix", "duplicate"] as const;
export type TriageStatus = (typeof triageStatuses)[number];
export const triageCategories = ["accuracy", "tool-use", "formatting", "refusal", "latency", "other"] as const;
export type TriageCategory = (typeof triageCategories)[number];
export const triageReferencePattern = /^(#[1-9][0-9]{0,7}|[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,64}#[1-9][0-9]{0,7})$/;

const noSecretId = z.string().min(1).max(128).refine((v) => !/\s/.test(v) && !containsSecretShape(v), "invalid identifier");

export const triageInputSchema = z.object({
  agentId: noSecretId,
  replyId: noSecretId,
  status: z.enum(triageStatuses),
  category: z.enum(triageCategories).nullable().optional(),
  reference: z.string().max(120).regex(triageReferencePattern, "reference must be #<num> or <owner>/<repo>#<num>")
    .refine((v) => !containsSecretShape(v), "reference must not contain a secret shape")
    .nullable().optional(),
});
export type TriageInput = z.infer<typeof triageInputSchema>;

export interface TriageRow { agentId: string; replyId: string; status: TriageStatus; category: TriageCategory | null; reference: string | null; triagedAt: string; revision: number }
export interface ActionDetailCount { subjectKind: string; toolName: string; decision: string; outcome: string | null; count: number }
export interface LedgerDetailCount { tool: string; system: string; outcome: string; status: number | null; count: number }
export interface VoteQueueDetails { askedId: string | null; claimedAt: string | null; actions: ActionDetailCount[]; ledger: LedgerDetailCount[] }

export interface VoteQueueRow {
  agentId: string; replyId: string; roomId: string; threadId: string;
  downCount: number; upCount: number; firstDownAt: string; lastDownAt: string;
  triageStatus: TriageStatus | null; triageCategory: TriageCategory | null; triageRef: string | null; triagedAt: string | null;
  /** The triage row's revision, for an update's If-Match; null before the first triage. */
  triageRevision: number | null;
  details?: VoteQueueDetails | undefined;
}

export interface ListVotesOptions {
  from: Date; to: Date; agentId?: string | undefined; includeAll?: boolean | undefined;
  limit?: number | undefined; details?: boolean | undefined; botUserIdByAgent?: ReadonlyMap<string, string> | undefined;
}

const checkedSchema = (schema: string): string => {
  if (!isPlainName(schema)) throw new Error("the vote triage schema must be a plain identifier");
  return `"${schema}"`;
};
const iso = (value: unknown): string => value instanceof Date ? value.toISOString() : typeof value === "string" ? value : "";
const optStr = (value: unknown): string | null => typeof value === "string" ? value : null;
const isUndefinedTable = (error: unknown): boolean => (error as { code?: unknown }).code === "42P01";

/** Masks 1:1 DM room_ids ("<userIdA><userIdB>") using per-agent botUserId and an unconditional >=28-char backstop. */
function maskDmRoomId(roomId: string, agentId: string, botUserIdByAgent?: ReadonlyMap<string, string>): string {
  const botUserId = botUserIdByAgent?.get(agentId);
  if (botUserId !== undefined && botUserId.length > 0 && roomId.length > botUserId.length
    && (roomId.startsWith(botUserId) || roomId.endsWith(botUserId))) {
    return "[dm]";
  }
  return roomId.length >= 28 ? "[dm]" : roomId;
}

function mapQueueRow(row: Record<string, unknown>, botUserIdByAgent?: ReadonlyMap<string, string>): VoteQueueRow {
  const agentId = String(row["agent_id"]);
  const triagedAt = row["triaged_at"];
  return {
    agentId,
    replyId: String(row["reply_id"]),
    roomId: maskDmRoomId(String(row["room_id"]), agentId, botUserIdByAgent),
    threadId: String(row["thread_id"]),
    downCount: Number(row["down_count"]),
    upCount: Number(row["up_count"]),
    firstDownAt: iso(row["first_down_at"]),
    lastDownAt: iso(row["last_down_at"]),
    triageStatus: optStr(row["triage_status"]) as TriageStatus | null,
    triageCategory: optStr(row["triage_category"]) as TriageCategory | null,
    triageRef: optStr(row["triage_ref"]),
    triagedAt: triagedAt === null || triagedAt === undefined ? null : iso(triagedAt),
    triageRevision: row["triage_revision"] === null || row["triage_revision"] === undefined ? null : Number(row["triage_revision"]),
  };
}

async function attachDetails(db: Queryable, s: string, rows: VoteQueueRow[]): Promise<void> {
  if (rows.length === 0) return;
  const byKey = new Map<string, VoteQueueDetails>();
  for (const r of rows) {
    const detail: VoteQueueDetails = { askedId: null, claimedAt: null, actions: [], ledger: [] };
    r.details = detail;
    byKey.set(`${r.agentId}\0${r.replyId}`, detail);
  }
  const eventTimes: number[] = [];
  try {
    const events = await db.query(
      `select e.agent_id, e.reply_id, e.asked_id, e.claimed_at
       from ${s}.token_agent_events e
       join unnest($1::text[], $2::text[]) as t(agent_id, reply_id) on e.agent_id = t.agent_id and e.reply_id = t.reply_id`,
      [rows.map((r) => r.agentId), rows.map((r) => r.replyId)],
    );
    for (const row of events.rows) {
      const target = byKey.get(`${String(row["agent_id"])}\0${String(row["reply_id"])}`);
      if (target === undefined) continue;
      target.askedId = optStr(row["asked_id"]);
      if (row["claimed_at"] !== null && row["claimed_at"] !== undefined) {
        target.claimedAt = iso(row["claimed_at"]);
        eventTimes.push(Date.parse(target.claimedAt));
      }
    }
  } catch (error) { if (!isUndefinedTable(error)) throw error; }

  try {
    const actions = await db.query(
      `select a.agent_id, a.reply_id, a.subject_kind, a.tool_name, a.decision, a.outcome, count(*)::int as cnt
       from ${s}.workspace_actions a
       join unnest($1::text[], $2::text[], $3::text[]) as t(agent_id, thread_id, reply_id)
         on a.agent_id = t.agent_id and a.thread_id = t.thread_id and a.reply_id = t.reply_id
       group by a.agent_id, a.reply_id, a.subject_kind, a.tool_name, a.decision, a.outcome
       order by a.subject_kind, a.tool_name, a.decision, a.outcome`,
      [rows.map((r) => r.agentId), rows.map((r) => r.threadId), rows.map((r) => r.replyId)],
    );
    for (const row of actions.rows) {
      byKey.get(`${String(row["agent_id"])}\0${String(row["reply_id"])}`)?.actions.push({
        subjectKind: String(row["subject_kind"]), toolName: String(row["tool_name"]),
        decision: String(row["decision"]), outcome: optStr(row["outcome"]), count: Number(row["cnt"]),
      });
    }
  } catch (error) { if (!isUndefinedTable(error)) throw error; }

  const runIds = rows.map((r) => `token-${r.agentId}-rc-${r.threadId}/${r.replyId}`);
  const runToDetail = new Map(rows.map((r, i) => [runIds[i] ?? "", r.details]));
  const firsts = rows.map((r) => Date.parse(r.firstDownAt)).concat(eventTimes).filter(Number.isFinite);
  const lasts = rows.map((r) => Date.parse(r.lastDownAt)).filter(Number.isFinite);
  if (firsts.length === 0 || lasts.length === 0) return;
  try {
    const ledger = await db.query(
      `select run_id, tool, system, outcome, status, count(*)::int as cnt
       from ${s}.agent_core_access_ledger
       where at >= $1 and at <= $2 and run_id = any($3::text[])
       group by run_id, tool, system, outcome, status order by tool, system, outcome, status`,
      [new Date(Math.min(...firsts) - 86_400_000), new Date(Math.max(...lasts) + 86_400_000), runIds],
    );
    for (const row of ledger.rows) {
      runToDetail.get(String(row["run_id"]))?.ledger.push({
        tool: String(row["tool"]), system: String(row["system"]), outcome: String(row["outcome"]),
        status: row["status"] === null ? null : Number(row["status"]), count: Number(row["cnt"]),
      });
    }
  } catch (error) { if (!isUndefinedTable(error)) throw error; }
}

/** Read-only query over down-voted replies; never creates tables and never projects user_key or cleartext DM userIds. */
export async function listVotes(db: Queryable, schema: string, options: ListVotesOptions): Promise<VoteQueueRow[]> {
  const s = checkedSchema(schema);
  const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 50)));
  const agent = options.agentId ?? null;
  const candidates = `with candidates as (
    select distinct agent_id, reply_id from ${s}.agent_core_votes
    where vote = 'down' and voted_at >= $1 and voted_at < $2 and ($3::text is null or agent_id = $3)
  )`;
  let result: { rows: Record<string, unknown>[] };
  try {
    result = await db.query(
      `${candidates}
      select v.agent_id, v.reply_id, v.room_id, v.thread_id,
        count(*) filter (where v.vote = 'down')::int as down_count, count(*) filter (where v.vote = 'up')::int as up_count,
        min(v.voted_at) filter (where v.vote = 'down') as first_down_at, max(v.voted_at) filter (where v.vote = 'down') as last_down_at,
        t.status as triage_status, t.category as triage_category, t.reference as triage_ref, t.triaged_at, t.revision as triage_revision
      from candidates c
      join ${s}.agent_core_votes v on v.reply_id = c.reply_id and v.agent_id = c.agent_id
      left join ${s}.agent_core_vote_triage t on t.agent_id = v.agent_id and t.reply_id = v.reply_id
      group by v.agent_id, v.reply_id, v.room_id, v.thread_id, t.status, t.category, t.reference, t.triaged_at, t.revision
      having count(*) filter (where v.vote = 'down') > 0
        and ($4::boolean = true or t.status is null or t.status = 'open' or max(v.voted_at) filter (where v.vote = 'down') > t.triaged_at)
      order by last_down_at desc, down_count desc limit $5`,
      [options.from, options.to, agent, options.includeAll === true, limit],
    );
  } catch (error) {
    if (!isUndefinedTable(error)) throw error;
    result = await db.query(
      `${candidates}
      select v.agent_id, v.reply_id, v.room_id, v.thread_id,
        count(*) filter (where v.vote = 'down')::int as down_count, count(*) filter (where v.vote = 'up')::int as up_count,
        min(v.voted_at) filter (where v.vote = 'down') as first_down_at, max(v.voted_at) filter (where v.vote = 'down') as last_down_at
      from candidates c join ${s}.agent_core_votes v on v.reply_id = c.reply_id and v.agent_id = c.agent_id
      group by v.agent_id, v.reply_id, v.room_id, v.thread_id
      having count(*) filter (where v.vote = 'down') > 0 order by last_down_at desc, down_count desc limit $4`,
      [options.from, options.to, agent, limit],
    );
  }
  const rows = result.rows.map((row) => mapQueueRow(row, options.botUserIdByAgent));
  if (options.details === true) await attachDetails(db, s, rows);
  return rows;
}

export type TriageWrite =
  | { ok: true; row: TriageRow; fromRevision: number | undefined }
  | { ok: false; code: "vote-not-found" | "already-exists" | "revision-conflict"; revision?: number | undefined };

/**
 * One triage write inside the caller's transaction (the admin fence): the first triage of a retained vote when
 * `expected` is undefined, else a replacement of exactly revision `expected`. The vote must still be retained, or
 * triaged before; `triaged_at` never falls behind the newest down-vote or the previous triage.
 */
export async function writeTriage(tx: Queryable, schema: string, input: TriageInput, expected: number | undefined): Promise<TriageWrite> {
  const s = checkedSchema(schema);
  const parsed = triageInputSchema.parse(input);
  await tx.query("set local lock_timeout = '3000ms'");
  await tx.query("set local statement_timeout = '5000ms'");
  const found = await tx.query(
    `select exists (select 1 from ${s}.agent_core_votes where agent_id = $1 and reply_id = $2) as has_vote,
      (select max(voted_at) from ${s}.agent_core_votes where agent_id = $1 and reply_id = $2 and vote = 'down') as max_down_at,
      (select revision from ${s}.agent_core_vote_triage where agent_id = $1 and reply_id = $2 for update) as revision`,
    [parsed.agentId, parsed.replyId],
  );
  const meta: Record<string, unknown> = found.rows[0] ?? {};
  const current = meta["revision"] === null || meta["revision"] === undefined ? undefined : Number(meta["revision"]);
  if (current === undefined && meta["has_vote"] !== true) return { ok: false, code: "vote-not-found" };
  if (expected === undefined && current !== undefined) return { ok: false, code: "already-exists", revision: current };
  if (expected !== undefined && current !== expected) return { ok: false, code: "revision-conflict", revision: current };
  const values = [parsed.agentId, parsed.replyId, parsed.status, parsed.category ?? null, parsed.reference ?? null, meta["max_down_at"] ?? null];
  const saved = expected === undefined
    ? await tx.query(
      `insert into ${s}.agent_core_vote_triage (agent_id, reply_id, status, category, reference, triaged_at, revision)
       values ($1, $2, $3, $4, $5, greatest(now(), coalesce($6::timestamptz, now())), 1)
       returning agent_id, reply_id, status, category, reference, triaged_at, revision`, values)
    : await tx.query(
      `update ${s}.agent_core_vote_triage set status = $3, category = $4, reference = $5, revision = revision + 1,
         triaged_at = greatest(now(), coalesce($6::timestamptz, now()), triaged_at)
       where agent_id = $1 and reply_id = $2 and revision = $7
       returning agent_id, reply_id, status, category, reference, triaged_at, revision`, [...values, expected]);
  const row = saved.rows[0];
  if (row === undefined) throw new Error("vote triage write returned no row");
  return {
    ok: true,
    fromRevision: expected,
    row: {
      agentId: String(row["agent_id"]), replyId: String(row["reply_id"]),
      status: String(row["status"]) as TriageStatus, category: optStr(row["category"]) as TriageCategory | null,
      reference: optStr(row["reference"]), triagedAt: iso(row["triaged_at"]), revision: Number(row["revision"]),
    },
  };
}

export function postgresVoteTriageStore(db: Queryable, schema: string) {
  const s = checkedSchema(schema);
  return {
    async init(): Promise<void> {
      await db.query(`create table if not exists ${s}.agent_core_vote_triage (
        agent_id text not null, reply_id text not null,
        status text not null check (status in ('open', 'test-added', 'skill-pr', 'wontfix', 'duplicate')),
        category text check (category is null or category in ('accuracy', 'tool-use', 'formatting', 'refusal', 'latency', 'other')),
        reference text check (
          reference is null or (
            char_length(reference) <= 120
            and reference ~ '^(#[1-9][0-9]{0,7}|[A-Za-z0-9_.-]{1,39}/[A-Za-z0-9_.-]{1,64}#[1-9][0-9]{0,7})$'
          )
        ),
        triaged_at timestamptz not null default now(),
        revision bigint not null default 1 check (revision >= 1),
        primary key (agent_id, reply_id))`);
      // A table from before triage revisions (ADR 0079 S3) gains the column; every existing row is revision 1.
      await alterBriefly((query) => db.query(query), `alter table ${s}.agent_core_vote_triage add column if not exists revision bigint not null default 1 check (revision >= 1)`);
      await db.query(`create index if not exists agent_core_vote_triage_at on ${s}.agent_core_vote_triage (triaged_at)`);
    },
  };
}
