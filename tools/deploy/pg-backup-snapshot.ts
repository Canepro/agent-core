import { spawn } from "node:child_process";
import { constants as fsConstants, createWriteStream, lstatSync, openSync, readdirSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import {
  assertSequenceValue,
  classifyStderr,
  PgDeployError,
  type BackupManifest,
  type SequenceManifest,
} from "./pg-backup-receipt.ts";
import {
  buildCatalogueLinesSql,
  buildDirectToolCmd,
  buildKubectlExecCmd,
  catalogueHashSql,
  hashCatalogueLines,
  REPARSE_FUNCTION_SQL,
  sanitizedChildEnv,
  type DirectConn,
  type KubectlConn,
  type ResolvedPgClient,
} from "./pg-client.ts";

// Snapshot-consistent pg_export_snapshot() + pg_dump --snapshot= runner for direct and
// kubectl-exec transports, plus retainUntilUtc-aware backup pruning (ADR 0077, R4-P3-1).

export interface SnapshotMetadata {
  readonly dbSizeBytes: number;
  readonly serverVersion: string;
  readonly tableRows: Readonly<Record<string, number>>;
  readonly sequences: BackupManifest["sequences"];
  readonly schemaCatalogueSha256: string;
}

const ONE_GIB = 1024 * 1024 * 1024;
const SNAPSHOT_ID_RE = /^[0-9A-Fa-f-]+$/;
// Statement and lock timeouts from the transaction-local limits below report `timeout`. Match Postgres's message
// text, never a bare SQLSTATE: kubectl psql prints no codes, so a bare `57014` would also match a port number, and
// 57014 alone also covers a manual cancel.
const PG_TIMEOUT_RE = /canceling statement due to (?:statement|lock) timeout/;

/** Bounds the re-parse transaction's statements and lock waits by `--timeout-ms` (transaction-local). */
function reparseTimeoutsSql(timeoutMs: number): string {
  const ms = String(Math.trunc(timeoutMs));
  return `SET LOCAL statement_timeout = ${ms}; SET LOCAL lock_timeout = ${ms};`;
}

export function streamDumpToFile(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  dumpPath: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const fd = openSync(dumpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    const out = createWriteStream("", { fd, autoClose: true });
    const child = spawn(command, [...args], { shell: false, env: sanitizedChildEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    let stderrText = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
    timer.unref();
    let childCode: number | null = null;
    let childSignal: NodeJS.Signals | null = null;
    let childClosed = false; let outFinished = false; let settled = false;
    const finish = (err?: PgDeployError): void => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (err !== undefined) { rejectPromise(err); return; }
      if (childCode !== 0 || childSignal !== null) rejectPromise(new PgDeployError(classifyStderr(stderrText, timedOut), "dump", "failed"));
      else resolvePromise();
    };
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrText.length < 16_384) stderrText += chunk.toString("utf8");
    });
    child.stdout.pipe(out);
    out.on("error", () => { child.kill("SIGTERM"); finish(new PgDeployError("pg-tool-error", "dump", "failed")); });
    out.on("finish", () => { outFinished = true; if (childClosed) finish(); });
    child.on("error", () => { out.destroy(); finish(new PgDeployError("pg-tool-error", "dump", "failed")); });
    child.on("close", (code, signal) => {
      childCode = code;
      childSignal = signal;
      childClosed = true;
      if (outFinished) finish();
    });
  });
}

function assertFreeSpace(backupRoot: string, dbSizeBytes: number): void {
  const free = statfsSync(backupRoot);
  if (free.bavail * free.bsize < Math.max(ONE_GIB, 2 * dbSizeBytes)) {
    throw new PgDeployError("space-low", "preflight", "refused");
  }
}

