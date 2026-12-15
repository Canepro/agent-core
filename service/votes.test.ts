import { randomUUID } from "node:crypto";
import { PostgresStore } from "@mastra/pg";
import { afterAll, describe, expect, it } from "vitest";
import { postgresVoteLog, votesPerHour } from "./votes.ts";

// The vote table (ADR 0043) on a real, throwaway Postgres that
// AGENT_CORE_TEST_DATABASE_URL names; skipped without it. All ids are synthetic.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const opened: { storage: PostgresStore; schema: string }[] = [];
afterAll(async () => {
  for (const { storage, schema } of opened) {
    await storage.db.none(`drop schema if exists "${schema}" cascade`);
    await storage.close();
  }
});

async function database() {
  const schema = `votes_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const storage = new PostgresStore({ id: "agent-core", connectionString: url ?? "", schemaName: schema });
  // These cases create their own SQL tables; no Mastra domain is used.
  storage.stores = {};
  await storage.db.none(`create schema "${schema}"`);
  await storage.init();
  opened.push({ storage, schema });
  return { storage, schema };
}

const vote = { replyId: "reply1", roomId: "room1", threadId: "thread1", vote: "up" as const, userKey: "key-a" };

describe.skipIf(url === undefined)("votes on Postgres", () => {
  it("keeps one row per person and answer, with ids, the vote, the userKey, the time and the agent only", async () => {
    const { storage, schema } = await database();
    const votes = await postgresVoteLog(storage.db, schema, () => 30, "support");
    expect(await votes.record(vote)).toMatchObject({ outcome: "new", up: 1, down: 0 });
    expect(await votes.record({ ...vote, vote: "down" })).toMatchObject({ outcome: "changed", up: 0, down: 1 });
    expect(await votes.record({ ...vote, vote: "down" })).toMatchObject({ outcome: "same", up: 0, down: 1 });
    const other = await votes.record({ ...vote, userKey: "key-b" });
    expect(other).toMatchObject({ outcome: "new", up: 1, down: 1 });
    expect((other as { revision: number }).revision).toBe(4);
    const rows = await storage.db.manyOrNone<Record<string, unknown>>(`select * from "${schema}".agent_core_votes order by user_key`);
    expect(rows.map((row) => Object.keys(row).sort())).toEqual([["agent_id", "reply_id", "room_id", "thread_id", "user_key", "vote", "voted_at"], ["agent_id", "reply_id", "room_id", "thread_id", "user_key", "vote", "voted_at"]]);
    expect(rows.map((row) => [row["user_key"], row["vote"], row["agent_id"]])).toEqual([["key-a", "down", "support"], ["key-b", "up", "support"]]);
  });

  it("recovers current totals at the hourly limit without changing votes or consuming a click, and requires a matching vote and location", async () => {
    const { storage, schema } = await database();
    const votes = await postgresVoteLog(storage.db, schema, () => 30, "support");
    for (let index = 0; index < votesPerHour; index += 1) await votes.record({ ...vote, replyId: `reply${String(index)}` });
    expect(await votes.recover(vote)).toMatchObject({ outcome: "same", up: 1, down: 0 });
    expect(await votes.recover({ ...vote, vote: "down" })).toBeUndefined();
    expect(await votes.recover({ ...vote, roomId: "room2" })).toBeUndefined();
    expect(await votes.recover({ ...vote, threadId: "thread2" })).toBeUndefined();
    expect(await votes.recover({ ...vote, userKey: "key-b" })).toBeUndefined();
    const clicks = await storage.db.one<{ count: string }>(`select count(*) from "${schema}".agent_core_vote_clicks`);
    expect(Number(clicks.count)).toBe(votesPerHour);
    expect(await votes.record({ ...vote, replyId: "over-limit" })).toEqual({ reason: "vote_limit", limit: votesPerHour });
  });

  // Review of #82: the lock covered one voter, so two people voting at once could each get totals without the other's vote.
  it("counts every committed vote in the totals of two people voting at once, with the later revision holding both", async () => {
    const { storage, schema } = await database();
    const votes = await postgresVoteLog(storage.db, schema, () => 30, "support");
    // Hold the answer's lock from another session, so both votes wait for it and then run one after the other.
    const held = await storage.db.tx(async (t) => {
      await t.one(`select pg_advisory_xact_lock(hashtextextended($1, 0))::text as locked`, ["agent_core_votes_answer:reply1"]);
      const both = [votes.record(vote), votes.record({ ...vote, userKey: "key-b", vote: "down" })];
      await new Promise((resolve) => setTimeout(resolve, 300));
      return both;
    });
    const results = (await Promise.all(held)) as { up: number; down: number; revision: number }[];
    // Whatever the order, the vote that went second counts both.
    expect(Math.max(...results.map((result) => result.up + result.down))).toBe(2);
    const [earlier, later] = [...results].sort((a, b) => a.revision - b.revision);
    expect(earlier?.revision).toBeLessThan(later?.revision ?? 0);
    expect((later?.up ?? 0) + (later?.down ?? 0)).toBe(2);
    expect((earlier?.up ?? 0) + (earlier?.down ?? 0)).toBe(1);
  });

  it("refuses a person's vote over the hourly limit, and deletes votes older than the retention period", async () => {
    const { storage, schema } = await database();
    const votes = await postgresVoteLog(storage.db, schema, () => 30, "support");
    for (let index = 0; index < votesPerHour; index += 1) expect(await votes.record({ ...vote, replyId: `reply${String(index)}` })).not.toHaveProperty("reason");
    expect(await votes.record({ ...vote, replyId: "one-more" })).toEqual({ reason: "vote_limit", limit: votesPerHour });
    expect(await votes.record({ ...vote, replyId: "one-more", userKey: "key-b" })).not.toHaveProperty("reason");

    await storage.db.none(`update "${schema}".agent_core_votes set voted_at = now() - interval '31 days' where user_key = 'key-a'`);
    expect(await votes.sweep()).toBe(votesPerHour);
    expect(Number((await storage.db.one<{ count: string }>(`select count(*) from "${schema}".agent_core_votes`)).count)).toBe(1);
  });

  // Review of #82: counting rows let one person change a vote back and forth without limit.
  it("counts every click toward the hourly limit, changing a vote on one answer included, and keeps only the userKey, the time and the agent for it", async () => {
    const { storage, schema } = await database();
    const votes = await postgresVoteLog(storage.db, schema, () => 30, "support");
    for (let index = 0; index < votesPerHour; index += 1) expect(await votes.record({ ...vote, vote: index % 2 === 0 ? "up" : "down" })).not.toHaveProperty("reason");
    expect(await votes.record({ ...vote, vote: "up" })).toEqual({ reason: "vote_limit", limit: votesPerHour });
    expect(Number((await storage.db.one<{ count: string }>(`select count(*) from "${schema}".agent_core_votes`)).count)).toBe(1);
    const columns = await storage.db.manyOrNone<{ column_name: string }>(`select column_name from information_schema.columns where table_schema = $1 and table_name = 'agent_core_vote_clicks' order by ordinal_position`, [schema]);
    expect(columns.map((column) => column.column_name)).toEqual(["user_key", "clicked_at", "agent_id"]);
    // The hour is counted per agent (ADR 0060): the same person's click on another agent's answer is still taken.
    const other = await postgresVoteLog(storage.db, schema, () => 30, "qa");
    expect(await other.record({ ...vote, replyId: "reply-of-another-agent" })).toMatchObject({ outcome: "new" });
    expect(await votes.record({ ...vote, vote: "down" })).toEqual({ reason: "vote_limit", limit: votesPerHour });
  });

  // Second review of #82: clicks older than an hour stayed until someone voted again.
  it("deletes clicks older than an hour in the hourly sweep, with no vote needed, and keeps recent ones", async () => {
    const { storage, schema } = await database();
    const votes = await postgresVoteLog(storage.db, schema, () => 30, "support");
    expect(await votes.record(vote)).not.toHaveProperty("reason");
    expect(await votes.record({ ...vote, userKey: "key-b" })).not.toHaveProperty("reason");
    await storage.db.none(`update "${schema}".agent_core_vote_clicks set clicked_at = now() - interval '61 minutes' where user_key = 'key-a'`);
    await votes.sweep();
    const left = await storage.db.manyOrNone<{ user_key: string }>(`select user_key from "${schema}".agent_core_vote_clicks`);
    expect(left.map((row) => row.user_key)).toEqual(["key-b"]);
  });
});
