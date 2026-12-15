import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { ownershipKey } from "../ownership.ts";
import { ownDatabase, ownPool } from "../test/own-database.ts";
import { type PgWireServer, type PgWireState, startPgWireServer } from "../test/pg-wire.ts";
import { checkPostgres, type PostgresCheckOptions, schemaTagOf } from "./self-check-db.ts";

// Boundary tests for Step 4 read-only Postgres verification using real
// `pg.Client` connections against a loopback Postgres wire server and live
// PostgreSQL 18.6: transient retries (`57P03`, `ECONNREFUSED`), non-retry
// (`28P01`), role hygiene, table/sequence/fence-function ownership, sequences,
// dynamic agent_id defaults, fresh-bootstrap handling, and restore fences.

const wireServers: PgWireServer[] = [];
afterEach(async () => {
  for (const s of wireServers.splice(0)) await s.close();
});

async function wire(
  state: PgWireState = {},
  onConnect?: (attempt: number, params: Readonly<Record<string, string>>) => { code: string; message?: string } | undefined,
): Promise<PgWireServer> {
  const srv = await startPgWireServer({ state, ...(onConnect === undefined ? {} : { onConnect }) });
  wireServers.push(srv);
  return srv;
}

const baseOpts = (connectionString: string, extra: Partial<PostgresCheckOptions> = {}): PostgresCheckOptions => ({
  database: { connectionString },
  schema: "agent_memory",
  team: "default-seat",
  mode: "pre-cutover",
  allowFreshDb: false,
  deadlineAt: Date.now() + 15_000,
  ...extra,
});

