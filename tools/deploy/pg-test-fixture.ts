import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { ownershipKey } from "../../service/ownership.ts";
import type { DirectConn } from "./pg-client.ts";

// Shared live-Postgres test fixture for backup/restore boundary tests (non-superuser role isolation).
// `dbUrl` names the calling test file's own database (service/test/own-database.ts). The fixture grants
// and revokes on that database, which rewrites its one pg_database row; test files run side by side, and
// two of them granting on the same database at once fail with "tuple concurrently updated".

const schemaSql = readFileSync(resolve(import.meta.dirname, "../../deploy/shared-postgres/schema.sql"), "utf8");

export interface LivePgFixture {
  readonly schema: string;
  readonly role: string;
  readonly password: string;
  readonly backupRoot: string;
  readonly workDir: string;
  readonly direct: DirectConn;
  readonly selfCheckOk: string;
  readonly selfCheckFail: string;
  connectRole(): Promise<pg.Client>;
  cleanup(): Promise<void>;
}

export function parseDbUrl(url: string): { host: string; port: number; database: string; user: string; password: string } {
  const u = new URL(url);
  return {
    host: u.hostname || "127.0.0.1",
    port: u.port === "" ? 5432 : Number(u.port),
    database: u.pathname.replace(/^\//, ""),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

export async function createLivePgFixture(
  adminPool: pg.Pool,
  dbUrl: string,
  opts: { readonly schemaOwnedByAdmin?: boolean | undefined } = {},
): Promise<LivePgFixture> {
  const suffix = randomBytes(4).toString("hex");
  const schema = `pgbr_${suffix}`;
  const role = `pgbr_role_${suffix}`;
  const password = `SynthPw_${randomBytes(12).toString("hex")}`;
  const parsed = parseDbUrl(dbUrl);

  const workDir = mkdtempSync(join(tmpdir(), `pgbr-${suffix}-`));
  chmodSync(workDir, 0o700);
  const backupRoot = join(workDir, "backups");
  mkdirSync(backupRoot, { mode: 0o700 });
  const passwordFile = join(workDir, "runtime.pw");
  writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
  chmodSync(passwordFile, 0o600);

  await adminPool.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  await adminPool.query(`GRANT CONNECT, CREATE, TEMPORARY ON DATABASE "${parsed.database}" TO "${role}"`);
  if (opts.schemaOwnedByAdmin === true) {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    await adminPool.query(`GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${role}"`);
  } else {
    await adminPool.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${role}"`);
  }

  const direct: DirectConn = {
    host: parsed.host,
    port: parsed.port,
    database: parsed.database,
    user: role,
    passwordFile,
  };

  const connectRole = async (): Promise<pg.Client> => {
    const c = new pg.Client({
      host: direct.host, port: direct.port, database: direct.database,
      user: direct.user, password,
    });
    await c.connect();
    return c;
  };

  // Initialize schema.sql + synthetic mastra_threads + SECURITY DEFINER owner_check as runtime role.
  const initClient = await connectRole();
  try {
    await initClient.query(`SET search_path = "${schema}"`);
    await initClient.query(schemaSql);
    await initClient.query(
      `CREATE TABLE "${schema}".mastra_threads (id text PRIMARY KEY, title text NOT NULL)`,
    );
    await initClient.query(
      `CREATE OR REPLACE FUNCTION "${schema}".agent_core_owner_check(token text) RETURNS bigint ` +
      `LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ BEGIN RETURN 1; END $$;`,
    );
    await initClient.query(`REVOKE ALL ON FUNCTION "${schema}".agent_core_owner_check(text) FROM PUBLIC`);
    await initClient.query(`INSERT INTO "${schema}".agent_core_identity (id, team) VALUES (1, 'default-seat')`);
    await initClient.query(`INSERT INTO "${schema}".agent_core_owner (id, epoch, acquisition_hash) VALUES (1, 1, 'h1')`);
  } finally {
    await initClient.end();
  }

  // Real post-restore self-check script validating --mode=post-restore --expect-restore-fence=<opId>
  // directly against pg_locks in Postgres!
  const selfCheckOk = join(workDir, "self-check-ok.mjs");
  const lockKey = ownershipKey(schema);
  const pkgAnchor = resolve(import.meta.dirname, "../../package.json");
  writeFileSync(
    selfCheckOk,
    `import { createRequire } from "node:module";
const require = createRequire(${JSON.stringify(pkgAnchor)});
const pg = require("pg");
const args = process.argv.slice(2);
const mode = args.find((a) => a.startsWith("--mode="))?.slice(7);
const fence = args.find((a) => a.startsWith("--expect-restore-fence="))?.slice(23);
if (mode !== "post-restore" || !fence) process.exit(2);
const c = new pg.Client({ host: ${JSON.stringify(direct.host)}, port: ${direct.port}, database: ${JSON.stringify(direct.database)}, user: ${JSON.stringify(role)}, password: ${JSON.stringify(password)} });
await c.connect();
try {
  const r = await c.query(
    "SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1 AND ((l.classid::bigint << 32) | l.objid::bigint) = $1::bigint AND a.application_name = $2",
    [${JSON.stringify(lockKey)}, "agent-core:restore-fence:" + fence],
  );
  const ok = r.rows[0]?.n === 1;
  if (ok) process.stdout.write(JSON.stringify({ event: "token-agent-self-check", ok: true, mode: "post-restore", durationMs: 1, checks: [] }) + "\\n");
  process.exit(ok ? 0 : 1);
} finally { await c.end(); }
`,
    { mode: 0o700 },
  );

  const selfCheckFail = join(workDir, "self-check-fail.mjs");
  writeFileSync(selfCheckFail, "process.exit(1);\n", { mode: 0o700 });

  return {
    schema, role, password, backupRoot, workDir, direct, selfCheckOk, selfCheckFail, connectRole,
    async cleanup() {
      await adminPool.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()",
        [role],
      ).catch(() => undefined);
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await adminPool.query(`REVOKE ALL ON DATABASE "${parsed.database}" FROM "${role}"`).catch(() => undefined);
      await adminPool.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}
