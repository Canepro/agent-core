import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireBackupLock,
  assertBackupRoot,
  preparePgpass,
  sweepStaleDirs,
  type BackupLock,
  type EphemeralPgpass,
} from "./pg-backup-custody.ts";
import {
  assertBackupId,
  assertKubeName,
  assertSafetyBackupId,
  assertSchemaName,
  assertTargetLabel,
  assertUuid,
  emitReceipt,
  installSafeExitHandlers,
  ownershipKey,
  PgDeployError,
  schemaTag,
  type ReceiptPhase,
  type RestoreStrategy,
} from "./pg-backup-receipt.ts";
import { runPgBackup } from "./pg-backup.ts";
import { resolvePgClient, spawnBounded } from "./pg-client.ts";
import {
  assertNoUnresolvedOperation,
  pinSafetyManifestForLedger,
  writeOperationGeneration,
} from "./pg-operations.ts";
import { parseRestoreArgs, type PgRestoreOptions, type PgRestoreResult } from "./pg-restore-args.ts";
import { streamRestoreAndVerify, verifyTargetBundle, writePerObjectTocList } from "./pg-restore-pipe.ts";
import { runPostRestoreSelfCheck } from "./pg-restore-selfcheck.ts";
import {
  openFenceSession,
  runSqlScript,
  terminateAndProbeBackends,
  type FenceHandle,
  type SqlTarget,
} from "./pg-restore-session.ts";
import {
  buildPerObjectDropsQuerySql,
  buildPreflightSql,
  buildQuiesceSql,
  type PreflightReport,
} from "./pg-restore-sql.ts";
import { buildCaptureSql, parseCapturedState } from "./pg-restore-state.ts";

// Three-phase fenced Postgres restore runner (ADR 0077).

export { parseRestoreArgs, type PgRestoreOptions, type PgRestoreResult };

/** What a committed restore did, known once verify-db passes; every later receipt carries it, failed or not. */
interface RestoredCounts {
  readonly tableCount: number;
  readonly expiredPendingCards: number;
  readonly closedUncardedExecuting: number;
  readonly carriedRetiredTombstones: number;
  readonly carriedWithdrawnStanding: number;
  readonly carriedRoomCursors: number;
  readonly carriedEventClaims: number;
  readonly carriedSpendRows: number;
  readonly carriedLedgerRows: number;
  readonly ledgerRowsNotRestored: number;
}

async function runKubectlScale(namespace: string, replicas: 0 | 1, timeoutMs: number): Promise<void> {
  const ns = assertKubeName(namespace, replicas === 0 ? "quiesce" : "resume");
  const scale = await spawnBounded(
    "kubectl", ["-n", ns, "scale", "deployment/agent-core-engine", `--replicas=${replicas}`],
    { timeoutMs: Math.min(timeoutMs, 30_000) },
  );
  if (scale.code !== 0) throw new PgDeployError(scale.stderrClass, replicas === 0 ? "quiesce" : "resume", "failed");
  const waitArgs = replicas === 0
    ? ["-n", ns, "wait", "--for=delete", "pod", "-l", "app.kubernetes.io/name=agent-core-engine", "--timeout=90s"]
    : ["-n", ns, "rollout", "status", "deployment/agent-core-engine", "--timeout=180s"];
  const waited = await spawnBounded("kubectl", waitArgs, { timeoutMs: Math.min(timeoutMs, 190_000) });
  if (waited.code !== 0) throw new PgDeployError(waited.stderrClass, replicas === 0 ? "quiesce" : "resume", "failed");
}

