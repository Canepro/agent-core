import { createHash } from "node:crypto";
import { ownershipKey } from "../../service/ownership.ts";
import { writeLog } from "../../service/log-line.ts";

// Fixed-code receipt formatting, strict identifier and scalar validation, stderr classification,
// and fail-closed top-level exit handlers for Postgres backup and restore tooling (ADR 0077).

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const BACKUP_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;
export const SAFETY_BACKUP_ID_RE = /^safety-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const TARGET_LABEL_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;
export const PG_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/;
export const KUBE_NAME_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
export const HOST_NAME_RE = /^(?:[a-zA-Z0-9][a-zA-Z0-9._:-]{0,252}|\[[0-9a-fA-F:]+\])$/;
export const ISO_UTC_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const SEQUENCE_RE = /^[0-9]{1,19}$/;
export const SIGNED_BIGINT_RE = /^-?[0-9]{1,19}$/;
export const EPOCH_US_RE = /^-?[0-9]{1,18}$/;
export const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
export const HEX_RE = /^[0-9a-f]*$/;

const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const INT32_MIN = -2147483648n;
const INT32_MAX = 2147483647n;

export type ReceiptEvent = "database-backup" | "database-restore";
export type ReceiptPhase =
  | "preflight" | "quiesce" | "safety-snapshot" | "dump" | "verify-archive"
  | "restore" | "verify-db" | "self-check" | "resume" | "complete";
export type ReceiptResult = "ok" | "refused" | "failed" | "rolled-back" | "unknown";
export type RestoreStrategy = "drop-schema" | "per-object";
export type ExitClass =
  | "ok" | "usage" | "unsafe-path" | "lock-busy" | "unresolved-operation"
  | "schema-not-owned" | "external-dependents" | "writer-active" | "checksum-mismatch"
  | "space-low" | "schema-changed" | "pg-sql-error" | "pg-auth-error" | "pg-connect-error" | "pg-tool-error"
  | "verify-db-failed" | "self-check-failed" | "timeout" | "unknown";

export interface BackupRestoreReceipt {
  readonly event: ReceiptEvent;
  readonly operationId: string;
  readonly phase: ReceiptPhase;
  readonly result: ReceiptResult;
  readonly target: string;
  readonly schemaTag: string;
  readonly restoreStrategy?: RestoreStrategy | undefined;
  readonly backupId?: string | undefined;
  readonly safetyBackupId?: string | undefined;
  readonly bytes?: number | undefined;
  readonly sha256?: string | undefined;
  readonly tableCount?: number | undefined;
  readonly expiredPendingCards?: number | undefined;
  readonly closedUncardedExecuting?: number | undefined;
  readonly carriedRetiredTombstones?: number | undefined;
  readonly carriedWithdrawnStanding?: number | undefined;
  readonly carriedRoomCursors?: number | undefined;
  readonly carriedEventClaims?: number | undefined;
  readonly carriedSpendRows?: number | undefined;
  readonly carriedLedgerRows?: number | undefined;
  readonly ledgerRowsNotRestored?: number | undefined;
  readonly exitClass: ExitClass;
  readonly durationMs: number;
}

export interface SequenceManifest {
  readonly lastValue: string;
  readonly isCalled: boolean;
}

export interface BackupManifest {
  readonly formatVersion: 1;
  readonly backupId: string;
  readonly createdAtUtc: string;
  readonly targetLabel: string;
  readonly schema: string;
  readonly schemaTag: string;
  readonly engineRelease: string;
  readonly postgresImageDigest: string;
  readonly postgresServerVersion: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly tableCount: number;
  readonly tableRows: Readonly<Record<string, number>>;
  readonly sequences: {
    readonly agent_core_access_ledger_id_seq: SequenceManifest;
    readonly agent_core_vote_revision: SequenceManifest;
  };
  readonly schemaCatalogueSha256: string;
  readonly retainUntilUtc?: string | undefined;
  readonly pinnedReason?: "ledger-audit" | undefined;
}

/** Fixed-code operational failure carrying only closed enums (never raw stderr, SQL, or paths). */
export class PgDeployError extends Error {
  readonly exitClass: ExitClass;
  readonly phase: ReceiptPhase;
  readonly result: ReceiptResult;

