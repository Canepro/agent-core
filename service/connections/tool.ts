import type { Client } from "@modelcontextprotocol/client";
import type { Connection } from "../contract/connections.ts";
import { clipRedacted, redactSource } from "../tools/source-text.ts";
import { modelVisible } from "../tools/visible.ts";
import { placeholderDescriptions, reviewedDescription, type DescriptionKind } from "./description.ts";
import { completeListing, definitionDigest, isEffectiveReadOnly, toolLiteralsRefusal, type Definition } from "./listing.ts";
import { structure, type JsonSchema } from "./schema.ts";

type Approval = Connection["tools"][number];
/** One argument as the run offers it to the model. */
export type MetadataProperty = { type: "string"; maxLength: number; enum?: string[] } | { type: "boolean" | "integer" | "number" } | { type: "json"; schema: JsonSchema };
const fold = (s: string) => s.trim().toLowerCase().replace(/\s+/gu, " ");

/**
 * How a connector tool is presented (ADR 0072 P3): who wrote its model description, and whether its schema string
 * literals are withheld from the model (until an administrator reviews this definition's digest).
 */
export interface Presentation { readonly descriptionKind?: DescriptionKind; readonly hideLiterals?: boolean; readonly mayAct?: boolean }
// `hideLiterals` true withholds every literal; false offers a reviewed plain string field's `enum` too, so the model's
// schema, the review views and `valueRefusal` read the same values. `mayAct` is set only by the connector runtime for a
// tool it opens with connector actions on (ADR 0072 P3), whose every call the token host's approval gate decides: the
// read-only check gives way to that gate, and nothing else does.

/** Throws unless `ref.modelDescription` is what its kind allows: an operator's note never repeats the server's title or
 * description; a reviewed server description is exactly this definition's description, cleaned and wrapped as
 * untrusted; a placeholder is one of the engine's own. */
function checkDescription(ref: Approval, definition: Definition, kind: DescriptionKind): void {
  if (kind === "placeholder") { if (!placeholderDescriptions.has(ref.modelDescription)) throw new Error("description-invalid"); return; }
  if (kind === "server-reviewed") { if (ref.modelDescription !== reviewedDescription(definition.description).text) throw new Error("description-invalid"); return; }
  if ([definition.title, definition.description, definition.annotations?.title].some(s => s && fold(s) === fold(ref.modelDescription)))
    throw new Error("description-copied");
}

/** Only inert comparison evidence enters here. The registry and approval
 * owners must supply an immutable binding before selecting a model tool. */
export function connectionToolMetadata(ref: Approval, incarnation: string, definition: Definition, presentation: Presentation = {}) {
  if (ref.incarnation !== incarnation || ref.name !== definition.name || ref.digest !== definitionDigest(definition))
    throw new Error("approval-stale");
  if (presentation.mayAct !== true && !isEffectiveReadOnly(definition, ref.attestedBy)) throw new Error("tool-not-read-only");
  // A stored definition from before the literal cap never reaches a model (ADR 0072 P3).
  if (toolLiteralsRefusal(definition) !== undefined) throw new Error("schema-literals-too-long");
  // The kind comes only from the caller: text that looks like engine text is still an operator's note (ADR 0072 P3).
  checkDescription(ref, definition, presentation.descriptionKind ?? "operator");
  // A connector says either way; a record connection (no presentation) keeps its shapes as before.
  const hideLiterals = presentation.hideLiterals === true, showEnums = presentation.hideLiterals === false;
  const required = definition.inputSchema.required ?? [];
  const listed = definition.inputSchema.properties ?? {};
  const properties: Record<string, MetadataProperty> = Object.fromEntries(Object.entries(ref.arguments).map(([name, narrowed]): [string, MetadataProperty] => {
    const field = Object.hasOwn(listed, name) ? listed[name] : undefined;
    if (field === undefined) throw new Error("arguments-refused");
    // A structured argument offers the model the schema's shape only, never the server's prose (decision 471), and
    // no schema string literal until its digest is reviewed.
    if (narrowed.type === "json") return [name, { type: "json", schema: structure(field, { hideLiterals }) }];
    if (narrowed.type !== field.type || (narrowed.type === "string" && (narrowed.maxLength > (field.maxLength ?? 2000) ||
          narrowed.enum?.some(item => !field.enum?.includes(item))))) throw new Error("arguments-refused");
    if (narrowed.type !== "string") return [name, { type: narrowed.type }];
    return [name, { type: narrowed.type, maxLength: narrowed.maxLength, ...(showEnums && narrowed.enum !== undefined && { enum: [...narrowed.enum] }) }];
  }));
  if (required.some(name => !Object.hasOwn(properties, name))) throw new Error("arguments-refused");
  if (ref.result.mode === "fields" && ref.result.paths.some(path => !Object.hasOwn(definition.outputSchema?.properties ?? {}, path)))
    throw new Error("result-path-refused");
  return { description: ref.modelDescription, inputSchema: { type: "object", properties, required: [...required], additionalProperties: false } };
}

