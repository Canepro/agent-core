import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { PostgresStore } from "@mastra/pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emptyChoice, fingerprint } from "../../service/contract/choice.ts";
import { effectiveSet } from "../../service/capabilities.ts";
import { loadTeam } from "../../service/team.ts";
import { ownDatabase } from "../../service/test/own-database.ts";
import { cleanup, cli, type Fixture, fixture } from "./test/harness.ts";

let f: Fixture;
beforeAll(() => { f = fixture(); });
afterAll(() => { cleanup(f); });
const url = ownDatabase("cli_receipt");

describe.skipIf(url === undefined)("the receipt command through the image driver", () => {
  it("reads a persisted receipt by reply id through the real CLI, returns missing, and refuses unsafe ids", async () => {
    const storage = new PostgresStore({ id: "receipt-cli-test", connectionString: url ?? "", schemaName: "agent_memory" });
    await storage.init();
    const replyId = `receipt-${randomUUID().slice(0, 8)}`;
    const lists = { ...emptyChoice, toolsOff: ["docs_read"] };
    const choice = { ...lists, fingerprint: fingerprint(lists), observedAt: "2026-11-16T00:00:00.000Z" };
    const env = { AGENT_CORE_CLI_IMAGE: "1", AGENT_CORE_DATABASE_URL: url ?? "", AGENT_CORE_TEAM: "ledger" };
    try {
      // The row as the retired legacy writer left it; the CLI only reads.
      await storage.db.none("create table if not exists agent_memory.agent_core_run_receipts (reply_id text primary key, run_id text unique not null, at timestamptz not null default now(), fingerprint text, receipt jsonb not null)");
      const receipt = { replyId, runId: `rc-thread/${replyId}`, release: "synthetic-release", skillsCommit: null, effective: effectiveSet(loadTeam(join(f.checkout, "teams"), "ledger"), choice), at: new Date().toISOString(), firstUsedAt: null };
      await storage.db.none("insert into agent_memory.agent_core_run_receipts (reply_id, run_id, receipt) values ($1, $2, $3::jsonb)", [replyId, receipt.runId, JSON.stringify(receipt)]);
      const found = await cli(f, ["receipt", replyId, "--json"], { env });
      expect(found.code, found.stdout).toBe(0);
      expect(JSON.parse(found.stdout)).toMatchObject({ state: "OK", receipt: { replyId, effective: { pageOff: { tools: ["docs_read"] } } } });
      const missing = await cli(f, ["receipt", "missing-reply", "--json"], { env });
      expect(missing.code).toBe(1);
      expect(JSON.parse(missing.stdout)).toMatchObject({ receipt: null });
      expect((await cli(f, ["receipt", "reply;echo"], { env })).code).toBe(64);
    } finally {
      await storage.db.none("delete from agent_memory.agent_core_run_receipts where reply_id = $1", [replyId]);
      await storage.close();
    }
  });
});