  constructor(exitClass: ExitClass, phase: ReceiptPhase, result: ReceiptResult = "failed") {
    super(exitClass);
    this.name = "PgDeployError";
    this.exitClass = exitClass;
    this.phase = phase;
    this.result = result;
  }
}

export { ownershipKey };

/** Eight-character hex digest of `schema` matching `service/ownership.ts`. */
export function schemaTag(schema: string): string {
  return createHash("sha256").update(`agent-core owner\0${schema}`).digest("hex").slice(0, 8);
}

export function assertUuid(value: string, phase: ReceiptPhase = "preflight"): string {
  if (!UUID_RE.test(value)) throw new PgDeployError("usage", phase, "refused");
  return value;
}

export function assertBackupId(value: string, phase: ReceiptPhase = "preflight"): string {
  if (!BACKUP_ID_RE.test(value) && !SAFETY_BACKUP_ID_RE.test(value)) {
    throw new PgDeployError("usage", phase, "refused");
  }
  return value;
}

export function assertSafetyBackupId(value: string, phase: ReceiptPhase = "preflight"): string {
  if (!SAFETY_BACKUP_ID_RE.test(value)) throw new PgDeployError("usage", phase, "refused");
  return value;
}

export function assertTargetLabel(value: string, phase: ReceiptPhase = "preflight"): string {
  if (!TARGET_LABEL_RE.test(value)) throw new PgDeployError("usage", phase, "refused");
  return value;
}

export function assertSchemaName(value: string, phase: ReceiptPhase = "preflight"): string {
  if (!SCHEMA_RE.test(value)) throw new PgDeployError("usage", phase, "refused");
  return value;
}

export function assertPgIdentifier(value: string, phase: ReceiptPhase = "preflight"): string {
  if (!PG_IDENT_RE.test(value)) throw new PgDeployError("usage", phase, "refused");
  return value;
}

export function assertKubeName(value: string, phase: ReceiptPhase = "preflight"): string {
  if (!KUBE_NAME_RE.test(value)) throw new PgDeployError("usage", phase, "refused");
  return value;
}

export function assertHostName(value: string, phase: ReceiptPhase = "preflight"): string {
  if (!HOST_NAME_RE.test(value)) throw new PgDeployError("usage", phase, "refused");
  return value;
}

export function assertSequenceValue(value: unknown, phase: ReceiptPhase = "preflight"): bigint {
  if (typeof value !== "string" || !SEQUENCE_RE.test(value)) throw new PgDeployError("pg-tool-error", phase, "failed");
  const n = BigInt(value);
  if (n < 1n || n > INT64_MAX) throw new PgDeployError("pg-tool-error", phase, "failed");
  return n;
}

export function assertSignedBigInt(value: unknown, phase: ReceiptPhase = "restore", nonNegative = false): bigint {
  if (typeof value !== "string" || !SIGNED_BIGINT_RE.test(value)) throw new PgDeployError("pg-tool-error", phase, "failed");
  const n = BigInt(value);
  if (n < (nonNegative ? 0n : INT64_MIN) || n > INT64_MAX) throw new PgDeployError("pg-tool-error", phase, "failed");
  return n;
}

export function assertInt32(value: unknown, phase: ReceiptPhase = "restore"): number {
  if (typeof value !== "string" && typeof value !== "number") throw new PgDeployError("pg-tool-error", phase, "failed");
  const text = typeof value === "number" ? String(value) : value;
  if (!SIGNED_BIGINT_RE.test(text)) throw new PgDeployError("pg-tool-error", phase, "failed");
  const n = BigInt(text);
  if (n < INT32_MIN || n > INT32_MAX) throw new PgDeployError("pg-tool-error", phase, "failed");
  return Number(n);
}

export function assertEpochUs(value: unknown, phase: ReceiptPhase = "restore"): string {
  if (typeof value !== "string" || !EPOCH_US_RE.test(value)) throw new PgDeployError("pg-tool-error", phase, "failed");
  return value;
}

export function assertHex(value: unknown, phase: ReceiptPhase = "restore"): string {
  if (typeof value !== "string" || !HEX_RE.test(value) || value.length % 2 !== 0) {
    throw new PgDeployError("pg-tool-error", phase, "failed");
  }
  return value;
}

