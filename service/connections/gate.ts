import { closedAuthority, isAttemptAuthority, type AttemptAuthority, type ConnectionChecks, type ConnectionRequest } from "./authority.ts";

export { closedAuthority, isAttemptAuthority, type AttemptAuthority };

export interface ConnectionGate { check(request: ConnectionRequest): void }
/** One synchronous check per request, in the design's order: the attempt's
 * outer authority, step 5's own fence and record checks, then step 2b's
 * capability for this exact request. A refusal stops the later checks. */
export function connectionGate(authority: AttemptAuthority, local: () => void,
  capability: Pick<ConnectionChecks, "current">): ConnectionGate {
  return Object.freeze({
    check(request: ConnectionRequest) {
      if (!isAttemptAuthority(authority)) throw new Error("grant-revoked");
      authority.check();
      local();
      capability.current(request);
    },
  });
}
