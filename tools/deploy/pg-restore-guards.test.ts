import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import type { PgDeployError } from "./pg-backup-receipt.ts";
import { runPgBackup } from "./pg-backup.ts";
import { readLatestOperation } from "./pg-operations.ts";
import { terminateAndProbeBackends } from "./pg-restore-session.ts";
import { runPgRestore } from "./pg-restore.ts";
import { ownDatabase, ownPool } from "../../service/test/own-database.ts";
import { createLivePgFixture, type LivePgFixture } from "./pg-test-fixture.ts";

// The file's own database: the fixture grants on it, and a grant on a database other files share races theirs.
const dbUrl = ownDatabase("pg_restore_guards");
const adminPool = ownPool(dbUrl);
const fixtures: LivePgFixture[] = [];
const extraSchemas: string[] = [];

afterAll(async () => {
  for (const s of extraSchemas) await adminPool?.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`).catch(() => undefined);
  for (const f of fixtures) await f.cleanup();
});

describe.skipIf(adminPool === undefined)("live Postgres restore security guards (R4-P3-4..7, P1-1, P3-3)", () => {
  it("fails closed on cross-schema pg_attrdef nextval default, pg_trigger, pg_policy, and COLLATE external dependents (R4-P3-7, P3-1)", async () => {
    if (adminPool === undefined || dbUrl === undefined) throw new Error("no test database");
    const fx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(fx);
    const s = fx.schema;
    const ext = `pgbr_ext_${randomBytes(4).toString("hex")}`;
    extraSchemas.push(ext);

    const bk = await runPgBackup({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, target: "test-guards",
      schema: s, engineRelease: "0.11.1", keep: 14, timeoutMs: 60_000, direct: fx.direct,
    });

    const restoreOnce = () => runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
      target: "test-guards", schema: s, preservePendingCards: false, skipLedgerRowCarry: false,
      fromSafety: false, skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
    });

    await adminPool.query(`CREATE SCHEMA "${ext}"`);
    const fnOwner = await fx.connectRole();
    try {
      await fnOwner.query(`CREATE FUNCTION "${s}".ext_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`);
      await fnOwner.query(`CREATE FUNCTION "${s}".ext_pol_fn() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$`);
    } finally {
      await fnOwner.end();
    }

    // 1. Cross-schema nextval column default (pg_attrdef).
    await adminPool.query(`CREATE TABLE "${ext}".t_def (id bigint DEFAULT nextval('"${s}".agent_core_vote_revision'))`);
    await expect(restoreOnce()).rejects.toMatchObject({ exitClass: "external-dependents" } satisfies Partial<PgDeployError>);
    await adminPool.query(`DROP TABLE "${ext}".t_def`);

    // 2. Cross-schema trigger (pg_trigger).
    await adminPool.query(`CREATE TABLE "${ext}".t_trg (x int)`);
    await adminPool.query(`CREATE TRIGGER ext_t AFTER INSERT ON "${ext}".t_trg FOR EACH ROW EXECUTE FUNCTION "${s}".ext_guard_fn()`);
    await expect(restoreOnce()).rejects.toMatchObject({ exitClass: "external-dependents" } satisfies Partial<PgDeployError>);
    await adminPool.query(`DROP TABLE "${ext}".t_trg`);

    // 3. Cross-schema RLS policy (pg_policy).
    await adminPool.query(`CREATE TABLE "${ext}".t_pol (x int)`);
    await adminPool.query(`ALTER TABLE "${ext}".t_pol ENABLE ROW LEVEL SECURITY`);
    await adminPool.query(`CREATE POLICY ext_p ON "${ext}".t_pol USING ("${s}".ext_pol_fn())`);
    await expect(restoreOnce()).rejects.toMatchObject({ exitClass: "external-dependents" } satisfies Partial<PgDeployError>);
    await adminPool.query(`DROP TABLE "${ext}".t_pol`);

    // 4. Cross-schema COLLATE dependency on an unmapped schema member (pg_collation, P3-1).
    const colOwner = await fx.connectRole();
    try { await colOwner.query(`CREATE COLLATION "${s}".ext_coll FROM "C"`); }
    finally { await colOwner.end(); }
    await adminPool.query(`CREATE TABLE "${ext}".t_col (v text COLLATE "${s}".ext_coll)`);
    await expect(restoreOnce()).rejects.toMatchObject({ exitClass: "external-dependents" } satisfies Partial<PgDeployError>);
    await adminPool.query(`DROP TABLE "${ext}".t_col`);
    await adminPool.query(`DROP COLLATION "${s}".ext_coll`);

    // Positive control: once all cross-schema dependents are removed, restore succeeds cleanly.
    const clean = await restoreOnce();
    expect(clean.restoreStrategy).toBe("drop-schema");
  });

  it("uses per-object DROP IF EXISTS on DBA-owned schema, enforces --preserve-pending-cards connector-tool RAISE, and refuses writer-active (P1-1, P3-3, R2-P2-1)", async () => {
    if (adminPool === undefined || dbUrl === undefined) throw new Error("no test database");
    const fx = await createLivePgFixture(adminPool, dbUrl, { schemaOwnedByAdmin: true });
    fixtures.push(fx);
    const s = fx.schema;

    const c = await fx.connectRole();
    try {
      await c.query(
        `INSERT INTO "${s}".workspace_actions (action_id, agent_id, room_id, thread_id, reply_id, run_id, tool_call_id, requester_user_id, subject_kind, tool_name, args_sha256, needs_approval, decision, outcome) ` +
        `VALUES ('conn-pend-1', 'ag1', 'r', 't', 'rp', 'rn', 'tc', 'u', 'connector-tool', 'act', 'sha', true, 'pending', 'connector-pending')`,
      );
    } finally {
      await c.end();
    }

    const bk = await runPgBackup({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, target: "test-perobj",
      schema: s, engineRelease: "0.11.1", keep: 14, timeoutMs: 60_000, direct: fx.direct,
    });

    // Active writer session refused with writer-active.
    const writer = await fx.connectRole();
    try {
      await expect(runPgRestore({
        transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
        target: "test-perobj", schema: s, preservePendingCards: false, skipLedgerRowCarry: false,
        fromSafety: false, skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
        selfCheckScript: fx.selfCheckOk, timeoutMs: 60_000, direct: fx.direct,
      })).rejects.toMatchObject({ exitClass: "writer-active" } satisfies Partial<PgDeployError>);
    } finally {
      await writer.end();
    }

    // P3-3: --preserve-pending-cards with open connector-tool card raises and rolls back cleanly.
    await expect(runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
      target: "test-perobj", schema: s, preservePendingCards: true, skipLedgerRowCarry: false,
      fromSafety: false, skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
    })).rejects.toMatchObject({ exitClass: "pg-sql-error", result: "rolled-back" } satisfies Partial<PgDeployError>);

    // Normal per-object restore succeeds cleanly on DBA-owned schema.
    const res = await runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
      target: "test-perobj", schema: s, preservePendingCards: false, skipLedgerRowCarry: false,
      fromSafety: false, skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
    });
    expect(res.restoreStrategy).toBe("per-object");

    // Foreign-owned object in DBA-owned schema refuses with schema-not-owned before quiesce.
    await adminPool.query(`CREATE TABLE "${s}".foreign_owned_tbl (x int)`);
    await expect(runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
      target: "test-perobj", schema: s, preservePendingCards: false, skipLedgerRowCarry: false,
      fromSafety: false, skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
    })).rejects.toMatchObject({ exitClass: "schema-not-owned" } satisfies Partial<PgDeployError>);
  });

  it("rolls back atomically on in-transaction verify-db failure, blocks on self-check failure until acknowledged, and terminates lingering backends (R4-P3-4, R4-P3-5, R4-P3-6)", async () => {
    if (adminPool === undefined || dbUrl === undefined) throw new Error("no test database");
    const fx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(fx);
    const s = fx.schema;

    const bk = await runPgBackup({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, target: "test-atomic",
      schema: s, engineRelease: "0.11.1", keep: 14, timeoutMs: 60_000, direct: fx.direct,
    });

    // Inject marker that MUST survive an atomic in-transaction verify-db rollback.
    const m = await fx.connectRole();
    try { await m.query(`INSERT INTO "${s}".mastra_threads (id, title) VALUES ('must-survive-rollback', 'ok')`); }
    finally { await m.end(); }

    // R4-P3-5: mismatched expectedTeam fails in-transaction verify-db BEFORE COMMIT -> rolls back!
    const opVerify = randomUUID();
    await expect(runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
      target: "test-atomic", schema: s, operationId: opVerify, expectedTeam: "wrong-team",
      preservePendingCards: false, skipLedgerRowCarry: false, fromSafety: false,
      skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
    })).rejects.toMatchObject({ exitClass: "verify-db-failed", result: "rolled-back" } satisfies Partial<PgDeployError>);
    expect(readLatestOperation(fx.backupRoot)).toMatchObject({ operationId: opVerify, phase: "verify-db", result: "failed" });

    const chk = await fx.connectRole();
    try {
      expect((await chk.query<{ c: string }>(`SELECT count(*)::text AS c FROM "${s}".mastra_threads WHERE id = 'must-survive-rollback'`)).rows[0]?.c).toBe("1");
    } finally { await chk.end(); }

    // Post-commit self-check failure writes blocking generation and requires --acknowledge-failed.
    const opSc = randomUUID();
    await expect(runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
      target: "test-atomic", schema: s, operationId: opSc, acknowledgeFailed: opVerify,
      preservePendingCards: false, skipLedgerRowCarry: false, fromSafety: false,
      skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: fx.selfCheckFail, timeoutMs: 90_000, direct: fx.direct,
    })).rejects.toMatchObject({ exitClass: "self-check-failed" } satisfies Partial<PgDeployError>);
    expect(readLatestOperation(fx.backupRoot)).toMatchObject({ operationId: opSc, phase: "self-check", result: "failed" });

    await expect(runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bk.backupId,
      target: "test-atomic", schema: s, preservePendingCards: false, skipLedgerRowCarry: false,
      fromSafety: false, skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: fx.selfCheckOk, timeoutMs: 90_000, direct: fx.direct,
    })).rejects.toMatchObject({ exitClass: "unresolved-operation" } satisfies Partial<PgDeployError>);

    // Obs 2: missing schema fails closed in preflight with schema-not-owned (before quiesce or safety-snapshot).
    const dropFx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(dropFx);
    const bkDrop = await runPgBackup({
      transport: "direct", pgClient: "auto", backupRoot: dropFx.backupRoot, target: "test-missing",
      schema: dropFx.schema, engineRelease: "0.11.1", keep: 14, timeoutMs: 60_000, direct: dropFx.direct,
    });
    await adminPool.query(`DROP SCHEMA "${dropFx.schema}" CASCADE`);
    await expect(runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: dropFx.backupRoot, backupId: bkDrop.backupId,
      target: "test-missing", schema: dropFx.schema, preservePendingCards: false, skipLedgerRowCarry: false,
      fromSafety: false, skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      selfCheckScript: dropFx.selfCheckOk, timeoutMs: 30_000, direct: dropFx.direct,
    })).rejects.toMatchObject({ exitClass: "schema-not-owned", phase: "preflight" } satisfies Partial<PgDeployError>);

    // R4-P3-4: lingering restore backend is terminated via pg_terminate_backend and probed to 0.
    const opTerm = randomUUID();
    const lingering = new pg.Client({
      host: fx.direct.host, port: fx.direct.port, database: fx.direct.database,
      user: fx.role, password: fx.password, application_name: `agent-core:restore:${opTerm}`,
    });
    lingering.on("error", () => undefined);
    await lingering.connect();
    try {
      const ok = await terminateAndProbeBackends(
        { transport: "direct", direct: fx.direct, password: fx.password, timeoutMs: 15_000 },
        opTerm,
        false,
      );
      expect(ok).toBe(true);
    } finally {
      await lingering.end().catch(() => undefined);
    }
  });
});
