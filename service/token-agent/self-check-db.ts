import pg from "pg";
import type { Config } from "../config.ts";
import { classifyError } from "../failures.ts";
import { ownershipKey, sessionName } from "../ownership.ts";
import type { BrowserOnlineIsolationState, IsolationLevel, RunnerReason } from "../sandbox-runner/protocol.ts";
import type { InternetMode } from "../workspace/egress-policy.ts";
import { diffSchemaSpec, type ObservedColumn, TOKEN_ENGINE_SEQUENCES, TOKEN_ENGINE_TABLE_NAMES } from "./schema-spec.ts";
import { identifier } from "./state.ts";

// Read-only PostgreSQL verification for `service/token-agent/self-check.ts`.
// Opens a single `default_transaction_read_only=on` session with bounded retry
// (fresh `pg.Client` per attempt) and never invokes `pg_*advisory_lock*` or DDL.

export type SelfCheckMode = "pre-cutover" | "post-restore" | "compose";
export type CheckStatus = "ok" | "degraded" | "fail" | "skipped";

export interface CheckResult {
  readonly name: string;
  readonly status: CheckStatus;
  readonly reason?: string | undefined;
  readonly setting?: string | undefined;
  /** Every setting a setting refusal names, when it names more than `setting` alone (setting-error.ts refusalFields). */
  readonly settings?: readonly string[] | undefined;
  readonly errorClass?: string | undefined;
  readonly errorCode?: string | undefined;
  readonly durationMs: number;
  readonly counts?: Readonly<Record<string, number | string>> | undefined;
  /** Step 8 only: the sandbox runner's readiness in fixed fields, never a path, an id or a secret. */
  readonly sandbox?: SandboxReadiness | undefined;
}

/**
 * What the runner's doctor said, or why it could not say it. `isolation` is absent when no report arrived; then
 * `doctorReason` is the transport's fixed reason. Optional fields are omitted when the runner did not report them so
 * callers can tell an older or partial report from an explicit disabled or unavailable value.
 */
export interface SandboxReadiness {
  readonly isolation?: IsolationLevel | undefined;
  readonly doctorReason?: RunnerReason | undefined;
  readonly runtimeFingerprintOk?: boolean | undefined;
  readonly workspaceMountOk?: boolean | undefined;
  readonly workspaceQuotaBacked?: boolean | undefined;
  readonly internetCeiling?: InternetMode | undefined;
  readonly egress?: boolean | undefined;
  readonly browser?: boolean | undefined;
  readonly browserOnlineIsolationState?: BrowserOnlineIsolationState | undefined;
}

export interface PostgresCheckOptions {
  readonly database: Config["database"];
  readonly schema: string;
  readonly team: string;
  readonly mode: SelfCheckMode;
  readonly allowFreshDb: boolean;
  readonly expectRestoreFence?: string | undefined;
  /** After the swap: the new engine has started, so every createOnStart object must be there (`--expect-started`). */
  readonly expectStarted?: boolean | undefined;
  readonly allAgentsZeroRetention?: boolean | undefined;
  readonly deadlineAt: number;
}

const TRANSIENT_CODES = new Set(["ECONNREFUSED", "EAI_AGAIN", "57P03"]);
const ENGINE_TABLES = new Set<string>(TOKEN_ENGINE_TABLE_NAMES);
const ENGINE_SEQUENCES = new Set<string>(TOKEN_ENGINE_SEQUENCES);
const RETRY_DELAY_MS = 500;
const MIN_PG_VERSION = 140_000;

/** Stable 8-hex schema tag derived identically to `service/ownership.ts` (never leaks the raw schema name). */
export function schemaTagOf(schema: string): string {
  return sessionName(schema, "0", "service").split(":")[2] ?? "";
}

