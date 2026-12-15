import { randomUUID } from "node:crypto";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { postgresLedger } from "./ledger.ts";
import { postgresQuestionLog } from "./limits.ts";
import { postgresVoteLog } from "./votes.ts";

// ADR 0060: every table of the engine's own names the agent of each row. The
// change only adds a column, so an older release keeps working on a database
// the new one upgraded, and going back is a plain downgrade. Each test makes
// and drops its own schema on the throwaway Postgres that
// AGENT_CORE_TEST_DATABASE_URL names. All content is synthetic.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const opened: { storage: PostgresStore; schema: string }[] = [];
afterAll(async () => {
  for (const { storage, schema } of opened) {
    await storage.db.none(`drop schema if exists "${schema}" cascade`);
    await storage.close();
  }
});

const tables = ["agent_core_questions", "agent_core_votes", "agent_core_vote_clicks", "agent_core_access_ledger"] as const;

/**
 * One row in each table, written as release 0.4.27 writes it: no agent column. Each value is the table's own columns
 * as that release names them; `tag` keeps the keys of two calls apart.
 */
const olderReleaseRows = (s: string, tag: string): string[] => [
  `insert into ${s}.agent_core_questions (reply_id, user_key) values ('question-${tag}', 'key-${tag}')`,
  `insert into ${s}.agent_core_votes (reply_id, user_key, room_id, thread_id, vote) values ('reply-${tag}', 'key-${tag}', 'room1', 'thread1', 'up')`,
  `insert into ${s}.agent_core_vote_clicks (user_key) values ('key-${tag}')`,
  `insert into ${s}.agent_core_access_ledger (call_id, tool, system, identity, outcome, user_id, username, via) values (gen_random_uuid(), 'github_read_issue', 'github', 'GitHub without a token', 'ok', 'user-${tag}', 'asker.${tag}', 'asker')`,
];

/** A new schema, and what the service does there at start-up: create or migrate every table of its own, for an agent. */
async function database() {
  const schema = `agents_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const storage = new PostgresStore({ id: "agent-columns", connectionString: url ?? "", schemaName: schema, disableInit: true });
  await storage.db.none(`create schema "${schema}"`);
  opened.push({ storage, schema });
  const db = storage.db;
  const start = async (agentId: string) => ({
    questions: await postgresQuestionLog(db, schema, agentId),
    votes: await postgresVoteLog(db, schema, () => 30, agentId),
    ledger: await postgresLedger(db, schema, 365, agentId),
  });
  return { schema, s: `"${schema}"`, db, start };
}

describe.skipIf(url === undefined)("the agent column on the engine's tables", () => {
  it("fills an older release's rows with the running agent, and names it on rows an older release and the service write after the upgrade", async () => {
    const { s, db, start } = await database();
    const agentsIn = async (table: string) => (await db.manyOrNone<{ agent_id: string }>(`select distinct agent_id from ${s}.${table}`)).map((row) => row.agent_id);

    // The tables as release 0.4.27 left them: the same tables less the agent column, which is all this change adds.
    await start("qa");
    for (const table of tables) await db.none(`alter table ${s}.${table} drop column agent_id`);
    for (const statement of olderReleaseRows(s, "before")) await db.none(statement);

    // The upgrade, twice, as two starts do. QA's agent runs here, so no table may name another.
    await start("qa");
    const stores = await start("qa");
    for (const table of tables) expect([table, await agentsIn(table)]).toEqual([table, ["qa"]]);

    // The older release, run again on the upgraded database, writes no agent id; its rows still name the agent.
    for (const statement of olderReleaseRows(s, "after")) await db.none(statement);

    // And the service's own writes, which name the agent themselves: with the defaults pointing elsewhere, as when
    // several agents share the tables, every new row still says qa.
    for (const table of tables) await db.none(`alter table ${s}.${table} alter column agent_id set default 'another-agent'`);
    expect(await stores.questions.record("key-new", "question-new", 20, 100)).toBeUndefined();
    expect(await stores.votes.record({ replyId: "reply-new", roomId: "room1", threadId: "thread1", vote: "down", userKey: "key-new" })).toMatchObject({ outcome: "new" });
    await stores.ledger.write([{ at: new Date(), callId: randomUUID(), tool: "github_read_issue", system: "github", identity: "GitHub without a token", recordType: "issue", recordId: "RocketChat/Rocket.Chat#1", outcome: "ok", status: null, excluded: 0, userId: "user-new", username: "asker.new", via: "asker", roomId: "room1", threadId: "thread1", runId: null }]);

    for (const table of tables) {
      expect([table, await agentsIn(table)]).toEqual([table, ["qa"]]);
      const rows = Number((await db.one<{ count: string }>(`select count(*) from ${s}.${table}`)).count);
      expect([table, rows]).toEqual([table, 3]);
    }
  });

  // An ordinary restart takes no lock; one that must change a table waits briefly for it, then fails with Postgres's
  // lock code (55P03) instead of hanging behind a long reader such as pg_dump.
  it("starts again without waiting for a reader, and gives up with the lock code when it must change a table a reader holds", async () => {
    const { s, start } = await database();
    await start("support");
    const reader = new pg.Client({ connectionString: url });
    await reader.connect();
    try {
      await reader.query("begin");
      await reader.query(`select count(*) from ${s}.agent_core_questions`);
      const restarted = Date.now();
      await start("support");
      expect(Date.now() - restarted).toBeLessThan(2000);
      const changed = Date.now();
      await expect(start("qa")).rejects.toMatchObject({ code: "55P03" });
      expect(Date.now() - changed).toBeLessThan(15_000);
    } finally {
      await reader.query("rollback");
      await reader.end();
    }
  });
});