export function assertBoolean(value: unknown, phase: ReceiptPhase = "restore"): boolean {
  if (typeof value !== "boolean") throw new PgDeployError("pg-tool-error", phase, "failed");
  return value;
}

/** Maps bounded stderr text to a closed `ExitClass` and discards raw error details. */
export function classifyStderr(stderr: string, timedOut = false): ExitClass {
  if (timedOut) return "timeout";
  if (/password authentication failed|scram|fe_sendauth|no password supplied|28P01|28000/i.test(stderr)) return "pg-auth-error";
  if (/could not connect|connection refused|timeout expired|could not translate host|no route to host|57P03|08001|08006/i.test(stderr)) {
    return "pg-connect-error";
  }
  if (/verify-db-/i.test(stderr)) return "verify-db-failed";
  if (/\bERROR:\s|SQLSTATE|preserve-pending-cards-connector-tool|restore-fence-lost/i.test(stderr)) return "pg-sql-error";
  return "pg-tool-error";
}

/** Emits one closed-schema JSON receipt through `writeLog`. */
export function emitReceipt(receipt: BackupRestoreReceipt): void {
  const line: Record<string, unknown> = {
    event: receipt.event,
    operationId: receipt.operationId,
    phase: receipt.phase,
    result: receipt.result,
    target: receipt.target,
    schemaTag: receipt.schemaTag,
    exitClass: receipt.exitClass,
    durationMs: Math.max(0, Math.round(receipt.durationMs)),
  };
  const optionalKeys = [
    "restoreStrategy", "backupId", "safetyBackupId", "bytes", "sha256", "tableCount",
    "expiredPendingCards", "closedUncardedExecuting", "carriedRetiredTombstones",
    "carriedWithdrawnStanding", "carriedRoomCursors", "carriedEventClaims",
    "carriedSpendRows", "carriedLedgerRows", "ledgerRowsNotRestored",
  ] as const;
  for (const key of optionalKeys) {
    const val = receipt[key];
    if (val !== undefined) line[key] = val;
  }
  writeLog(line);
}

export interface SafeExitContext {
  readonly operationId: string;
  readonly phase: ReceiptPhase;
  readonly target: string;
  readonly schemaTag: string;
  readonly backupId?: string | undefined;
  readonly safetyBackupId?: string | undefined;
  readonly restoreStrategy?: RestoreStrategy | undefined;
  readonly startedAt: number;
  readonly commitSent: boolean;
  readonly verified: boolean;
}

export interface SafeExitHooks {
  readonly event: ReceiptEvent;
  readonly getContext: () => SafeExitContext;
  readonly onSignalOrCrashSync: () => void;
}

/** Installs fail-closed top-level handlers emitting only closed-enum receipts (zero raw errors). */
export function installSafeExitHandlers(hooks: SafeExitHooks): () => void {
  let handling = false;
  const handle = (): void => {
    if (handling) return;
    handling = true;
    try { hooks.onSignalOrCrashSync(); } catch { /* best-effort cleanup */ }
    try {
      const ctx = hooks.getContext();
      const ambiguous = ctx.commitSent && !ctx.verified;
      emitReceipt({
        event: hooks.event,
        operationId: ctx.operationId,
        phase: ctx.phase,
        result: ambiguous ? "unknown" : "failed",
        target: ctx.target,
        schemaTag: ctx.schemaTag,
        backupId: ctx.backupId,
        safetyBackupId: ctx.safetyBackupId,
        restoreStrategy: ctx.restoreStrategy,
        exitClass: ambiguous ? "unknown" : "pg-tool-error",
        durationMs: Date.now() - ctx.startedAt,
      });
    } catch { /* never print raw error */ }
    process.exit(1);
  };
  process.on("SIGINT", handle);
  process.on("SIGTERM", handle);
  process.on("uncaughtException", handle);
  process.on("unhandledRejection", handle);
  return () => {
    process.off("SIGINT", handle);
    process.off("SIGTERM", handle);
    process.off("uncaughtException", handle);
    process.off("unhandledRejection", handle);
  };
}
