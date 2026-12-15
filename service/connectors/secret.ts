// A connector's credential (decision 448, C2 first version): the operator's secret manager supplies it as a mounted
// file or an environment entry, and the connector names only that reference. The approved consumer
// (service/consumers/connector.ts) reads the value sealed and registers it with the matcher so no log, result or model
// text can carry it; this file hands the sealed value to the existing request-bound attachment path: a run's session
// setup and one checked call, the operator's setup and listing (decision 461). One attempt resolves its credential
// once into a sealed handle and every frame of that attempt carries that same handle (ADR 0072 P2), so a value swapped
// mid-attempt never reaches the wire unchecked. A value is never stored, logged, returned or shown to a model.
import type { Attachment, AttemptAuthority, ConnectionChecks, ConnectionOperation, ConnectionRequest } from "../connections/authority.ts";
import { contentFence } from "../secrets/handoff.ts";
import { connectorUrl, protectConnectorUrl, protectSecret, readSecret, setConnectorCredential, type SecretSource } from "../consumers/connector.ts";
import type { Secret } from "../secrets/types.ts";

/** Which frames carry the credential (decision 461): a run's session setup and its one checked call; the operator's
 * discovery its session setup and its listing. Only a personal run lists before calling. Discovery never calls. */
export const runOperations: readonly ConnectionOperation[] = Object.freeze(["mcp-session", "mcp-call"]);
const personalRunOperations: readonly ConnectionOperation[] = Object.freeze(["mcp-session", "mcp-list", "mcp-call"]);
const personalAttempts = new WeakSet<ConnectionChecks>();
export const hasPersonalToken = (checks: ConnectionChecks) => personalAttempts.has(checks);
export const discoveryOperations: readonly ConnectionOperation[] = Object.freeze(["mcp-session", "mcp-list"]);

/** One attempt's resolved credential: the header value, the whole-address URL, or both, each sealed. */
export interface ConnectorCredential { readonly token?: Secret | undefined; readonly url?: Secret | undefined }

/** The references a connector's credential resolves from. */
export interface CredentialReferences { readonly name: string; readonly auth: string; readonly secret?: string | undefined; readonly urlSecret?: string | undefined }

/**
 * Reads `connector`'s credential once, sealed, and registers each value with the matcher before anything uses it. The
 * operator command and the engine both read through here, and whatever they check, show or fingerprint is this one
 * read. `url` is a whole-address value the caller already read (the command's `add` derives its display path from it).
 */
export function readConnectorCredential(connector: CredentialReferences, source: SecretSource, url?: Secret): ConnectorCredential {
  const { name, secret, urlSecret } = connector;
  const token = connector.auth === "none" || secret === undefined ? undefined : readSecret(secret, source);
  const address = urlSecret === undefined ? undefined : url ?? readSecret(urlSecret, source);
  if (token !== undefined && secret !== undefined) protectSecret(name, secret, token);
  if (address !== undefined && urlSecret !== undefined) protectConnectorUrl(name, urlSecret, address);
  return { token, url: address };
}

/**
 * The checks one attempt to `connector` passes: the attempt's authority and content fence on every request, a
 * credential only for this connector's slot and only on `operations`. `credential` is resolved at most once for the
 * attempt (its first frame, or its dial address for a whole-address connector) and pinned: each attachment writes the
 * pinned header once (service/consumers/connector.ts), for exactly the request it was prepared for.
 */
export function connectorChecks(agentId: string, authority: AttemptAuthority, connector: string, credential: (() => ConnectorCredential) | undefined,
  operations: readonly ConnectionOperation[] = runOperations, auth = "bearer", wholeAddress = false, personal?: Secret, personalDiscovery = false): ConnectionChecks {
  if (personal !== undefined) {
    // The person's token is the only header; an operator-protected whole address adds only the dial URL, read and
    // fingerprinted by the caller, and an operator value that carries a token is refused rather than sent instead.
    if (auth !== "bearer" || wholeAddress !== (credential !== undefined)) throw new Error("slot-unavailable");
    operations = personalRunOperations;
    const operator = credential;
    credential = () => {
      if (operator === undefined) return { token: personal };
      const { token, url } = operator();
      if (token !== undefined || url === undefined) throw new Error("slot-unavailable");
      return { token: personal, url };
    };
  }
  const fence = contentFence(agentId);
  const anonymousOnly = auth === "none";
  const slot = `agent-slot/${connector}`;
  const ownSlot = (request: ConnectionRequest) => !anonymousOnly && request.identity.kind === "agent-slot" && request.identity.slot.name === slot &&
    operations.includes(request.operation);
  let pinned: ConnectorCredential | undefined;
  const held = () => {
    if (credential === undefined) throw new Error("slot-unavailable");
    pinned ??= credential();
    return pinned;
  };
  const checks: ConnectionChecks = {
    current(request: ConnectionRequest) {
      if (!operations.includes(request.operation)) throw new Error("operation-refused");
      if (request.identity.kind !== "anonymous" && !ownSlot(request)) throw new Error("slot-unavailable");
      authority.check();
    },
    scanDecoded(value, boundary) {
      fence.release(boundary === "request" && typeof value === "string" ? value : JSON.stringify(value));
    },
    ...(wholeAddress && {
      endpoint(publicEndpoint: string) {
        const url = held().url;
        if (url === undefined) throw new Error("slot-unavailable");
        return connectorUrl(url, publicEndpoint, personal !== undefined || personalDiscovery);
      },
    }),
    prepareAttachment(request: ConnectionRequest): Attachment {
      if (anonymousOnly || credential === undefined || !ownSlot(request)) throw new Error("slot-unavailable");
      const value = held().token;
      if (value === undefined) throw new Error("slot-unavailable");
      let used = false;
      // Only this consumer builds the attachment; the type's binding key exists only in type space.
      return Object.freeze({
        apply(headers: Pick<Headers, "set">, target: ConnectionRequest) {
          if (used || target !== request) throw new Error("operation-refused");
          used = true;
          // The approved consumer writes the header: `Authorization: Bearer`, or the operator's named header (decision 471).
          setConnectorCredential(headers, auth, value);
        },
      }) as unknown as Attachment;
    },
  };
  if (personal) personalAttempts.add(checks);
  return checks;
}
