import { randomUUID } from "node:crypto";
import { alterBriefly } from "../agent-id.ts";
import { writeLog } from "../log-line.ts";
import { identifier, type Queryable } from "../token-agent/state.ts";
import type { ApprovalSubject, StandingKind, SubjectCall } from "./subject.ts";

// Standing approvals for saves to a room's folder (ADR 0070), in their own
// table, `workspace_standing_approvals`, beside workspace_actions in the token
// host's schema, so the ownership fence (ADR 0050) covers both. A row is a
// rule, not a call: one person let one agent save to one room's folder
// without a card, for one conversation until the card expiry (`thread`) or in
// that room until withdrawn (`room`). Only a card's button makes one
// (approval.ts); the agent's withdraw tool ends every one the asker holds in
// the room, and a policy that no longer names a rule's approver ends it for
// good (host.ts), so naming them again brings none back. Unticking the
// agent's Files switch ends every room-save rule it has, as `tool-changed`,
// for good the same way: ticking it again brings none back. A rule never covers a
// delete, another room, agent or person, and counts only while the agent's
// approval policy still names its approver. Each rule has its subject's kind
// (subject.ts) and, for a connector tool, its definition key: a rule matches
// only a call of the same kind and key, so a changed definition matches none.
// A connector's rule also keeps its registration id (ADR 0072), indexed, so
// every rule of one connector ends at once without reading the opaque key.

export type StandingScope = "thread" | "room";

/** Who may approve under the agent's approvalPolicy now (token-agent/model.ts). */
export interface StandingPolicy { mode: "asker" | "named_approvers"; approverUserIds: readonly string[] }

export interface NewStanding { agentId: string; roomId: string; threadId: string; requesterUserId: string; approverUserId: string; scope: StandingScope; kind: StandingKind; subjectKey?: string | undefined; registrationId?: string | undefined }

/** A rule a withdrawal ended: its id, agent, room, conversation for a `thread` rule, scope, and kind. */
export interface WithdrawnStanding { standingId: string; agentId: string; roomId: string; threadId?: string; scope: StandingScope; kind: StandingKind }

/** Why every rule of one agent ended at once: its Files switch unticked (`tool-changed`), or a later change of its kind. */
export type AgentWithdrawReason = "tool-changed" | "policy-changed" | "class-changed" | "credential-changed";

// Widen only older constraints missing `required`. Restarting an upgraded store takes no table lock for this migration.
export async function admitBrowserKind(db: Queryable, table: string, name: string, check: string, required = "browser"): Promise<void> {
  const { rows } = await db.query("select convalidated from pg_constraint where conrelid = $1::regclass and conname = $2 and pg_get_constraintdef(oid) like $3", [table, name, `%'${required}'%`]);
  if (rows[0]?.["convalidated"] === true) return;
  const change = (sql: string) => alterBriefly((query) => db.query(query), `alter table ${table} ${sql}`);
  if (rows.length === 0) await change(`drop constraint if exists ${name}, add constraint ${name} ${check} not valid`);
  // Release the exclusive lock before scanning old rows. New writes already obey the check.
  try { await change(`validate constraint ${name}`); }
  catch (error) {
    const { code } = error as { code?: unknown };
    if (code !== "55P03" && code !== "57014") throw error;
    writeLog({ event: "workspace-validation-deferred", reason: code });
  }
}

function standingKind(kind: unknown): StandingKind {
  if (kind === "room-save" || kind === "computer" || kind === "connector-tool" || kind === "browser") return kind;
  throw new Error("unknown-standing-kind");
}

const ended = "returning standing_id, agent_id, room_id, thread_id, scope, kind";
const endedOf = (rows: Record<string, unknown>[]): WithdrawnStanding[] => rows.map(({ standing_id: standingId, agent_id: agentId, room_id: roomId, thread_id: threadId, scope, kind }) => ({
  standingId: String(standingId), agentId: String(agentId), roomId: String(roomId), ...(typeof threadId === "string" ? { threadId } : {}), scope: scope === "room" ? "room" : "thread",
  kind: standingKind(kind),
}));
const reasons = "check (withdrawn_reason is null or withdrawn_reason in ('user-withdrawn', 'approver-dropped', 'class-changed', 'tool-changed', 'credential-changed', 'policy-changed'))";
const kinds = "check (kind in ('room-save', 'computer', 'browser', 'connector-tool'))";