/** A connector's stored approved definition as a run offers it (decision 461): no listing, the same digest,
 * read-only, description and argument checks as an exposure, each scanned. */
export function storedConnectionTool(approval: Approval, incarnation: string, definition: Definition,
  checks: Pick<ReleaseChecks, "current" | "scanDecoded">, presentation: Presentation = {}) {
  let drift = false;
  try {
    checks.current();
    if (definitionDigest(definition) !== approval.digest) {
      drift = true;
      throw new Error("tool-changed");
    }
    checks.scanDecoded(definition);
    const metadata = connectionToolMetadata(structuredClone(approval), incarnation, definition, presentation);
    checks.current();
    checks.scanDecoded(metadata);
    return metadata;
  } catch { throw new Error(drift ? "tool-changed" : "tool-unavailable"); }
}

/** A fixture exposure attempt consumes the same strict complete walker as
 * run and discovery. Its listing may have reached the receiver, so it is
 * recorded, as an error when no complete listing came back, before anything
 * leaves. No registry or model is connected to this projection. */
export async function projectConnectionTool(client: Client, signal: AbortSignal, connection: Pick<Connection, "destination">,
  approval: Approval, incarnation: string, checks: ReleaseChecks = closed) {
  let drift = false;
  try {
    checks.current();
    const ref = structuredClone(approval);
    let listing: Awaited<ReturnType<typeof completeListing>> | undefined;
    try { listing = await completeListing(client, signal); }
    finally {
      await checks.writeRead({ system: "connection", identity: "anonymous", recordType: "connection-listing",
        recordId: connection.destination, outcome: listing ? "ok" : "error", status: null });
    }
    signal.throwIfAborted();
    checks.current();
    const definition = listing.get(ref.name);
    if (!definition || definitionDigest(definition) !== ref.digest) {
      drift = true;
      throw new Error("tool-changed");
    }
    checks.scanDecoded(definition);
    const metadata = connectionToolMetadata(ref, incarnation, definition);
    signal.throwIfAborted();
    checks.current();
    checks.scanDecoded(metadata);
    return metadata;
  } catch { throw new Error(drift ? "tool-changed" : "tool-unavailable"); }
}

const MAX_TOOL_ERROR_CHARS = 1_000;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function projectRead(source: string, ref: Approval, definition: Definition, raw: Record<string, unknown>) {
  const items = Array.isArray(raw["content"]) ? raw["content"] as unknown[] : [];
  const fields = object(raw["structuredContent"]);
  let removed = items.length + Object.keys(fields).length + Object.keys(raw).filter(k => !["content", "structuredContent", "isError"].includes(k)).length;
  const extractText = () => {
    const kept: string[] = [];
    for (const item of items) {
      const block = object(item);
      if (block["type"] === "text" && typeof block["text"] === "string") {
        kept.push(block["text"]);
        removed--;
        removed += Object.keys(block).filter(key => key !== "type" && key !== "text").length;
      }
    }
    return kept.join("\n");
  };
  let envelope;
  if (raw["isError"] === true) {
    const joined = extractText();
    envelope = joined.trim().length > 0
      ? { source, error: "tool-error", untrusted: true, content: joined }
      : { source, error: "tool-error", untrusted: true };
  } else if (ref.result.mode === "text") {
    envelope = { source, untrusted: true, content: extractText() };
  } else {
    const kept = new Map<string, unknown>();
    for (const path of new Set(ref.result.paths)) {
      const value = fields[path];
      if (!Object.hasOwn(fields, path)) continue;
      const type = definition.outputSchema?.properties?.[path]?.type;
      if (type === "integer" ? !Number.isSafeInteger(value) : typeof value !== type) throw new Error("result-refused");
      kept.set(path, value);
      removed--;
    }
    envelope = { source, untrusted: true, content: Object.fromEntries(kept) };
  }
  return { envelope, removed };
}

