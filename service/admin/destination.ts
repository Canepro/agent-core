import { addressPolicy, isPrivateRange } from "../connections/address.ts";
import { answersOf, nameOf, serviceFence, watchServiceAddresses } from "../service-addresses.ts";

// The write-time half of the model destination fence (ADR 0079, "the administrator chooses the models", section 1).
// A provider entry with its own `url` is checked when it is written with the connector fence's own policy
// (connections/address.ts addressPolicy), never a second one: loopback, link-local, metadata and reserved ranges, the
// engine's own interfaces and its services' private addresses (service-addresses.ts) are always refused; a private
// range only when the operator's TOKEN_AGENT_ADMIN_ROUTE_PRIVATE_RANGES lists it (none by default), and a plain
// `http:` address only inside a listed range. A literal address is checked as written; a host name is resolved once,
// through the service fence's own look-up (2 s, one in flight per name), and every answer must pass; a look-up that
// fails or runs out of time refuses. The fence does not depend on who writes: only the operator's setting opens an inward
// address. Slice 2 runs the same policy again at every dial (fencedClient), so a name that later resolves inward is
// refused there.

export const adminRoutePrivateRangesSetting = "TOKEN_AGENT_ADMIN_ROUTE_PRIVATE_RANGES";

/** The operator's private ranges for admin provider addresses: comma-separated RFC 1918 or ULA CIDRs, none when unset. */
export function adminRoutePrivateRanges(env: Readonly<Record<string, string | undefined>>): string[] {
  const ranges = (env[adminRoutePrivateRangesSetting] ?? "").split(",").map((one) => one.trim()).filter((one) => one !== "");
  if (ranges.length > 64 || !ranges.every(isPrivateRange)) throw new Error(`setting-invalid: ${adminRoutePrivateRangesSetting}`);
  return ranges;
}

export interface DestinationFence {
  readonly privateRanges: readonly string[];
  /** The connector profile's operator-denied ranges (connections/profile.ts denyRanges), read at each check. */
  readonly denyRanges: readonly string[];
  /** Where the engine's service settings are read, and their fixed log lines go, once the first address is checked. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: (line: Record<string, unknown>) => void;
}

/** Whether a provider's base address may be written; refuses `route-destination-refused` with the `url` field. */
export async function destinationAdmitted(url: string, fence: DestinationFence): Promise<boolean> {
  const parsed = new URL(url);
  const host = nameOf(parsed.hostname);
  // Resolved on the first check rather than at start, so an engine whose administrator writes no address logs nothing new.
  await watchServiceAddresses(fence.env, fence.log);
  if (serviceFence().names.includes(host)) return false;
  const allowed = addressPolicy([...fence.privateRanges], [...fence.denyRanges], parsed.protocol === "http:");
  let found: string[];
  try { found = await answersOf(host); } catch { return false; }
  // A scoped answer (fe80::1%eth0) names an interface, never a provider: refused.
  return found.length > 0 && found.every((ip) => !ip.includes("%") && allowed(ip));
}
