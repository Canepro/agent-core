import { PgDeployError, type BackupManifest, type SequenceManifest } from "./pg-backup-receipt.ts";
import type { CapturedSafetyState } from "./pg-restore-state.ts";
import { effectiveSeq, targetLedgerFloor, targetVoteFloor } from "./pg-restore-trailer.ts";

// In-transaction verify-db sentinel parser & validator run strictly BEFORE COMMIT (ADR 0077, R4-P3-5).

export interface TrailerCounts {
  readonly expiredPendingCards: number;
  readonly closedUncardedExecuting: number;
  readonly carriedRetiredTombstones: number;
  readonly carriedWithdrawnStanding: number;
  readonly addedRoomCursors: number;
  readonly addedCursorRows: number;
  readonly carriedEventClaims: number;
  readonly addedSpendRows: number;
  readonly carriedLedgerRows: number;
  readonly ledgerRowsNotRestored: number;
}

export interface InTxnVerifyResult {
  readonly counts: TrailerCounts;
  readonly tableRows: Readonly<Record<string, number>>;
  readonly sequences: BackupManifest["sequences"];
  readonly catalogueSha256: string;
  readonly identityTeam: string | null;
}

/** Validates in-transaction trailer & verify-db sentinels against `manifest` before `COMMIT;`. */
export function verifyInTransactionSentinels(params: {
  readonly lines: readonly string[];
  readonly manifest: BackupManifest;
  readonly captured: CapturedSafetyState;
  readonly expectedTeam?: string | undefined;
}): InTxnVerifyResult {
  const kv = new Map<string, string>();
  for (const raw of params.lines) {
    const line = raw.trim();
    const eq = line.indexOf("=");
    if (eq > 0) kv.set(line.slice(0, eq), line.slice(eq + 1));
  }
  const num = (k: string): number => {
    const v = Number(kv.get(k));
    if (!Number.isSafeInteger(v) || v < 0) throw new PgDeployError("verify-db-failed", "verify-db", "failed");
    return v;
  };
  const counts: TrailerCounts = {
    expiredPendingCards: num("EXPIRED_PENDING"),
    closedUncardedExecuting: num("CLOSED_UNCARDED"),
    carriedRetiredTombstones: num("CARRIED_RETIRED"),
    carriedWithdrawnStanding: num("CARRIED_STANDING"),
    addedRoomCursors: num("ADDED_ROOM_CURSORS"),
    addedCursorRows: num("ADDED_CURSOR_ROWS"),
    carriedEventClaims: num("CARRIED_EVENTS"),
    addedSpendRows: num("ADDED_SPEND_ROWS"),
    carriedLedgerRows: num("CARRIED_LEDGER"),
    ledgerRowsNotRestored: kv.has("SKIPPED_LEDGER") ? num("SKIPPED_LEDGER") : 0,
  };
  const tableRows = JSON.parse(kv.get("VERIFY_ROWS") ?? "{}") as Record<string, number>;
  const seqObj = JSON.parse(kv.get("VERIFY_SEQ") ?? "{}") as { ledger?: SequenceManifest; vote?: SequenceManifest };
  const catalogueSha256 = kv.get("VERIFY_CAT") ?? "";
  const rawTeam = kv.get("VERIFY_TEAM") ?? "";
  const identityTeam = rawTeam === "" ? null : rawTeam;

  const { manifest, captured, expectedTeam } = params;
  if (Object.keys(tableRows).length !== manifest.tableCount) throw new PgDeployError("verify-db-failed", "verify-db", "failed");

  const deltas: Readonly<Record<string, number>> = {
    token_agent_retired: counts.carriedRetiredTombstones,
    token_agent_room_cursor: counts.addedRoomCursors,
    token_agent_cursor: counts.addedCursorRows,
    token_agent_events: counts.carriedEventClaims,
    token_agent_spend: counts.addedSpendRows,
    agent_core_access_ledger: counts.carriedLedgerRows,
  };
  for (const [tbl, expectedBase] of Object.entries(manifest.tableRows)) {
    if (tableRows[tbl] !== expectedBase + (deltas[tbl] ?? 0)) throw new PgDeployError("verify-db-failed", "verify-db", "failed");
  }
  if (seqObj.ledger === undefined || seqObj.vote === undefined) throw new PgDeployError("verify-db-failed", "verify-db", "failed");

  // P2-1 / R4-P3-1: assert monotonic sequence floor >= max(safety, manifest) rather than fragile equality.
  const expectedLedgerFloor = targetLedgerFloor(captured, manifest.sequences);
  const actualLedgerEff = effectiveSeq(seqObj.ledger);
  if (expectedLedgerFloor > 0n) {
    if (actualLedgerEff < expectedLedgerFloor || !seqObj.ledger.isCalled) {
      throw new PgDeployError("verify-db-failed", "verify-db", "failed");
    }
  } else if (seqObj.ledger.isCalled || seqObj.ledger.lastValue !== "1") {
    throw new PgDeployError("verify-db-failed", "verify-db", "failed");
  }

  const expectedVoteFloor = targetVoteFloor(captured, manifest.sequences);
  const actualVoteEff = effectiveSeq(seqObj.vote);
  if (expectedVoteFloor > 0n) {
    if (actualVoteEff < expectedVoteFloor || !seqObj.vote.isCalled) {
      throw new PgDeployError("verify-db-failed", "verify-db", "failed");
    }
  } else if (seqObj.vote.isCalled || seqObj.vote.lastValue !== "1") {
    throw new PgDeployError("verify-db-failed", "verify-db", "failed");
  }

  if (catalogueSha256 !== manifest.schemaCatalogueSha256) throw new PgDeployError("verify-db-failed", "verify-db", "failed");
  if (expectedTeam !== undefined && identityTeam !== null && identityTeam !== expectedTeam) {
    throw new PgDeployError("verify-db-failed", "verify-db", "failed");
  }
  return {
    counts,
    tableRows,
    sequences: { agent_core_access_ledger_id_seq: seqObj.ledger, agent_core_vote_revision: seqObj.vote },
    catalogueSha256,
    identityTeam,
  };
}
