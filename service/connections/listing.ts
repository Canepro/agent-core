import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import { z } from "zod";
import { operatorId, type Connection } from "../contract/connections.ts";
import { literalsRefusal, normalizeSchema, schemaLimits, schemaRefusal, valueRefusal, type JsonSchema } from "./schema.ts";

/** A listed tool name as MCP servers use them (1 to 64 of A-Z, a-z, 0-9, `_`, `.`, `-`). */
export const listedToolName = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).refine(name => name !== "__proto__" && name !== "constructor" && name !== "prototype");
/** An argument schema the client can enforce (service/connections/schema.ts), its root an object. */
export type ObjectSchema = JsonSchema & { type: "object" };
const argumentSchema = z.custom<ObjectSchema>(value => schemaRefusal(value) === undefined);
const definition = z.strictObject({
  name: listedToolName, title: z.string().max(200).optional(), description: z.string().max(2000).optional(),
  inputSchema: argumentSchema, outputSchema: argumentSchema.optional(), annotations: z.strictObject({
    title: z.string().max(200).optional(), readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(), openWorldHint: z.boolean().optional(),
  }).optional(),
  // Fields servers add that the client neither shows nor uses; they still count in the digest.
  _meta: z.record(z.string().max(200), z.unknown()).optional(), icons: z.array(z.unknown()).max(8).optional(),
}).refine(tool => Buffer.byteLength(JSON.stringify(tool)) <= 32_768);
export type Definition = z.infer<typeof definition>;
/** One listed tool definition as the client accepts it; a connector's registry stores the approved one. */
export const toolDefinition = definition;
// MCP results may carry fields this client does not use (`_meta`, or a later revision's cache hints such as `ttlMs`
// and `cacheScope` that GitHub's server sends to 2025-era clients). They are dropped here; the frame cap bounds their size.
const page = z.object({ tools: z.array(z.unknown()).max(50), nextCursor: z.string().min(1).max(512).optional() });

/**
 * A listed tool as the client keeps it (ADR 0072 P3): its input and output schemas normalised (local references
 * inlined, `schemaRefusal` passed), the definition accepted, and its schema string literals within the cap together.
 * That one canonical definition is what setup, relist, review, compile and execute hash and compare.
 */
export function acceptTool(raw: unknown): { tool: Definition } | { refusal: string } {
  const listed = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  if (!listedToolName.safeParse(listed["name"]).success) return { refusal: "tool-name-unsupported" };
  const normal = { ...listed };
  for (const key of ["inputSchema", "outputSchema"] as const) {
    if (key === "outputSchema" && listed[key] === undefined) continue;
    const done = normalizeSchema(listed[key]);
    if ("refusal" in done) return done;
    normal[key] = done.schema;
  }
  const parsed = definition.safeParse(normal);
  if (!parsed.success) return { refusal: "definition-unsupported" };
  const literals = toolLiteralsRefusal(parsed.data);
  return literals === undefined ? { tool: parsed.data } : { refusal: literals };
}

/** `schema-literals-too-long` when a tool's input and output schema string literals together pass the cap. A stored
 * definition from before the cap still reads (registry.ts); the runtime withholds it and a run never offers it. */
export const toolLiteralsRefusal = (tool: Pick<Definition, "inputSchema" | "outputSchema">): string | undefined => literalsRefusal(tool.inputSchema, tool.outputSchema);

/** Why a listed tool cannot be used, as a fixed code: the operator sees it beside the tool's name (decision 471). */
export function toolRefusal(raw: unknown): string {
  const accepted = acceptTool(raw);
  return "refusal" in accepted ? accepted.refusal : "definition-unsupported";
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, child]) => JSON.stringify(key) + ":" + canonical(child)).join(",") + "}";
  }
  return JSON.stringify(value);
}
export function definitionDigest(tool: Definition) {
  return createHash("sha256").update(canonical(tool)).digest("hex");
}

/** Whether the server's own annotations declare the tool read-only (and not destructive). */
export function isDeclaredReadOnly(tool: Definition): boolean {
  return tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true;
}

/** Whether a tool whose server omitted `readOnlyHint` may be approved via per-tool operator attestation.
 * Tools with `readOnlyHint === false` or `destructiveHint === true` are strictly refused. */
export function canAttestReadOnly(tool: Definition): boolean {
  return tool.annotations?.readOnlyHint === undefined && tool.annotations?.destructiveHint !== true;
}

