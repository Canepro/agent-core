import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import type { BackupManifest, PgDeployError } from "./pg-backup-receipt.ts";
import { runPgBackup } from "./pg-backup.ts";
import { runPgRestore } from "./pg-restore.ts";
import { ownDatabase, ownPool } from "../../service/test/own-database.ts";
import { createLivePgFixture, type LivePgFixture } from "./pg-test-fixture.ts";
import { agentIds } from "../../service/token-agent/agent-ids.ts";
import { agentState } from "../../service/token-agent/agent-state.ts";
import { postgresPlaceStore } from "../../service/token-agent/place-store.ts";
import { postgresPresenceStore } from "../../service/token-agent/state.ts";

// The file's own database: the fixture grants on it, and a grant on a database other files share races theirs.
const dbUrl = ownDatabase("pg_backup_restore");
const adminPool = ownPool(dbUrl);
const fixtures: LivePgFixture[] = [];

/** Holds an advisory lock that the backup's read-write re-parse waits on, through a partial index predicate. */
async function holdReparseGate(fx: LivePgFixture): Promise<{ readonly holder: pg.Client; readonly key: number }> {
  const s = fx.schema;
  const key = 1 + Math.floor(Math.random() * 2_000_000_000);
  const holder = await fx.connectRole();
  // gate() runs when a partial index predicate is planned. It waits on `key` only in a read-write transaction:
  // the backup's re-parse after its read-only snapshot. The setup below runs before `key` is held.
  await holder.query(
    `CREATE FUNCTION "${s}".gate() RETURNS int LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN ` +
    `IF current_setting('transaction_read_only') = 'off' THEN PERFORM pg_advisory_xact_lock(${String(key)}); END IF; ` +
    `RETURN 0; END $$`,
  );
  await holder.query(`CREATE TABLE "${s}".race_gate (x int)`);
  await holder.query(`CREATE INDEX race_gate_x ON "${s}".race_gate (x) WHERE x > "${s}".gate()`);
  await holder.query("SELECT pg_advisory_lock($1)", [key]);
  return { holder, key };
}

afterAll(async () => {
  for (const f of fixtures) await f.cleanup();
});