/** Runs direct-transport snapshot-consistent backup: `pg_export_snapshot()` held open across `pg_dump --snapshot=`. */
export async function runDirectSnapshotBackup(params: {
  readonly conn: DirectConn;
  readonly password: string;
  readonly pgpassPath: string;
  readonly clientInfo: ResolvedPgClient;
  readonly backupRoot: string;
  readonly schema: string;
  readonly appName: string;
  readonly dumpPath: string;
  readonly timeoutMs: number;
}): Promise<SnapshotMetadata> {
  const { conn, password, pgpassPath, clientInfo, backupRoot, schema, appName, dumpPath, timeoutMs } = params;
  const snapClient = new pg.Client({
    host: conn.host, port: conn.port, database: conn.database, user: conn.user,
    password, application_name: appName, connectionTimeoutMillis: Math.min(timeoutMs, 15_000),
  });
  await snapClient.connect().catch((err: unknown) => {
    throw new PgDeployError(classifyStderr(err instanceof Error ? err.message : ""), "dump", "failed");
  });
  try {
    await snapClient.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snapRes = await snapClient.query<{ snap: string }>("SELECT pg_export_snapshot() AS snap");
    const snapshotId = snapRes.rows[0]?.snap ?? "";
    if (!SNAPSHOT_ID_RE.test(snapshotId)) throw new PgDeployError("pg-sql-error", "dump", "failed");

    const info = await snapClient.query<{ db_size: string; ver: string }>(
      "SELECT pg_database_size(current_database())::text AS db_size, current_setting('server_version') AS ver",
    );
    const dbSizeBytes = Number(info.rows[0]?.db_size ?? "0");
    const serverVersion = info.rows[0]?.ver ?? "unknown";
    assertFreeSpace(backupRoot, dbSizeBytes);

    const tablesRes = await snapClient.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename",
      [schema],
    );
    const tableRows: Record<string, number> = {};
    for (const row of tablesRes.rows) {
      const qIdent = `"${row.tablename.replaceAll('"', '""')}"`;
      const cnt = await snapClient.query<{ c: string }>(`SELECT count(*)::text AS c FROM "${schema}".${qIdent}`);
      tableRows[row.tablename] = Number(cnt.rows[0]?.c ?? "0");
    }
    const catRes = await snapClient.query<{ line: string }>(buildCatalogueLinesSql(schema));
    const plainCatalogueSha256 = hashCatalogueLines(catRes.rows.map((r) => r.line));

    const dumpCmd = buildDirectToolCmd(
      clientInfo,
      "pg_dump",
      [
        "-h", conn.host, "-p", String(conn.port), "-U", conn.user, "-d", conn.database,
        "--format=custom", "--compress=6", `--schema=${schema}`,
        "--no-owner", "--no-privileges", "--lock-wait-timeout=30000", `--snapshot=${snapshotId}`,
      ],
      { network: "host", pgpassPath, appName },
    );
    await streamDumpToFile(dumpCmd.command, dumpCmd.args, dumpCmd.env, dumpPath, timeoutMs);

    // Sequences are non-transactional point-in-time values used only as monotonic floors (R4-P3-1).
    const readSeq = async (name: string): Promise<SequenceManifest> => {
      const r = await snapClient.query<{ last_value: string; is_called: boolean }>(
        `SELECT last_value::text AS last_value, is_called FROM "${schema}"."${name}"`,
      );
      const first = r.rows[0];
      if (first === undefined) throw new PgDeployError("pg-sql-error", "dump", "failed");
      assertSequenceValue(first.last_value, "dump");
      return { lastValue: first.last_value, isCalled: first.is_called };
    };
    const sequences = {
      agent_core_access_ledger_id_seq: await readSeq("agent_core_access_ledger_id_seq"),
      agent_core_vote_revision: await readSeq("agent_core_vote_revision"),
    };
    await snapClient.query("COMMIT");

    // The re-parsed catalogue needs temp tables, so it runs after the read-only snapshot in a rolled-back
    // transaction. The plain catalogue is read again only after it: if it moved since the snapshot, DDL raced
    // the backup and the re-parsed hash may describe a schema the dump does not hold.
    await snapClient.query("BEGIN");
    await snapClient.query(reparseTimeoutsSql(timeoutMs));
    await snapClient.query(REPARSE_FUNCTION_SQL);
    const catalogueSha = async (reparsed: boolean): Promise<string> => hashCatalogueLines(
      (await snapClient.query<{ line: string }>(buildCatalogueLinesSql(schema, reparsed))).rows.map((r) => r.line));
    const schemaCatalogueSha256 = await catalogueSha(true);
    const plainAfter = await catalogueSha(false);
    await snapClient.query("ROLLBACK");
    if (plainAfter !== plainCatalogueSha256) throw new PgDeployError("schema-changed", "dump", "failed");
    return { dbSizeBytes, serverVersion, tableRows, sequences, schemaCatalogueSha256 };
  } catch (err: unknown) {
    if (err instanceof PgDeployError) throw err;
    const text = err instanceof Error ? `${String((err as { code?: unknown }).code)} ${err.message}` : "";
    const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
    const isTimeout = (code === "57014" || code === "55P03") && err instanceof Error && PG_TIMEOUT_RE.test(err.message);
    throw new PgDeployError(isTimeout ? "timeout" : classifyStderr(text), "dump", "failed");
  } finally {
    await snapClient.end().catch(() => undefined);
  }
}

