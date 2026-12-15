import type { HeadState } from "../seats/transport.ts";

// What the Agents page source (page-source.ts) reads next, so an unchanged
// agent is not read again on every tick and a changed one is read at once.
// Urgent: an agent a report's `heads` shows at another head version or seat
// state than its last read, and one whose read must start over. Claims: the
// claim listing (token-claim.ts) on a steady slow pace, sooner while a
// handover is still to be acknowledged or removed, and at once when a report
// names a seat no binding holds in a state other than `registered`. Sweep:
// one agent at a time, in turn, so a missed hint still heals; an agent a
// legacy report only names (no version, no state) goes to the front. The
// budget (seats/read-budget.ts) decides when each read may go.

export interface ReadPlan {
  readonly claims: boolean;
  /** Read now at priority: these agents, or every bound one. */
  readonly urgent: ReadonlySet<string> | "all";
  /** One agent read in the background sweep. */
  readonly sweep?: string | undefined;
}

/** A handover still to be acknowledged or removed is listed again this soon, whatever the budget; the budget still decides when it goes. */
const PENDING_CLAIM_MS = 2_000;

export function pageSchedule(pace: { readonly claimsMs: number; readonly sweepMs: number }, withClaims: boolean) {
  const urgent = new Set<string>();
  const nudged = new Set<string>();
  const known = new Map<string, { headVersion: number; seatState: string }>();
  let claimsSoon = false;
  let claimsAt = Date.now() + pace.claimsMs;
  let sweepAt = Date.now() + pace.sweepMs;
  // Retirements still to settle are tried again on the sweep's pace, even with no agent left to read.
  let retireAt = 0;
  let cursor = -1;
  return {
    urgent(agentId: string): void { urgent.add(agentId); },
    nudge(agentId: string): void { nudged.add(agentId); },
    /** An agent's head as it was just read. */
    observed(agentId: string, headVersion: number, seatState: string): void { known.set(agentId, { headVersion, seatState }); },
    /** After a claim listing: the next one sooner while a handover is still to be acknowledged or removed. */
    claimed(pending: boolean): void { claimsAt = Date.now() + (pending ? PENDING_CLAIM_MS : pace.claimsMs); },
    /** A report answer's heads; true when something is to be read now. */
    hinted(hints: readonly string[], states: readonly HeadState[] | undefined, bound: ReadonlySet<string>): boolean {
      let now = false;
      for (const { seatId, headVersion, seatState } of states ?? hints.map((one): HeadState => ({ seatId: one }))) {
        if (!bound.has(seatId)) {
          if (withClaims && seatState !== undefined && seatState !== "registered") now = claimsSoon = true;
          continue;
        }
        if (headVersion === undefined && seatState === undefined) { nudged.add(seatId); continue; }
        // An agent never read yet differs from any head the report names.
        const last = known.get(seatId) ?? { headVersion: -1, seatState: "" };
        if ((headVersion ?? last.headVersion) === last.headVersion && (seatState ?? last.seatState) === last.seatState) continue;
        urgent.add(seatId);
        now = true;
      }
      return now;
    },
    /** The reads due now among `ids` (bound, not retired), or how long until one is; a retirement to settle makes a cycle due. */
    next(ids: readonly string[], sweepWaitMs: number, pendingRetirements = false): ReadPlan | number {
      const now = Date.now();
      const retire = pendingRetirements && now >= retireAt;
      if (!pendingRetirements) retireAt = 0;
      const claims = withClaims && (claimsSoon || now >= claimsAt);
      if (claims) { claimsSoon = false; claimsAt = now + pace.claimsMs; }
      const due = new Set([...urgent].filter((id) => ids.includes(id)));
      urgent.clear();
      let sweep: string | undefined;
      if (ids.length > 0 && now >= sweepAt) {
        if (sweepWaitMs > 0) sweepAt = now + sweepWaitMs;
        else {
          sweep = [...nudged].find((id) => ids.includes(id)) ?? ids[(cursor = (cursor + 1) % ids.length)];
          if (sweep !== undefined) nudged.delete(sweep);
          sweepAt = now + pace.sweepMs;
        }
      }
      if (claims || due.size > 0 || sweep !== undefined || retire) {
        // Every cycle submits the pending retirements: the next try waits a sweep, so a failed one retries at that pace.
        if (pendingRetirements) retireAt = now + pace.sweepMs;
        return { claims, urgent: due, sweep };
      }
      const wait = Math.min(withClaims ? claimsAt : Infinity, ids.length > 0 ? sweepAt : Infinity, pendingRetirements ? retireAt : Infinity);
      return Math.max(1, (Number.isFinite(wait) ? wait : now + pace.sweepMs) - now);
    },
  };
}