export function postgresStandingApprovals(db: Queryable, schema: string) {
  const table = `${identifier(schema)}.workspace_standing_approvals`;
  const internet = `${identifier(schema)}.workspace_internet_policy`;
  return {
    async removedInternetAgents(keep: readonly string[]) {
      const { rows } = await db.query(`select agent_id from ${internet} where (pending or digest <> '') and not (agent_id = any($1::text[]))`, [keep]);
      return rows.map(row => String(row["agent_id"]));
    },
    async internetPolicy(agentId: string) {
      const { rows } = await db.query(`select digest, epoch, pending from ${internet} where agent_id = $1`, [agentId]);
      const row = rows[0];
      return row && { digest: String(row["digest"]), epoch: Number(row["epoch"]), pending: row["pending"] === true };
    },
    async saveInternet(agentId: string, digest: string, epoch: number, pending: boolean) {
      await db.query(`insert into ${internet} (agent_id,digest,epoch,pending) values ($1,$2,$3,$4)
        on conflict (agent_id) do update set digest = $2, epoch = $3, pending = $4`, [agentId, digest, epoch, pending]);
    },
    async initStanding(): Promise<void> {
      await db.query(`create table if not exists ${internet} (agent_id text primary key, digest text not null, epoch bigint not null, pending boolean not null)`);
      await db.query(`create table if not exists ${table} (
        standing_id text primary key, agent_id text not null, room_id text not null, thread_id text, requester_user_id text not null,
        approver_user_id text not null, kind text not null default 'room-save' constraint workspace_standing_kind_check ${kinds}, subject_key text,
        scope text not null constraint workspace_standing_scope_check check (scope in ('thread', 'room')), expires_at timestamptz,
        created_at timestamptz not null default now(), withdrawn_at timestamptz, withdrawn_reason text constraint workspace_standing_withdrawn_reason_check ${reasons},
        registration_id text)`);
      await admitBrowserKind(db, table, "workspace_standing_kind_check", kinds);
      await db.query(`create index if not exists workspace_standing_active_idx on ${table} (agent_id, room_id, requester_user_id, kind, subject_key) where withdrawn_at is null`);
      // A table an older release made gains the column; one that has it takes no lock (agent-id.ts alterBriefly).
      const { rows } = await db.query(`select 1 from information_schema.columns where table_schema = $1 and table_name = 'workspace_standing_approvals' and column_name = 'registration_id'`, [schema]);
      if (rows.length === 0) await alterBriefly((query) => db.query(query), `alter table ${table} add column if not exists registration_id text`);
      await db.query(`create index if not exists workspace_standing_registration_idx on ${table} (agent_id, registration_id) where withdrawn_at is null`);
    },
    /** A button's rule: a conversation's ends with the card expiry; a room's has no end until it is withdrawn. */
    async createStanding(rule: NewStanding, expiryHours: number): Promise<string> {
      const standingId = randomUUID();
      const room = rule.scope === "room";
      await db.query(`insert into ${table} (standing_id, agent_id, room_id, thread_id, requester_user_id, approver_user_id, scope, expires_at, kind, subject_key, registration_id)
        values ($1, $2, $3, $4, $5, $6, $7, case when $7 = 'room' then null else now() + make_interval(hours => $8) end, $9, $10, $11)`,
      [standingId, rule.agentId, rule.roomId, room ? null : rule.threadId, rule.requesterUserId, rule.approverUserId, rule.scope, expiryHours, rule.kind, rule.subjectKey ?? null, rule.registrationId ?? null]);
      return standingId;
    },
    /**
     * The rule that lets this person's save to this room's folder skip its card now, or undefined. Its approver must
     * still be one the agent's approval policy names now: the asker under `asker`, one of `approverUserIds` (none when
     * empty) under `named_approvers`, so a policy change stops their rules at once, before the reload ends them. Only a
     * rule of a scope in `allowedScopes` (both by default; none when empty) counts.
     */
    async activeStanding(where: { agentId: string; roomId: string; threadId: string; requesterUserId: string; policy: StandingPolicy; kind: StandingKind; subjectKey?: string | undefined; allowedScopes?: readonly StandingScope[] | undefined }): Promise<string | undefined> {
      const allowed = where.allowedScopes ?? ["thread", "room"];
      if (allowed.length === 0) return undefined;
      const { rows } = await db.query(`select standing_id from ${table} where agent_id = $1 and room_id = $2 and requester_user_id = $3 and withdrawn_at is null
        and kind = $7 and subject_key is not distinct from $8 and scope = any($9::text[])
        and ((scope = 'room' and thread_id is null) or (scope = 'thread' and thread_id = $4 and expires_at > now()))
        and (case when $5 = 'asker' then approver_user_id = $3 else approver_user_id = any($6::text[]) end) order by created_at limit 1`,
      [where.agentId, where.roomId, where.requesterUserId, where.threadId, where.policy.mode, [...where.policy.approverUserIds], where.kind, where.subjectKey ?? null, [...allowed]]);
      return rows[0] === undefined ? undefined : String(rows[0]["standing_id"]);
    },
    /**
     * The connector rules (ADR 0072 P3) that could let this person's call skip its card now, oldest first, each with
     * the approver who made it: active, this agent, room and person, the subject's exact key, a scope in
     * `allowedScopes`, and a room rule or this conversation's unexpired one. The caller checks each approver against
     * the connector's approver policy now (roles and room eligibility cannot be read in SQL) and takes the first.
     */
    async connectorRules(where: { agentId: string; roomId: string; threadId: string; requesterUserId: string; subjectKey: string; allowedScopes: readonly StandingScope[] }): Promise<{ standingId: string; approverUserId: string }[]> {
      if (where.allowedScopes.length === 0) return [];
      const { rows } = await db.query(`select standing_id, approver_user_id from ${table} where agent_id = $1 and room_id = $2 and requester_user_id = $3 and withdrawn_at is null
        and kind = 'connector-tool' and subject_key = $5 and scope = any($6::text[])
        and ((scope = 'room' and thread_id is null) or (scope = 'thread' and thread_id = $4 and expires_at > now())) order by created_at limit 20`,
      [where.agentId, where.roomId, where.requesterUserId, where.threadId, where.subjectKey, [...where.allowedScopes]]);
      return rows.map((row) => ({ standingId: String(row["standing_id"]), approverUserId: String(row["approver_user_id"]) }));
    },
    /**
     * Every connector rule (ADR 0072 P3) still in force, one agent's or every agent's, with what a start-up or reload
     * check compares it with: its registration, subject key, scope, asker and approver. An expired conversation rule is
     * left out: it matches nothing already.
     */
    async activeConnectorRules(agentId?: string): Promise<{ standingId: string; agentId: string; roomId: string; threadId?: string; scope: StandingScope; registrationId: string | undefined; subjectKey: string | undefined; requesterUserId: string; approverUserId: string }[]> {
      const { rows } = await db.query(`select standing_id, agent_id, room_id, thread_id, scope, registration_id, subject_key, requester_user_id, approver_user_id from ${table}
        where kind = 'connector-tool' and withdrawn_at is null and (scope = 'room' or expires_at > now()) and ($1::text is null or agent_id = $1) order by created_at`, [agentId ?? null]);
      return rows.map((row) => ({
        standingId: String(row["standing_id"]), agentId: String(row["agent_id"]), roomId: String(row["room_id"]), ...(typeof row["thread_id"] === "string" ? { threadId: row["thread_id"] } : {}),
        scope: row["scope"] === "room" ? "room" as const : "thread" as const, registrationId: typeof row["registration_id"] === "string" ? row["registration_id"] : undefined,
        subjectKey: typeof row["subject_key"] === "string" ? row["subject_key"] : undefined, requesterUserId: String(row["requester_user_id"]), approverUserId: String(row["approver_user_id"]),
      }));
    },
    /** Whether this one rule is still active: a standing call checks again right before it is sent. */
    async standingActive(standingId: string): Promise<boolean> {
      const { rows } = await db.query(`select 1 from ${table} where standing_id = $1 and withdrawn_at is null and (scope = 'room' or expires_at > now())`, [standingId]);
      return rows.length > 0;
    },
    /** Ends every rule of `kind` (room saves by default) this person holds for this agent in this room, both scopes; returns the rules it ended. */
    async withdrawStanding(agentId: string, roomId: string, requesterUserId: string, kind: StandingKind = "room-save"): Promise<WithdrawnStanding[]> {
      const { rows } = await db.query(`update ${table} set withdrawn_at = now(), withdrawn_reason = 'user-withdrawn' where agent_id = $1 and room_id = $2 and requester_user_id = $3 and kind = $4 and withdrawn_at is null ${ended}`, [agentId, roomId, requesterUserId, kind]);
      return endedOf(rows);
    },
    /**
     * Ends, for good, every file rule of this agent whose approver its policy no longer names; returns the rules it ended.
     * A connector rule answers to its connector's approver policy instead, which ends it on any change (host.ts).
     */
    async withdrawDisallowedStanding(agentId: string, policy: StandingPolicy): Promise<WithdrawnStanding[]> {
      const { rows } = await db.query(`update ${table} set withdrawn_at = now(), withdrawn_reason = 'approver-dropped' where agent_id = $1 and withdrawn_at is null
        and kind <> 'connector-tool' and not (case when $2 = 'asker' then approver_user_id = requester_user_id else approver_user_id = any($3::text[]) end) ${ended}`, [agentId, policy.mode, [...policy.approverUserIds]]);
      return endedOf(rows);
    },
    /**
     * Ends, for good, every rule of `kind` (room saves by default) this agent has, for `reason`, except in the rooms
     * `keepRoomIds` names (a command room list that shrank keeps the rooms still on it); returns the rules it ended.
     */
    async withdrawAgentStanding(agentId: string, reason: AgentWithdrawReason, kind: StandingKind = "room-save", keepRoomIds: readonly string[] = [], keepThreadKeys: readonly string[] = []): Promise<WithdrawnStanding[]> {
      const { rows } = await db.query(`update ${table} set withdrawn_at = now(), withdrawn_reason = $2 where agent_id = $1 and kind = $3 and withdrawn_at is null
        and not (room_id = any($4::text[]))
        and not (scope = 'thread' and subject_key is not null and subject_key = any($5::text[])) ${ended}`, [agentId, reason, kind, [...keepRoomIds], [...keepThreadKeys]]);
      return endedOf(rows);
    },
    /** Ends, for good, every room-save, computer and browser rule of any agent absent from `keepAgentIds` (removed while down). */
    async withdrawRemovedAgentsStanding(keepAgentIds: readonly string[]): Promise<WithdrawnStanding[]> {
      const { rows } = await db.query(`update ${table} set withdrawn_at = now(), withdrawn_reason = 'tool-changed' where kind in ('room-save', 'computer', 'browser') and withdrawn_at is null
        and not (agent_id = any($1::text[])) ${ended}`, [[...keepAgentIds]]);
      return endedOf(rows);
    },
    /**
     * Ends, for good, every connector rule of one registration: host-wide, for one agent, and for one person's own
     * sign-in when `requesterUserId` is given. Matched on the indexed registration id, never on the opaque subject key.
     */
    async withdrawConnectorStanding(where: { agentId?: string | undefined; registrationId: string; requesterUserId?: string | undefined }, reason: AgentWithdrawReason | "user-withdrawn"): Promise<WithdrawnStanding[]> {
      const { rows } = await db.query(`update ${table} set withdrawn_at = now(), withdrawn_reason = $1 where kind = 'connector-tool' and registration_id = $2 and withdrawn_at is null
        and ($3::text is null or agent_id = $3) and ($4::text is null or requester_user_id = $4) ${ended}`, [reason, where.registrationId, where.agentId ?? null, where.requesterUserId ?? null]);
      return endedOf(rows);
    },
    /** Ends, for good, every rule of one subject (its kind and key), for one agent when `agentId` is given. */
    async withdrawStandingBySubject(where: { agentId?: string | undefined; kind: StandingKind; subjectKey: string }, reason: AgentWithdrawReason | "user-withdrawn"): Promise<WithdrawnStanding[]> {
      const { rows } = await db.query(`update ${table} set withdrawn_at = now(), withdrawn_reason = $1 where kind = $2 and subject_key = $3 and withdrawn_at is null
        and ($4::text is null or agent_id = $4) ${ended}`, [reason, where.kind, where.subjectKey, where.agentId ?? null]);
      return endedOf(rows);
    },
    /** Ends this one rule for good, unless something ended it first; returns it when this call ended it. */
    async withdrawStandingById(standingId: string, reason: AgentWithdrawReason | "approver-dropped" | "user-withdrawn"): Promise<WithdrawnStanding | undefined> {
      const { rows } = await db.query(`update ${table} set withdrawn_at = now(), withdrawn_reason = $2 where standing_id = $1 and withdrawn_at is null ${ended}`, [standingId, reason]);
      return endedOf(rows)[0];
    },
  };
}

export type StandingApprovals = ReturnType<typeof postgresStandingApprovals>;

/**
 * The standing rule that lets this call skip its card now, or undefined: the subject must still name a rule for the
 * call, its live choices must still include a conversation or the room (only those scopes count), and the rule's
 * approver must be one the policy names now (activeStanding).
 */
export async function matchStanding(actions: Pick<StandingApprovals, "activeStanding">, subject: ApprovalSubject, call: SubjectCall, where: { agentId: string; roomId: string; threadId: string; requesterUserId: string; policy: StandingPolicy }): Promise<string | undefined> {
  const rule = subject.standing(call);
  const allowedScopes = [...subject.scopes(call)].filter((scope): scope is StandingScope => scope === "thread" || scope === "room");
  if (rule === undefined || allowedScopes.length === 0) return undefined;
  return actions.activeStanding({ ...where, kind: rule.kind, subjectKey: rule.subjectKey ?? call.subjectKey, allowedScopes });
}