function isTransientConnectError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function errorFields(error: unknown): { errorClass?: string; errorCode?: string } {
  const { errorClass, errorCode } = classifyError(error).log;
  return { ...(typeof errorClass === "string" ? { errorClass } : {}), ...(typeof errorCode === "string" ? { errorCode } : {}) };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A read-only session with bounded retry, as Step 4 opens it; also used by the admin-state check. */
export async function connectWithRetry(
  options: Pick<PostgresCheckOptions, "database" | "deadlineAt">,
  tag: string,
): Promise<{ client: pg.Client; attempts: number } | { error: unknown; attempts: number }> {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const boundMs = Math.min(5000, Math.max(100, options.deadlineAt - Date.now()));
    let client: pg.Client | undefined;
    try {
      client = new pg.Client({
        ...options.database,
        application_name: `agent-core:self-check:${tag}`,
        connectionTimeoutMillis: boundMs,
        query_timeout: boundMs,
        options: "-c default_transaction_read_only=on -c statement_timeout=5000",
      });
      client.on("error", () => undefined);
      await client.connect();
      return { client, attempts };
    } catch (error) {
      if (client !== undefined) await client.end().catch(() => undefined);
      if (!isTransientConnectError(error) || options.deadlineAt - Date.now() <= RETRY_DELAY_MS) return { error, attempts };
      await sleep(RETRY_DELAY_MS);
    }
  }
}

