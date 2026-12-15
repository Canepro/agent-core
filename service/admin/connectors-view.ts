import { zoneTools } from "../connectors/zones.ts";
import { connectorCatalogue, type ConnectorDirectory } from "../admin-client/connector-catalogue.ts";
import type { AdmittedEntries } from "../token-agent/admitted-entries.ts";
import { defaultRegistryTools, effectiveMemoryRetentionDays, type HostEntry } from "../token-agent/model.ts";
import type { TokenConnectors } from "../token-agent/connectors.ts";
import type { Zone } from "../connectors/registry.ts";
import type { ConnectorKinds } from "../connectors/runtime.ts";

// What `GET /v1/admin/connectors/catalogue` shows: for each setup choice the shared catalogue lists, how many
// registered connectors declare that kind and how many of them have a tool open now. It counts the operator's explicit
// `satisfies` declarations only, never a connector's name, so a connector named `jira` with no declaration counts for
// nothing. `available` means an approved tool is open on this engine now; it is not a sign-in and not proof a call works.
// Each row is built from the catalogue id and two numbers, so no name, registration id, address, path, credential
// reference or scope note can reach it.

/** Where the counts come from: the connector runtime, or undefined when this engine has no connector file. */
export interface ConnectorKindsSource { kinds(): readonly ConnectorKinds[] | undefined }

/** `off` with no connector file, `unavailable` while it cannot be read, else one row per catalogue id, zero included. */
export function connectorDirectoryView(source: ConnectorKindsSource | undefined): ConnectorDirectory {
  if (source === undefined) return { state: "off", items: [] };
  const connectors = source.kinds();
  if (connectors === undefined) return { state: "unavailable", items: [] };
  return {
    state: "on",
    items: connectorCatalogue.map(({ id }) => {
      const declaring = connectors.filter((one) => one.kinds.includes(id));
      return { id, configured: declaring.length, available: declaring.filter((one) => one.ready).length };
    }),
  };
}

export interface ZoneSource {
  entries: readonly HostEntry[];
  connectors: TokenConnectors | undefined;
  offlineHeld?: readonly string[];
  admissions: AdmittedEntries;
}

/** The active host entries include the last accepted page revisions, file entries and admin agents. */
export function runningZonePreview(candidate: Zone, source: ZoneSource | undefined) {
  if (source?.connectors === undefined) return undefined;
  const { connectors } = source;
  const agents = source.entries.map((entry) => {
    const admitted = source.admissions.for(entry);
    return {
      agentId: entry.agent.agentId, tools: zoneTools(entry.profile?.tools ?? defaultRegistryTools, source.offlineHeld),
      retentionDays: effectiveMemoryRetentionDays(entry, connectors.retentionDays),
      provenance: admitted?.provenanceConnectors, admittedTools: admitted?.admittedConnectorTools,
    };
  });
  return connectors.runtime.previewZone(candidate, agents, connectors.githubMode);
}
