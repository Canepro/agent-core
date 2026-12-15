// The 👍 and 👎 votes on answers (ADR 0043), in the service's own Postgres.
// A row holds the reply, room and thread ids, the vote, the voter's userKey
// (ADR 0039) and the time: no user id, no question, no answer. Votes are
// kept for AGENT_CORE_VOTES_RETENTION_DAYS (default max(memoryRetentionDays, 90),
// ADR 0078), or the retention an administrator set since (admin/engine-documents.ts), from when they were cast, and never reach the agent, its memory or
// the model provider.
// The hourly limit counts clicks, not rows, so changing a vote back and forth
// counts each time: a second table holds each accepted click's userKey and
// time for an hour, and nothing else. Rows in both tables name the agent
// (ADR 0060).

import { isPlainName } from "./sql-name.ts";
import { addAgentColumn, alterBriefly } from "./agent-id.ts";
import { classifyError } from "./failures.ts";

export type Vote = "up" | "down";

export interface VoteRecord { replyId: string; roomId: string; threadId: string; vote: Vote; userKey: string }

/** A vote over the person's hourly limit; it is not recorded. */
export interface VoteRefusal { reason: "vote_limit"; limit: number }

/**
 * A recorded vote: whether it was the person's first on this answer, a
 * change, or the same again, and the answer's totals after it, as counts
 * only. `revision` grows with every recorded vote on the answer, in the
 * order they were committed, so a client that sees two results keeps the
 * totals with the higher one.
 */
export interface VoteResult { outcome: "new" | "changed" | "same"; up: number; down: number; revision: number }

export interface VoteLog {
  /** Records the vote, replacing the person's earlier vote on the same answer, unless they are over the hourly limit. */
  record(vote: VoteRecord): Promise<VoteRefusal | VoteResult>;
  /** Reads a matching stored vote and current totals without recasting it or consuming another click. */
  recover(vote: VoteRecord): Promise<VoteResult | undefined>;
  /** Deletes votes older than the retention period and clicks older than an hour; returns how many votes. */
  sweep(): Promise<number>;
}

/** The most votes one person may cast in an hour. */
export const votesPerHour = 60;

/** The part of @mastra/pg's PostgresStore.db (a client over a pg Pool) this needs. */
export interface Sql {
  none(query: string, values?: unknown[]): Promise<unknown>;
  manyOrNone<T>(query: string, values?: unknown[]): Promise<T[]>;
  one<T>(query: string, values?: unknown[]): Promise<T>;
  tx<T>(work: (t: { none(query: string, values?: unknown[]): Promise<unknown>; one<R>(query: string, values?: unknown[]): Promise<R>; oneOrNone<R>(query: string, values?: unknown[]): Promise<R | null> }) => Promise<T>): Promise<T>;
}

/** The vote retention in days, read at each use, so a change an administrator makes reaches every vote log and sweep. */
export type Retention = () => number;

