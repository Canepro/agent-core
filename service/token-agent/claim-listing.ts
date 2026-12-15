import { agentIdPattern } from "../agent-id.ts";
import { SeatTransportError } from "../seats/transport.ts";

// The page's claim listing (token-claim.ts, Option B-plus, thrown away with
// it), parsed before anything trusts it: each seat with an agent id, its bot,
// and a pending claim id or none. A seat in any other shape is left out.

export interface Seat { seatId: string; botUserId: string; botUsername: string; claimId: string | null; mintState: unknown }

const claimIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

/** A transport code, a file system code (EISDIR, ELOOP) or a fixed code; never a message's free text. */
export const code = (error: unknown): string => {
  if (error instanceof SeatTransportError) return error.code;
  const known = (error as { code?: unknown } | undefined)?.code ?? (error instanceof Error ? error.message : undefined);
  return typeof known === "string" && /^[A-Za-z0-9-]{1,64}$/.test(known) ? known : "unknown";
};

/** The seats a GET tokenClaims answer lists for this engine, or undefined when the answer is not that listing. */
export function listedSeats(json: Record<string, unknown> | undefined, engineId: string): Seat[] | undefined {
  if (json?.["success"] !== true || json["engineId"] !== engineId || !Array.isArray(json["seats"])) return undefined;
  return (json["seats"] as unknown[]).flatMap((raw): Seat[] => {
    const seat = raw as Record<string, unknown> | null;
    const claimId = seat?.["claimId"] ?? null;
    // A seat id that is not an agent id never reaches a path.
    if (typeof seat?.["seatId"] !== "string" || !agentIdPattern.test(seat["seatId"]) || typeof seat["botUserId"] !== "string" || typeof seat["botUsername"] !== "string") return [];
    if (claimId !== null && (typeof claimId !== "string" || !claimIdPattern.test(claimId))) return [];
    return [{ seatId: seat["seatId"], botUserId: seat["botUserId"], botUsername: seat["botUsername"], claimId, mintState: seat["mintState"] }];
  });
}
