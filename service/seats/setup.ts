// Settings Slices A0 & A2: 1.4.0 setup report types, canonical listing digest, 96 KiB chunked definition framing,
// plain-English zone meaning, and real credential-group status assembly. Pure functions with zero I/O.

import { createHash } from "node:crypto";
import { canonical, type Definition } from "../connections/listing.ts";
import type { Zone } from "../connectors/registry.ts";
import { credentialGroups, type CredentialGroup } from "../tools/catalogue.ts";

/** Maximum complete serialized UTF-8 HTTP request body size for one `connectorDefinitions` chunk (96 KiB). */
export const MAX_DEFINITION_CHUNK_BYTES = 96 * 1024;
/** Maximum chunks allowed per connector definition upload (matches Rocket.Chat's A1 receiver). */
export const MAX_DEFINITION_CHUNKS = 20;
/** Maximum combined usable + refused tools per connector listing (matches discovery and Rocket.Chat's A1 receiver). */
export const MAX_CONNECTOR_TOOLS = 50;
/** Fixed refusal code used when a locally accepted tool definition cannot be accepted by Rocket.Chat's A1 receiver. */
export const DEFINITION_INCOMPATIBLE_FOR_SETUP_REASON = "definition-incompatible-for-setup";
const MAX_ZONE_MEANING_CHARS = 500;
const RECEIVER_FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RECEIVER_MAX_JSON_DEPTH = 32;
const RECEIVER_MAX_TOOL_SCHEMA_BYTES = 16 * 1024;
const RECEIVER_MAX_SINGLE_TOOL_BYTES = 32 * 1024;

export type SeatSetupPageApproval = "none" | "read-only" | "tools";
export type SeatSetupCredentialGroupStatus = "open" | "closed" | "held";

export interface SeatSetupConnectorTool {
  readonly name: string;
  readonly readOnly: boolean;
  readonly digest: string;
  readonly approved: boolean;
  readonly dropped: boolean;
  readonly note?: string;
  readonly refusedReason?: string;
}

export interface SeatSetupConnector {
  readonly name: string;
  readonly registrationId: string;
  readonly listingDigest: string;
  readonly host: string;
  readonly path: string;
  readonly authMode: string;
  readonly pageApproval: SeatSetupPageApproval;
  readonly relistHealth: string;
  readonly tools: readonly SeatSetupConnectorTool[];
}

export interface SeatSetupZone {
  readonly name: string;
  readonly connectors: readonly string[];
  readonly groups: readonly CredentialGroup[];
  readonly publicTools: boolean;
  readonly memory: boolean;
  readonly meaning: string;
}

export interface SeatSetupCredentialGroup {
  readonly group: CredentialGroup;
  readonly status: SeatSetupCredentialGroupStatus;
  readonly reason?: string;
  readonly exclusionsApplied: boolean;
}

/** The `setup` block of report contract 1.4.0 and later (`modelRoutes` and `configSync` stay omitted in A2). */
export interface SeatSetupReport {
  readonly connectors: readonly SeatSetupConnector[];
  readonly zones: readonly SeatSetupZone[];
  readonly credentialGroups: readonly SeatSetupCredentialGroup[];
  readonly modelRoutes?: readonly object[];
  readonly configSync?: object;
}

export interface ConnectorRefusedTool {
  readonly name: string;
  readonly reason: string;
}

/** One migrated connector's canonical sorted tool listing, bound to `(connectorName, registrationId, listingDigest)`. */
export interface ConnectorListingPayload {
  readonly connectorName: string;
  readonly registrationId: string;
  readonly listingDigest: string;
  readonly tools: readonly Definition[];
  readonly refused: readonly ConnectorRefusedTool[];
}

/** One bounded `<= 96 KiB` chunk envelope posted to `/api/experimental/ai-agents.engine.connectorDefinitions`. */
export interface ConnectorDefinitionChunk {
  readonly engineId: string;
  readonly connectorName: string;
  readonly registrationId: string;
  readonly listingDigest: string;
  readonly chunkIndex: number;
  readonly chunkCount: number;
  readonly chunkDigest: string;
  readonly tools: readonly Definition[];
  readonly refused: readonly ConnectorRefusedTool[];
}

