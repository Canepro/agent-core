import { randomUUID } from "node:crypto";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { postgresLedger } from "./ledger.ts";
import { postgresPresenceStore } from "./token-agent/state.ts";
import { postgresVoteLog } from "./votes.ts";
import { listVotes, postgresVoteTriageStore, type TriageInput, writeTriage } from "./vote-triage.ts";
import { postgresWorkspaceActionStore } from "./workspace/store.ts";

// Boundary tests for thumbs-down queue privacy, DM room masking (including
// active dynamically-claimed seats), triage deduplication, existence check, first-triage and
// revision clashes, monotonic triaged_at, regex/secret-shape rejection, and schema validation (ADR 0078).

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 4 });
const schemas: string[] = [];

afterAll(async () => {
  if (pool === undefined) return;
  for (const schema of schemas) await pool.query(`drop schema if exists "${schema}" cascade`);
  await pool.end();
});

async function freshSchema(): Promise<string> {
  if (pool === undefined) throw new Error("no test database");
  const schema = `vt_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
  schemas.push(schema);
  await pool.query(`create schema "${schema}"`);
  return schema;
}

describe("vote triage validation and DM room masking", () => {
  it("masks 1:1 DM room_ids via botUserIdByAgent and unconditionally past 28 chars for active dynamic seats", async () => {
    const row = (agentId: string, replyId: string, roomId: string) => ({
      agent_id: agentId, reply_id: replyId, room_id: roomId, thread_id: "t-1",
      down_count: 1, up_count: 0, first_down_at: "2026-12-08T00:00:00Z", last_down_at: "2026-12-08T00:00:00Z",
      triage_status: null, triage_category: null, triage_ref: null, triaged_at: null,
    });
    const stub = {
      query: () => Promise.resolve({
        rows: [
          row("static-agent", "r-prefix", "botStatic17Chars1humanUser17Chars1"),
          row("static-agent", "r-suffix", "humanUser17Chars1botStatic17Chars1"),
          row("dynamic-agent", "r-dyn-dm", "dynBotUser17Char1dynHumanUser17Ch1"),
          row("static-agent", "r-chan-s", "GENERAL17CHARS001"),
          row("dynamic-agent", "r-chan-d", "GENERAL17CHARS001"),
        ],
        rowCount: 5,
      }),
    };
    const rows = await listVotes(stub, "agent_memory", {
      from: new Date(0), to: new Date(), botUserIdByAgent: new Map([["static-agent", "botStatic17Chars1"]]),
    });
    expect(rows.map((r) => [r.replyId, r.roomId])).toEqual([
      ["r-prefix", "[dm]"],
      ["r-suffix", "[dm]"],
      ["r-dyn-dm", "[dm]"],
      ["r-chan-s", "GENERAL17CHARS001"],
      ["r-chan-d", "GENERAL17CHARS001"],
    ]);
  });

  it("refuses invalid schema names before touching Postgres", async () => {
    const stub = { query: () => Promise.resolve({ rows: [], rowCount: 0 }), connect: () => Promise.reject(new Error("unused")) };
    for (const bad of ["BadSchema", "bad-schema", "agent_memory; drop table x", ""]) {
      expect(() => postgresVoteTriageStore(stub, bad)).toThrow("plain identifier");
      await expect(listVotes(stub, bad, { from: new Date(0), to: new Date() })).rejects.toThrow("plain identifier");
      await expect(writeTriage(stub, bad, { agentId: "a", replyId: "r", status: "open" }, undefined)).rejects.toThrow("plain identifier");
    }
  });
});

describe.skipIf(pool === undefined)("vote triage and queue on Postgres", () => {
  it("masks static and dynamic DM rooms, withholds all PII sentinels across --details joins, and works with zero Mastra memory", async () => {
    if (pool === undefined || url === undefined) throw new Error("no test database");
    const schema = await freshSchema();
    const storage = new PostgresStore({ id: "vt-test", connectionString: url, schemaName: schema, disableInit: true });
    try {
      const votesA = await postgresVoteLog(storage.db, schema, () => 90, "static-agent");
      const votesDyn = await postgresVoteLog(storage.db, schema, () => 90, "dynamic-agent");
      const triage = postgresVoteTriageStore(pool, schema);
      const presence = postgresPresenceStore(pool, schema);
      const actions = postgresWorkspaceActionStore(pool, schema);
      const ledger = await postgresLedger(storage.db, schema, 365, "static-agent");
      await triage.init();
      await presence.init();
      await actions.init();

      const botId = "botStatic17Chars1";
      const humanStatic = "humanSecretUser01";
      const humanDynamic = "dynHumanSecret002";
      const staticDm = `${botId}${humanStatic}`;
      const dynamicDm = `dynBotUser17Char1${humanDynamic}`;

      await votesA.record({ replyId: "rep-chan", roomId: "CHAN17CHARS000001", threadId: "thr-chan", vote: "down", userKey: "sentinel-user-key-1" });
      await votesA.record({ replyId: "rep-dm-s", roomId: staticDm, threadId: "thr-dm-s", vote: "down", userKey: "sentinel-user-key-2" });
      await votesDyn.record({ replyId: "rep-dm-d", roomId: dynamicDm, threadId: "thr-dm-d", vote: "down", userKey: "sentinel-user-key-3" });

      await presence.claim("static-agent", "ev-chan");
      await presence.noteReply("static-agent", "ev-chan", "rep-chan", { askedId: "ask-chan", roomId: "CHAN17CHARS000001", threadId: "thr-chan", askerId: "sentinel-asker-id" });
      await actions.record({
        agentId: "static-agent", roomId: "CHAN17CHARS000001", threadId: "thr-chan", replyId: "rep-chan", runId: "token-static-agent-rc-thr-chan/rep-chan",
        toolCallId: "tc-1", requesterUserId: "sentinel-requester-uid", toolName: "mastra_workspace_execute_command", targetPath: "sentinel/secret/path.txt",
        argsSha256: "abc", subjectKind: "command", command: { commandLine: "sentinel-secret-cmd --flag" },
      }, "error", "not-needed");
      await ledger.write([{
        at: new Date(), callId: randomUUID(), tool: "github_read_issue", system: "github", identity: "token", recordType: "issue", recordId: "sentinel-record-999",
        outcome: "ok", status: 200, excluded: 0, userId: "sentinel-ledger-uid", username: "sentinel.ledger.user", via: "asker",
        roomId: "CHAN17CHARS000001", threadId: "thr-chan", runId: "token-static-agent-rc-thr-chan/rep-chan",
      }]);
      // Out-of-window ledger row (> 1 day away) must not match the bounded +-1 day join.
      await pool.query(
        `insert into "${schema}".agent_core_access_ledger (at, call_id, tool, system, identity, outcome, status, user_id, username, via, run_id, agent_id)
         values (now() - interval '10 days', $1, 'jira_read_issue', 'jira', 'token', 'ok', 200, 'u', 'u', 'asker', 'token-static-agent-rc-thr-chan/rep-chan', 'static-agent')`,
        [randomUUID()],
      );

      const now = Date.now();
      const rows = await listVotes(pool, schema, {
        from: new Date(now - 7 * 86_400_000), to: new Date(now + 60_000), details: true,
        botUserIdByAgent: new Map([["static-agent", botId]]),
      });
      expect(rows).toHaveLength(3);
      const byReply = new Map(rows.map((r) => [r.replyId, r]));
      expect(byReply.get("rep-chan")?.roomId).toBe("CHAN17CHARS000001");
      expect(byReply.get("rep-dm-s")?.roomId).toBe("[dm]");
      expect(byReply.get("rep-dm-d")?.roomId).toBe("[dm]");
      expect(byReply.get("rep-chan")?.details).toMatchObject({
        askedId: "ask-chan",
        actions: [{ subjectKind: "command", toolName: "mastra_workspace_execute_command", decision: "not-needed", outcome: "error", count: 1 }],
        ledger: [{ tool: "github_read_issue", system: "github", outcome: "ok", status: 200, count: 1 }],
      });

      const serialized = JSON.stringify(rows);
      for (const sentinel of [
        "sentinel-user-key-1", "sentinel-user-key-2", "sentinel-user-key-3", humanStatic, humanDynamic,
        "sentinel-asker-id", "sentinel-requester-uid", "sentinel/secret/path.txt", "sentinel-secret-cmd",
        "sentinel-record-999", "sentinel-ledger-uid", "sentinel.ledger.user",
      ]) {
        expect(serialized).not.toContain(sentinel);
      }
    } finally {
      await storage.close();
    }
  });

  it("preserves full-retention totals, keeps open triage visible, reopens on newer down-votes, checks existence and revisions, enforces monotonic triaged_at, and rejects bad refs", async () => {
    if (pool === undefined || url === undefined) throw new Error("no test database");
    const schema = await freshSchema();
    const storage = new PostgresStore({ id: "vt-triage", connectionString: url, schemaName: schema, disableInit: true });
    try {
      const votes = await postgresVoteLog(storage.db, schema, () => 90, "agent-a");
      await postgresVoteTriageStore(pool, schema).init();
      const db = pool;
      const write = (input: TriageInput, expected?: number) => writeTriage(db, schema, input, expected);
      const window = { from: new Date(Date.now() - 7 * 86_400_000), to: new Date(Date.now() + 10 * 60_000) };
      const queue = (options: { includeAll?: boolean } = {}) => listVotes(db, schema, { ...window, ...options });

      // Pre-window up vote + in-window down vote on the same reply -> full retained upCount=1, downCount=1.
      await votes.record({ replyId: "r-1", roomId: "CHAN17CHARS000001", threadId: "t-1", vote: "up", userKey: "k-up" });
      await pool.query(`update "${schema}".agent_core_votes set voted_at = now() - interval '20 days' where user_key = 'k-up'`);
      await votes.record({ replyId: "r-1", roomId: "CHAN17CHARS000001", threadId: "t-1", vote: "down", userKey: "k-down-1" });

      const initial = await queue();
      expect(initial).toHaveLength(1);
      expect(initial[0]).toMatchObject({ replyId: "r-1", upCount: 1, downCount: 1, triageStatus: null });

      // Unknown (agent_id, reply_id) is refused without inserting.
      expect(await write({ agentId: "agent-a", replyId: "does-not-exist", status: "wontfix" })).toEqual({ ok: false, code: "vote-not-found" });

      // status='open' stays in the default queue; a second first triage clashes, and an update needs the current revision.
      const opened = await write({ agentId: "agent-a", replyId: "r-1", status: "open", category: "accuracy" });
      expect([opened.ok, opened.ok && opened.row.revision]).toEqual([true, 1]);
      expect(await write({ agentId: "agent-a", replyId: "r-1", status: "wontfix" })).toEqual({ ok: false, code: "already-exists", revision: 1 });
      expect(await write({ agentId: "agent-a", replyId: "r-1", status: "wontfix" }, 2)).toEqual({ ok: false, code: "revision-conflict", revision: 1 });
      expect((await queue()).map((r) => [r.replyId, r.triageRevision])).toEqual([["r-1", 1]]);

      // Closed triage removes it from default queue while includeAll still shows it; triaged_at >= max_down_at even under clock skew.
      const futureDown = new Date(Date.now() + 120_000);
      await pool.query(`update "${schema}".agent_core_votes set voted_at = $1 where user_key = 'k-down-1'`, [futureDown]);
      const closed = await write({ agentId: "agent-a", replyId: "r-1", status: "test-added", category: "tool-use", reference: "Canepro/agent-core#412" }, 1);
      expect(closed.ok && [closed.row.revision, Date.parse(closed.row.triagedAt) >= futureDown.getTime()]).toEqual([2, true]);
      expect(await queue()).toHaveLength(0);
      expect((await queue({ includeAll: true }))[0]).toMatchObject({ triageStatus: "test-added", triageRef: "Canepro/agent-core#412" });

      // A newer down-vote past triaged_at reopens the item in the default queue.
      await votes.record({ replyId: "r-1", roomId: "CHAN17CHARS000001", threadId: "t-1", vote: "down", userKey: "k-down-2" });
      await pool.query(`update "${schema}".agent_core_votes set voted_at = $1 where user_key = 'k-down-2'`, [new Date(futureDown.getTime() + 60_000)]);
      expect((await queue())[0]).toMatchObject({ replyId: "r-1", downCount: 2, upCount: 1 });

      // Invalid references and secret shapes fail both Zod and Postgres CHECK.
      for (const badRef of ["#0", "///#1", "free text note", "ghp_1234567890abcdefghij1234567890"]) {
        await expect(write({ agentId: "agent-a", replyId: "r-1", status: "wontfix", reference: badRef }, 2)).rejects.toThrow();
        await expect(pool.query(`insert into "${schema}".agent_core_vote_triage (agent_id, reply_id, status, reference) values ('agent-a', 'r-bad', 'wontfix', $1)`, [badRef])).rejects.toThrow();
      }

      // Pre-migration fallback when agent_core_vote_triage is absent (42P01).
      await pool.query(`drop table "${schema}".agent_core_vote_triage`);
      const preMigration = await queue();
      expect(preMigration).toHaveLength(1);
      expect(preMigration[0]).toMatchObject({ replyId: "r-1", triageStatus: null, downCount: 2, upCount: 1 });
    } finally {
      await storage.close();
    }
  });
});