describe.skipIf(adminPool === undefined)("live Postgres backup and fenced restore (R4-P3-1, R4-P3-2, R4-P3-3)", () => {
  it("runs snapshot-consistent 3-entry backup and carries forward all 7 tables, ledger race row, cursor state, spend, sequences, and PUBLIC revoke", async () => {
    if (adminPool === undefined || dbUrl === undefined) throw new Error("no test database");
    const fx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(fx);
    const s = fx.schema;

    // Seed synthetic rows across all 4 groups (agent_core_*, token_agent_*, workspace_*, mastra_*).
    const c = await fx.connectRole();
    try {
      await c.query(`INSERT INTO "${s}".mastra_threads (id, title) VALUES ('thread-1', 'synthetic-thread')`);
      await c.query(`INSERT INTO "${s}".token_agent_retired (agent_id, bot_user_id, retired_at) VALUES ('retired-1', 'u-ret-1', now())`);
      await c.query(
        `INSERT INTO "${s}".token_agent_cursor (agent_id, last_seen, token_state, active, catch_up_floor, admitted_question_seen) VALUES ` +
        `('ag-recover', 10, 'needs-token', false, 10, false), ('ag-removed', 20, 'present', true, 20, true)`,
      );
      await c.query(`INSERT INTO "${s}".token_agent_room_cursor (agent_id, room_id, last_seen) VALUES ('ag-recover', 'room-1', 100)`);
      await c.query(`INSERT INTO "${s}".token_agent_spend (agent_id, day, spent_nano, reserved_nano) VALUES ('_host', (now() AT TIME ZONE 'UTC')::date, 1000, 200)`);
      await c.query(
        `INSERT INTO "${s}".workspace_standing_approvals (standing_id, agent_id, room_id, requester_user_id, approver_user_id, kind, scope) VALUES ` +
        `('stand-1', 'ag-recover', 'room-1', 'u1', 'u2', 'room-save', 'room'), ` +
        `('stand-null', 'ag-recover', 'room-1', 'u1', 'u2', 'room-save', 'room'), ` +
        `('stand-ret', 'retired-post', 'room-1', 'u1', 'u2', 'room-save', 'room')`,
      );
      await c.query(
        `INSERT INTO "${s}".workspace_actions (action_id, agent_id, room_id, thread_id, reply_id, run_id, tool_call_id, requester_user_id, subject_kind, tool_name, args_sha256, needs_approval, decision, outcome) VALUES ` +
        `('act-done', 'ag-recover', 'r', 't', 'rp', 'rn1', 'tc1', 'u1', 'file', 'del', 'a1', true, 'approved', 'ok'), ` +
        `('act-app-null', 'ag-recover', 'r', 't', 'rp', 'rn2', 'tc2', 'u1', 'file', 'del', 'a2', true, 'approved', NULL), ` +
        `('act-app-exec', 'ag-recover', 'r', 't', 'rp', 'rn3', 'tc3', 'u1', 'file', 'del', 'a3', true, 'approved', 'executing'), ` +
        `('act-pend', 'ag-recover', 'r', 't', 'rp', 'rn4', 'tc4', 'u1', 'file', 'del', 'a4', true, 'pending', NULL), ` +
        `('act-replay', 'ag-recover', 'r', 't', 'rp', 'rn5', 'tc5', 'u1', 'file', 'del', 'a5', true, 'pending', 'replay-refused'), ` +
        `('act-uncarded', 'ag-recover', 'r', 't', 'rp', 'rn6', 'tc6', 'u1', 'connector-tool', 'act', 'a6', false, 'not-needed', 'executing')`,
      );
      await c.query(
        `INSERT INTO "${s}".agent_core_access_ledger (call_id, tool, system, identity, outcome, user_id, username, via, agent_id) VALUES ($1, 'docs', 'docs', 'bot', 'ok', 'u1', 'alice', 'asker', 'ag-recover')`,
        [randomUUID()],
      );
    } finally {
      await c.end();
    }

    // R4-P3-1 race setup: allocate a ledger id BEFORE backup & sequence read, commit AFTER backup!
    const racer = await fx.connectRole();
    try {
      await racer.query("BEGIN");
      const seqAlloc = await racer.query<{ id: string }>(
        `INSERT INTO "${s}".agent_core_access_ledger (call_id, tool, system, identity, outcome, user_id, username, via, agent_id) ` +
        `VALUES ($1, 'docs', 'docs', 'bot', 'ok', 'u2', 'racer', 'asker', 'ag-recover') RETURNING id::text AS id`,
        [randomUUID()],
      );
      const racedLedgerId = seqAlloc.rows[0]?.id ?? "";

      // Take backup while racer holds uncommitted ledger id (R4-P3-1 + R4-P3-3).
      const bk = await runPgBackup({
        transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, target: "test-staging",
        schema: s, engineRelease: "0.11.1", keep: 14, timeoutMs: 60_000, direct: fx.direct,
      });
      // R4-P3-3: published bundle has EXACTLY 3 entries and zero pgpass leakage.
      expect(readdirSync(bk.bundleDir).sort()).toEqual(["manifest.json", "schema.dump", "schema.dump.sha256"]);
      expect(readdirSync(fx.backupRoot).filter((n) => n.startsWith(".cred-"))).toEqual([]);
      // R4-P3-1: snapshot-consistent tableRows saw 1 committed ledger row while sequence already moved to >= 2!
      expect(bk.manifest.tableRows["agent_core_access_ledger"]).toBe(1);
      expect(Number(bk.manifest.sequences.agent_core_access_ledger_id_seq.lastValue)).toBeGreaterThanOrEqual(Number(racedLedgerId));

      // Commit the raced ledger row AFTER dump snapshot!
      await racer.query("COMMIT");
      await racer.end();

      // Inject post-backup mutations + corruption + drift across all 7 carry-forward tables.
      const mut = await fx.connectRole();
      try {
        await mut.query(`DELETE FROM "${s}".mastra_threads WHERE id = 'thread-1'`);
        await mut.query(`CREATE TABLE "${s}".drill_stray_table (x int)`);
        await mut.query(`UPDATE "${s}".token_agent_retired SET released_at = now(), release_acked_at = now() WHERE agent_id = 'retired-1'`);
        await mut.query(`INSERT INTO "${s}".token_agent_retired (agent_id, bot_user_id, retired_at) VALUES ('retired-post', 'u-ret-2', now())`);
        // R4-P3-2: ag-recover moves needs-token -> present, active=true; ag-removed moves active=true -> active=false!
        await mut.query(`UPDATE "${s}".token_agent_cursor SET token_state = 'present', active = true, last_seen = 50, catch_up_floor = 60 WHERE agent_id = 'ag-recover'`);
        await mut.query(`UPDATE "${s}".token_agent_cursor SET active = false WHERE agent_id = 'ag-removed'`);
        await mut.query(`UPDATE "${s}".token_agent_room_cursor SET last_seen = 999 WHERE agent_id = 'ag-recover' AND room_id = 'room-1'`);
        // An answer after the backup, whose question listed one follow-on message: Retry must list it after the restore.
        await mut.query(`INSERT INTO "${s}".token_agent_events (agent_id, event_id, reply_id, room_id, thread_id, asked_id, asker_id, asked_messages) VALUES ('ag-recover', 'ev-post-1', 'rep-1', 'room-1', 'thread-1', 'ev-post-1', 'u-1', ARRAY['msg-follow-1'])`);
        // A claimed event with no reply yet keeps a NULL list, as do rows from before the column: the capture must carry it.
        await mut.query(`INSERT INTO "${s}".token_agent_events (agent_id, event_id) VALUES ('ag-recover', 'ev-post-2')`);
        await mut.query(`UPDATE "${s}".token_agent_spend SET spent_nano = 4000, reserved_nano = 500 WHERE agent_id = '_host'`);
        await mut.query(`UPDATE "${s}".workspace_standing_approvals SET withdrawn_at = timestamptz '2026-12-08 06:05:00.123456+00', withdrawn_reason = 'user-withdrawn' WHERE standing_id = 'stand-1'`);
        await mut.query(`UPDATE "${s}".workspace_standing_approvals SET withdrawn_at = now(), withdrawn_reason = NULL WHERE standing_id = 'stand-null'`);
        await mut.query(`SELECT nextval('"${s}".agent_core_vote_revision')`);
      } finally {
        await mut.end();
      }

      // Run fenced restore against bk.backupId.
      const res = await runPgRestore({
        transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
        target: "test-staging", schema: s, expectedTeam: "default-seat",
        preservePendingCards: false, skipLedgerRowCarry: false, fromSafety: false,
        skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
        selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
      });
      expect(res.restoreStrategy).toBe("drop-schema");
      expect(res.carriedRetiredTombstones).toBe(1);
      expect(res.carriedEventClaims).toBe(2);
      expect(res.carriedLedgerRows).toBe(1);

      // Assert every restored and carried invariant directly in Postgres.
      const chk = await fx.connectRole();
      try {
        expect((await chk.query<{ c: string }>(`SELECT count(*)::text AS c FROM "${s}".mastra_threads WHERE id = 'thread-1'`)).rows[0]?.c).toBe("1");
        expect((await chk.query<{ reg: string | null }>(`SELECT to_regclass('"${s}".drill_stray_table')::text AS reg`)).rows[0]?.reg).toBeNull();
        // R4-P3-1: raced ledger row (id <= manifest seq!) was NOT dropped.
        expect((await chk.query<{ u: string }>(`SELECT username AS u FROM "${s}".agent_core_access_ledger WHERE id = $1`, [racedLedgerId])).rows[0]?.u).toBe("racer");
        // R4-P3-2: newer safety token_state & active applied.
        const cursors = await chk.query<{ agent_id: string; token_state: string | null; active: boolean; last_seen: string }>(`SELECT agent_id, token_state, active, last_seen::text FROM "${s}".token_agent_cursor ORDER BY agent_id`);
        expect(cursors.rows).toEqual([
          { agent_id: "ag-recover", token_state: "present", active: true, last_seen: "50" },
          { agent_id: "ag-removed", token_state: "present", active: false, last_seen: "20" },
        ]);
        expect((await chk.query<{ ls: string }>(`SELECT last_seen::text AS ls FROM "${s}".token_agent_room_cursor WHERE agent_id = 'ag-recover'`)).rows[0]?.ls).toBe("999");
        expect((await chk.query<{ c: string }>(`SELECT count(*)::text AS c FROM "${s}".token_agent_events WHERE event_id = 'ev-post-1'`)).rows[0]?.c).toBe("1");
        expect((await postgresPresenceStore(chk, s).replyOf("ag-recover", "rep-1"))?.askedMessages).toEqual(["msg-follow-1"]);
        expect((await chk.query<{ m: string[] | null }>(`SELECT asked_messages AS m FROM "${s}".token_agent_events WHERE event_id = 'ev-post-2'`)).rows).toEqual([{ m: null }]);
        expect((await chk.query<{ sp: string; rv: string }>(`SELECT spent_nano::text AS sp, reserved_nano::text AS rv FROM "${s}".token_agent_spend WHERE agent_id = '_host'`)).rows[0]).toEqual({ sp: "4500", rv: "0" });
        // P3-9 + R3-P3-4: exact .123456 microseconds + NULL withdrawn_reason + retired seat rule withdrawn.
        const st1 = await chk.query<{ us: string; r: string | null }>(`SELECT (extract(epoch FROM withdrawn_at) * 1000000)::bigint::text AS us, withdrawn_reason AS r FROM "${s}".workspace_standing_approvals WHERE standing_id = 'stand-1'`);
        expect(st1.rows[0]?.us.endsWith("123456")).toBe(true);
        expect(st1.rows[0]?.r).toBe("user-withdrawn");
        expect((await chk.query<{ r: string | null }>(`SELECT withdrawn_reason AS r FROM "${s}".workspace_standing_approvals WHERE standing_id = 'stand-null'`)).rows[0]?.r).toBeNull();
        expect((await chk.query<{ r: string | null }>(`SELECT withdrawn_reason AS r FROM "${s}".workspace_standing_approvals WHERE standing_id = 'stand-ret'`)).rows[0]?.r).toBe("tool-changed");
        // P3-2: approved/NULL -> expired, approved/executing preserved, pending/replay-refused preserved, uncarded executing -> unknown.
        const acts = new Map((await chk.query<{ action_id: string; decision: string; outcome: string | null }>(`SELECT action_id, decision, outcome FROM "${s}".workspace_actions`)).rows.map((r) => [r.action_id, r]));
        expect(acts.get("act-app-null")?.outcome).toBe("expired");
        expect(acts.get("act-app-exec")?.outcome).toBe("executing");
        expect(acts.get("act-pend")).toMatchObject({ decision: "expired", outcome: "expired" });
        expect(acts.get("act-replay")).toMatchObject({ decision: "expired", outcome: "replay-refused" });
        expect(acts.get("act-uncarded")?.outcome).toBe("unknown");
        // R2-P2-1: vote sequence stayed (1, true), not regressed to (1, false).
        expect((await chk.query<{ last_value: string; is_called: boolean }>(`SELECT last_value::text, is_called FROM "${s}".agent_core_vote_revision`)).rows[0]).toEqual({ last_value: "1", is_called: true });
        expect((await chk.query<{ priv: boolean }>(`SELECT has_function_privilege('public', '"${s}".agent_core_owner_check(text)', 'EXECUTE') AS priv`)).rows[0]?.priv).toBe(false);
      } finally {
        await chk.end();
      }

      // --skip-ledger-row-carry pins safety manifest with retainUntilUtc + pinnedReason.
      const skipRes = await runPgRestore({
        transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
        target: "test-staging", schema: s, preservePendingCards: false, skipLedgerRowCarry: true,
        fromSafety: false, skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
        selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
      });
      expect(skipRes.carriedLedgerRows).toBe(0);
      // Obs 1: exact un-restored count excludes the pre-backup overlap row already in pg_restore.
      expect(skipRes.ledgerRowsNotRestored).toBe(1);
      const safetyMan = JSON.parse(readFileSync(join(fx.backupRoot, skipRes.safetyBackupId, "manifest.json"), "utf8")) as BackupManifest;
      expect(safetyMan.pinnedReason).toBe("ledger-audit");
      expect(typeof safetyMan.retainUntilUtc).toBe("string");

      // Tampered dump (1 flipped byte) refuses with checksum-mismatch before touching DB.
      const dumpFile = join(bk.bundleDir, "schema.dump");
      const raw = readFileSync(dumpFile);
      raw[0] = (raw[0] ?? 0) ^ 0xff;
      writeFileSync(dumpFile, raw, { mode: 0o600 });
      await expect(runPgRestore({
        transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
        target: "test-staging", schema: s, preservePendingCards: false, skipLedgerRowCarry: false,
        fromSafety: false, skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
        selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
      })).rejects.toMatchObject({ exitClass: "checksum-mismatch" } satisfies Partial<PgDeployError>);
    } finally {
      await racer.end().catch(() => undefined);
    }
  });

  // Without the ledger and the tombstone sources carried, an id used after a backup from before the ledger could run
  // again on another bot, and a removed file agent's tombstone would come back as a page seat's, withdrawing the
  // standing approvals of a file agent that may run again under its id.
  it("keeps every used id used across a restore of a backup from before the id ledger, and the start rebuilds the rest", async () => {
    if (adminPool === undefined || dbUrl === undefined) throw new Error("no test database");
    const fx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(fx);
    const s = fx.schema;
    const older = await fx.connectRole();
    try {
      // The schema a release before the ledger made, and a memory thread of an agent that ran then.
      await older.query(`DROP TABLE "${s}".token_agent_ids`);
      await older.query(`ALTER TABLE "${s}".token_agent_retired DROP COLUMN source`);
      await older.query(`INSERT INTO "${s}".mastra_threads (id, title) VALUES ('token-quiet-rc-room-1', 'synthetic')`);
      await older.query(
        `INSERT INTO "${s}".workspace_standing_approvals (standing_id, agent_id, room_id, requester_user_id, approver_user_id, kind, scope) VALUES ` +
        `('stand-file', 'gone-file', 'room-1', 'u1', 'u2', 'room-save', 'room'), ('stand-page', 'gone-page', 'room-1', 'u1', 'u2', 'room-save', 'room')`,
      );
    } finally { await older.end(); }
    const bk = await runPgBackup({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, target: "test-ids",
      schema: s, engineRelease: "0.13.0", keep: 14, timeoutMs: 60_000, direct: fx.direct,
    });
    // After the upgrade: a page seat bound with its bot, a file agent removed from the file, and a page seat retired.
    const live = await fx.connectRole();
    try {
      await postgresPlaceStore(live, s).init();
      await live.query(`INSERT INTO "${s}".token_agent_ids VALUES ('later-seat', 'page', 'bot-later', now()), ('gone-file', 'file', 'bot-file', now())`);
      await live.query(`INSERT INTO "${s}".token_agent_retired (agent_id, bot_user_id, retired_at, source) VALUES ('gone-file', 'bot-file', now(), 'file'), ('gone-page', 'bot-page', now(), 'page')`);
    } finally { await live.end(); }
    await runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
      target: "test-ids", schema: s, expectedTeam: "default-seat",
      preservePendingCards: false, skipLedgerRowCarry: false, fromSafety: false,
      skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
    });
    // The next start: the place tables, then the ledger's backfill, before any claim or agent.
    const db = await fx.connectRole();
    try {
      const places = postgresPlaceStore(db, s);
      await places.init();
      const ids = agentIds(db, s, agentState(db, s, {}));
      await ids.backfill({ fileAgents: [], freeSeats: [], pageHost: true });
      const withdrawn = async (id: string) => (await db.query<{ w: boolean }>(`SELECT withdrawn_at IS NOT NULL AS w FROM "${s}".workspace_standing_approvals WHERE standing_id = $1`, [id])).rows[0]?.w;
      expect({
        laterSeat: await ids.check("later-seat", "page", "bot-other"), quiet: await ids.check("quiet", "admin", "bot-new"),
        unacked: (await places.unacked()).map((row) => row.agentId), fileApproval: await withdrawn("stand-file"), pageApproval: await withdrawn("stand-page"),
      }).toEqual({ laterSeat: "seat-collision", quiet: "agent-id-retired", unacked: ["gone-page"], fileApproval: false, pageApproval: true });
    } finally { await db.end(); }
  });

  it("restores definitions Postgres prints differently after a dump round trip, and still rolls back on a real definition change", async () => {
    if (adminPool === undefined || dbUrl === undefined) throw new Error("no test database");
    const fx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(fx);
    const s = fx.schema;
    const restore = (backupId: string): Promise<unknown> => runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId,
      target: "test-roundtrip", schema: s, expectedTeam: "default-seat",
      preservePendingCards: false, skipLedgerRowCarry: false, fromSafety: false,
      skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
    });
    const backup = (): ReturnType<typeof runPgBackup> => runPgBackup({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, target: "test-roundtrip",
      schema: s, engineRelease: "0.11.1", keep: 14, timeoutMs: 60_000, direct: fx.direct,
    });
    const slugCheck = (max: number): string => `check (char_length(slug) between 1 and ${String(max)} and slug ~ '^[a-z]+$')`;

    // Each form below prints differently once pg_restore re-parses pg_dump's text (PostgreSQL 18.6).
    const c = await fx.connectRole();
    try {
      await c.query(
        `CREATE TABLE "${s}".roundtrip_forms (slug text constraint roundtrip_forms_slug_check ${slugCheck(128)}, ` +
        `kind varchar(16) check (kind in ('a', 'b')), n int check (n not between 1 and 5 or n is null or n between 10 and 20), ` +
        `code text collate "C" check (code collate "C" in ('x', 'y') or code::int between 1 and 9 and code <> '5'), ` +
        `flag boolean default (('a'::varchar) in ('a', 'b')))`,
      );
      await c.query(`CREATE INDEX roundtrip_forms_kind ON "${s}".roundtrip_forms (slug) WHERE kind not in ('z')`);
    } finally {
      await c.end();
    }
    const narrow = await backup();
    const alter = await fx.connectRole();
    try {
      await alter.query(
        `ALTER TABLE "${s}".roundtrip_forms DROP CONSTRAINT roundtrip_forms_slug_check, ` +
        `ADD CONSTRAINT roundtrip_forms_slug_check ${slugCheck(129)}`,
      );
    } finally {
      await alter.end();
    }
    const wide = await backup();
    expect(wide.manifest.schemaCatalogueSha256).not.toBe(narrow.manifest.schemaCatalogueSha256);
    await expect(restore(wide.backupId)).resolves.toMatchObject({ restoreStrategy: "drop-schema" });

    // A backup whose recorded catalogue differs from its dump by one bound still rolls back.
    const manPath = join(narrow.bundleDir, "manifest.json");
    const man = JSON.parse(readFileSync(manPath, "utf8")) as BackupManifest;
    writeFileSync(manPath, `${JSON.stringify({ ...man, schemaCatalogueSha256: wide.manifest.schemaCatalogueSha256 }, null, 2)}\n`, { mode: 0o600 });
    await expect(restore(narrow.backupId)).rejects.toMatchObject(
      { exitClass: "verify-db-failed", result: "rolled-back" } satisfies Partial<PgDeployError>,
    );
  });

  it("refuses a backup when a table is created while the catalogue is being re-parsed", async () => {
    if (adminPool === undefined || dbUrl === undefined) throw new Error("no test database");
    const fx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(fx);
    const s = fx.schema;
    const { holder, key } = await holdReparseGate(fx);
    try {
      const pending = runPgBackup({
        transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, target: "test-race",
        schema: s, engineRelease: "0.11.1", keep: 14, timeoutMs: 60_000, direct: fx.direct,
      });
      const outcome = pending.then(() => "published", (e: unknown) => e);
      let waited = false;
      for (let i = 0; i < 300 && !waited; i += 1) {
        const waiting = await holder.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = 0 " +
          "AND objid = $1 AND objsubid = 1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
          [key],
        );
        waited = waiting.rows[0]?.n === 1;
        if (!waited) await new Promise((r) => { setTimeout(r, 100); });
      }
      await holder.query(`CREATE TABLE "${s}".late_table (a int)`);
      await holder.query("SELECT pg_advisory_unlock($1)", [key]);
      expect(waited).toBe(true);
      expect(await outcome).toMatchObject({ exitClass: "schema-changed", phase: "dump" } satisfies Partial<PgDeployError>);
    } finally {
      await holder.end();
    }
  });

  it("ends a re-parse still waiting at --timeout-ms with a timeout at dump", async () => {
    if (adminPool === undefined || dbUrl === undefined) throw new Error("no test database");
    const fx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(fx);
    const { holder, key } = await holdReparseGate(fx);
    try {
      const outcome = await Promise.race([
        runPgBackup({
          transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, target: "test-timeout",
          schema: fx.schema, engineRelease: "0.11.1", keep: 14, timeoutMs: 5_000, direct: fx.direct,
        }).then(() => "published", (e: unknown) => e),
        new Promise((r) => { setTimeout(() => { r("still waiting"); }, 30_000); }),
      ]);
      expect(outcome).toMatchObject({ exitClass: "timeout", phase: "dump" } satisfies Partial<PgDeployError>);
    } finally {
      await holder.query("SELECT pg_advisory_unlock($1)", [key]);
      await holder.end();
    }
  });

  it("restores a backup whose manifest sequences advanced past pg_dump onto a fresh DR schema and fails closed below floor (P2-1 / R4-P3-1)", async () => {
    if (adminPool === undefined || dbUrl === undefined) throw new Error("no test database");
    const srcFx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(srcFx);

    // Concurrent sequence advance during live backup (non-MVCC sequence pages advance while pg_dump runs).
    const advancer = await srcFx.connectRole();
    const advState = { active: true };
    const advLoop = (async () => {
      while (advState.active) {
        await advancer.query(`SELECT nextval('"${srcFx.schema}".agent_core_vote_revision')`).catch(() => undefined);
        await new Promise((r) => { setTimeout(r, 10); });
      }
    })();
    let bk;
    try {
      bk = await runPgBackup({
        transport: "direct", pgClient: "auto", backupRoot: srcFx.backupRoot, target: "dr-test",
        schema: srcFx.schema, engineRelease: "0.11.1", keep: 14, timeoutMs: 60_000, direct: srcFx.direct,
      });
    } finally {
      advState.active = false;
      await advLoop;
      await advancer.end();
    }

    // Explicitly raise manifest sequences above dump setval to guarantee testing fresh-PVC DR (safety = 1, false)
    // where manifestEffective > dumpEffective on both sequences.
    const manPath = join(bk.bundleDir, "manifest.json");
    const man = JSON.parse(readFileSync(manPath, "utf8")) as BackupManifest;
    const targetLedger = String(Math.max(Number(man.sequences.agent_core_access_ledger_id_seq.lastValue) + 5, 10));
    const targetVote = String(Math.max(Number(man.sequences.agent_core_vote_revision.lastValue) + 5, 10));
    const updatedMan: BackupManifest = {
      ...man,
      sequences: {
        agent_core_access_ledger_id_seq: { lastValue: targetLedger, isCalled: true },
        agent_core_vote_revision: { lastValue: targetVote, isCalled: true },
      },
    };
    writeFileSync(manPath, `${JSON.stringify(updatedMan, null, 2)}\n`, { mode: 0o600 });

    // Restore onto a brand-new fresh schema (sequences at (1, false), simulating fresh replacement PVC).
    const drClient = await srcFx.connectRole();
    try {
      await drClient.query(`SELECT setval('"${srcFx.schema}".agent_core_access_ledger_id_seq', 1, false)`);
      await drClient.query(`SELECT setval('"${srcFx.schema}".agent_core_vote_revision', 1, false)`);
    } finally {
      await drClient.end();
    }

    const restored = await runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: srcFx.backupRoot, backupId: bk.backupId,
      target: "dr-test", schema: srcFx.schema, expectedTeam: "default-seat",
      preservePendingCards: false, skipLedgerRowCarry: false, fromSafety: false,
      skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: srcFx.selfCheckOk, timeoutMs: 90_000, direct: srcFx.direct,
    });
    expect(restored.restoreStrategy).toBe("drop-schema");

    const chk = await srcFx.connectRole();
    try {
      const lSeq = (await chk.query<{ last_value: string; is_called: boolean }>(`SELECT last_value::text, is_called FROM "${srcFx.schema}".agent_core_access_ledger_id_seq`)).rows[0];
      const vSeq = (await chk.query<{ last_value: string; is_called: boolean }>(`SELECT last_value::text, is_called FROM "${srcFx.schema}".agent_core_vote_revision`)).rows[0];
      expect(lSeq?.is_called).toBe(true);
      expect(BigInt(lSeq?.last_value ?? "0")).toBeGreaterThanOrEqual(BigInt(targetLedger));
      expect(vSeq?.is_called).toBe(true);
      expect(BigInt(vSeq?.last_value ?? "0")).toBeGreaterThanOrEqual(BigInt(targetVote));
    } finally {
      await chk.end();
    }
  });
});
