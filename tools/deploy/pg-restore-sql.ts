import {
  assertSchemaName,
  assertSignedBigInt,
  assertUuid,
  PgDeployError,
} from "./pg-backup-receipt.ts";

// Validated-literal SQL builders (Obs 1: zero raw $1/$2 over psql stdin), R4-P3-7 fail-closed
// cross-schema external-dependents query (mapping pg_attrdef, pg_trigger, pg_policy + NULL fail-closed),
// and R4-P3-4 abort-path pg_terminate_backend queries (ADR 0077).

export interface PreflightReport {
  readonly schemaExists: boolean;
  readonly ownsSchema: boolean;
  readonly hasUsageCreate: boolean;
  readonly hasForeignObjects: boolean;
  readonly hasExtensionObjects: boolean;
  readonly hasExternalDependents: boolean;
}

/**
 * Preflight SQL checking schema ownership, privileges, object ownership, extension dependencies,
 * and fail-closed cross-schema external dependents (`R4-P3-7`: maps `pg_attrdef`, `pg_trigger`,
 * `pg_policy` alongside `pg_class`/`pg_proc`/`pg_type`/`pg_constraint`/`pg_rewrite` and treats
 * any unmapped dependent catalog with `dn.nspname IS NULL` as external unless explicitly allowlisted).
 */
export function buildPreflightSql(schema: string): string {
  const s = assertSchemaName(schema, "preflight");
  return `
SELECT json_build_object(
  'schemaExists', EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = '${s}'),
  'ownsSchema', COALESCE((SELECT pg_get_userbyid(nspowner) = current_user FROM pg_namespace WHERE nspname = '${s}'), false),
  'hasUsageCreate', CASE WHEN EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = '${s}')
    THEN has_schema_privilege(current_user, '${s}', 'USAGE,CREATE') ELSE false END,
  'hasForeignObjects', (
    EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${s}' AND pg_get_userbyid(c.relowner) <> current_user)
    OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = '${s}' AND pg_get_userbyid(p.proowner) <> current_user)
    OR EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = '${s}' AND t.typtype <> 'b' AND pg_get_userbyid(t.typowner) <> current_user)
  ),
  'hasExtensionObjects', EXISTS (
    SELECT 1 FROM pg_depend d
    LEFT JOIN pg_class c ON d.classid = 'pg_class'::regclass AND d.objid = c.oid
    LEFT JOIN pg_proc p ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid
    LEFT JOIN pg_type t ON d.classid = 'pg_type'::regclass AND d.objid = t.oid
    JOIN pg_namespace n ON n.oid = COALESCE(c.relnamespace, p.pronamespace, t.typnamespace)
    WHERE d.deptype = 'e' AND n.nspname = '${s}'
  ),
  'hasExternalDependents', (
    EXISTS (
      SELECT 1 FROM pg_depend d
      LEFT JOIN pg_class rc ON d.refclassid = 'pg_class'::regclass AND d.refobjid = rc.oid
      LEFT JOIN pg_proc rp ON d.refclassid = 'pg_proc'::regclass AND d.refobjid = rp.oid
      LEFT JOIN pg_type rt ON d.refclassid = 'pg_type'::regclass AND d.refobjid = rt.oid
      LEFT JOIN pg_constraint rcon ON d.refclassid = 'pg_constraint'::regclass AND d.refobjid = rcon.oid
      LEFT JOIN pg_rewrite rrw ON d.refclassid = 'pg_rewrite'::regclass AND d.refobjid = rrw.oid
      LEFT JOIN pg_class rrwc ON rrwc.oid = rrw.ev_class
      JOIN pg_namespace rn ON rn.oid = COALESCE(rc.relnamespace, rp.pronamespace, rt.typnamespace, rcon.connamespace, rrwc.relnamespace)
      LEFT JOIN pg_class dc ON d.classid = 'pg_class'::regclass AND d.objid = dc.oid
      LEFT JOIN pg_proc dp ON d.classid = 'pg_proc'::regclass AND d.objid = dp.oid
      LEFT JOIN pg_type dt ON d.classid = 'pg_type'::regclass AND d.objid = dt.oid
      LEFT JOIN pg_constraint dcon ON d.classid = 'pg_constraint'::regclass AND d.objid = dcon.oid
      LEFT JOIN pg_rewrite drw ON d.classid = 'pg_rewrite'::regclass AND d.objid = drw.oid
      LEFT JOIN pg_class drwc ON drwc.oid = drw.ev_class
      LEFT JOIN pg_attrdef dad ON d.classid = 'pg_attrdef'::regclass AND d.objid = dad.oid
      LEFT JOIN pg_class dadc ON dadc.oid = dad.adrelid
      LEFT JOIN pg_trigger dtg ON d.classid = 'pg_trigger'::regclass AND d.objid = dtg.oid
      LEFT JOIN pg_class dtgc ON dtgc.oid = dtg.tgrelid
      LEFT JOIN pg_policy dpol ON d.classid = 'pg_policy'::regclass AND d.objid = dpol.oid
      LEFT JOIN pg_class dpolc ON dpolc.oid = dpol.polrelid
      LEFT JOIN pg_namespace dn ON dn.oid = COALESCE(
        dc.relnamespace, dp.pronamespace, dt.typnamespace, dcon.connamespace,
        drwc.relnamespace, dadc.relnamespace, dtgc.relnamespace, dpolc.relnamespace
      )
      WHERE d.deptype IN ('n', 'a', 'i')
        AND rn.nspname = '${s}'
        AND (dn.nspname IS NULL OR dn.nspname <> '${s}')
        AND NOT (dn.nspname IS NOT DISTINCT FROM 'pg_toast' AND d.deptype = 'i')
    )
    OR EXISTS (
      SELECT 1 FROM pg_depend d
      JOIN pg_namespace n ON n.oid = d.refobjid
      WHERE d.refclassid = 'pg_namespace'::regclass
        AND n.nspname = '${s}'
        AND d.classid NOT IN ('pg_class'::regclass, 'pg_proc'::regclass, 'pg_type'::regclass)
    )
  )
)::text;`;
}