describe("checkPostgres (real pg.Client over loopback Postgres wire)", () => {
  it("retries 57P03 and ECONNREFUSED with fresh pg.Client instances, never retries 28P01, and sends read-only options", async () => {
    const transient = await wire({ identityTeam: "default-seat" }, (attempt) =>
      attempt === 1 ? { code: "57P03", message: "the database system is starting up" } : undefined);
    const ok = await checkPostgres(baseOpts(transient.url));
    expect(ok).toMatchObject({ status: "ok", counts: { engineTables: 32, engineSequences: 2, connectAttempts: 2 } });
    expect(transient.startups).toHaveLength(2);
    expect(transient.startups[0]!["application_name"]).toBe(`agent-core:self-check:${schemaTagOf("agent_memory")}`);
    expect(transient.startups[0]!["options"]).toContain("default_transaction_read_only=on");
    expect(transient.queries.some((q) => /pg_.*advisory_lock/i.test(q))).toBe(false);

    const probe = createServer();
    await new Promise<void>((r) => { probe.listen(0, "127.0.0.1", r); });
    const closedPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => { probe.close(() => { r(); }); });
    const refusedConn = await checkPostgres(baseOpts(
      `postgres://agent_core:synthetic@127.0.0.1:${closedPort}/agent_core`,
      { deadlineAt: Date.now() + 900 },
    ));
    expect(refusedConn).toMatchObject({ status: "fail", reason: "db-unreachable", errorCode: "ECONNREFUSED", counts: { connectAttempts: 2 } });

    const authFail = await wire({}, () => ({ code: "28P01", message: "password authentication failed" }));
    const refused = await checkPostgres(baseOpts(authFail.url));
    expect(refused).toMatchObject({ status: "fail", reason: "db-unreachable", errorCode: "28P01", counts: { connectAttempts: 1 } });
    expect(authFail.startups).toHaveLength(1);
  });

  it("enforces role hygiene, non-owner degradation, team/identity checks, and relation/fence-function ownership", async () => {
    const s1 = await wire({ role: { rolsuper: true, rolcreatedb: false, rolcreaterole: false, db_privs: true } });
    expect(await checkPostgres(baseOpts(s1.url))).toMatchObject({ status: "fail", reason: "db-role-superuser" });

    const s2 = await wire({ ns: { is_owner: false, has_privs: true }, identityTeam: "default-seat" });
    expect(await checkPostgres(baseOpts(s2.url))).toMatchObject({ status: "degraded", reason: "schema-non-owner" });

    const s3 = await wire({ identityTeam: "other-team" });
    expect(await checkPostgres(baseOpts(s3.url))).toMatchObject({ status: "fail", reason: "schema-team-mismatch" });

    const s4 = await wire({ identityTeam: undefined, ownerRows: 1 });
    expect(await checkPostgres(baseOpts(s4.url))).toMatchObject({ status: "fail", reason: "schema-identity-missing" });

    const s5 = await wire({ identityTeam: "default-seat", tablePrivsOk: true, seqPrivsOk: true, nonOwnedRel: "agent_core_votes" });
    expect(await checkPostgres(baseOpts(s5.url))).toMatchObject({ status: "fail", reason: "db-privilege-missing" });

    const s6 = await wire({ identityTeam: "default-seat", mastraTables: ["mastra_threads", "mastra_messages"], nonOwnedRel: "mastra_threads" });
    expect(await checkPostgres(baseOpts(s6.url))).toMatchObject({ status: "fail", reason: "db-privilege-missing" });

    const s7 = await wire({ identityTeam: "default-seat", tablePrivsOk: true, seqPrivsOk: true, procOwned: false });
    expect(await checkPostgres(baseOpts(s7.url))).toMatchObject({ status: "fail", reason: "db-privilege-missing" });
  });

  it("checks both sequences, dynamic agent_id defaults, allow-fresh-db, and fresh-bootstrap mastraTables: 0", async () => {
    const s1 = await wire({ dropSequence: "agent_core_vote_revision" });
    expect(await checkPostgres(baseOpts(s1.url))).toMatchObject({ status: "fail", reason: "schema-drift", counts: { missingSequences: 1 } });

    const s2 = await wire({ badAgentDefault: true });
    expect(await checkPostgres(baseOpts(s2.url))).toMatchObject({ status: "fail", reason: "schema-drift", counts: { mismatchedColumns: 4 } });

    const s3 = await wire({ emptyEngineTables: true });
    expect(await checkPostgres(baseOpts(s3.url, { allowFreshDb: true }))).toMatchObject({ status: "ok", counts: { schemaState: "fresh", engineTables: 0 } });

    const s4 = await wire({ emptyEngineTables: true, procOwned: false });
    expect(await checkPostgres(baseOpts(s4.url, { allowFreshDb: true }))).toMatchObject({ status: "fail", reason: "db-privilege-missing" });

    const s5 = await wire({ identityTeam: "default-seat", ownerRows: 0, mastraTables: [] });
    expect(await checkPostgres(baseOpts(s5.url, { mode: "pre-cutover" }))).toMatchObject({ status: "ok", counts: { mastraTables: 0 } });

    const s6 = await wire({ identityTeam: "default-seat", ownerRows: 2, mastraTables: [] });
    expect(await checkPostgres(baseOpts(s6.url, { mode: "pre-cutover" }))).toMatchObject({ status: "fail", reason: "schema-drift" });
  });

  it("allows absent createOnStart tables/indexes on active pre-cutover, compose, and post-restore without 42P01, while keeping fresh bootstrap and baseline tables strict", async () => {
    const mastra = ["mastra_threads", "mastra_messages"];
    const preUpgrade = await wire({ identityTeam: "default-seat", ownerRows: 2, mastraTables: mastra, omitCreateOnStart: true });
    expect(await checkPostgres(baseOpts(preUpgrade.url, { mode: "pre-cutover" }))).toMatchObject({ status: "ok", counts: { engineTables: 17, engineSequences: 2 } });
    expect(await checkPostgres(baseOpts(preUpgrade.url, { mode: "compose" }))).toMatchObject({ status: "ok", counts: { engineTables: 17, engineSequences: 2 } });
    expect(await checkPostgres(baseOpts(preUpgrade.url, { mode: "post-restore" }))).toMatchObject({ status: "ok", counts: { engineTables: 17, engineSequences: 2 } });

    const freshPartial = await wire({ identityTeam: "default-seat", ownerRows: 0, omitCreateOnStart: true });
    expect(await checkPostgres(baseOpts(freshPartial.url, { mode: "pre-cutover" }))).toMatchObject({ status: "fail", reason: "schema-drift", counts: { missingTables: 15, missingIndexes: 14 } });

    const missingBaseline = await wire({ identityTeam: "default-seat", ownerRows: 2, mastraTables: mastra, omitCreateOnStart: true, dropTable: "agent_core_votes" });
    expect(await checkPostgres(baseOpts(missingBaseline.url, { mode: "pre-cutover" }))).toMatchObject({ status: "fail", reason: "schema-drift", counts: { missingTables: 1 } });
  });

  it("enforces post-restore lock absence and --expect-restore-fence exclusivity", async () => {
    const opId = "9f2a1d80-6b4e-4c11-9a22-4d3e2f1a8c01";
    const mastra = ["mastra_threads", "mastra_messages"];
    const basePost = { mode: "post-restore" as const, expectRestoreFence: opId };

    const s1 = await wire({ identityTeam: "default-seat", mastraTables: mastra, locks: [{ granted: true, app_name: `agent-core:restore-fence:${opId}` }] });
    expect(await checkPostgres(baseOpts(s1.url, basePost))).toMatchObject({ status: "ok", counts: { lockHeld: 1 } });

    const s2 = await wire({ identityTeam: "default-seat", mastraTables: mastra, locks: [] });
    expect(await checkPostgres(baseOpts(s2.url, basePost))).toMatchObject({ status: "fail", reason: "restore-fence-missing", counts: { lockHeld: 0 } });

    const s3 = await wire({ identityTeam: "default-seat", mastraTables: mastra, locks: [{ granted: true, app_name: "agent-core ownership default-seat" }] });
    expect(await checkPostgres(baseOpts(s3.url, basePost))).toMatchObject({ status: "fail", reason: "writer-lock-held", counts: { lockHeld: 1 } });

    const s4 = await wire({ identityTeam: "default-seat", mastraTables: mastra, locks: [{ granted: true, app_name: `agent-core:restore-fence:${opId}` }, { granted: false, app_name: "other" }] });
    expect(await checkPostgres(baseOpts(s4.url, basePost))).toMatchObject({ status: "fail", reason: "writer-lock-held", counts: { lockHeld: 1 } });

    expect(await checkPostgres(baseOpts(s3.url, { mode: "post-restore" }))).toMatchObject({ status: "fail", reason: "writer-lock-held", counts: { lockHeld: 1 } });
  });
});

