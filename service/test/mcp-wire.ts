// The receiver fixtures alone permit their loopback socket and an inert
// test caller / attempt witness. The packaged client has no dispatcher or
// authority injection surface, and `addressPolicy` stays unspied everywhere.
import { afterAll, beforeAll, vi } from "vitest";
import * as address from "../connections/address.ts";
import * as authority from "../connections/authority.ts";
import * as client from "../connections/client.ts";
import { post, type AttemptWire, type WireFrame } from "../connections/fetch.ts";

const token = Symbol("fixture");
const fixtureAuthorities = new WeakSet<object>();
const strictPolicies = new WeakSet<(ip: string) => boolean>();
export const openedWires: { wire: AttemptWire; attemptId: string }[] = [];

beforeAll(() => {
  const authorized = client.isConnectionSender;
  const open = address.destinationDispatcher;
  const realAuthority = authority.isAttemptAuthority;
  vi.spyOn(client, "isConnectionSender").mockImplementation(value => value === token || authorized(value));
  vi.spyOn(authority, "isAttemptAuthority").mockImplementation(
    (value): value is authority.AttemptAuthority =>
      (typeof value === "object" && value !== null && fixtureAuthorities.has(value)) || realAuthority(value),
  );
  // Keep the fixture loopback exception strictly at the socket dispatcher,
  // never by replacing `addressPolicy`.
  vi.spyOn(address, "destinationDispatcher").mockImplementation((senderToken, attemptId, endpoint, allowed, signal, requestCheck, ca) => {
    const url = new URL(endpoint);
    const socketAllowed = !strictPolicies.has(allowed) && url.hostname === "127.0.0.1"
      ? (ip: string) => ip === "127.0.0.1" || allowed(ip)
      : allowed;
    const wire = open(senderToken, attemptId, endpoint, socketAllowed, signal, requestCheck, ca);
    openedWires.push({ wire, attemptId });
    return wire;
  });
});
afterAll(() => { vi.restoreAllMocks(); });

export function fixtureAuthority(check: () => void = () => undefined): authority.AttemptAuthority {
  const witness = Object.freeze({ check }) as unknown as authority.AttemptAuthority;
  fixtureAuthorities.add(witness);
  return witness;
}

export function fixtureWire(endpoint: string, ca: string, signal: AbortSignal, current = () => () => { signal.throwIfAborted(); },
  allowLoopback = true, attemptId = "fixture") {
  const policy = address.addressPolicy([], []);
  if (!allowLoopback) strictPolicies.add(policy);
  return address.destinationDispatcher(token, attemptId, endpoint, policy, signal, current, ca);
}
export function fixturePost(wire: AttemptWire, frame: WireFrame) { return post(token, wire, frame); }
