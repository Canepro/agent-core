import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresStore } from "@mastra/pg";
import { afterAll, describe, expect, it } from "vitest";
import { initPersonalTokens } from "../connectors/personal-tokens.ts";
import { ownDatabase, ownPool } from "../test/own-database.ts";
import { agentIds } from "./agent-ids.ts";
import { AGENT_STATE_TABLES, agentState } from "./agent-state.ts";
import { personalShares } from "./personal-share.ts";
import { postgresPlaceStore } from "./place-store.ts";
import { createClaimGate } from "./places.ts";
import { fileRegistrySource } from "./registry-source.ts";
import { TOKEN_ENGINE_TABLES } from "./schema-spec.ts";
import { postgresPresenceStore, type Queryable } from "./state.ts";

// The agent id ledger (agent-ids.ts) and the one list of agent-keyed state
// (agent-state.ts), ADR 0079 section 3: an id is used once, across restarts.
// The database tests run on the Postgres AGENT_CORE_TEST_DATABASE_URL names,
// each in its own schema. All ids, bots and folders are synthetic.

const url = ownDatabase("agent_ids");
const pool = ownPool(url);
const folders: string[] = [];
afterAll(() => { for (const dir of folders) rmSync(dir, { recursive: true, force: true }); });

const schemaOf = async (): Promise<string> => {
  const schema = `ids_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await pool?.query(`create schema ${schema}`);
  return schema;
};
const db = (): Queryable => pool as Queryable;
const ledger = async (schema: string) => (await db().query(`select agent_id, source, bot_user_id from ${schema}.token_agent_ids order by agent_id`)).rows;
const fileEntry = (agentId: string, userId: string) => ({
  agent: { agentId, userId, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present",
    roomScope: { mode: "channels_and_dm", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
  tokenFile: `/run/secrets/${agentId}`,
});

// A table that gains an agent_id column without a line in the shared list would let a used id run again with that
// table's rows: people's grants, approvals, votes or memory inherited by a different agent.
it("lists every agent_id table the engine's schema declares, the ledger included, and the personal tokens' agent list", () => {
  const keyed = TOKEN_ENGINE_TABLES.filter((table) => table.columns.some((column) => column.name === "agent_id")).map((table) => table.name).sort();
  expect(keyed).toContain("token_agent_ids");
  expect(AGENT_STATE_TABLES.filter((one) => one.column === "agent_id").map((one) => one.table).sort()).toEqual(keyed);
  expect(TOKEN_ENGINE_TABLES.find((table) => table.name === "connector_personal_tokens")?.columns.map((column) => column.name)).toContain("allowed_agent_ids");
  expect(AGENT_STATE_TABLES).toContainEqual({ table: "connector_personal_tokens", column: "allowed_agent_ids" });
  // Agent-keyed rows inside admin_config_entries: no column names them, so each namespace is listed here by hand.
  expect(AGENT_STATE_TABLES.filter((one) => one.table === "admin_config_entries").map((one) => one.live)).toEqual(["namespace = 'agent' and entry_key not like '%@%'"]);
});

describe.skipIf(pool === undefined)("the agent id ledger", () => {
  // A release that skipped the column would leave every old tombstone unread by the page, or fail every start.
  it("adds the ledger and the tombstone source to a base-release schema, its tombstones page ones, and a restart changes nothing", async () => {
    const schema = await schemaOf();
    await db().query(`create table ${schema}.token_agent_retired (agent_id text primary key, bot_user_id text not null, retired_at timestamptz not null,
      operation_id text, released_at timestamptz, release_acked_at timestamptz)`);
    await db().query(`insert into ${schema}.token_agent_retired (agent_id, bot_user_id, retired_at) values ('old-seat', 'bot-old-1', now())`);
    const places = postgresPlaceStore(db(), schema);
    await places.init();
    await places.init();
    expect((await db().query(`select agent_id, to_jsonb(r)->>'source' as source from ${schema}.token_agent_retired r`)).rows).toEqual([{ agent_id: "old-seat", source: "page" }]);
    expect((await places.unacked()).map((row) => row.agentId)).toEqual(["old-seat"]);
    expect(await ledger(schema)).toEqual([]);
  });

  // Without the backfill, an id removed before the upgrade would have no row, and a page seat could take it over.
  it("backfills every id that ran before the ledger with its real source and bot, once, and a failed write mid-way leaves the same rows", async () => {
    const schema = await schemaOf();
    const root = mkdtempSync(join(tmpdir(), "agent-ids-root-"));
    folders.push(root);
    await postgresPresenceStore(db(), schema).init();
    const places = postgresPlaceStore(db(), schema);
    await places.init();
    await initPersonalTokens(db(), schema);
    const storage = new PostgresStore({ id: "agent-ids-test", connectionString: url ?? "", schemaName: schema });
    await storage.init();
    // granted: only a person's token lists it. folder-agent: only a room folder. old-page: a retired page seat.
    // quiet: only a cursor row and a memory thread, an agent the file removed before the upgrade.
    await db().query(`insert into ${schema}.connector_personal_tokens (token_id, registration_id, user_id, allowed_agent_ids, issuer, scopes, key_id, access_nonce_hex, access_ct_b64, access_tag_hex)
      values ($1, $2, 'user-1', array['granted'], 'https://issuer.invalid', array['read'], 'key-1', $3, 'AA==', $4)`, [randomUUID(), randomUUID(), "0".repeat(24), "0".repeat(32)]);
    await personalShares(db(), schema).init();
    // Only an unspent, unexpired button could be carried over to a different agent.
    for (const id of ["sharing", "spent", "expired"]) {
      await db().query(`insert into ${schema}.personal_answer_shares
        (share_id, agent_id, user_id, room_id, dm_room_id, answer_message_id, share_message_id, answer_sha256, expires_at, used_at)
        values ($1,$2,'user-1','room','dm','answer','card',$3,now()+make_interval(mins => $4),case when $5 then now() end)`,
      [randomUUID(), id, "0".repeat(64), id === "expired" ? -1 : 1, id === "spent"]);
    }
    mkdirSync(join(root, "folder-agent"));
    await places.retire("old-page", "bot-old-1", undefined);
    await db().query(`insert into ${schema}.token_agent_cursor (agent_id, last_seen) values ('quiet', 0)`);
    await (await storage.getStore("memory"))?.saveThread({ thread: { id: "token-quiet-rc-thread1", resourceId: "token-quiet-rc-room-room1", title: "Synthetic thread", metadata: {}, createdAt: new Date(), updatedAt: new Date() } });
    await storage.close();
    const input = { fileAgents: [{ agentId: "running", botUserId: "bot-run-1" }], freeSeats: [], pageHost: true };
    // A start whose second ledger insert fails (an injected query failure, not a process kill): the next start writes
    // the rest and the mark.
    let written = 0;
    const failing: Queryable = { query: (text, values) => (text.includes("insert into") && text.includes("token_agent_ids") && (written += 1) > 1 ? Promise.reject(new Error("synthetic-failure")) : db().query(text, values)) };
    await expect(agentIds(failing, schema, agentState(failing, schema, { root })).backfill(input)).rejects.toThrow("synthetic-failure");
    expect(await ledger(schema)).toHaveLength(1);
    const ids = agentIds(db(), schema, agentState(db(), schema, { root }));
    await ids.backfill(input);
    const seeded = [
      { agent_id: "folder-agent", source: "file", bot_user_id: null },
      { agent_id: "granted", source: "file", bot_user_id: null },
      { agent_id: "old-page", source: "page", bot_user_id: "bot-old-1" },
      { agent_id: "quiet", source: "file", bot_user_id: null },
      { agent_id: "running", source: "file", bot_user_id: "bot-run-1" },
      { agent_id: "sharing", source: "file", bot_user_id: null },
    ];
    expect(await ledger(schema)).toEqual(seeded);
    // A page claim for the agent the file removed before the upgrade is refused before it is taken.
    const gate = createClaimGate(places, ids);
    gate.prepare({ activeBound: 0, retiringKept: 0, unclaimedFree: 0, maxPlaces: 10, bots: new Map(), bound: new Set(), declaredFree: new Set() });
    expect(await gate.decide({ seatId: "quiet", botUserId: "bot-any-1", claimId: "claim-1" }, 0)).toBe("seat-retired");
    // A second start, with state for an id that ran since: the backfill is done and changes nothing.
    await db().query(`insert into ${schema}.token_agent_cursor (agent_id, last_seen) values ('later', 0)`);
    await ids.backfill(input);
    expect(await ledger(schema)).toEqual(seeded);
  });

  // An entry started without its row could run an id a page seat holds, or one the ledger cannot vouch for.
  it("never starts a file entry whose row cannot be written or whose id another source used, and starts the rest", async () => {
    const schema = await schemaOf();
    await postgresPlaceStore(db(), schema).init();
    await db().query(`insert into ${schema}.token_agent_ids values ('seat-x', 'page', 'bot-x-1', now())`);
    const failing: Queryable = { query: (text, values) => (text.includes("insert into") && values?.[0] === "broken" ? Promise.reject(new Error("synthetic")) : db().query(text, values)) };
    const logs: Record<string, unknown>[] = [];
    const source = fileRegistrySource(() => ({ agents: [fileEntry("broken", "bot-broken-1"), fileEntry("seat-x", "bot-file-1"), fileEntry("fine", "bot-fine-1")] }), {
      ids: agentIds(failing, schema, agentState(failing, schema, {})), log: (line) => { logs.push(line); },
    });
    expect((await source.initial()).agents.map((entry) => entry.agent.agentId)).toEqual(["fine"]);
    expect(logs).toEqual([
      { event: "token-agent-file-entry-held", agentId: "broken", reason: "agent-id-unrecorded" },
      { event: "token-agent-file-entry-held", agentId: "seat-x", reason: "agent-id-retired" },
    ]);
    expect(await ledger(schema)).toEqual([{ agent_id: "fine", source: "file", bot_user_id: "bot-fine-1" }, { agent_id: "seat-x", source: "page", bot_user_id: "bot-x-1" }]);
  });

  // A stat error read as absence would let a new bot take an id whose folder could not be checked, and a file entry
  // skipping the check would inherit another agent's room files.
  it("holds a claim and a file entry whose state cannot be read, refuses a file entry whose id a room folder names", async () => {
    const schema = await schemaOf();
    const root = mkdtempSync(join(tmpdir(), "agent-ids-root-"));
    folders.push(root);
    const places = postgresPlaceStore(db(), schema);
    await places.init();
    symlinkSync(join(root, "looped"), join(root, "looped"));
    mkdirSync(join(root, "foldered"));
    const ids = agentIds(db(), schema, agentState(db(), schema, { root }));
    const gate = createClaimGate(places, ids);
    gate.prepare({ activeBound: 0, retiringKept: 0, unclaimedFree: 0, maxPlaces: 10, bots: new Map(), bound: new Set(), declaredFree: new Set() });
    const logs: Record<string, unknown>[] = [];
    const source = fileRegistrySource(() => ({ agents: [fileEntry("looped", "bot-l-1"), fileEntry("foldered", "bot-f-1"), fileEntry("fresh", "bot-n-1")] }), {
      ids, log: (line) => { logs.push(line); },
    });
    expect({
      claim: await gate.decide({ seatId: "looped", botUserId: "bot-new-1", claimId: "claim-1" }, 0),
      started: (await source.initial()).agents.map((entry) => entry.agent.agentId),
      held: logs,
    }).toEqual({
      claim: "retired-store-unavailable", started: ["fresh"],
      held: [
        { event: "token-agent-file-entry-held", agentId: "looped", reason: "agent-id-unrecorded" },
        { event: "token-agent-file-entry-held", agentId: "foldered", reason: "agent-id-retired" },
      ],
    });
    expect(await ledger(schema)).toEqual([{ agent_id: "fresh", source: "file", bot_user_id: "bot-n-1" }]);
  });
});