/** Runtime read-only gate: allows tools declared read-only by the server, or tools missing `readOnlyHint`
 * (and not destructive) when backed by a valid per-tool operator attestation. */
export function isEffectiveReadOnly(tool: Definition, attestedBy?: string): boolean {
  return isDeclaredReadOnly(tool) ||
    (attestedBy !== undefined && operatorId.safeParse(attestedBy).success && canAttestReadOnly(tool));
}

/** A result exists only after the terminal page. SDK aggregate caching is never involved. Any tool the client cannot
 * use refuses the whole listing, unless the caller collects such tools in `refused` by name with a fixed reason
 * (the operator's discovery, decision 471); a tool whose name itself is unusable always refuses it. */
export async function completeListing(client: Client, signal: AbortSignal, refused?: Map<string, string>) {
  const tools = new Map<string, Definition>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  // Transport admits up to the configured response frame cap (256 KiB default, 1 MiB ceiling) per raw frame, at most four pages.
  for (let count = 0; count < 4; count++) {
    const result = await client.request({ method: "tools/list", params: cursor ? { cursor } : {} }, page, { signal });
    for (const raw of result.tools) {
      // Normalised before it is accepted, on discovery and on every relist alike (ADR 0072 P3).
      const accepted = acceptTool(raw);
      const name = "tool" in accepted ? accepted.tool.name : (raw as { name?: unknown } | null)?.name;
      if ("refusal" in accepted && (refused === undefined || !listedToolName.safeParse(name).success)) throw new Error("listing-refused");
      if (typeof name !== "string" || tools.has(name) || refused?.has(name) || tools.size + (refused?.size ?? 0) >= 50) throw new Error("listing-refused");
      if ("tool" in accepted) tools.set(name, accepted.tool);
      else refused?.set(name, accepted.refusal);
    }
    cursor = result.nextCursor;
    if (cursor === undefined) return tools;
    if (cursors.has(cursor)) throw new Error("listing-incomplete");
    cursors.add(cursor);
  }
  throw new Error("listing-incomplete");
}

/** Drop top-level own null or undefined optional approved arguments whose schema rejects null,
 * so model-shaped optional null/undefined values reach checkArguments, the call permit, and MCP cleanly. */
export function stripNullishOptionalArguments(
  tool: Definition,
  fields: Connection["tools"][number]["arguments"],
  rawArgs: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned = structuredClone(rawArgs);
  const properties = tool.inputSchema.properties ?? {};
  const required = new Set(tool.inputSchema.required ?? []);
  for (const [key, value] of Object.entries(cleaned)) {
    if (value !== null && value !== undefined) continue;
    if (!Object.hasOwn(properties, key) || !Object.hasOwn(fields, key) || required.has(key)) continue;
    const field = properties[key];
    if (field !== undefined && (value === undefined || valueRefusal(field, null) !== undefined)) {
      Reflect.deleteProperty(cleaned, key);
    }
  }
  return cleaned;
}

export function checkArguments(tool: Definition, fields: Connection["tools"][number]["arguments"], args: Record<string, unknown>) {
  const properties = tool.inputSchema.properties ?? {};
  if (tool.inputSchema.required?.some(key => !Object.hasOwn(args, key))) throw new Error("arguments-refused");
  if (Buffer.byteLength(JSON.stringify(args)) > schemaLimits.valueBytes) throw new Error("arguments-refused");
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(fields, key) || !Object.hasOwn(properties, key)) throw new Error("arguments-refused");
    const field = properties[key];
    const narrowed = fields[key];
    if (!field || !narrowed) throw new Error("arguments-refused");
    // A structured argument (object, array, union) is checked against the listed schema itself (decision 471).
    if (narrowed.type === "json") {
      if (valueRefusal(field, value)) throw new Error("arguments-refused");
      continue;
    }
    if (narrowed.type !== field.type ||
        (narrowed.type === "string" && (typeof value !== "string" || Array.from(value).length > narrowed.maxLength ||
          (narrowed.enum && !narrowed.enum.includes(value))))) throw new Error("arguments-refused");
    if ((field.type === "integer" ? !Number.isSafeInteger(value) : typeof value !== field.type) ||
        (typeof value === "string" && Array.from(value).length > (field.maxLength ?? 200)) ||
        (typeof value === "number" && !Number.isFinite(value)) ||
        (field.enum && !field.enum.some(item => item === value)) || valueRefusal(field, value)) throw new Error("arguments-refused");
  }
}