/**
 * The projected envelope with every string of its content passed through the
 * pre-cut boundary (source-text.ts): a registered value anywhere withholds the
 * whole result, and secret shapes are replaced, counted in secretsRedacted.
 * When `maxContentChars` is set (MCP `isError` text), clipping happens only
 * after `redactSource` via `clipRedacted` so cuts never split a marker.
 * modelVisible then replaces a structured field whose own key names a secret.
 */
function redactEnvelope(envelope: Record<string, unknown>, maxContentChars?: number): Record<string, unknown> {
  if (!("content" in envelope)) return envelope;
  let secrets = 0;
  const redact = (value: unknown): unknown => {
    if (typeof value === "string") {
      const done = redactSource(value);
      secrets += done.secrets;
      return maxContentChars === undefined ? done.text : clipRedacted(done.text, maxContentChars) ?? "";
    }
    if (Array.isArray(value)) return value.map(redact);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
    return value;
  };
  const content = redact(envelope["content"]);
  return { ...envelope, content, ...(secrets > 0 ? { secretsRedacted: secrets } : {}) };
}

/** One access ledger row per attempt that may have reached the receiver.
 * MCP has no HTTP status for a tool result, so `status` stays null. `unknown` is a call whose transport ended after it
 * was sent without saying whether the receiver acted (ADR 0072). */
export interface ReadReceipt {
  system: "connection"; identity: "anonymous"; recordType: "connection-tool" | "connection-listing"; recordId: string;
  /** No server status reaches the ledger, except 429 on a call whose outcome is therefore unknown. */
  outcome: "ok" | "error" | "unknown"; status: null | 429;
}
export interface ReleaseChecks {
  current(): void;
  scanDecoded(value: unknown): void;
  writeRead(row: ReadReceipt): Promise<void>;
}
const closed: ReleaseChecks = {
  current() { throw new Error("purpose-dormant"); },
  scanDecoded() { throw new Error("slot-unavailable"); },
  writeRead() { return Promise.reject(new Error("ledger-unavailable")); },
};

/** Projection and handoff for the anonymous fixture. The ledger port gets
 * identifiers only. The final checks run after its last asynchronous wait. */
export async function releaseConnectionResult(connection: Pick<Connection, "destination">,
  ref: Approval, incarnation: string, definition: Definition, result: unknown, checks: ReleaseChecks = closed, presentation: Presentation = {}) {
  try {
    checks.current();
    connectionToolMetadata(ref, incarnation, definition, presentation);
    const source = "connection:" + connection.destination + "/" + ref.name;
    const raw = object(result);
    const isError = raw["isError"] === true;
    let projection;
    try { projection = projectRead(source, ref, definition, raw); }
    finally {
      await checks.writeRead({ system: "connection", identity: "anonymous", recordType: "connection-tool",
        recordId: connection.destination + "/" + ref.name, outcome: projection && !("error" in projection.envelope) ? "ok" : "error", status: null });
    }
    const { envelope, removed } = projection;
    checks.current();
    checks.scanDecoded(envelope);
    const visible = modelVisible(redactEnvelope(envelope, isError ? MAX_TOOL_ERROR_CHARS : undefined));
    checks.scanDecoded(visible);
    return { visible, removed, isError };
  } catch { throw new Error("connection-result-withheld"); }
}
