import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { assertSealedBundleDir, assertSealedBundleFile, currentUid, writeFileSyncAtomic0600 } from "./pg-backup-custody.ts";
import {
  assertUuid,
  PgDeployError,
  type BackupManifest,
  type ExitClass,
  type ReceiptPhase,
  type ReceiptResult,
  type RestoreStrategy,
} from "./pg-backup-receipt.ts";

// Durable immutable restore.<n>.json operation generations under <backup-root>/operations/
// and safety-manifest ledger audit pinning (ADR 0077, P1-1, P2-2, R4-P3-6).

export interface OperationRecord {
  readonly generation: number;
  readonly operationId: string;
  readonly at: string;
  readonly phase: ReceiptPhase;
  readonly result: ReceiptResult;
  readonly exitClass: ExitClass;
  readonly backupId: string;
  readonly safetyBackupId?: string | undefined;
  readonly restoreStrategy?: RestoreStrategy | undefined;
}

function operationsDir(backupRoot: string): string {
  return join(backupRoot, "operations");
}

function ensureOperationsDir(backupRoot: string): string {
  const dir = operationsDir(backupRoot);
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== currentUid() || (st.mode & 0o777) !== 0o700) {
      throw new PgDeployError("unsafe-path", "preflight", "refused");
    }
    return dir;
  } catch (error) {
    if (error instanceof PgDeployError) throw error;
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  }
}

/** Reads the newest immutable `<backup-root>/operations/restore.<n>.json` generation, if any. */
export function readLatestOperation(backupRoot: string): OperationRecord | undefined {
  const dir = operationsDir(backupRoot);
  let entries: string[];
  try {
    if (!statSync(dir).isDirectory()) return undefined;
    entries = readdirSync(dir);
  } catch {
    return undefined;
  }
  let maxGen = -1;
  let maxFile: string | undefined;
  for (const name of entries) {
    const m = /^restore\.([0-9]+)\.json$/.exec(name);
    if (m?.[1] === undefined) continue;
    const gen = Number(m[1]);
    if (Number.isSafeInteger(gen) && gen > maxGen) {
      maxGen = gen;
      maxFile = join(dir, name);
    }
  }
  if (maxFile === undefined) return undefined;
  assertSealedBundleFile(maxFile, "preflight");
  const raw: unknown = JSON.parse(readFileSync(maxFile, "utf8"));
  if (typeof raw !== "object" || raw === null) throw new PgDeployError("unresolved-operation", "preflight", "refused");
  const obj = raw as Record<string, unknown>;
  if (typeof obj["operationId"] !== "string") throw new PgDeployError("unresolved-operation", "preflight", "refused");
  assertUuid(obj["operationId"], "preflight");
  return raw as OperationRecord;
}

/** Enforces that no unresolved `unknown` or `verify-db`/`self-check` `failed` generation blocks a new restore. */
export function assertNoUnresolvedOperation(
  backupRoot: string,
  acknowledgeUnknown?: string,
  acknowledgeFailed?: string,
): void {
  const latest = readLatestOperation(backupRoot);
  if (latest === undefined) return;
  if (latest.result === "unknown") {
    if (acknowledgeUnknown !== latest.operationId) {
      throw new PgDeployError("unresolved-operation", "preflight", "refused");
    }
    return;
  }
  if (latest.result === "failed" && (latest.phase === "verify-db" || latest.phase === "self-check")) {
    if (acknowledgeFailed !== latest.operationId) {
      throw new PgDeployError("unresolved-operation", "preflight", "refused");
    }
  }
}

/** Appends a new immutable mode-0600 `restore.<n>.json` generation atomically. */
export function writeOperationGeneration(
  backupRoot: string,
  fields: Omit<OperationRecord, "generation" | "at">,
): OperationRecord {
  const dir = ensureOperationsDir(backupRoot);
  const prev = readLatestOperation(backupRoot);
  const generation = (prev?.generation ?? 0) + 1;
  const record: OperationRecord = {
    generation,
    at: new Date().toISOString(),
    ...fields,
  };
  writeFileSyncAtomic0600(join(dir, `restore.${String(generation)}.json`), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

/** Marks a safety backup manifest as pinned for ledger audit retention when `--skip-ledger-row-carry` is used. */
export function pinSafetyManifestForLedger(safetyDir: string, retentionDays = 365): BackupManifest {
  assertSealedBundleDir(safetyDir, "safety-snapshot");
  const manifestPath = join(safetyDir, "manifest.json");
  assertSealedBundleFile(manifestPath, "safety-snapshot");
  const current = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;
  const retainUntilUtc = new Date(Date.now() + retentionDays * 86_400_000).toISOString();
  const updated: BackupManifest = {
    ...current,
    retainUntilUtc,
    pinnedReason: "ledger-audit",
  };
  writeFileSyncAtomic0600(manifestPath, `${JSON.stringify(updated, null, 2)}\n`);
  return updated;
}
