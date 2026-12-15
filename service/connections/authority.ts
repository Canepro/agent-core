import { createHash } from "node:crypto";
import { parseRecord } from "../contract/json-object.ts";
import type { ConnectionOperation, ScanBoundary } from "../secrets/connection.ts";
import { isTokenRunOwner } from "../token-agent/connectors.ts";
import { isDiscoveryOwner } from "../connectors/discovery.ts";
import { canonical } from "./listing.ts";
import { vettedDestination, type ConnectionFence, type Scope, type SlotGeneration } from "./profile.ts";

export type { ConnectionOperation, ScanBoundary };
// The request, scan and attachment shapes align with step 2b's D0
// (`service/secrets/connection.ts`). The attachment keeps its bound request
// hidden behind an opaque symbol; the credential consumer owns the binding
// verification inside `apply` rather than exposing `attachment.request` to the wire.
export interface CallPermit { name: string; digest: string; args: string }
export type EffectiveIdentity =
  | { readonly kind: "anonymous" }
  | { readonly kind: "agent-slot"; readonly slot: { readonly name: string; readonly generation: number } };
/** One request, as the sender will write it. A request that carries no
 * credential is anonymous even when its destination has a slot. */
export interface ConnectionRequest {
  readonly attemptId: string;
  readonly operation: ConnectionOperation;
  readonly incarnation: string;
  readonly receiver: string;
  readonly bodyDigest: string;
  readonly identity: EffectiveIdentity;
  readonly permit?: Readonly<CallPermit>;
}
declare const attachmentBinding: unique symbol;
/** Only the credential consumer constructs this opaque attachment. The sender
 * cannot read the bound request; `apply` verifies the target request matches
 * the consumer's bound request before writing any header. */
export interface Attachment {
  readonly [attachmentBinding]: ConnectionRequest;
  apply(headers: Pick<Headers, "set">, request: ConnectionRequest): void;
}
export interface ConnectionChecks {
  current(request: ConnectionRequest): void;
  scanDecoded(value: unknown, boundary: ScanBoundary): void;
  prepareAttachment(request: ConnectionRequest): Attachment;
  /** A whole-address connector's dial URL for the fence's public endpoint (ADR 0072 P2): same origin and display
   * path, its key in the path or query; a value whose public parts moved refuses `connection-not-in-fence`. Absent,
   * an attempt dials the public endpoint. */
  endpoint?(publicEndpoint: string): string;
}
export const closedConnectionChecks: ConnectionChecks = {
  current() { throw new Error("grant-revoked"); },
  scanDecoded() { throw new Error("slot-unavailable"); },
  prepareAttachment() { throw new Error("slot-unavailable"); },
};

const authorityBrand = Symbol("connection-attempt-authority");
const mintedAuthorities = new WeakSet<AttemptAuthority>();

/** The outer authority for one attempt: a branded witness minted only by step 2a's
 * per-run `granted` check or the discovery owner. A plain function or forged object
 * cannot pass `isAttemptAuthority`; until that join lands, every production attempt
 * fails closed with `grant-revoked`. */
export interface AttemptAuthority {
  readonly [authorityBrand]: true;
  check(): void;
}

export const closedAuthority: AttemptAuthority = Object.freeze({
  [authorityBrand]: true as const,
  check() { throw new Error("grant-revoked"); },
});

/** Mint a branded attempt authority bound to a token agent's answer.
 * Only `service/token-agent/connectors.ts` holds an owner symbol; any other caller refuses. */
export function mintRunAttemptAuthority(ownerToken: unknown, check: () => void): AttemptAuthority {
  if (!isTokenRunOwner(ownerToken) || typeof check !== "function") throw new Error("grant-revoked");
  const authority: AttemptAuthority = Object.freeze({
    [authorityBrand]: true as const,
    check() { check(); },
  });
  mintedAuthorities.add(authority);
  return authority;
}

/** Mint a branded attempt authority for the operator's connector discovery, which lists and never calls.
 * Only `service/connectors/discovery.ts` holds the owner symbol; any other caller refuses. */
export function mintDiscoveryAuthority(ownerToken: unknown, check: () => void): AttemptAuthority {
  if (!isDiscoveryOwner(ownerToken) || typeof check !== "function") throw new Error("grant-revoked");
  const authority: AttemptAuthority = Object.freeze({
    [authorityBrand]: true as const,
    check() { check(); },
  });
  mintedAuthorities.add(authority);
  return authority;
}

