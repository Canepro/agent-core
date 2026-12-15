import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireBackupLock,
  assertBackupRoot,
  preparePgpass,
  sha256File,
  sweepStaleDirs,
  writeFileSyncAtomic0600,
  type BackupLock,
  type EphemeralPgpass,
} from "./pg-backup-custody.ts";
import {
  assertBackupId,
  assertHostName,
  assertKubeName,
  assertPgIdentifier,
  assertSchemaName,
  assertTargetLabel,
  assertUuid,
  emitReceipt,
  installSafeExitHandlers,
  PgDeployError,
  schemaTag,
  type BackupManifest,
  type ReceiptPhase,
} from "./pg-backup-receipt.ts";
import { pruneOldBackups, runDirectSnapshotBackup, runKubectlSnapshotBackup, type SnapshotMetadata } from "./pg-backup-snapshot.ts";
import {
  inspectArchiveToc,
  PG_DOCKER_IMAGE,
  resolvePgClient,
  type DirectConn,
  type KubectlConn,
  type PgClientKind,
  type TransportKind,
} from "./pg-client.ts";

// Snapshot-consistent custom-format Postgres backup runner (ADR 0077).
// Isolates pgpass in .cred-<uuid>/, unlinks before rename, and asserts exact 3 bundle files (R4-P3-3).

export interface PgBackupOptions {
  readonly transport: TransportKind;
  readonly pgClient: PgClientKind;
  readonly backupRoot: string;
  readonly target: string;
  readonly schema: string;
  readonly backupId?: string | undefined;
  readonly operationId?: string | undefined;
  readonly engineRelease: string;
  readonly keep: number;
  readonly skipPrune?: boolean | undefined;
  readonly timeoutMs: number;
  readonly direct?: DirectConn | undefined;
  readonly kubectl?: KubectlConn | undefined;
  readonly heldLock?: BackupLock | undefined;
}

export interface PgBackupResult {
  readonly backupId: string;
  readonly bundleDir: string;
  readonly manifest: BackupManifest;
  readonly pruned: number;
}

export function generateBackupId(now = new Date()): string {
  const iso = now.toISOString().replaceAll("-", "").replaceAll(":", "").slice(0, 15) + "Z";
  return `${iso}-${randomBytes(4).toString("hex")}`;
}

export function parseBackupArgs(argv: readonly string[]): PgBackupOptions {
  let transport: TransportKind = "direct";
  let pgClient: PgClientKind = "auto";
  let backupRoot = "";
  let target = "";
  let schema = "agent_memory";
  let backupId: string | undefined;
  let operationId: string | undefined;
  let engineRelease = "unknown";
  let keep = 14;
  let skipPrune = false;
  let timeoutMs = 300_000;
  let host = "127.0.0.1";
  let port = 5432;
  let database = "agent_core";
  let user = "agent_core";
  let passwordFile = "";
  let namespace = "";
  let pod = "agent-core-engine-postgres-0";

  for (const arg of argv) {
    if (arg.startsWith("--transport=")) {
      const v = arg.slice("--transport=".length);
      if (v !== "direct" && v !== "kubectl-exec") throw new PgDeployError("usage", "preflight", "refused");
      transport = v;
    } else if (arg.startsWith("--pg-client=")) {
      const v = arg.slice("--pg-client=".length);
      if (v !== "auto" && v !== "host" && v !== "docker") throw new PgDeployError("usage", "preflight", "refused");
      pgClient = v;
    } else if (arg.startsWith("--backup-root=")) { backupRoot = arg.slice("--backup-root=".length); }
    else if (arg.startsWith("--target=")) { target = arg.slice("--target=".length); }
    else if (arg.startsWith("--schema=")) { schema = arg.slice("--schema=".length); }
    else if (arg.startsWith("--backup-id=")) { backupId = arg.slice("--backup-id=".length); }
    else if (arg.startsWith("--operation-id=")) { operationId = arg.slice("--operation-id=".length); }
    else if (arg.startsWith("--engine-release=")) { engineRelease = arg.slice("--engine-release=".length); }
    else if (arg.startsWith("--keep=")) {
      const n = Number(arg.slice("--keep=".length));
      if (!Number.isSafeInteger(n) || n < 1 || n > 3650) throw new PgDeployError("usage", "preflight", "refused");
      keep = n;
    } else if (arg === "--skip-prune") { skipPrune = true; }
    else if (arg.startsWith("--timeout-ms=")) {
      const n = Number(arg.slice("--timeout-ms=".length));
      if (!Number.isSafeInteger(n) || n < 5000 || n > 3_600_000) throw new PgDeployError("usage", "preflight", "refused");
      timeoutMs = n;
    } else if (arg.startsWith("--host=")) { host = arg.slice("--host=".length); }
    else if (arg.startsWith("--port=")) {
      const n = Number(arg.slice("--port=".length));
      if (!Number.isSafeInteger(n) || n < 1 || n > 65535) throw new PgDeployError("usage", "preflight", "refused");
      port = n;
    } else if (arg.startsWith("--database=")) { database = arg.slice("--database=".length); }
    else if (arg.startsWith("--user=")) { user = arg.slice("--user=".length); }
    else if (arg.startsWith("--password-file=")) { passwordFile = arg.slice("--password-file=".length); }
    else if (arg.startsWith("--namespace=")) { namespace = arg.slice("--namespace=".length); }
    else if (arg.startsWith("--pod=")) { pod = arg.slice("--pod=".length); }
    else { throw new PgDeployError("usage", "preflight", "refused"); }
  }
  if (backupRoot === "" || target === "") throw new PgDeployError("usage", "preflight", "refused");
  if (transport === "direct" && passwordFile === "") throw new PgDeployError("usage", "preflight", "refused");
  if (transport === "kubectl-exec" && namespace === "") throw new PgDeployError("usage", "preflight", "refused");
  const validDatabase = assertPgIdentifier(database);
  const validUser = assertPgIdentifier(user);
  return {
    transport, pgClient, backupRoot,
    target: assertTargetLabel(target),
    schema: assertSchemaName(schema),
    backupId: backupId === undefined ? undefined : assertBackupId(backupId),
    operationId: operationId === undefined ? undefined : assertUuid(operationId),
    engineRelease, keep, skipPrune, timeoutMs,
    direct: transport === "direct" ? { host: assertHostName(host), port, database: validDatabase, user: validUser, passwordFile } : undefined,
    kubectl: transport === "kubectl-exec" ? { namespace: assertKubeName(namespace), pod: assertKubeName(pod), database: validDatabase, user: validUser } : undefined,
  };
}