/** Runs Step 4 read-only PostgreSQL verification without taking locks or executing DDL. */
export async function checkPostgres(options: PostgresCheckOptions): Promise<CheckResult> {
  const startedAt = Date.now();
  const s = identifier(options.schema);
  const done = (status: CheckStatus, extra: { reason?: string; error?: unknown; counts?: Record<string, number | string> } = {}): CheckResult => ({
    name: "postgres", status, durationMs: Date.now() - startedAt,
    ...(extra.reason === undefined ? {} : { reason: extra.reason }),
    ...(extra.error === undefined ? {} : errorFields(extra.error)),
    ...(extra.counts === undefined ? {} : { counts: extra.counts }),
  });

  const opened = await connectWithRetry(options, schemaTagOf(options.schema));
  if ("error" in opened) return done("fail", { reason: "db-unreachable", error: opened.error, counts: { connectAttempts: opened.attempts } });
  const { client, attempts: connectAttempts } = opened;
  const query = (text: string, values?: unknown[]) => client.query<Record<string, unknown>>(text, values);
  try {
    const ver = await query("select 1 as ok, current_setting('server_version_num')::int as version_num");
    const versionNum = Number(ver.rows[0]?.["version_num"] ?? 0);
    if (ver.rows[0]?.["ok"] !== 1 || versionNum < MIN_PG_VERSION) return done("fail", { reason: "db-version-unsupported", counts: { connectAttempts, versionNum } });

    const roleRes = await query(
      "select rolsuper, rolcreatedb, rolcreaterole, has_database_privilege(current_user, current_database(), 'CONNECT,CREATE,TEMPORARY') as db_privs from pg_roles where rolname = current_user",
    );
    const role = roleRes.rows[0];
    if (role === undefined || role["rolsuper"] === true || role["rolcreatedb"] === true || role["rolcreaterole"] === true) return done("fail", { reason: "db-role-superuser", counts: { connectAttempts } });
    if (role["db_privs"] !== true) return done("fail", { reason: "db-privilege-missing", counts: { connectAttempts } });

    const nsRes = await query(
      "select pg_get_userbyid(nspowner) = current_user as is_owner, has_schema_privilege(current_user, oid, 'USAGE,CREATE') as has_privs from pg_namespace where nspname = $1",
      [options.schema],
    );
    const ns = nsRes.rows[0];
    if (ns === undefined) return done("fail", { reason: "schema-missing", counts: { connectAttempts } });
    const isOwner = ns["is_owner"] === true;
    if (!isOwner && ns["has_privs"] !== true) return done("fail", { reason: "schema-privilege-missing", counts: { connectAttempts } });
    const degradedReason = isOwner ? undefined : "schema-non-owner";

    const regRes = await query(
      "select to_regclass($1) is not null as identity, to_regclass($2) is not null as owner",
      [`${s}.agent_core_identity`, `${s}.agent_core_owner`],
    );
    let identityTeam: string | undefined;
    if (regRes.rows[0]?.["identity"] === true) {
      const idRes = await query(`select team from ${s}.agent_core_identity where id = 1`);
      const rawTeam = idRes.rows[0]?.["team"];
      identityTeam = typeof rawTeam === "string" ? rawTeam : undefined;
      if (identityTeam !== undefined && identityTeam !== options.team) return done("fail", { reason: "schema-team-mismatch", counts: { connectAttempts } });
    }
    let ownerRows = 0;
    if (regRes.rows[0]?.["owner"] === true) {
      const ownRes = await query(`select count(*)::int as cnt from ${s}.agent_core_owner`);
      ownerRows = Number(ownRes.rows[0]?.["cnt"] ?? 0);
      if (ownerRows > 0 && identityTeam === undefined) return done("fail", { reason: "schema-identity-missing", counts: { connectAttempts } });
    }

    const lockRes = await query(
      `select l.granted, a.application_name as app_name from pg_locks l left join pg_stat_activity a on a.pid = l.pid
        where l.locktype = 'advisory' and l.objsubid = 1 and ((l.classid::bigint << 32) | l.objid::bigint) = $1::bigint
          and l.database = (select oid from pg_database where datname = current_database())`,
      [ownershipKey(options.schema)],
    );
    const lockHeld = lockRes.rows.some((row) => row["granted"] === true) ? 1 : 0;
    if (options.mode === "post-restore") {
      if (options.expectRestoreFence !== undefined) {
        const expected = `agent-core:restore-fence:${options.expectRestoreFence}`;
        if (lockHeld === 0) return done("fail", { reason: "restore-fence-missing", counts: { lockHeld: 0, connectAttempts } });
        const first = lockRes.rows[0];
        if (lockRes.rows.length !== 1 || first?.["granted"] !== true || first["app_name"] !== expected) {
          return done("fail", { reason: "writer-lock-held", counts: { lockHeld, connectAttempts } });
        }
      } else if (lockHeld === 1) {
        return done("fail", { reason: "writer-lock-held", counts: { lockHeld: 1, connectAttempts } });
      }
    }

    const relRes = await query(
      "select c.relname as name, c.relkind::text as kind, pg_has_role(current_user, c.relowner, 'USAGE') as is_owner from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind in ('r', 'p', 'S')",
      [options.schema],
    );
    const tables = new Set<string>();
    const sequences = new Set<string>();
    let nonOwnedRelation = false;
    for (const row of relRes.rows) {
      const name = typeof row["name"] === "string" ? row["name"] : "";
      const owned = row["is_owner"] === true;
      if (row["kind"] === "S") {
        sequences.add(name);
        if (ENGINE_SEQUENCES.has(name) && !owned) nonOwnedRelation = true;
      } else {
        tables.add(name);
        if ((ENGINE_TABLES.has(name) || name.startsWith("mastra_")) && !owned) nonOwnedRelation = true;
      }
    }
    const procRes = await query(
      "select coalesce(bool_and(pg_has_role(current_user, p.proowner, 'USAGE')), true) as ok from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = $1 and p.proname in ('agent_core_owner_fence', 'agent_core_owner_check')",
      [options.schema],
    );
    const procOwned = procRes.rows[0]?.["ok"] === true;
    const mastraTables = [...tables].filter((name) => name.startsWith("mastra_"));
    if (options.allowFreshDb && TOKEN_ENGINE_TABLE_NAMES.every((name) => !tables.has(name))) {
      const freshCounts = { schemaState: "fresh", engineTables: 0, engineSequences: 0, mastraTables: mastraTables.length, lockHeld, connectAttempts };
      if (nonOwnedRelation || !procOwned) return done("fail", { reason: "db-privilege-missing", counts: freshCounts });
      return done(degradedReason === undefined ? "ok" : "degraded", {
        ...(degradedReason === undefined ? {} : { reason: degradedReason }),
        counts: freshCounts,
      });
    }

    const colRes = await query(
      "select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = $1",
      [options.schema],
    );
    const idxRes = await query(
      "select tablename as table_name, indexname as index_name from pg_indexes where schemaname = $1",
      [options.schema],
    );
    const columns: ObservedColumn[] = colRes.rows.map((r) => ({
      tableName: typeof r["table_name"] === "string" ? r["table_name"] : "",
      columnName: typeof r["column_name"] === "string" ? r["column_name"] : "",
      dataType: typeof r["data_type"] === "string" ? r["data_type"] : "",
      nullable: r["is_nullable"] === "YES",
      columnDefault: typeof r["column_default"] === "string" ? r["column_default"] : null,
    }));
    // Every mode, including post-restore of a pre-ADR-0078 backup, may lack the createOnStart objects on an
    // active schema: the engine creates them at its start. A fresh schema (no owner rows) stays strict, and so does a
    // check after the swap (expectStarted), which proves the new engine's start made them.
    const allowCreateOnStart = ownerRows > 0 && options.expectStarted !== true;
    const diff = diffSchemaSpec({
      tables, columns, sequences,
      indexes: idxRes.rows.map((r) => ({
        tableName: typeof r["table_name"] === "string" ? r["table_name"] : "",
        indexName: typeof r["index_name"] === "string" ? r["index_name"] : "",
      })),
    }, { allowCreateOnStart });
    if (!diff.ok) {
      return done("fail", {
        reason: "schema-drift",
        counts: {
          engineTables: diff.engineTables, engineSequences: diff.engineSequences, mastraTables: mastraTables.length,
          missingTables: diff.missingTables, missingColumns: diff.missingColumns, mismatchedColumns: diff.mismatchedColumns,
          extraColumns: diff.extraColumns, missingIndexes: diff.missingIndexes, missingSequences: diff.missingSequences, lockHeld, connectAttempts,
        },
      });
    }

    const tPriv = await query(
      "select coalesce(bool_and(has_table_privilege(current_user, format('%I.%I', $1::text, t), 'SELECT,INSERT,UPDATE,DELETE')), true) as ok from unnest($2::text[]) as t",
      [options.schema, TOKEN_ENGINE_TABLE_NAMES.filter((name) => tables.has(name))],
    );
    const sPriv = await query(
      "select bool_and(has_sequence_privilege(current_user, format('%I.%I', $1::text, seq), 'USAGE,SELECT,UPDATE')) as ok from unnest($2::text[]) as seq",
      [options.schema, [...TOKEN_ENGINE_SEQUENCES]],
    );
    const baseCounts = { engineTables: diff.engineTables, engineSequences: diff.engineSequences, mastraTables: mastraTables.length, lockHeld, connectAttempts };
    if (tPriv.rows[0]?.["ok"] !== true || sPriv.rows[0]?.["ok"] !== true || nonOwnedRelation || !procOwned) {
      return done("fail", { reason: "db-privilege-missing", counts: baseCounts });
    }

    const allowEmptyMastra = options.mode === "post-restore" && options.allAgentsZeroRetention === true && mastraTables.length === 0;
    const requireMastra = ownerRows > 0 || (options.mode === "post-restore" && !allowEmptyMastra);
    if (requireMastra && (!tables.has("mastra_threads") || !tables.has("mastra_messages"))) return done("fail", { reason: "schema-drift", counts: baseCounts });

    return done(degradedReason === undefined ? "ok" : "degraded", {
      ...(degradedReason === undefined ? {} : { reason: degradedReason }),
      counts: baseCounts,
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return done("fail", { reason: code === "42501" ? "db-privilege-missing" : "db-query-failed", error, counts: { connectAttempts } });
  } finally {
    await client.end().catch(() => undefined);
  }
}