export async function postgresVoteLog(sql: Sql, schema: string, retention: Retention, agentId: string): Promise<VoteLog> {
  if (!isPlainName(schema)) throw new Error("the vote log schema must be a plain identifier");
  const retentionDays = (): number => {
    const days = retention();
    if (!Number.isInteger(days) || days < 1) throw new Error("the vote retention must be a whole number of days");
    return days;
  };
  retentionDays();
  const table = `"${schema}"."agent_core_votes"`;
  const clicks = `"${schema}"."agent_core_vote_clicks"`;
  const revisions = `"${schema}"."agent_core_vote_revision"`;
  await sql.none(`create table if not exists ${table} (reply_id text not null, user_key text not null, room_id text not null, thread_id text not null, vote text not null check (vote in ('up', 'down')), voted_at timestamptz not null default now(), primary key (reply_id, user_key))`);
  await sql.none(`create index if not exists agent_core_votes_user_voted on ${table} (user_key, voted_at)`);
  await sql.none(`create table if not exists ${clicks} (user_key text not null, clicked_at timestamptz not null default now())`);
  await sql.none(`create index if not exists agent_core_vote_clicks_user on ${clicks} (user_key, clicked_at)`);
  await sql.none(`create sequence if not exists ${revisions}`);
  await addAgentColumn(sql, schema, "agent_core_votes", agentId);
  await addAgentColumn(sql, schema, "agent_core_vote_clicks", agentId);
  const existing = await sql.manyOrNone<{ ok: number }>(
    `select 1 as ok from pg_indexes where schemaname = $1 and tablename = 'agent_core_votes' and indexname = 'agent_core_votes_agent_voted'`,
    [schema],
  );
  if (existing.length === 0) {
    await alterBriefly((query) => sql.none(query), `create index if not exists agent_core_votes_agent_voted on ${table} (agent_id, voted_at)`);
  }
  const expired = `delete from ${table} where voted_at < now() - make_interval(days => $1)`;
  return {
    async record(vote) {
      return sql.tx(async (t) => {
        // As the question log does: a lock or statement that waits too long fails the transaction, and it rolls back.
        await t.none(`set local lock_timeout = '3000ms'`);
        await t.none(`set local statement_timeout = '5000ms'`);
        await t.none(expired, [retentionDays()]);
        await t.none(`delete from ${clicks} where clicked_at < now() - interval '1 hour'`);
        // One person's votes are counted and written one at a time, so two at once cannot both take the last of the hour.
        await t.one(`select pg_advisory_xact_lock(hashtextextended($1, 0))::text as locked`, [`agent_core_votes:${vote.userKey}`]);
        // Counted per person per agent (ADR 0060).
        const { hour } = await t.one<{ hour: string }>(`select count(*) as hour from ${clicks} where user_key = $1 and agent_id = $2 and clicked_at > now() - interval '1 hour'`, [vote.userKey, agentId]);
        if (Number(hour) >= votesPerHour) return { reason: "vote_limit" as const, limit: votesPerHour };
        await t.none(`insert into ${clicks} (user_key, agent_id) values ($1, $2)`, [vote.userKey, agentId]);
        // One answer's votes are written and counted one at a time until commit, so the totals include every vote
        // committed before, and the revision taken here grows in commit order. Always after the person's lock.
        await t.one(`select pg_advisory_xact_lock(hashtextextended($1, 0))::text as locked`, [`agent_core_votes_answer:${vote.replyId}`]);
        const { revision } = await t.one<{ revision: string }>(`select nextval('${revisions}')::text as revision`);
        const before = await t.oneOrNone<{ vote: string }>(`select vote from ${table} where reply_id = $1 and user_key = $2`, [vote.replyId, vote.userKey]);
        await t.none(
          `insert into ${table} (reply_id, user_key, room_id, thread_id, vote, agent_id) values ($1, $2, $3, $4, $5, $6)
           on conflict (reply_id, user_key) do update set vote = excluded.vote, room_id = excluded.room_id, thread_id = excluded.thread_id, voted_at = now()`,
          [vote.replyId, vote.userKey, vote.roomId, vote.threadId, vote.vote, agentId],
        );
        // The answer's totals, counts only: who voted is never read back.
        const totals = await t.one<{ up: string; down: string }>(
          `select count(*) filter (where vote = 'up') as up, count(*) filter (where vote = 'down') as down from ${table} where reply_id = $1`,
          [vote.replyId],
        );
        return { outcome: before === null ? "new" as const : before.vote === vote.vote ? "same" as const : "changed" as const, up: Number(totals.up), down: Number(totals.down), revision: Number(revision) };
      });
    },
    async recover(vote) {
      return sql.tx(async (t) => {
        await t.none(`set local lock_timeout = '3000ms'`);
        await t.none(`set local statement_timeout = '5000ms'`);
        // The same answer lock as a write: the read includes every earlier commit,
        // and its revision cannot replace a newer result with older totals.
        await t.one(`select pg_advisory_xact_lock(hashtextextended($1, 0))::text as locked`, [`agent_core_votes_answer:${vote.replyId}`]);
        const stored = await t.oneOrNone<{ vote: string }>(`select vote from ${table} where reply_id = $1 and user_key = $2 and room_id = $3 and thread_id = $4 and voted_at >= now() - make_interval(days => $5)`, [vote.replyId, vote.userKey, vote.roomId, vote.threadId, retentionDays()]);
        if (stored?.vote !== vote.vote) return undefined;
        const { revision } = await t.one<{ revision: string }>(`select nextval('${revisions}')::text as revision`);
        const totals = await t.one<{ up: string; down: string }>(`select count(*) filter (where vote = 'up') as up, count(*) filter (where vote = 'down') as down from ${table} where reply_id = $1 and voted_at >= now() - make_interval(days => $2)`, [vote.replyId, retentionDays()]);
        return { outcome: "same", up: Number(totals.up), down: Number(totals.down), revision: Number(revision) };
      });
    },
    async sweep() {
      return sql.tx(async (t) => {
        await t.none(`set local lock_timeout = '3000ms'`);
        await t.none(`set local statement_timeout = '5000ms'`);
        // A click's userKey and time go after an hour even when nobody votes again (ADR 0043).
        await t.none(`delete from ${clicks} where clicked_at < now() - interval '1 hour'`);
        const { deleted } = await t.one<{ deleted: string }>(`with gone as (${expired} returning 1) select count(*) as deleted from gone`, [retentionDays()]);
        return Number(deleted);
      });
    },
  };
}

/** Sweeps expired votes and hourly vote clicks now and every hour; stop() awaits any running sweep. */
export function votesSweeper(deps: { votes: Pick<VoteLog, "sweep">; retentionDays: Retention; log: (line: Record<string, unknown>) => void }): { stop(): Promise<void> } {
  let stopped = false;
  let running: Promise<void> | undefined;
  const tick = (): void => {
    if (stopped || running !== undefined) return;
    running = deps.votes.sweep()
      .then((deleted) => { deps.log({ event: "votes-swept", deleted, retentionDays: deps.retentionDays() }); })
      .catch((error: unknown) => { deps.log({ event: "votes-sweep-failed", ...classifyError(error).log }); })
      .finally(() => { running = undefined; });
  };
  const timer = setInterval(tick, 3_600_000);
  timer.unref();
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