/** Three-check multi-role quiesce SQL excluding both current session and `<fencePid>`. */
export function buildQuiesceSql(schema: string, lockKey: string, fencePid: number): string {
  const s = assertSchemaName(schema, "quiesce");
  const k = String(assertSignedBigInt(lockKey, "quiesce"));
  if (!Number.isSafeInteger(fencePid) || fencePid <= 0) throw new PgDeployError("pg-tool-error", "quiesce", "failed");
  return `
SELECT json_build_object(
  'sessions', (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND usename = current_user AND pid NOT IN (pg_backend_pid(), ${fencePid})),
  'relationLocks', (SELECT count(*)::int FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE l.locktype = 'relation' AND n.nspname = '${s}' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND l.pid NOT IN (pg_backend_pid(), ${fencePid})),
  'advisoryLocks', (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = ${k}::bigint AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND pid NOT IN (pg_backend_pid(), ${fencePid}))
)::text;`;
}

/** Builds `DROP ... IF EXISTS ... CASCADE;` query for `per-object` restore strategy. */
export function buildPerObjectDropsQuerySql(schema: string): string {
  const s = assertSchemaName(schema, "restore");
  return `
SELECT stmt FROM (
  SELECT 1 AS ord, format('DROP MATERIALIZED VIEW IF EXISTS %I.%I CASCADE;', n.nspname, c.relname) AS stmt
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${s}' AND c.relkind = 'm' AND pg_get_userbyid(c.relowner) = current_user
  UNION ALL SELECT 2, format('DROP VIEW IF EXISTS %I.%I CASCADE;', n.nspname, c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${s}' AND c.relkind = 'v' AND pg_get_userbyid(c.relowner) = current_user
  UNION ALL SELECT 3, format('DROP TABLE IF EXISTS %I.%I CASCADE;', n.nspname, c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${s}' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) = current_user
  UNION ALL SELECT 4, format('DROP SEQUENCE IF EXISTS %I.%I CASCADE;', n.nspname, c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${s}' AND c.relkind = 'S' AND pg_get_userbyid(c.relowner) = current_user
  UNION ALL SELECT 5, format('DROP FUNCTION IF EXISTS %I.%I(%s) CASCADE;', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = '${s}' AND pg_get_userbyid(p.proowner) = current_user
  UNION ALL SELECT 6, format('DROP TYPE IF EXISTS %I.%I CASCADE;', n.nspname, t.typname)
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = '${s}' AND t.typtype IN ('e', 'd', 'r') AND pg_get_userbyid(t.typowner) = current_user
) q ORDER BY ord, stmt;`;
}

/** In-transaction DB fence assertion block run both before `DROP` and right before `COMMIT;` (`R4-P3-5`). */
export function buildFenceAssertDoSql(lockKey: string, operationId: string): string {
  const k = String(assertSignedBigInt(lockKey, "restore"));
  const op = assertUuid(operationId, "restore");
  return (
    `DO $$ BEGIN IF NOT EXISTS (` +
    `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid ` +
    `WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1 ` +
    `AND ((l.classid::bigint << 32) | l.objid::bigint) = ${k}::bigint ` +
    `AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database()) ` +
    `AND a.application_name = 'agent-core:restore-fence:${op}'` +
    `) THEN RAISE EXCEPTION 'restore-fence-lost'; END IF; END $$;`
  );
}

/** R4-P3-4: terminates lingering restore/fence backends owned by `current_user` on abort paths. */
export function buildTerminateBackendsSql(operationId: string, includeFence: boolean): string {
  const op = assertUuid(operationId, "restore");
  const names = includeFence
    ? `'agent-core:restore:${op}', 'agent-core:restore-fence:${op}'`
    : `'agent-core:restore:${op}'`;
  return (
    `SELECT count(*)::int FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity ` +
    `WHERE usename = current_user AND pid <> pg_backend_pid() AND application_name IN (${names})) t;`
  );
}

/** Probes whether any restore/fence backend for `operationId` remains active in `pg_stat_activity`. */
export function buildProbeBackendsSql(operationId: string, includeFence: boolean): string {
  const op = assertUuid(operationId, "restore");
  const names = includeFence
    ? `'agent-core:restore:${op}', 'agent-core:restore-fence:${op}'`
    : `'agent-core:restore:${op}'`;
  return `SELECT count(*)::int FROM pg_stat_activity WHERE usename = current_user AND application_name IN (${names});`;
}
