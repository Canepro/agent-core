import { randomUUID } from "node:crypto";
import { PostgresStore } from "@mastra/pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Entry, identities, postgresLedger } from "../../service/ledger.ts";
import { ownDatabase } from "../../service/test/own-database.ts";
import { cleanup, cli, type Fixture, fixture } from "./test/harness.ts";

// `agent-core ledger` at the CLI's boundary (ADR 0047): inside the image
// against a real, throwaway Postgres that AGENT_CORE_TEST_DATABASE_URL names.
// Every id, name and record here is synthetic.

let f: Fixture;
beforeAll(() => { f = fixture(); });
afterAll(() => { cleanup(f); });

const row = (overrides: Partial<Entry> = {}): Entry => ({
  at: new Date("2026-11-10T09:15:00Z"), callId: randomUUID(), tool: "jira_read_issue", system: "jira", identity: identities.jira.label,
  recordType: "issue", recordId: "SUP-4242", outcome: "ok", status: null, excluded: 0, userId: "user-asker-1", username: "asker.one", via: "asker",
  roomId: "room1", threadId: "thread1", runId: "rc-thread1/reply1", ...overrides,
});

const url = ownDatabase("cli_ledger");

describe.skipIf(url === undefined)("agent-core ledger inside the image", () => {
  it("reads the service's own database, finds rows by record and user, refuses bad queries, and caps at 1000 rows", async () => {
    const storage = new PostgresStore({ id: "agent-core-test", connectionString: url ?? "", schemaName: "agent_memory" });
    await storage.init();
    const username = `cli.${randomUUID().slice(0, 8)}`;
    const image = { AGENT_CORE_CLI_IMAGE: "1", AGENT_CORE_TEAM: "ledger", AGENT_CORE_DATABASE_URL: url ?? "" };
    try {
      const ledger = await postgresLedger(storage.db, "agent_memory", 365, "ledger");
      await ledger.write([row({ username }), row({ username, recordType: "issue", recordId: "SUP-77" })]);
      const found = await cli(f, ["ledger", "--record", "jira:issue:SUP-4242", "--user", username, "--json"], { env: image });
      expect(JSON.parse(found.stdout)).toMatchObject({ state: "OK", rows: [{ recordId: "SUP-4242", username, runId: "rc-thread1/reply1" }] });
      const all = await cli(f, ["ledger", "--user", username], { env: image });
      expect(all.code).toBe(0);
      expect(all.stdout).toContain("jira:issue:SUP-77");
      expect((await cli(f, ["ledger", "--user", "nobody.here"], { env: image })).code).toBe(1);
      for (const args of [["ledger"], ["ledger", "--record", "BAD_SYSTEM:1"], ["ledger", "--user", "a b"], ["ledger", "--user", "x", "--from", "yesterday"], ["ledger", "--record", "jira:4242;rm"], ["ledger", "--user", "x", "--limit", "5000"]]) {
        expect((await cli(f, args, { env: image })).code, args.join(" ")).toBe(64);
      }

      const pagedUser = `cli.${randomUUID().slice(0, 8)}`;
      await ledger.write(Array.from({ length: 1001 }, (_, index) => row({ username: pagedUser, recordId: String(index + 1), at: new Date(Date.UTC(2026, 10, 10, 9, 0, 0, index)) })));
      const page = await cli(f, ["ledger", "--user", pagedUser, "--limit", "1000", "--json"], { env: image });
      expect(page.code, page.stdout).toBe(1);
      const answer = JSON.parse(page.stdout) as { state: string; truncated?: boolean; rows: { recordId: string }[] };
      expect(answer).toMatchObject({ state: "ATTENTION", truncated: true });
      expect(answer.rows).toHaveLength(1000);
      expect(answer.rows[0]?.recordId).toBe("1001");
      const small = await cli(f, ["ledger", "--record", "jira:issue:5", "--user", pagedUser, "--json"], { env: image });
      expect(JSON.parse(small.stdout)).toMatchObject({ state: "OK", truncated: false, rows: [{ recordId: "5" }] });
    } finally {
      await storage.db.none("delete from agent_memory.agent_core_access_ledger where username like 'cli.%'");
      await storage.close();
    }
  });
});
