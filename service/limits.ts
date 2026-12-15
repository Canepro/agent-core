import { isPlainName } from "./sql-name.ts";
import { createHmac } from "node:crypto";
import { addAgentColumn } from "./agent-id.ts";

// How many questions one person may have running and may ask in an hour and
// in a day (ADR 0039). The running count is the process's own; the hour and
// the day are counted in Postgres, so a restart does not reset them. Each is
// counted per person per agent (ADR 0060): with one agent per engine that
// changes nothing.

export interface QuestionLimits {
  /** Runs at once across everyone; a question over it gets 503 busy. */
  slots: number;
  /** Each person's limits. */
  user: { running: number; perHour: number; perDay: number };
  /** The release eval's test user, with its own hour and day limits (ADR 0032). */
  evalUser?: { id: string; perHour: number; perDay: number };
}

export const defaultQuestionLimits: QuestionLimits = { slots: 4, user: { running: 2, perHour: 20, perDay: 100 } };

export type LimitReason = "questions-disabled" | "user_busy" | "hourly_limit" | "daily_limit";

export interface Refusal {
  reason: LimitReason;
  limit: number;
  /** When a rolling limit expires. Disabled and concurrent limits have no time estimate. */
  retryAfterSeconds?: number;
}

/** The questions each person asked this engine's agent in the last day. */
export interface QuestionLog {
  /**
   * Records the question, unless the person already asked the agent perDay in the last 24 hours or perHour in the last hour.
   * "seen" when the reply id is already recorded: a replay the request log no longer remembers, which must not run again.
   */
  record(userKey: string, replyId: string, perHour: number, perDay: number): Promise<Refusal | "seen" | undefined>;
}

/**
 * A stable key for a person that the log and the table hold instead of
 * their Rocket.Chat id: an HMAC of the id under a key derived from the
 * shared secret. Without the secret it names nobody.
 */
export function userKey(secret: string, userId: string): string {
  return limitsUserKey(legacyLimitsBytes(secret), userId);
}

export function legacyLimitsBytes(secret: string): Buffer {
  return createHmac("sha256", secret).update("agent-core question limits user key").digest();
}

export function limitsUserKey(bytes: Buffer, userId: string): string {
  return createHmac("sha256", bytes).update(userId).digest("hex").slice(0, 16);
}

/** The hour and day limits for this user id: the eval user's own, or everyone's. */
export function limitsFor(limits: QuestionLimits, userId: string): { perHour: number; perDay: number } {
  return limits.evalUser?.id === userId ? limits.evalUser : limits.user;
}

/** What the start-up log and /healthz say about the limits: the numbers, and whether an eval user has its own, never its id. */
export function limitsStatus(limits: QuestionLimits): Record<string, unknown> {
  return { slots: limits.slots, ...limits.user, ...(limits.evalUser === undefined ? {} : { evalUser: { perHour: limits.evalUser.perHour, perDay: limits.evalUser.perDay } }) };
}

/** The part of @mastra/pg's PostgresStore.db this needs. */
export interface Sql {
  none(query: string, values?: unknown[]): Promise<unknown>;
  manyOrNone<T>(query: string, values?: unknown[]): Promise<T[]>;
  tx<T>(work: (t: { none(query: string, values?: unknown[]): Promise<unknown>; one<R>(query: string, values?: unknown[]): Promise<R>; any(query: string, values?: unknown[]): Promise<unknown[]> }) => Promise<T>): Promise<T>;
}

/**
 * The question log in Postgres beside the request log. One row per accepted
 * question, kept for a day. A transaction-scoped advisory lock on the person
 * makes the count and the insert one step, so two questions from one person
 * that arrive together, to one process or two, cannot both take the last
 * question of an hour.
 */
/** How long the question log's transaction may wait for a lock, and for any one statement. */
const lockTimeoutMs = 3000;
const statementTimeoutMs = 5000;

/** A limit of zero turns questions off: refused before any earlier question is looked up. */
export function disabledQuestionLimit(perHour: number, perDay: number) {
  if (![perHour, perDay].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error("invalid question limit");
  return perHour === 0 || perDay === 0 ? { reason: "questions-disabled" as const, limit: 0 } : undefined;
}

export async function postgresQuestionLog(sql: Sql, schema: string, agentId: string): Promise<QuestionLog> {
  if (!isPlainName(schema)) throw new Error("the question log schema must be a plain identifier");
  const table = `"${schema}"."agent_core_questions"`;
  await sql.none(`create table if not exists ${table} (reply_id text primary key, user_key text not null, asked_at timestamptz not null default now())`);
  await sql.none(`create index if not exists agent_core_questions_user_asked on ${table} (user_key, asked_at)`);
  await addAgentColumn(sql, schema, "agent_core_questions", agentId);
  /** Seconds until enough of the person's questions in the window age out to leave one free; window is a fixed literal. */
  const wait = async (t: { one<R>(query: string, values?: unknown[]): Promise<R> }, key: string, window: string, over: number): Promise<number> => {
    const row = await t.one<{ seconds: string }>(
      `select extract(epoch from (asked_at + interval '${window}' - now())) as seconds from ${table} where user_key = $1 and agent_id = $3 and asked_at > now() - interval '${window}' order by asked_at offset $2 limit 1`,
      [key, over, agentId],
    );
    return Math.max(1, Math.ceil(Number(row.seconds)));
  };
  return {
    async record(key, replyId, perHour, perDay) {
      const disabled = disabledQuestionLimit(perHour, perDay);
      if (disabled) return disabled;
      return sql.tx(async (t) => {
        // Every statement, the clean-up included, is in the transaction: a lock or statement that waits longer
        // fails it, and it rolls back, so a question the service gave up on leaves no work behind (ADR 0039).
        await t.none(`set local lock_timeout = '${String(lockTimeoutMs)}ms'`);
        await t.none(`set local statement_timeout = '${String(statementTimeoutMs)}ms'`);
        await t.none(`delete from ${table} where asked_at < now() - interval '24 hours'`);
        // The lock is still the person's alone, as an older release takes it, so the two never count at once.
        await t.one(`select pg_advisory_xact_lock(hashtextextended($1, 0))::text as locked`, [`agent_core_questions:${key}`]);
        const counts = await t.one<{ hour: string; day: string }>(
          `select count(*) filter (where asked_at > now() - interval '1 hour') as hour, count(*) as day from ${table} where user_key = $1 and agent_id = $2 and asked_at > now() - interval '24 hours'`,
          [key, agentId],
        );
        const day = Number(counts.day);
        const hour = Number(counts.hour);
        const refusals: Refusal[] = [];
        if (day >= perDay) refusals.push({ reason: "daily_limit", limit: perDay, retryAfterSeconds: await wait(t, key, "24 hours", day - perDay) });
        if (hour >= perHour) refusals.push({ reason: "hourly_limit", limit: perHour, retryAfterSeconds: await wait(t, key, "1 hour", hour - perHour) });
        // Over both, the person is told the longer wait, the one that holds.
        const longest = refusals.sort((a, b) => (b.retryAfterSeconds ?? 0) - (a.retryAfterSeconds ?? 0))[0];
        if (longest !== undefined) return longest;
        const inserted = await t.any(`insert into ${table} (reply_id, user_key, agent_id) values ($1, $2, $3) on conflict (reply_id) do nothing returning reply_id`, [replyId, key, agentId]);
        return inserted.length === 0 ? "seen" as const : undefined;
      });
    },
  };
}
