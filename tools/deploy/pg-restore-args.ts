import {
  assertBackupId,
  assertHostName,
  assertKubeName,
  assertPgIdentifier,
  assertSafetyBackupId,
  assertSchemaName,
  assertTargetLabel,
  assertUuid,
  PgDeployError,
  type RestoreStrategy,
} from "./pg-backup-receipt.ts";
import type { DirectConn, KubectlConn, PgClientKind, TransportKind } from "./pg-client.ts";

// Strict CLI option parser and result types for tools/deploy/pg-restore.ts (ADR 0077).

export interface PgRestoreOptions {
  readonly transport: TransportKind;
  readonly pgClient: PgClientKind;
  readonly backupRoot: string;
  readonly backupId: string;
  readonly target: string;
  readonly schema: string;
  readonly operationId?: string | undefined;
  readonly expectedTeam?: string | undefined;
  readonly preservePendingCards: boolean;
  readonly skipLedgerRowCarry: boolean;
  readonly fromSafety: boolean;
  readonly acknowledgeUnknown?: string | undefined;
  readonly acknowledgeFailed?: string | undefined;
  readonly skipScale: boolean;
  readonly skipSelfCheckNetwork: boolean;
  readonly skipSelfCheckMounts: boolean;
  readonly selfCheckScript?: string | undefined;
  readonly timeoutMs: number;
  readonly direct?: DirectConn | undefined;
  readonly kubectl?: KubectlConn | undefined;
}

export interface PgRestoreResult {
  readonly operationId: string;
  readonly safetyBackupId: string;
  readonly restoreStrategy: RestoreStrategy;
  readonly tableCount: number;
  readonly carriedRetiredTombstones: number;
  readonly carriedWithdrawnStanding: number;
  readonly carriedRoomCursors: number;
  readonly carriedEventClaims: number;
  readonly carriedSpendRows: number;
  readonly carriedLedgerRows: number;
  readonly ledgerRowsNotRestored: number;
}

export function parseRestoreArgs(argv: readonly string[]): PgRestoreOptions {
  let transport: TransportKind = "direct";
  let pgClient: PgClientKind = "auto";
  let backupRoot = "";
  let backupId = "";
  let target = "";
  let schema = "agent_memory";
  let operationId: string | undefined;
  let expectedTeam: string | undefined;
  let preservePendingCards = false;
  let skipLedgerRowCarry = false;
  let fromSafety = false;
  let acknowledgeUnknown: string | undefined;
  let acknowledgeFailed: string | undefined;
  let skipScale = false;
  let skipSelfCheckNetwork = false;
  let skipSelfCheckMounts = false;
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
    else if (arg.startsWith("--backup-id=")) { backupId = arg.slice("--backup-id=".length); }
    else if (arg.startsWith("--target=")) { target = arg.slice("--target=".length); }
    else if (arg.startsWith("--schema=")) { schema = arg.slice("--schema=".length); }
    else if (arg.startsWith("--operation-id=")) { operationId = arg.slice("--operation-id=".length); }
    else if (arg.startsWith("--team=")) { expectedTeam = arg.slice("--team=".length); }
    else if (arg === "--preserve-pending-cards") { preservePendingCards = true; }
    else if (arg === "--skip-ledger-row-carry") { skipLedgerRowCarry = true; }
    else if (arg === "--from-safety") { fromSafety = true; }
    else if (arg.startsWith("--acknowledge-unknown=")) { acknowledgeUnknown = arg.slice("--acknowledge-unknown=".length); }
    else if (arg.startsWith("--acknowledge-failed=")) { acknowledgeFailed = arg.slice("--acknowledge-failed=".length); }
    else if (arg === "--skip-scale") { skipScale = true; }
    else if (arg === "--skip-self-check-network") { skipSelfCheckNetwork = true; }
    else if (arg === "--skip-self-check-mounts") { skipSelfCheckMounts = true; }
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
  if (backupRoot === "" || backupId === "" || target === "") throw new PgDeployError("usage", "preflight", "refused");
  if (transport === "direct" && passwordFile === "") throw new PgDeployError("usage", "preflight", "refused");
  if (transport === "kubectl-exec" && namespace === "") throw new PgDeployError("usage", "preflight", "refused");
  const validDatabase = assertPgIdentifier(database);
  const validUser = assertPgIdentifier(user);
  return {
    transport, pgClient, backupRoot,
    backupId: fromSafety ? assertSafetyBackupId(backupId) : assertBackupId(backupId),
    target: assertTargetLabel(target),
    schema: assertSchemaName(schema),
    operationId: operationId === undefined ? undefined : assertUuid(operationId),
    expectedTeam, preservePendingCards, skipLedgerRowCarry, fromSafety,
    acknowledgeUnknown: acknowledgeUnknown === undefined ? undefined : assertUuid(acknowledgeUnknown),
    acknowledgeFailed: acknowledgeFailed === undefined ? undefined : assertUuid(acknowledgeFailed),
    skipScale, skipSelfCheckNetwork, skipSelfCheckMounts, timeoutMs,
    direct: transport === "direct" ? { host: assertHostName(host), port, database: validDatabase, user: validUser, passwordFile } : undefined,
    kubectl: transport === "kubectl-exec" ? { namespace: assertKubeName(namespace), pod: assertKubeName(pod), database: validDatabase, user: validUser } : undefined,
  };
}
