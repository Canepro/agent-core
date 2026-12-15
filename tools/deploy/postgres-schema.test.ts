import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { acquireOwnership } from "../../service/ownership.ts";
import { type EngineSql, startAgentTables, startEngineTables } from "../../service/token-agent/engine-tables.ts";
import { postgresQualityStore } from "../../service/token-agent/quality-store.ts";
import { postgresLessonsStore } from "../../service/lessons.ts";
import { diffSchemaSpec, TOKEN_ENGINE_INDEXES, TOKEN_ENGINE_SEQUENCES, TOKEN_ENGINE_TABLE_NAMES, TOKEN_ENGINE_TABLES } from "../../service/token-agent/schema-spec.ts";
import { postgresVoteTriageStore } from "../../service/vote-triage.ts";

// deploy/shared-postgres/schema.sql makes the token engine's tables before its first start, and the engine then
// runs its own create table if not exists, which keeps whatever is there. A regression lets the file drift from
// the engine: a column, check or index the engine adds stays missing on a database made from the file, and only
// there do its writes or reads fail. This makes one schema from the file and one empty, starts the engine's
// stores on both, and compares their catalogues. It runs on the Postgres AGENT_CORE_TEST_DATABASE_URL names.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const schemaSql = readFileSync(resolve(import.meta.dirname, "../../deploy/shared-postgres/schema.sql"), "utf8");
const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 4 });
const schemas: string[] = [];
afterAll(async () => {
  if (pool === undefined) return;
  for (const schema of schemas) await pool.query(`drop schema if exists "${schema}" cascade`);
  await pool.end();
});

/** Every table the engine makes or upgrades at start, through the two steps service/token-agent/main.ts takes. */
async function startStores(db: pg.Pool, sql: EngineSql, schema: string): Promise<void> {
  await startEngineTables(db, schema);
  await startAgentTables(db, sql, schema, { ledgerRetentionDays: 365, votesRetentionDays: () => 90, usageRetentionDays: 400, hostBudgetNanoUsd: undefined, agentId: "synthetic" });
}

/** Starts the engine's stores under the schema's ownership lock. */
async function start(db: pg.Pool, schema: string): Promise<void> {
  const owner = await acquireOwnership({ database: { connectionString: url ?? "" }, team: "schema-check", schema, settings: { checkSeconds: 1, timeoutSeconds: 5 }, log: () => undefined });
  const storage = new PostgresStore({ id: "schema-check", connectionString: url ?? "", schemaName: schema, disableInit: true });
  try {
    await startStores(db, storage.db, schema);
  } finally {
    await storage.close();
    await owner.release();
  }
}

/** One connection as both the stores' pool and Mastra's query surface, so a start can run inside a transaction. */
function oneConnection(client: pg.PoolClient): { db: pg.Pool; sql: EngineSql } {
  const rows = async (query: string, values?: unknown[]) => (await client.query<Record<string, unknown>>(query, values)).rows;
  const sql = {
    none: async (query: string, values?: unknown[]) => { await client.query(query, values); },
    manyOrNone: rows,
    any: rows,
    one: async (query: string, values?: unknown[]) => (await rows(query, values))[0],
    oneOrNone: async (query: string, values?: unknown[]) => (await rows(query, values))[0] ?? null,
    tx: (work: (t: unknown) => Promise<unknown>): Promise<unknown> => work(sql),
  };
  // The stores' start reads and writes through query() alone; none opens its own connection there.
  return { db: client as unknown as pg.Pool, sql: sql as unknown as EngineSql };
}

