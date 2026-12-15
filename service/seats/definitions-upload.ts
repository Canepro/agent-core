import { randomUUID } from "node:crypto";
import { chunkConnectorListing, type ConnectorListingPayload, type SeatSetupConnector, type StoredDefinitionAck } from "./setup.ts";
import { backoffDelayMs } from "./read-budget.ts";
import { type SeatRecordClient, SeatTransportError } from "./transport.ts";

// The full connector definitions behind a report's `setup`: after each report the workspace answers with the
// listings it has stored (`storedDefinitions`), and every advertised listing it lacks goes up in 96 KiB chunks
// (setup.ts chunkConnectorListing, transport.ts postConnectorDefinitionsChunk), so the Agents page's tool picker can
// show each approved tool's definition and scope note. One uploader for the seat reporter (reporter.ts) and the
// token route's page report (service/token-agent/page-report.ts). A failure backs that connector off for 5, 10, 20,
// then 60 seconds, or as long as Retry-After asks (read-budget.ts backoffDelayMs, as every seat read backs off); a 429
// holds every upload; a 400 refuses that exact listing until its registration or digest changes.

/** `connector-definitions-upload-failed`: one connector's chunked definition upload did not commit. */
export type ConnectorDefinitionsUploadFailed = Readonly<{
  event: "connector-definitions-upload-failed";
  connector: string;
  reason: string;
}>;

/** The chunker's own refusals (setup.ts chunkConnectorListing); any other error logs as `definition-chunk-invalid`. */
const CHUNK_REFUSALS: ReadonlySet<string> = new Set(["definition-listing-too-many-tools", "definition-chunk-too-large", "definition-too-many-chunks"]);

export interface DefinitionsUploadOptions {
  readonly engineId: string;
  readonly client: Pick<SeatRecordClient, "postConnectorDefinitionsChunk">;
  readonly log?: ((line: ConnectorDefinitionsUploadFailed) => void) | undefined;
  readonly nowMs?: (() => number) | undefined;
  /** Read before each listing and chunk: once true, the upload ends where it is. */
  readonly stopped?: (() => boolean) | undefined;
}

/** Uploads each advertised listing the workspace has not stored, with the backoff above kept across calls. */
export function connectorDefinitionsUploader(options: DefinitionsUploadOptions) {
  const nowMs = options.nowMs ?? Date.now;
  const isStopped = options.stopped ?? (() => false);
  let definitionsBackoffUntil = 0;
  const connectorUploadBackoff = new Map<string, { readonly until: number; readonly failures: number; readonly tupleKey: string }>();

  return async function reconcileConnectorDefinitions(
    advertised: readonly SeatSetupConnector[],
    storedDefinitions: readonly StoredDefinitionAck[],
    listings: readonly ConnectorListingPayload[],
  ): Promise<void> {
    const tupleKey = (connectorName: string, registrationId: string, listingDigest: string) =>
      `${connectorName}\0${registrationId}\0${listingDigest}`;
    const committed = new Set(
      storedDefinitions.map((entry) => tupleKey(entry.connectorName, entry.registrationId, entry.listingDigest)),
    );
    const advertisedNames = new Set(advertised.map((c) => c.name));
    for (const name of [...connectorUploadBackoff.keys()]) {
      if (!advertisedNames.has(name)) connectorUploadBackoff.delete(name);
    }
    if (nowMs() < definitionsBackoffUntil) return;
    const listingByKey = new Map(
      listings.map((item) => [tupleKey(item.connectorName, item.registrationId, item.listingDigest), item]),
    );
    const recordFailure = (connectorName: string, key: string, retryAfterMs?: number) => {
      const prior = connectorUploadBackoff.get(connectorName);
      const failures = (prior?.tupleKey === key ? prior.failures : 0) + 1;
      connectorUploadBackoff.set(connectorName, {
        until: nowMs() + backoffDelayMs(failures, retryAfterMs),
        failures,
        tupleKey: key,
      });
    };

    for (const connector of advertised) {
      if (isStopped()) return;
      const key = tupleKey(connector.name, connector.registrationId, connector.listingDigest);
      if (committed.has(key)) {
        connectorUploadBackoff.delete(connector.name);
        continue;
      }
      const pause = connectorUploadBackoff.get(connector.name);
      if (pause !== undefined) {
        if (pause.tupleKey === key && nowMs() < pause.until) continue;
        if (pause.tupleKey !== key) connectorUploadBackoff.delete(connector.name);
      }
      const listing = listingByKey.get(key);
      if (listing === undefined) continue;
      let chunks: ReturnType<typeof chunkConnectorListing>;
      try {
        chunks = chunkConnectorListing(options.engineId, listing);
      } catch (error) {
        const reason = error instanceof Error && CHUNK_REFUSALS.has(error.message) ? error.message : "definition-chunk-invalid";
        options.log?.({ event: "connector-definitions-upload-failed", connector: connector.name, reason });
        recordFailure(connector.name, key);
        continue;
      }
      for (const chunk of chunks) {
        if (isStopped()) return;
        try {
          const reply = await options.client.postConnectorDefinitionsChunk(chunk, randomUUID());
          if (reply.ok) {
            if (reply.status === "committed") {
              connectorUploadBackoff.delete(connector.name);
              break;
            }
            continue;
          }
          options.log?.({ event: "connector-definitions-upload-failed", connector: connector.name, reason: reply.reason });
          if (reply.status === 400) {
            // Permanent receiver contract refusal for this exact tuple: stop retrying until registrationId or digest changes.
            connectorUploadBackoff.set(connector.name, { until: Number.POSITIVE_INFINITY, failures: 1, tupleKey: key });
          } else {
            recordFailure(connector.name, key, reply.retryAfterSeconds === undefined ? undefined : reply.retryAfterSeconds * 1000);
          }
          break;
        } catch (error) {
          const reason = error instanceof SeatTransportError ? error.code : "upload-failed";
          const retryAfterMs = error instanceof SeatTransportError ? error.retryAfterMs : undefined;
          options.log?.({ event: "connector-definitions-upload-failed", connector: connector.name, reason });
          if (error instanceof SeatTransportError && error.code === "definitions-http-429") {
            definitionsBackoffUntil = Math.max(definitionsBackoffUntil, nowMs() + backoffDelayMs(1, retryAfterMs));
            return;
          }
          recordFailure(connector.name, key, retryAfterMs);
          break;
        }
      }
    }
  };
}
