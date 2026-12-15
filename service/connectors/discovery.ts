// The operator's discovery of one connector's tools: today's client and fence, one isolated attempt that sets up a
// session and reads the complete listing, every frame scanned, and never calls a tool. The connector's credential goes
// on the setup and listing frames only, through the same exact-endpoint, one-connector binding as a call (decision 461).
import { mintDiscoveryAuthority } from "../connections/authority.ts";
import { ConnectionClient } from "../connections/client.ts";
import { FrameTooLargeError, RateLimitedError } from "../connections/fetch.ts";
import type { Definition } from "../connections/listing.ts";
import { ConnectorRefusal, connectorFence, credentialed, type PreMigrationConnector } from "./registry.ts";
import { connectorChecks, discoveryOperations, type ConnectorCredential } from "./secret.ts";

const owner = Symbol("connector-discovery");
/** Proves to `service/connections/authority.ts` that this module minted the discovery witness. */
export function isDiscoveryOwner(token: unknown) { return token === owner; }

/** The agent id the discovery fence names; discovery runs for the operator, never for an agent. */
const operatorScope = "operator";

export interface DiscoveryOptions { readonly ca?: string; readonly timeoutMs?: number; readonly maxFrameBytes?: number }

/** The connector's complete tool listing. Refuses with a fixed code: no remote text reaches the operator's output. */
export async function discoverConnector(connector: PreMigrationConnector, credential: (() => ConnectorCredential) | undefined, options: DiscoveryOptions = {}):
  Promise<{ definitions: Definition[]; refused: [string, string][] }> {
  if (credentialed(connector) && credential === undefined) throw new ConnectorRefusal("connector-secret-missing", connector.name);
  const fence = connectorFence({ connectors: [connector] }, [operatorScope]);
  const authority = mintDiscoveryAuthority(owner, () => undefined);
  const checks = connectorChecks(operatorScope, authority, connector.name, credential, discoveryOperations, connector.auth, connector.urlSecret !== undefined, undefined, connector.personal !== undefined);
  const scope = { installationId: "connector-discovery", agentId: operatorScope,
    connection: { id: connector.name, name: connector.name, destination: connector.name, signIn: "none" as const, enabled: true, tools: [] } };
  try {
    const client = new ConnectionClient(scope, () => fence, "discovery", AbortSignal.timeout(options.timeoutMs ?? 30_000), checks, {
      authority, ...(connector.auth === "none" ? {} : { currentSlot: () => 1, slotSetup: true as const }),
      ...(options.ca !== undefined && { ca: options.ca }),
      ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
      ...(options.maxFrameBytes !== undefined && { maxFrameBytes: options.maxFrameBytes }),
    });
    return (await client.attempt()) ?? { definitions: [], refused: [] };
  } catch (error) {
    if (error instanceof FrameTooLargeError) {
      throw new ConnectorRefusal(
        "connection-reply-too-large",
        connector.name,
        `The server reply (${String(error.receivedBytes)} bytes) exceeded the active frame cap (${String(error.capBytes)} bytes). Raise seats.connectors.maxFrameBytes (up to 1048576) if expected.`,
        { capBytes: error.capBytes, receivedBytes: error.receivedBytes },
      );
    }
    // A 429: the server is limiting this credential, not refusing it; say when to try again.
    if (error instanceof RateLimitedError) {
      const when = error.retryAfterSeconds === undefined ? "in a minute" : `in ${String(error.retryAfterSeconds)} seconds`;
      throw new ConnectorRefusal("connector-rate-limited", connector.name,
        `The server is limiting requests for this connector: try again ${when}.`,
        { retryAfterSeconds: error.retryAfterSeconds });
    }
    // A 401 or 403 on setup or listing: the server refused this credential.
    const code = error instanceof Error && error.message === "auth-required-before-call" ? "connector-credential-refused" : "connector-listing-refused";
    throw new ConnectorRefusal(code, connector.name);
  }
}