/** A schema made from schema.sql alone. */
async function schemaFromFile(db: pg.Pool, prefix: string): Promise<string> {
  const schema = `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  schemas.push(schema);
  const client = await db.connect();
  try {
    await client.query(`create schema "${schema}"`);
    await client.query(`set search_path = "${schema}"`);
    await client.query(schemaSql);
  } finally { client.release(true); }
  return schema;
}

/** Every column, constraint, index and relation of the schema, with the schema's own name taken out. */
async function catalogue(db: pg.Pool, schema: string): Promise<string[]> {
  const { rows } = await db.query<{ line: string }>(`
    select format('column %s.%s %s %s %s %s', table_name, column_name, ordinal_position, data_type, is_nullable, coalesce(column_default, '')) as line
      from information_schema.columns where table_schema = $1
    union all select format('constraint %s %s %s', t.relname, c.conname, pg_get_constraintdef(c.oid))
      from pg_constraint c join pg_class t on t.oid = c.conrelid join pg_namespace n on n.oid = t.relnamespace where n.nspname = $1
    union all select format('index %s', indexdef) from pg_indexes where schemaname = $1
    union all select format('relation %s %s', c.relname, c.relkind) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1
    order by 1`, [schema]);
  return rows.map((row) => row.line.replaceAll(schema, "<schema>"));
}

/** Live schema metadata in the shape `diffSchemaSpec` checks during self-check. */
async function observed(db: pg.Pool, schema: string) {
  const rels = await db.query<{ name: string; kind: string }>(
    "select c.relname as name, c.relkind::text as kind from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind in ('r', 'p', 'S')",
    [schema],
  );
  const cols = await db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    "select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = $1",
    [schema],
  );
  const idxs = await db.query<{ table_name: string; index_name: string }>(
    "select tablename as table_name, indexname as index_name from pg_indexes where schemaname = $1",
    [schema],
  );
  const tables = new Set<string>();
  const sequences = new Set<string>();
  for (const row of rels.rows) {
    if (row.kind === "S") sequences.add(row.name);
    else tables.add(row.name);
  }
  return {
    tables,
    sequences,
    columns: cols.rows.map((r) => ({ tableName: r.table_name, columnName: r.column_name, dataType: r.data_type, nullable: r.is_nullable === "YES", columnDefault: r.column_default })),
    indexes: idxs.rows.map((r) => ({ tableName: r.table_name, indexName: r.index_name })),
  };
}

describe.skipIf(pool === undefined)("the token engine's schema file", () => {
  it("makes the same tables, columns, constraints and indexes as the engine makes for itself", async () => {
    if (pool === undefined) throw new Error("no test database");
    const db = pool;
    const [fromFile, fromEngine] = [`file_${randomUUID().replaceAll("-", "").slice(0, 12)}`, `engine_${randomUUID().replaceAll("-", "").slice(0, 12)}`];
    schemas.push(fromFile, fromEngine);
    const client = await db.connect();
    try {
      await client.query(`create schema "${fromFile}"`);
      await client.query(`set search_path = "${fromFile}"`);
      await client.query(schemaSql);
      await client.query(`create schema "${fromEngine}"`);
    } finally { client.release(true); }
    const made = await catalogue(db, fromFile);
    const madeObserved = await observed(db, fromFile);
    expect(madeObserved.columns.filter(c => c.tableName === "personal_answer_shares").map(c => c.columnName).sort()).toEqual([
      "agent_id", "answer_message_id", "answer_sha256", "created_at", "dm_room_id", "expires_at", "room_id", "share_id", "share_message_id", "thread_id", "used_at", "user_id",
    ]);
    expect(TOKEN_ENGINE_TABLES.length).toBe(32);
    expect(TOKEN_ENGINE_INDEXES.length).toBe(25);
    expect(TOKEN_ENGINE_SEQUENCES.length).toBe(2);
    expect([...madeObserved.tables].sort()).toEqual([...TOKEN_ENGINE_TABLE_NAMES].sort());
    expect([...madeObserved.sequences].sort()).toEqual([...TOKEN_ENGINE_SEQUENCES].sort());
    expect(diffSchemaSpec(madeObserved)).toEqual({
      ok: true, engineTables: 32, engineSequences: 2,
      missingTables: 0, missingColumns: 0, mismatchedColumns: 0, extraColumns: 0, missingIndexes: 0, missingSequences: 0,
    });
    // Start from the pre-browser checks. Both the upgrade and the unmodified file must match a fresh engine.
    await db.query(`alter table "${fromFile}".workspace_actions drop constraint workspace_actions_subject_kind_check,
      add constraint workspace_actions_subject_kind_check check (subject_kind in ('file', 'command', 'connector-tool'))`);
    await db.query(`alter table "${fromFile}".workspace_standing_approvals drop constraint workspace_standing_kind_check,
      add constraint workspace_standing_kind_check check (kind in ('room-save', 'computer', 'connector-tool'))`);
    await start(db, fromFile);
    await start(db, fromEngine);
    const engine = await catalogue(db, fromEngine);
    expect(engine.filter((line) => line.startsWith("relation ")).length).toBeGreaterThan(10);
    expect(await catalogue(db, fromFile)).toEqual(engine);
    expect(diffSchemaSpec(await observed(db, fromEngine))).toEqual({
      ok: true, engineTables: 32, engineSequences: 2,
      missingTables: 0, missingColumns: 0, mismatchedColumns: 0, extraColumns: 0, missingIndexes: 0, missingSequences: 0,
    });
    // The file alone made all of it: the engine's start added only each agent_core_ table's agent_id default.
    const agentDefault = (line: string) => line.startsWith("column agent_core_") && line.includes(".agent_id ");
    expect(made.filter((line) => !agentDefault(line))).toEqual(engine.filter((line) => !agentDefault(line)));
  });

  it("marks createOnStart exactly the columns the engine's start adds to an older table, alone or together", async () => {
    if (pool === undefined) throw new Error("no test database");
    const strict = { ok: true, engineTables: 32, engineSequences: 2, missingTables: 0, missingColumns: 0, mismatchedColumns: 0, extraColumns: 0, missingIndexes: 0, missingSequences: 0 };
    const marked = TOKEN_ENGINE_TABLES.flatMap((t) => t.columns.filter((c) => c.createOnStart === true).map((c) => [t.name, c.name] as const));

    // Every marked column absent, as on tables an older release made: the pre-swap check lets them be, and one start
    // adds them all.
    const older = await schemaFromFile(pool, "older");
    for (const [table, column] of marked) await pool.query(`alter table "${older}"."${table}" drop column "${column}"`);
    expect(diffSchemaSpec(await observed(pool, older), { allowCreateOnStart: true })).toEqual(strict);
    expect(diffSchemaSpec(await observed(pool, older))).toMatchObject({ ok: false, missingColumns: marked.length });
    await start(pool, older);
    expect(diffSchemaSpec(await observed(pool, older))).toEqual(strict);

    // Each column dropped alone, in a transaction then rolled back, since the check lets a marked one be absent alone.
    // A marked column: one start mends the schema, so the strict check passes. Any other: the start does not add it
    // back, or the check would refuse a database the engine would mend. A start that fails mends nothing.
    const schema = await schemaFromFile(pool, "alone");
    const client = await pool.connect();
    const unmended: string[] = [];
    const added: string[] = [];
    try {
      const { db, sql } = oneConnection(client);
      for (const table of TOKEN_ENGINE_TABLES) {
        for (const column of table.columns) {
          await client.query("begin");
          try {
            await client.query(`alter table "${schema}"."${table.name}" drop column "${column.name}"`);
            const started = await startStores(db, sql, schema).then(() => true, () => false);
            if (column.createOnStart === true) {
              if (!started || !diffSchemaSpec(await observed(db, schema)).ok) unmended.push(`${table.name}.${column.name}`);
            } else if (started) {
              const { rowCount } = await client.query("select 1 from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = $3", [schema, table.name, column.name]);
              if (rowCount === 1) added.push(`${table.name}.${column.name}`);
            }
          } finally {
            await client.query("rollback");
          }
        }
      }
    } finally { client.release(true); }
    expect({ unmended, added }).toEqual({ unmended: [], added: [] });
  });

  it("attaches agent_core_owner_fence triggers to quality rollup, vote triage, and lessons tables", async () => {
    if (pool === undefined) throw new Error("no test database");
    const schema = `fence_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    schemas.push(schema);
    await pool.query(`create schema "${schema}"`);
    const owner = await acquireOwnership({ database: { connectionString: url ?? "" }, team: "schema-check", schema, settings: { checkSeconds: 1, timeoutSeconds: 5 }, log: () => undefined });
    try {
      await postgresQualityStore(pool, schema).init();
      await postgresVoteTriageStore(pool, schema).init();
      await postgresLessonsStore(pool, schema).init();
      await owner.fence();
      const { rows } = await pool.query<{ tbl: string }>(
        `select c.relname as tbl from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = $1 and t.tgname = 'agent_core_owner_fence' and c.relname = any($2::text[]) order by 1`,
        [schema, ["agent_core_lessons", "agent_core_vote_triage", "token_agent_capability_daily", "token_agent_daily_stats"]],
      );
      expect(rows.map((r) => r.tbl)).toEqual(["agent_core_lessons", "agent_core_vote_triage", "token_agent_capability_daily", "token_agent_daily_stats"]);
    } finally {
      await owner.release();
    }
  });
});