// The file's own database: roleSchema grants on it, and a grant on a database other files share races theirs.
const liveUrl = ownDatabase("self_check_db");
const liveAdmin = ownPool(liveUrl);
const liveSchemas: string[] = [];
const liveRoles: string[] = [];
afterAll(async () => {
  if (liveAdmin === undefined) return;
  for (const s of liveSchemas) await liveAdmin.query(`drop schema if exists "${s}" cascade`).catch(() => undefined);
  // A role that holds a grant on the database cannot be dropped, so the grant goes first.
  const dbName = new URL(liveUrl ?? "postgres://x/").pathname.replace(/^\//, "");
  for (const r of liveRoles) {
    await liveAdmin.query(`revoke all on database "${dbName}" from "${r}"`).catch(() => undefined);
    await liveAdmin.query(`drop role if exists "${r}"`).catch(() => undefined);
  }
});

/** A schema made from schema.sql by its own non-superuser login role, with Mastra's two tables. */
async function roleSchema(admin: pg.Pool, url: string): Promise<{ schema: string; role: string; roleUrl: URL }> {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const schema = `sc_${suffix}`;
  const role = `sc_role_${suffix}`;
  const pass = `pass_${suffix}`;
  liveSchemas.push(schema);
  liveRoles.push(role);
  const schemaSql = readFileSync(resolve(import.meta.dirname, "../../deploy/shared-postgres/schema.sql"), "utf8");
  const dbName = new URL(url).pathname.replace(/^\//, "");
  await admin.query(`create role "${role}" login password '${pass}' nosuperuser nocreatedb nocreaterole`);
  await admin.query(`grant connect, create, temporary on database "${dbName}" to "${role}"`);
  await admin.query(`create schema "${schema}" authorization "${role}"`);
  const roleUrl = new URL(url);
  roleUrl.username = role;
  roleUrl.password = pass;
  const roleClient = new pg.Client({ connectionString: roleUrl.toString() });
  await roleClient.connect();
  try {
    await roleClient.query(`set search_path = "${schema}"`);
    await roleClient.query(schemaSql);
    await roleClient.query("create table mastra_threads (id text primary key); create table mastra_messages (id text primary key)");
  } finally {
    await roleClient.end();
  }
  return { schema, role, roleUrl };
}

describe.skipIf(liveAdmin === undefined)("checkPostgres (live Postgres parity)", () => {
  it("validates schema.sql, table/function ownership, pg_locks stability, and restore fences", async () => {
    if (liveAdmin === undefined || liveUrl === undefined) throw new Error("no test database");
    const { schema, role, roleUrl } = await roleSchema(liveAdmin, liveUrl);

    // Count only advisory locks held in this test database by this schema's self-check sessions;
    // other test files take advisory locks on the same server in parallel.
    const selfCheckLocks = async (): Promise<number> => (await liveAdmin.query<{ cnt: number }>(
      `select count(*)::int as cnt from pg_locks l join pg_stat_activity a on a.pid = l.pid
        where l.locktype = 'advisory' and l.database = (select oid from pg_database where datname = current_database())
          and a.application_name = $1`,
      [`agent-core:self-check:${schemaTagOf(schema)}`],
    )).rows[0]?.cnt ?? -1;
    expect(await selfCheckLocks()).toBe(0);
    const pre = await checkPostgres({ database: { connectionString: roleUrl.toString() }, schema, team: "default-seat", mode: "pre-cutover", allowFreshDb: false, deadlineAt: Date.now() + 10_000 });
    expect(pre).toMatchObject({ status: "ok", counts: { engineTables: 32, engineSequences: 2, mastraTables: 2, lockHeld: 0 } });
    expect(await selfCheckLocks()).toBe(0);

    // Non-owner table and non-owner fence function with DML grants must fail closed with db-privilege-missing.
    await liveAdmin.query(`alter table "${schema}".agent_core_votes owner to current_user`);
    await liveAdmin.query(`grant select, insert, update, delete on "${schema}".agent_core_votes to "${role}"`);
    const nonOwnedTable = await checkPostgres({ database: { connectionString: roleUrl.toString() }, schema, team: "default-seat", mode: "pre-cutover", allowFreshDb: false, deadlineAt: Date.now() + 10_000 });
    expect(nonOwnedTable).toMatchObject({ status: "fail", reason: "db-privilege-missing" });
    await liveAdmin.query(`alter table "${schema}".agent_core_votes owner to "${role}"`);

    await liveAdmin.query(`create function "${schema}".agent_core_owner_fence() returns trigger language plpgsql as $$ begin return null; end $$`);
    const nonOwnedFn = await checkPostgres({ database: { connectionString: roleUrl.toString() }, schema, team: "default-seat", mode: "pre-cutover", allowFreshDb: false, deadlineAt: Date.now() + 10_000 });
    expect(nonOwnedFn).toMatchObject({ status: "fail", reason: "db-privilege-missing" });
    await liveAdmin.query(`alter function "${schema}".agent_core_owner_fence() owner to "${role}"`);
    const ownedFn = await checkPostgres({ database: { connectionString: roleUrl.toString() }, schema, team: "default-seat", mode: "pre-cutover", allowFreshDb: false, deadlineAt: Date.now() + 10_000 });
    expect(ownedFn).toMatchObject({ status: "ok" });

    const opId = randomUUID();
    const fence = new pg.Client({ connectionString: roleUrl.toString(), application_name: `agent-core:restore-fence:${opId}` });
    await fence.connect();
    try {
      const held = await fence.query<{ ok: boolean }>("select pg_try_advisory_lock($1::bigint) as ok", [ownershipKey(schema)]);
      expect(held.rows[0]?.ok).toBe(true);
      const postOk = await checkPostgres({ database: { connectionString: roleUrl.toString() }, schema, team: "default-seat", mode: "post-restore", allowFreshDb: false, expectRestoreFence: opId, deadlineAt: Date.now() + 10_000 });
      expect(postOk).toMatchObject({ status: "ok", counts: { lockHeld: 1 } });
      const postWrong = await checkPostgres({ database: { connectionString: roleUrl.toString() }, schema, team: "default-seat", mode: "post-restore", allowFreshDb: false, expectRestoreFence: randomUUID(), deadlineAt: Date.now() + 10_000 });
      expect(postWrong).toMatchObject({ status: "fail", reason: "writer-lock-held", counts: { lockHeld: 1 } });
    } finally {
      await fence.end();
    }
  });

  it("lets a check on an active schema pass in every mode while the next engine's admin tables are absent, and nothing else", async () => {
    if (liveAdmin === undefined || liveUrl === undefined) throw new Error("no test database");
    const { schema, roleUrl } = await roleSchema(liveAdmin, liveUrl);
    // A schema an earlier engine already runs on: its owner row is written, the admin tables and the agent id ledger were never created.
    await liveAdmin.query(`drop table "${schema}".admin_config_entries, "${schema}".admin_secrets, "${schema}".admin_tokens, "${schema}".admin_audit_events, "${schema}".token_agent_ids`);
    await liveAdmin.query(`alter table "${schema}".token_agent_retired drop column source`);
    await liveAdmin.query(`insert into "${schema}".agent_core_identity (id, team) values (1, 'default-seat')`);
    await liveAdmin.query(`insert into "${schema}".agent_core_owner (id, epoch) values (1, 1)`);
    const run = (mode: PostgresCheckOptions["mode"]) => checkPostgres({ database: { connectionString: roleUrl.toString() }, schema, team: "default-seat", mode, allowFreshDb: false, deadlineAt: Date.now() + 10_000 });
    expect(await run("pre-cutover")).toMatchObject({ status: "ok", counts: { engineTables: 27 } });
    expect(await run("compose")).toMatchObject({ status: "ok", counts: { engineTables: 27 } });
    expect(await run("post-restore")).toMatchObject({ status: "ok", counts: { engineTables: 27 } });
    await liveAdmin.query(`drop table "${schema}".token_agent_bindings`);
    expect(await run("pre-cutover")).toMatchObject({ status: "fail", reason: "schema-drift", counts: { missingTables: 1, missingIndexes: 0 } });
  });

  it("passes the pre-swap check on an active schema that lacks every column the engine adds at start, and only there", async () => {
    if (liveAdmin === undefined || liveUrl === undefined) throw new Error("no test database");
    const { schema, roleUrl } = await roleSchema(liveAdmin, liveUrl);
    // The tables as an older release made them, such as 0.12.0's connector tables or a ledger from before ADR 0060:
    // the engine's start adds these columns (tools/deploy/postgres-schema.test.ts proves it, column by column).
    const older: Record<string, string[]> = {
      agent_core_access_ledger: ["agent_id", "action_id"], agent_core_questions: ["agent_id"], agent_core_votes: ["agent_id"],
      agent_core_vote_clicks: ["agent_id"], agent_core_vote_triage: ["revision"],
      token_agent_events: ["origin_room_id", "origin_thread_id"],
      token_agent_cursor: ["active", "catch_up_floor", "admitted_question_seen"], workspace_standing_approvals: ["registration_id"], token_agent_retired: ["source"],
      workspace_actions: ["command_line", "exit_code", "duration_ms", "output_bytes", "timed_out"],
      connector_personal_tokens: ["policy_sha256"], connector_oauth_states: ["username", "agent_name", "room_id", "message_id"],
    };
    for (const [table, columns] of Object.entries(older)) {
      await liveAdmin.query(`alter table "${schema}"."${table}" ${columns.map((c) => `drop column "${c}"`).join(", ")}`);
    }
    await liveAdmin.query(`insert into "${schema}".agent_core_identity (id, team) values (1, 'default-seat')`);
    await liveAdmin.query(`insert into "${schema}".agent_core_owner (id, epoch) values (1, 1)`);
    const run = (expectStarted = false) => checkPostgres({ database: { connectionString: roleUrl.toString() }, schema, team: "default-seat", mode: "compose", allowFreshDb: false, expectStarted, deadlineAt: Date.now() + 10_000 });
    expect(await run()).toMatchObject({ status: "ok", counts: { engineTables: 32 } });
    // After the swap the new engine has started, so the check demands what its start makes.
    expect(await run(true)).toMatchObject({ status: "fail", reason: "schema-drift", counts: { missingColumns: 23 } });

    // With no owner row no engine has run there, so the check stays strict.
    await liveAdmin.query(`delete from "${schema}".agent_core_owner`);
    expect(await run()).toMatchObject({ status: "fail", reason: "schema-drift", counts: { missingColumns: 23 } });
  });
});