/** Runs `kubectl-exec` snapshot-consistent backup with positional `$1` `PGAPPNAME` and zero pod `/tmp` staging. */
export async function runKubectlSnapshotBackup(params: {
  readonly kubectl: KubectlConn;
  readonly backupRoot: string;
  readonly schema: string;
  readonly appName: string;
  readonly dumpPath: string;
  readonly timeoutMs: number;
}): Promise<SnapshotMetadata> {
  const { kubectl, backupRoot, schema, appName, dumpPath, timeoutMs } = params;
  const psqlCmd = buildKubectlExecCmd(
    kubectl,
    appName,
    `exec psql -h 127.0.0.1 -XqtA -v ON_ERROR_STOP=1 -U "$2" -d "$3"`,
  );
  const psql = spawn(psqlCmd.command, [...psqlCmd.args], {
    shell: false, env: sanitizedChildEnv(psqlCmd.env), stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  let stderrText = "";
  // Complete lines wait in `lines` until read: one stdout chunk can carry several replies.
  const lines: string[] = [];
  const waiters: { readonly res: (line: string) => void; readonly rej: (err: PgDeployError) => void }[] = [];
  // Set once for the child's lifetime when psql closes or fails: later reads drain `lines`, then fail with it at once.
  let ended: PgDeployError | undefined;
  const end = (): void => {
    if (ended !== undefined) return;
    ended = new PgDeployError(PG_TIMEOUT_RE.test(stderrText) ? "timeout" : classifyStderr(stderrText), "dump", "failed");
    for (const waiter of waiters.splice(0)) waiter.rej(ended);
  };
  psql.once("close", end);
  psql.on("error", end);
  psql.stdin.on("error", () => undefined);
  psql.stderr.on("data", (c: Buffer) => { if (stderrText.length < 16_384) stderrText += c.toString("utf8"); });
  psql.stdout.on("data", (c: Buffer) => {
    buf += c.toString("utf8");
    for (;;) {
      const idx = buf.indexOf("\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      const waiter = waiters.shift();
      if (waiter === undefined) lines.push(line);
      else waiter.res(line);
    }
  });
  const nextLine = (): Promise<string> => new Promise((res, rej) => {
    const queued = lines.shift();
    if (queued !== undefined) { res(queued); return; }
    if (ended !== undefined) { rej(ended); return; }
    const waiter = {
      res: (line: string): void => { clearTimeout(t); res(line); },
      rej: (err: PgDeployError): void => { clearTimeout(t); rej(err); },
    };
    const t = setTimeout(() => {
      waiters.splice(waiters.indexOf(waiter), 1);
      psql.kill("SIGTERM");
      rej(new PgDeployError("timeout", "dump", "failed"));
    }, timeoutMs);
    t.unref();
    waiters.push(waiter);
  });

  try {
    psql.stdin.write(
      `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;\n` +
      `SELECT 'SNAP=' || pg_export_snapshot();\n` +
      `SELECT 'INFO=' || json_build_object('dbSize', pg_database_size(current_database())::text, 'ver', current_setting('server_version'))::text;\n`,
    );
    const snapLine = await nextLine();
    const snapshotId = snapLine.startsWith("SNAP=") ? snapLine.slice(5) : "";
    if (!SNAPSHOT_ID_RE.test(snapshotId)) throw new PgDeployError("pg-sql-error", "dump", "failed");
    const infoLine = await nextLine();
    const infoJson = JSON.parse(infoLine.startsWith("INFO=") ? infoLine.slice(5) : "{}") as { dbSize?: string; ver?: string };
    const dbSizeBytes = Number(infoJson.dbSize ?? "0");
    assertFreeSpace(backupRoot, dbSizeBytes);

    const dumpCmd = buildKubectlExecCmd(
      kubectl,
      appName,
      `exec pg_dump -h 127.0.0.1 -U "$2" -d "$3" --format=custom --compress=6 --schema="$4" --no-owner --no-privileges --lock-wait-timeout=30000 --snapshot="$5"`,
      [schema, snapshotId],
    );
    await streamDumpToFile(dumpCmd.command, dumpCmd.args, dumpCmd.env, dumpPath, timeoutMs);

    psql.stdin.write(
      `SELECT 'ROWS=' || coalesce((SELECT json_object_agg(tablename, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint) FROM pg_tables WHERE schemaname = '${schema}'), '{}'::json)::text;\n` +
      `SELECT 'CAT=' || ${catalogueHashSql(buildCatalogueLinesSql(schema))};\n` +
      `SELECT 'SEQ=' || json_build_object('ledger', (SELECT json_build_object('lastValue', last_value::text, 'isCalled', is_called) FROM "${schema}".agent_core_access_ledger_id_seq), 'vote', (SELECT json_build_object('lastValue', last_value::text, 'isCalled', is_called) FROM "${schema}".agent_core_vote_revision))::text;\n` +
      `COMMIT;\nBEGIN;\n${reparseTimeoutsSql(timeoutMs)}\n${REPARSE_FUNCTION_SQL}\n` +
      `SELECT 'CAT=' || ${catalogueHashSql(buildCatalogueLinesSql(schema, true))};\n` +
      `SELECT 'CAT=' || ${catalogueHashSql(buildCatalogueLinesSql(schema))};\n` +
      `ROLLBACK;\n\\q\n`,
    );
    const rowsLine = await nextLine();
    const catLine = await nextLine();
    const seqLine = await nextLine();
    const reparsedLine = await nextLine();
    const plainAfterLine = await nextLine();
    psql.stdin.end();
    const tableRows = JSON.parse(rowsLine.startsWith("ROWS=") ? rowsLine.slice(5) : "{}") as Record<string, number>;
    // Same re-parsed catalogue and DDL race check, in the same order, as the direct transport.
    if (!catLine.startsWith("CAT=") || !reparsedLine.startsWith("CAT=")) throw new PgDeployError("pg-sql-error", "dump", "failed");
    if (plainAfterLine !== catLine) throw new PgDeployError("schema-changed", "dump", "failed");
    const schemaCatalogueSha256 = reparsedLine.slice(4);
    const seqs = JSON.parse(seqLine.startsWith("SEQ=") ? seqLine.slice(4) : "{}") as {
      ledger: SequenceManifest; vote: SequenceManifest;
    };
    assertSequenceValue(seqs.ledger.lastValue, "dump");
    assertSequenceValue(seqs.vote.lastValue, "dump");
    return {
      dbSizeBytes,
      serverVersion: infoJson.ver ?? "unknown",
      tableRows,
      sequences: { agent_core_access_ledger_id_seq: seqs.ledger, agent_core_vote_revision: seqs.vote },
      schemaCatalogueSha256,
    };
  } finally {
    psql.kill("SIGTERM");
  }
}

/** Prunes older verified backups beyond `keep`, protecting latest, `protectBackupId`, manifest-less dirs, and `retainUntilUtc`. */
export function pruneOldBackups(backupRoot: string, keep: number, protectBackupId: string): number {
  const candidates: { readonly id: string; readonly createdAt: number; readonly retainUntil: number }[] = [];
  for (const name of readdirSync(backupRoot)) {
    if (name.startsWith(".") || name === "operations") continue;
    const full = join(backupRoot, name);
    try {
      const st = lstatSync(full);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      const manifestRaw: unknown = JSON.parse(readFileSync(join(full, "manifest.json"), "utf8"));
      if (typeof manifestRaw !== "object" || manifestRaw === null) continue;
      const m = manifestRaw as Record<string, unknown>;
      if (typeof m["createdAtUtc"] !== "string" || typeof m["backupId"] !== "string") continue;
      const createdAt = Date.parse(m["createdAtUtc"]);
      const retainUntil = typeof m["retainUntilUtc"] === "string" ? Date.parse(m["retainUntilUtc"]) : 0;
      if (!Number.isFinite(createdAt)) continue;
      candidates.push({ id: name, createdAt, retainUntil: Number.isFinite(retainUntil) ? retainUntil : 0 });
    } catch { /* never prune directories without a valid manifest */ }
  }
  candidates.sort((a, b) => b.createdAt - a.createdAt);
  const now = Date.now();
  let pruned = 0;
  for (let i = keep; i < candidates.length; i += 1) {
    const item = candidates[i];
    if (item === undefined || i === 0 || item.id === protectBackupId || item.retainUntil > now) continue;
    rmSync(join(backupRoot, item.id), { recursive: true, force: true });
    pruned += 1;
  }
  return pruned;
}