/** Runtime witness check. Unminted or forged objects always refuse. */
export function isAttemptAuthority(value: unknown): value is AttemptAuthority {
  return typeof value === "object" && value !== null && mintedAuthorities.has(value as AttemptAuthority);
}

export const bodyDigest = (body: string) => createHash("sha256").update(body).digest("hex");

export interface SlotCall { readonly request: ConnectionRequest; readonly recheck: () => void }
/** The body and permit come from the checked call frame. The consumer must
 * recheck at reveal and the sole wire must recheck at pre-write. Neither
 * receives a real attachment before the consumer join. */
export function slotCall(attemptId: string, body: string, call: Readonly<CallPermit>, incarnation: string,
  scope: Scope, fence: () => ConnectionFence, slot: SlotGeneration, check: (request: ConnectionRequest) => void, signal: AbortSignal, receiver?: string): SlotCall {
  const rpc = parseRecord(body);
  if (rpc["jsonrpc"] !== "2.0" || rpc["method"] !== "tools/call" || !Number.isSafeInteger(rpc["id"]) ||
      canonical(rpc["params"]) !== canonical({ name: call.name, arguments: JSON.parse(call.args) as unknown }))
    throw new Error("operation-refused");
  return slotRequest(attemptId, body, "mcp-call", call, incarnation, scope, fence, slot, check, signal, receiver);
}

/** The JSON-RPC methods each setup operation carries. A call is never setup. */
export const setupMethods: Readonly<Record<Exclude<ConnectionOperation, "mcp-call">, readonly string[]>> = Object.freeze({
  "mcp-session": Object.freeze(["initialize", "notifications/initialized"]),
  "mcp-list": Object.freeze(["tools/list"]),
});

/** A slot-bound session setup or listing frame (decision 461): the same exact-endpoint, one-connector binding as
 * the call, for a consumer that opts its connector in. The frame's method must be the operation's own. */
export function slotSetup(attemptId: string, body: string, operation: Exclude<ConnectionOperation, "mcp-call">, incarnation: string,
  scope: Scope, fence: () => ConnectionFence, slot: SlotGeneration, check: (request: ConnectionRequest) => void, signal: AbortSignal, receiver?: string): SlotCall {
  const method = parseRecord(body)["method"];
  if (typeof method !== "string" || !setupMethods[operation].includes(method)) throw new Error("operation-refused");
  return slotRequest(attemptId, body, operation, undefined, incarnation, scope, fence, slot, check, signal, receiver);
}

function slotRequest(attemptId: string, body: string, operation: ConnectionOperation, call: Readonly<CallPermit> | undefined, incarnation: string,
  scope: Scope, fence: () => ConnectionFence, slot: SlotGeneration, check: (request: ConnectionRequest) => void, signal: AbortSignal, receiver?: string): SlotCall {
  const boundScope = structuredClone(scope);
  const vetted = () => {
    signal.throwIfAborted();
    const destination = vettedDestination(fence(), boundScope, slot);
    if (destination.incarnation !== incarnation || !boundScope.connection.enabled || destination.entry.identity === "anonymous")
      throw new Error("grant-revoked");
    return destination.entry;
  };
  const entry = vetted();
  const generation = entry.readOnlyByContract?.slotGeneration;
  if (generation === undefined) throw new Error("slot-unavailable");
  // A whole-address connector's receiver is its dial URL: the fence's own origin, never another (ADR 0072 P2).
  if (receiver !== undefined && URL.parse(receiver)?.origin !== entry.mcp.origin) throw new Error("grant-revoked");
  const request: ConnectionRequest = Object.freeze({ attemptId, operation, incarnation,
    receiver: receiver ?? entry.mcp.origin + entry.mcp.path, bodyDigest: bodyDigest(body),
    identity: Object.freeze({ kind: "agent-slot", slot: Object.freeze({ name: entry.identity, generation }) }),
    ...(call && { permit: Object.freeze({ ...call }) }) });
  const recheck = () => {
    const live = vetted();
    if (live.identity !== entry.identity || live.readOnlyByContract?.slotGeneration !== generation) throw new Error("grant-revoked");
    check(request);
  };
  recheck();
  return Object.freeze({ request, recheck });
}