/** One committed active listing tuple acknowledged by Rocket.Chat in `storedDefinitions` on every report reply. */
export interface StoredDefinitionAck {
  readonly connectorName: string;
  readonly registrationId: string;
  readonly listingDigest: string;
}

export function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

/**
 * Formats a canonical connector HTTPS origin into Rocket.Chat's `setup.connectors[].host` display string
 * (`HOST_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/`). DNS names and IPv4 keep `url.host`; bracketed IPv6 origins
 * strip the brackets (disambiguating an explicit non-default port with `-port-<port>` so it is never confused
 * with an IPv6 hextet).
 */
export function setupConnectorHost(origin: string): string {
  const url = new URL(origin);
  if (url.hostname.startsWith("[") && url.hostname.endsWith("]")) {
    const address = url.hostname.slice(1, -1);
    return url.port === "" ? address : `${address}-port-${url.port}`;
  }
  return url.host;
}

function containsReceiverForbiddenKeyOrDepth(value: unknown, depth = 0): boolean {
  if (depth > RECEIVER_MAX_JSON_DEPTH) return true;
  if (Array.isArray(value)) {
    return value.some((item) => containsReceiverForbiddenKeyOrDepth(item, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      if (RECEIVER_FORBIDDEN_OBJECT_KEYS.has(key)) return true;
      if (containsReceiverForbiddenKeyOrDepth((value as Record<string, unknown>)[key], depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Checks whether a normalized tool definition satisfies Rocket.Chat's pinned `connectorDefinitions.ts` validation
 * (recursive forbidden keys `__proto__`, `constructor`, `prototype`, JSON depth <= 32, and schema/tool byte limits).
 * Locally accepted tools that fail this check keep running locally untouched, while Setup reports them in `refused`
 * with `definition-incompatible-for-setup` rather than mutating their bytes or looping on HTTP 400.
 */
export function isReceiverCompatibleToolDefinition(definition: Definition): boolean {
  if (containsReceiverForbiddenKeyOrDepth(definition.inputSchema)) return false;
  if (Buffer.byteLength(JSON.stringify(definition.inputSchema), "utf8") > RECEIVER_MAX_TOOL_SCHEMA_BYTES) return false;
  if (definition.outputSchema !== undefined) {
    if (containsReceiverForbiddenKeyOrDepth(definition.outputSchema)) return false;
    if (Buffer.byteLength(JSON.stringify(definition.outputSchema), "utf8") > RECEIVER_MAX_TOOL_SCHEMA_BYTES) return false;
  }
  if (definition._meta !== undefined && containsReceiverForbiddenKeyOrDepth(definition._meta)) return false;
  if (definition.icons !== undefined && containsReceiverForbiddenKeyOrDepth(definition.icons)) return false;
  if (Buffer.byteLength(JSON.stringify(definition), "utf8") > RECEIVER_MAX_SINGLE_TOOL_BYTES) return false;
  return true;
}

/** Normalizes one accepted MCP tool definition without `undefined` keys so digests match Rocket.Chat byte-for-byte. */
export function normalizeToolDefinition(definition: Definition): Definition {
  const rawAnnotations = definition.annotations;
  const annotations = rawAnnotations === undefined ? undefined : {
    ...(typeof rawAnnotations.title === "string" && { title: rawAnnotations.title }),
    ...(typeof rawAnnotations.readOnlyHint === "boolean" && { readOnlyHint: rawAnnotations.readOnlyHint }),
    ...(typeof rawAnnotations.destructiveHint === "boolean" && { destructiveHint: rawAnnotations.destructiveHint }),
    ...(typeof rawAnnotations.idempotentHint === "boolean" && { idempotentHint: rawAnnotations.idempotentHint }),
    ...(typeof rawAnnotations.openWorldHint === "boolean" && { openWorldHint: rawAnnotations.openWorldHint }),
  };
  return Object.freeze({
    name: definition.name,
    ...(typeof definition.title === "string" && { title: definition.title }),
    ...(typeof definition.description === "string" && { description: definition.description }),
    inputSchema: definition.inputSchema,
    ...(definition.outputSchema !== undefined && { outputSchema: definition.outputSchema }),
    ...(annotations !== undefined && { annotations }),
    ...(definition._meta !== undefined && { _meta: definition._meta }),
    ...(definition.icons !== undefined && { icons: definition.icons }),
  });
}

/** Canonical SHA-256 hex digest of a connector's sorted listing, matching Rocket.Chat's `computeListingDigest`. */
export function computeListingDigest(input: {
  readonly connectorName: string;
  readonly registrationId: string;
  readonly tools: readonly Definition[];
  readonly refused: readonly ConnectorRefusedTool[];
}): string {
  return sha256Hex(canonical({
    connectorName: input.connectorName,
    registrationId: input.registrationId,
    tools: input.tools,
    refused: input.refused,
  }));
}

/** Canonical SHA-256 hex digest of one chunk's slice, matching Rocket.Chat's `computeChunkDigest`. */
export function computeChunkDigest(input: {
  readonly chunkIndex: number;
  readonly chunkCount: number;
  readonly tools: readonly Definition[];
  readonly refused: readonly ConnectorRefusedTool[];
}): string {
  return sha256Hex(canonical({
    chunkIndex: input.chunkIndex,
    chunkCount: input.chunkCount,
    tools: input.tools,
    refused: input.refused,
  }));
}

/**
 * Sorts a connector's usable and refused tools by UTF-16 name order and computes its canonical `listingDigest`.
 * Any locally accepted tool that the pinned receiver rejects (forbidden recursive keys or depth > 32) is carried
 * truthfully in `refused` with `definition-incompatible-for-setup` without altering the tool's bytes.
 */
export function buildConnectorListingPayload(input: {
  readonly connectorName: string;
  readonly registrationId: string;
  readonly tools: readonly Definition[];
  readonly refused: readonly ConnectorRefusedTool[];
}): ConnectorListingPayload {
  const compatible: Definition[] = [];
  const refusedByName = new Map<string, ConnectorRefusedTool>(
    input.refused.map((item) => [item.name, Object.freeze({ name: item.name, reason: item.reason })]),
  );
  for (const rawTool of input.tools) {
    const normalized = normalizeToolDefinition(rawTool);
    if (isReceiverCompatibleToolDefinition(normalized)) {
      compatible.push(normalized);
    } else if (!refusedByName.has(normalized.name)) {
      refusedByName.set(normalized.name, Object.freeze({
        name: normalized.name,
        reason: DEFINITION_INCOMPATIBLE_FOR_SETUP_REASON,
      }));
    }
  }
  const tools = Object.freeze(compatible.sort((a, b) => compareUtf16(a.name, b.name)));
  const refused = Object.freeze([...refusedByName.values()].sort((a, b) => compareUtf16(a.name, b.name)));
  const listingDigest = computeListingDigest({
    connectorName: input.connectorName,
    registrationId: input.registrationId,
    tools,
    refused,
  });
  return Object.freeze({
    connectorName: input.connectorName,
    registrationId: input.registrationId,
    listingDigest,
    tools,
    refused,
  });
}

const MAX_CHUNK_INDEX_PLACEHOLDER = MAX_DEFINITION_CHUNKS - 1;
const ZERO_DIGEST_PLACEHOLDER = "0".repeat(64);

/**
 * Packs a sorted connector listing greedily into contiguous, non-overlapping chunks whose complete serialized
 * HTTP request bodies each fit strictly within `maxChunkBytes` (default 96 KiB, inside Rocket.Chat's 128 KiB cap).
 */
export function chunkConnectorListing(
  engineId: string,
  listing: ConnectorListingPayload,
  maxChunkBytes: number = MAX_DEFINITION_CHUNK_BYTES,
): readonly ConnectorDefinitionChunk[] {
  if (listing.tools.length + listing.refused.length > MAX_CONNECTOR_TOOLS) {
    throw new Error("definition-listing-too-many-tools");
  }
  const fits = (tools: readonly Definition[], refused: readonly ConnectorRefusedTool[]): boolean => {
    const sample = JSON.stringify({
      engineId,
      connectorName: listing.connectorName,
      registrationId: listing.registrationId,
      listingDigest: listing.listingDigest,
      chunkIndex: MAX_CHUNK_INDEX_PLACEHOLDER,
      chunkCount: MAX_DEFINITION_CHUNKS,
      chunkDigest: ZERO_DIGEST_PLACEHOLDER,
      tools,
      refused,
    });
    return Buffer.byteLength(sample, "utf8") <= maxChunkBytes;
  };

  const buckets: { tools: Definition[]; refused: ConnectorRefusedTool[] }[] = [];
  let current: { tools: Definition[]; refused: ConnectorRefusedTool[] } = { tools: [], refused: [] };
  const flush = () => {
    if (current.tools.length > 0 || current.refused.length > 0) {
      buckets.push(current);
      current = { tools: [], refused: [] };
    }
  };

  for (const tool of listing.tools) {
    const nextTools = [...current.tools, tool];
    if (fits(nextTools, current.refused)) {
      current.tools = nextTools;
      continue;
    }
    flush();
    if (!fits([tool], [])) throw new Error("definition-chunk-too-large");
    current.tools = [tool];
  }

  for (const item of listing.refused) {
    const nextRefused = [...current.refused, item];
    if (fits(current.tools, nextRefused)) {
      current.refused = nextRefused;
      continue;
    }
    flush();
    if (!fits([], [item])) throw new Error("definition-chunk-too-large");
    current.refused = [item];
  }

  flush();
  if (buckets.length === 0) buckets.push({ tools: [], refused: [] });
  if (buckets.length > MAX_DEFINITION_CHUNKS) throw new Error("definition-too-many-chunks");

  const chunkCount = buckets.length;
  return Object.freeze(buckets.map((bucket, chunkIndex) => {
    const tools = Object.freeze([...bucket.tools]);
    const refused = Object.freeze([...bucket.refused]);
    const chunkDigest = computeChunkDigest({ chunkIndex, chunkCount, tools, refused });
    const chunk: ConnectorDefinitionChunk = Object.freeze({
      engineId,
      connectorName: listing.connectorName,
      registrationId: listing.registrationId,
      listingDigest: listing.listingDigest,
      chunkIndex,
      chunkCount,
      chunkDigest,
      tools,
      refused,
    });
    if (Buffer.byteLength(JSON.stringify(chunk), "utf8") > maxChunkBytes) {
      throw new Error("definition-chunk-too-large");
    }
    return chunk;
  }));
}

/**
 * Concise, single-line plain-English description of an operator-declared data zone, guaranteed to stay within
 * Rocket.Chat's 1..500 character `setup.zones[].meaning` limit even at maximum zone size.
 */
export function setupZoneMeaning(zone: Zone): string {
  const publicSentence = zone.publicTools ? "Public read tools are allowed." : "Public read tools are blocked.";
  const sandboxSentence = zone.sandbox === true ? "Browser and internet-enabled commands are allowed." : "Browser and internet-enabled commands are blocked.";
  const memorySentence = zone.memory ? "Conversation memory is allowed." : "Conversation memory is off.";
  const members = [...zone.connectors.map((c) => `connector ${c}`), ...zone.groups.map((g) => `${g} tools`)];
  const full = `Combines ${members.join(", ")}. ${publicSentence} ${sandboxSentence} ${memorySentence}`;
  if (full.length <= MAX_ZONE_MEANING_CHARS) return full;
  const connectorLabel = `${String(zone.connectors.length)} ${zone.connectors.length === 1 ? "connector" : "connectors"}`;
  const groupLabel = zone.groups.length > 0 ? ` and ${String(zone.groups.length)} credential ${zone.groups.length === 1 ? "group" : "groups"}` : "";
  return `Combines ${connectorLabel}${groupLabel}. ${publicSentence} ${sandboxSentence} ${memorySentence}`;
}

/** Builds the real status of every built-in credential group from the installation's own configuration. */
export function buildSetupCredentialGroups(input: {
  readonly openGroups: readonly CredentialGroup[];
  readonly heldGroups: readonly CredentialGroup[];
  readonly heldReason?: string;
}): readonly SeatSetupCredentialGroup[] {
  const open = new Set(input.openGroups);
  const held = new Set(input.heldGroups);

  return Object.freeze(credentialGroups.map((group) => {
    const status: SeatSetupCredentialGroupStatus = !open.has(group)
      ? "closed"
      : held.has(group)
        ? "held"
        : "open";
    const reason = status === "held" ? input.heldReason : undefined;
    return Object.freeze({
      group,
      status,
      ...(reason !== undefined && { reason }),
      exclusionsApplied: false,
    });
  }));
}