/** Executes the full three-phase fenced Postgres restore with atomic verify-db and write-ahead safety. */
export async function runPgRestore(options: PgRestoreOptions): Promise<PgRestoreResult> {
  const startedAt = Date.now();
  const operationId = options.operationId === undefined ? randomUUID() : assertUuid(options.operationId);
  const backupId = options.fromSafety ? assertSafetyBackupId(options.backupId) : assertBackupId(options.backupId);
  const safetyBackupId = assertSafetyBackupId(`safety-${operationId}`);
  const target = assertTargetLabel(options.target);
  const schema = assertSchemaName(options.schema);
  const tag = schemaTag(schema);
  const lockKey = ownershipKey(schema);
  if (options.acknowledgeUnknown !== undefined) assertUuid(options.acknowledgeUnknown);
  if (options.acknowledgeFailed !== undefined) assertUuid(options.acknowledgeFailed);

  // O-1: an unsafe backup root or a held lock fails with the same receipt as every later failure.
  let root: string;
  let lock: BackupLock;
  try {
    root = assertBackupRoot(options.backupRoot, "preflight");
    lock = acquireBackupLock(root, "preflight");
  } catch (error) {
    const err = error instanceof PgDeployError ? error : new PgDeployError("pg-tool-error", "preflight", "failed");
    emitReceipt({
      event: "database-restore", operationId, phase: err.phase, result: err.result, target, schemaTag: tag,
      backupId, safetyBackupId, exitClass: err.exitClass, durationMs: Date.now() - startedAt,
    });
    throw err;
  }
  let pgpass: EphemeralPgpass | undefined;
  let fence: FenceHandle | undefined;
  let tmpListDir: string | undefined;
  let phase: ReceiptPhase = "preflight";
  let restoreStrategy: RestoreStrategy | undefined;
  let restored: RestoredCounts | undefined;
  const runState = { commitSent: false, verified: false };
  let sqlTarget: SqlTarget | undefined;

  const uninstall = installSafeExitHandlers({
    event: "database-restore",
    getContext: () => ({
      operationId, phase, target, schemaTag: tag, backupId, safetyBackupId,
      restoreStrategy, startedAt, commitSent: runState.commitSent, verified: runState.verified,
    }),
    onSignalOrCrashSync: () => {
      if (runState.commitSent && !runState.verified) {
        try { writeOperationGeneration(root, { operationId, phase, result: "unknown", exitClass: "unknown", backupId, safetyBackupId, restoreStrategy }); }
        catch { /* best-effort */ }
      }
      pgpass?.cleanup();
      fence?.forceKill();
    },
  });

  try {
    sweepStaleDirs(root);
    assertNoUnresolvedOperation(root, options.acknowledgeUnknown, options.acknowledgeFailed);
    const clientInfo = await resolvePgClient(options.pgClient, "preflight");
    const bundle = await verifyTargetBundle(join(root, backupId), schema, clientInfo);
    if (options.transport === "direct") {
      if (options.direct === undefined) throw new PgDeployError("usage", "preflight", "refused");
      pgpass = preparePgpass(root, options.direct.passwordFile, options.direct, "preflight");
    }
    sqlTarget = {
      transport: options.transport, direct: options.direct, password: pgpass?.password,
      kubectl: options.kubectl, timeoutMs: options.timeoutMs,
    };

    const preflightRaw = await runSqlScript(sqlTarget, `agent-core:preflight:${operationId}`, buildPreflightSql(schema), "preflight");
    const pf = JSON.parse(preflightRaw.trim()) as PreflightReport;
    if (pf.hasExtensionObjects) throw new PgDeployError("schema-not-owned", "preflight", "refused");
    if (pf.hasExternalDependents) throw new PgDeployError("external-dependents", "preflight", "refused");
    if (!pf.schemaExists) throw new PgDeployError("schema-not-owned", "preflight", "refused");
    if (pf.ownsSchema) restoreStrategy = "drop-schema";
    else if (pf.hasUsageCreate && !pf.hasForeignObjects) restoreStrategy = "per-object";
    else throw new PgDeployError("schema-not-owned", "preflight", "refused");

    phase = "quiesce";
    if (options.transport === "kubectl-exec" && !options.skipScale && options.kubectl !== undefined) {
      await runKubectlScale(options.kubectl.namespace, 0, options.timeoutMs);
    }
    fence = await openFenceSession(sqlTarget, operationId, lockKey);
    const quiesceRaw = await runSqlScript(sqlTarget, `agent-core:quiesce:${operationId}`, buildQuiesceSql(schema, lockKey, fence.pid), "quiesce");
    const q = JSON.parse(quiesceRaw.trim()) as { sessions: number; relationLocks: number; advisoryLocks: number };
    if (q.sessions > 0 || q.relationLocks > 0 || q.advisoryLocks > 0) {
      throw new PgDeployError("writer-active", "quiesce", "refused");
    }

    phase = "safety-snapshot";
    const safety = await runPgBackup({
      transport: options.transport, pgClient: options.pgClient, backupRoot: root, target, schema,
      backupId: safetyBackupId, operationId, engineRelease: "quiesced", keep: 14, skipPrune: true,
      timeoutMs: options.timeoutMs, direct: options.direct, kubectl: options.kubectl, heldLock: lock,
    });
    // Writers are stopped and the fence is held, so tables cannot appear between this read and the capture. Text,
    // so both transports print t or f; anything else fails the capture rather than leaving safety state out.
    const idsProbe = (await runSqlScript(sqlTarget, `agent-core:capture:${operationId}`, `SELECT CASE WHEN to_regclass('"${schema}".token_agent_ids') IS NULL THEN 'f' ELSE 't' END;`, "safety-snapshot")).trim();
    if (idsProbe !== "t" && idsProbe !== "f") throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
    const taintProbe = (await runSqlScript(sqlTarget, `agent-core:capture:${operationId}`, `SELECT CASE WHEN to_regclass('"${schema}".token_agent_taint') IS NULL THEN 'f' ELSE 't' END;`, "safety-snapshot")).trim();
    if (taintProbe !== "t" && taintProbe !== "f") throw new PgDeployError("pg-tool-error", "safety-snapshot", "failed");
    const capOut = await runSqlScript(
      sqlTarget, `agent-core:capture:${operationId}`,
      buildCaptureSql(schema, bundle.manifest.createdAtUtc, idsProbe === "t", taintProbe === "t"), "safety-snapshot",
    );
    const captured = parseCapturedState(capOut);
    if (options.skipLedgerRowCarry) pinSafetyManifestForLedger(safety.bundleDir);

    phase = "restore";
    let dropSql = `DROP SCHEMA IF EXISTS "${schema}" CASCADE;`;
    let listPath: string | undefined;
    if (restoreStrategy === "per-object") {
      const drops = await runSqlScript(sqlTarget, `agent-core:drops:${operationId}`, buildPerObjectDropsQuerySql(schema), "restore");
      dropSql = drops.trim();
      tmpListDir = join(root, `.tmp-${randomUUID()}`);
      mkdirSync(tmpListDir, { mode: 0o700 });
      listPath = join(tmpListDir, "restore.list");
      writePerObjectTocList(bundle.tocLines, listPath);
    }

    const verify = await streamRestoreAndVerify({
      transport: options.transport, clientInfo, direct: options.direct, pgpassPath: pgpass?.pgpassPath,
      kubectl: options.kubectl, schema, operationId, lockKey, restoreStrategy, dropSql,
      dumpPath: bundle.dumpPath, listPath, manifest: bundle.manifest, captured,
      preservePendingCards: options.preservePendingCards, skipLedgerRowCarry: options.skipLedgerRowCarry,
      expectedTeam: options.expectedTeam, fence, timeoutMs: options.timeoutMs,
      beforeCommit: () => {
        writeOperationGeneration(root, { operationId, phase: "restore", result: "unknown", exitClass: "unknown", backupId, safetyBackupId, restoreStrategy });
        runState.commitSent = true;
      },
    });

    restored = {
      tableCount: bundle.manifest.tableCount, expiredPendingCards: verify.counts.expiredPendingCards,
      closedUncardedExecuting: verify.counts.closedUncardedExecuting,
      carriedRetiredTombstones: verify.counts.carriedRetiredTombstones,
      carriedWithdrawnStanding: verify.counts.carriedWithdrawnStanding,
      carriedRoomCursors: captured.roomCursors.length, carriedEventClaims: verify.counts.carriedEventClaims,
      carriedSpendRows: captured.spend.length, carriedLedgerRows: verify.counts.carriedLedgerRows,
      ledgerRowsNotRestored: options.skipLedgerRowCarry ? verify.counts.ledgerRowsNotRestored : 0,
    };

    phase = "self-check";
    const scOk = await runPostRestoreSelfCheck({
      transport: options.transport, schema, operationId,
      skipNetwork: options.skipSelfCheckNetwork, skipMounts: options.skipSelfCheckMounts,
      selfCheckScript: options.selfCheckScript, direct: options.direct, password: pgpass?.password,
      kubectl: options.kubectl, timeoutMs: options.timeoutMs,
    });
    if (!scOk) {
      writeOperationGeneration(root, { operationId, phase: "self-check", result: "failed", exitClass: "self-check-failed", backupId, safetyBackupId, restoreStrategy });
      throw new PgDeployError("self-check-failed", "self-check", "failed");
    }

    runState.verified = true;
    writeOperationGeneration(root, { operationId, phase: "complete", result: "ok", exitClass: "ok", backupId, safetyBackupId, restoreStrategy });
    await fence.release();
    fence = undefined;

    if (options.transport === "kubectl-exec" && !options.skipScale && options.kubectl !== undefined) {
      phase = "resume";
      await runKubectlScale(options.kubectl.namespace, 1, options.timeoutMs);
    }
    emitReceipt({
      event: "database-restore", operationId, phase: "complete", result: "ok", target, schemaTag: tag,
      restoreStrategy, backupId, safetyBackupId, bytes: bundle.manifest.bytes, sha256: bundle.manifest.sha256,
      ...restored, exitClass: "ok", durationMs: Date.now() - startedAt,
    });
    return { operationId, safetyBackupId, restoreStrategy, ...restored };
  } catch (error) {
    const base = error instanceof PgDeployError ? error : new PgDeployError("pg-tool-error", phase, "failed");
    let finalResult = base.result;
    let finalExit = base.exitClass;
    if (runState.commitSent && !runState.verified && base.phase !== "self-check") {
      writeOperationGeneration(root, { operationId, phase: base.phase, result: "unknown", exitClass: "unknown", backupId, safetyBackupId, restoreStrategy });
      finalResult = "unknown";
      finalExit = "unknown";
    } else if (!runState.commitSent && (base.phase === "restore" || base.phase === "verify-db") && sqlTarget !== undefined) {
      const clean = await terminateAndProbeBackends(sqlTarget, operationId, false);
      if (!clean) {
        writeOperationGeneration(root, { operationId, phase: base.phase, result: "unknown", exitClass: "unknown", backupId, safetyBackupId, restoreStrategy });
        finalResult = "unknown";
        finalExit = "unknown";
      } else if (base.exitClass === "verify-db-failed") {
        writeOperationGeneration(root, { operationId, phase: "verify-db", result: "failed", exitClass: "verify-db-failed", backupId, safetyBackupId, restoreStrategy });
        finalResult = "rolled-back";
      } else {
        finalResult = "rolled-back";
      }
    }
    emitReceipt({
      event: "database-restore", operationId, phase: base.phase, result: finalResult, target, schemaTag: tag,
      restoreStrategy, backupId, safetyBackupId, ...restored, exitClass: finalExit, durationMs: Date.now() - startedAt,
    });
    throw new PgDeployError(finalExit, base.phase, finalResult);
  } finally {
    if (fence !== undefined) {
      await fence.release().catch(() => undefined);
      if (sqlTarget !== undefined) await terminateAndProbeBackends(sqlTarget, operationId, true).catch(() => undefined);
    }
    pgpass?.cleanup();
    if (tmpListDir !== undefined) rmSync(tmpListDir, { recursive: true, force: true });
    lock.release();
    uninstall();
  }
}

export async function runPgRestoreCli(argv: readonly string[]): Promise<number> {
  const startedAt = Date.now();
  const fallbackOp = randomUUID();
  try {
    await runPgRestore(parseRestoreArgs(argv));
    return 0;
  } catch (error) {
    if (error instanceof PgDeployError && error.exitClass === "usage") {
      emitReceipt({
        event: "database-restore", operationId: fallbackOp, phase: "preflight", result: "refused",
        target: "unknown", schemaTag: "00000000", exitClass: "usage", durationMs: Date.now() - startedAt,
      });
      return 2;
    }
    return 1;
  }
}

const isEntry = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  process.exitCode = await runPgRestoreCli(process.argv.slice(2));
}