/** Runs a fenced, snapshot-consistent Postgres backup and publishes an exact 3-entry mode-0600 bundle. */
export async function runPgBackup(options: PgBackupOptions): Promise<PgBackupResult> {
  const startedAt = Date.now();
  const operationId = options.operationId === undefined ? randomUUID() : assertUuid(options.operationId);
  const target = assertTargetLabel(options.target);
  const schema = assertSchemaName(options.schema);
  const backupId = options.backupId === undefined ? generateBackupId() : assertBackupId(options.backupId);
  const tag = schemaTag(schema);
  const failed = (error: unknown, at: ReceiptPhase): PgDeployError => {
    const err = error instanceof PgDeployError ? error : new PgDeployError("pg-tool-error", at, "failed");
    emitReceipt({
      event: "database-backup", operationId, phase: err.phase, result: err.result, target,
      schemaTag: tag, backupId, exitClass: err.exitClass, durationMs: Date.now() - startedAt,
    });
    return err;
  };
  // O-1: an unsafe backup root or a held lock fails with the same receipt as every later failure.
  let root: string;
  let lock: BackupLock;
  try {
    root = assertBackupRoot(options.backupRoot, "preflight");
    lock = options.heldLock ?? acquireBackupLock(root, "preflight");
  } catch (error) {
    throw failed(error, "preflight");
  }
  const ownsLock = options.heldLock === undefined;
  let pgpass: EphemeralPgpass | undefined;
  let tmpDir: string | undefined;
  let phase: ReceiptPhase = "preflight";
  const cleanupTmpSync = (): void => {
    if (tmpDir !== undefined) {
      const dir = tmpDir;
      tmpDir = undefined;
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };
  process.on("exit", cleanupTmpSync);
  const uninstall = ownsLock ? installSafeExitHandlers({
    event: "database-backup",
    getContext: () => ({ operationId, phase, target, schemaTag: tag, backupId, startedAt, commitSent: false, verified: false }),
    onSignalOrCrashSync: () => { pgpass?.cleanup(); cleanupTmpSync(); lock.release(); },
  }) : undefined;

  try {
    if (ownsLock) sweepStaleDirs(root);
    const bundleDir = join(root, backupId);
    let exists = false;
    try { lstatSync(bundleDir); exists = true; } catch { exists = false; }
    if (exists) throw new PgDeployError("unsafe-path", "preflight", "refused");
    const clientInfo = await resolvePgClient(options.pgClient, "preflight");
    const appName = `agent-core:backup:${operationId}`;
    tmpDir = join(root, `.tmp-${randomUUID()}`);
    mkdirSync(tmpDir, { mode: 0o700 });
    const dumpPath = join(tmpDir, "schema.dump");
    const createdAtUtc = new Date().toISOString();

    let meta: SnapshotMetadata;
    phase = "dump";
    if (options.transport === "direct") {
      if (options.direct === undefined) throw new PgDeployError("usage", "preflight", "refused");
      pgpass = preparePgpass(root, options.direct.passwordFile, options.direct, "preflight");
      meta = await runDirectSnapshotBackup({
        conn: options.direct, password: pgpass.password, pgpassPath: pgpass.pgpassPath,
        clientInfo, backupRoot: root, schema, appName, dumpPath, timeoutMs: options.timeoutMs,
      });
    } else {
      if (options.kubectl === undefined) throw new PgDeployError("usage", "preflight", "refused");
      meta = await runKubectlSnapshotBackup({
        kubectl: options.kubectl, backupRoot: root, schema, appName, dumpPath, timeoutMs: options.timeoutMs,
      });
    }

    // R4-P3-3: unlink ephemeral pgpass BEFORE publishing or renaming the backup bundle.
    pgpass?.cleanup();
    pgpass = undefined;

    phase = "verify-archive";
    const { sha256, bytes } = await sha256File(dumpPath);
    await inspectArchiveToc(clientInfo, dumpPath, "verify-archive");
    const manifest: BackupManifest = {
      formatVersion: 1,
      backupId,
      createdAtUtc,
      targetLabel: target,
      schema,
      schemaTag: tag,
      engineRelease: options.engineRelease,
      postgresImageDigest: PG_DOCKER_IMAGE,
      postgresServerVersion: meta.serverVersion,
      bytes,
      sha256,
      tableCount: Object.keys(meta.tableRows).length,
      tableRows: meta.tableRows,
      sequences: meta.sequences,
      schemaCatalogueSha256: meta.schemaCatalogueSha256,
    };
    writeFileSyncAtomic0600(join(tmpDir, "schema.dump.sha256"), `${sha256}  schema.dump\n`);
    writeFileSyncAtomic0600(join(tmpDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    // R4-P3-3: assert exact 3 entries before atomic publish rename.
    const entries = readdirSync(tmpDir).sort();
    if (entries.length !== 3 || entries[0] !== "manifest.json" || entries[1] !== "schema.dump" || entries[2] !== "schema.dump.sha256") {
      throw new PgDeployError("unsafe-path", "verify-archive", "refused");
    }
    const dumpFd = openSync(dumpPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try { fsyncSync(dumpFd); } finally { closeSync(dumpFd); }
    renameSync(tmpDir, bundleDir);
    tmpDir = undefined;
    const rootFd = openSync(root, fsConstants.O_RDONLY);
    try { fsyncSync(rootFd); } finally { closeSync(rootFd); }

    const pruned = options.skipPrune === true ? 0 : pruneOldBackups(root, options.keep, backupId);
    emitReceipt({
      event: "database-backup", operationId, phase: "complete", result: "ok", target,
      schemaTag: tag, backupId, bytes, sha256, tableCount: manifest.tableCount,
      exitClass: "ok", durationMs: Date.now() - startedAt,
    });
    return { backupId, bundleDir, manifest, pruned };
  } catch (error) {
    throw failed(error, phase);
  } finally {
    process.off("exit", cleanupTmpSync);
    pgpass?.cleanup();
    cleanupTmpSync();
    if (ownsLock) lock.release();
    uninstall?.();
  }
}

export async function runPgBackupCli(argv: readonly string[]): Promise<number> {
  const startedAt = Date.now();
  const fallbackOp = randomUUID();
  try {
    await runPgBackup(parseBackupArgs(argv));
    return 0;
  } catch (error) {
    if (error instanceof PgDeployError && error.exitClass === "usage") {
      emitReceipt({
        event: "database-backup", operationId: fallbackOp, phase: "preflight", result: "refused",
        target: "unknown", schemaTag: "00000000", exitClass: "usage", durationMs: Date.now() - startedAt,
      });
      return 2;
    }
    return 1;
  }
}

const isEntry = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  process.exitCode = await runPgBackupCli(process.argv.slice(2));
}
