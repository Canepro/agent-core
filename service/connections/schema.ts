// A connector tool's argument schema (decision 471): the JSON Schema real MCP servers list (objects, arrays, unions,
// additionalProperties), accepted within bounds and checked here. Three uses, one reading:
// - `schemaRefusal` decides whether a listed schema is one we can enforce, with a fixed reason when it is not;
// - `valueRefusal` checks an argument value against it before the call leaves;
// - `structure` keeps only the keywords that shape a value, so no server prose (descriptions, titles, examples)
//   reaches the model through the input schema the run offers, and with `hideLiterals` no `enum` or `const` string.
// Before any of them, `normalizeSchema` inlines the schema's own `#/$defs/...` and `#/definitions/...` references
// within the same limits (ADR 0072 P3), so one canonical definition is checked, hashed, reviewed and called.
// The server still validates what we do not (patterns, formats); we never send a value our own reading refuses.
import { z } from "zod";

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  additionalProperties?: boolean | JsonSchema;
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  maxLength?: number;
  minLength?: number;
  maxItems?: number;
  minItems?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  description?: string;
  title?: string;
}

/** Limits on one schema and on one argument value. */
export const schemaLimits = Object.freeze({ depth: 6, nodes: 200, properties: 50, options: 8, enum: 50, bytes: 16_384, items: 100, valueBytes: 16_384 });

const types = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
/** Keywords that shape a value; each is checked by `valueRefusal`. */
const shaping = new Set(["type", "properties", "required", "items", "additionalProperties", "enum", "const", "anyOf", "oneOf",
  "maxLength", "minLength", "maxItems", "minItems", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]);
/** Keywords kept but not enforced here: annotations, and checks the server makes itself. */
const annotations = new Set(["description", "title", "default", "examples", "format", "pattern", "$schema", "deprecated",
  "readOnly", "writeOnly", "uniqueItems", "multipleOf", "nullable"]);
/** Vendor extension keywords (`x-*`) accepted in schemas as ignored annotations; kept out of `shaping` so `structure()` strips them. */
const extensionKeyword = /^x-[A-Za-z0-9_.-]{1,62}$/;
/** Argument and property names: what servers use, never a name that reaches an object's prototype. */
export const argumentName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/)
  .refine(name => name !== "__proto__" && name !== "constructor" && name !== "prototype");

/** A value a schema may name in `enum` or `const`: null, a boolean, a finite number, or a short string with no control
 * or line-break characters (decision 476). */
const plainValue = (value: unknown) => value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) ||
  (typeof value === "string" && /^[^\p{C}\p{Zl}\p{Zp}]{0,200}$/u.test(value));
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Why `schema` cannot be enforced here, or undefined when it can. A root must be an object schema. */
export function schemaRefusal(schema: unknown, root = true): string | undefined {
  if (!isObject(schema)) return "schema-invalid";
  if (Buffer.byteLength(JSON.stringify(schema)) > schemaLimits.bytes) return "schema-too-large";
  if (root && schema["type"] !== "object") return "schema-root-not-object";
  let nodes = 0;
  const walk = (node: unknown, depth: number): string | undefined => {
    if (!isObject(node)) return "schema-invalid";
    if (++nodes > schemaLimits.nodes) return "schema-too-large";
    if (depth > schemaLimits.depth) return "schema-too-deep";
    for (const key of Object.keys(node)) if (!shaping.has(key) && !annotations.has(key) && !extensionKeyword.test(key)) return "schema-keyword-unsupported";
    const type = node["type"];
    if (type !== undefined && !(typeof type === "string" ? types.has(type) : Array.isArray(type) && type.length > 0 && type.every(t => typeof t === "string" && types.has(t))))
      return "schema-type-unsupported";
    for (const key of ["maxLength", "minLength", "maxItems", "minItems"]) if (node[key] !== undefined && !Number.isSafeInteger(node[key])) return "schema-invalid";
    for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) if (node[key] !== undefined && !isNumber(node[key])) return "schema-invalid";
    // Enum and const values reach the model as data in the schema: bounded, plain values only (decision 476).
    const values = node["enum"];
    if (values !== undefined && (!Array.isArray(values) || values.length === 0 || values.length > schemaLimits.enum || !values.every(plainValue)))
      return "schema-value-unsupported";
    if (node["const"] !== undefined && !plainValue(node["const"])) return "schema-value-unsupported";
    const properties = node["properties"];
    if (properties !== undefined) {
      if (!isObject(properties) || Object.keys(properties).length > schemaLimits.properties) return "schema-invalid";
      for (const [name, child] of Object.entries(properties)) {
        if (!argumentName.safeParse(name).success) return "schema-property-name-unsupported";
        const refusal = walk(child, depth + 1);
        if (refusal) return refusal;
      }
    }
    const required = node["required"];
    if (required !== undefined && (!Array.isArray(required) || required.length > schemaLimits.properties ||
        new Set(required).size !== required.length || !required.every(name => typeof name === "string" && isObject(properties) && Object.hasOwn(properties, name))))
      return "schema-invalid";
    const additional = node["additionalProperties"];
    if (additional !== undefined && typeof additional !== "boolean") {
      const refusal = walk(additional, depth + 1);
      if (refusal) return refusal;
    }
    if (node["items"] !== undefined) {
      const refusal = walk(node["items"], depth + 1);
      if (refusal) return refusal;
    }
    for (const key of ["anyOf", "oneOf"]) {
      const options = node[key];
      if (options === undefined) continue;
      if (!Array.isArray(options) || options.length === 0 || options.length > schemaLimits.options) return "schema-invalid";
      for (const option of options) {
        const refusal = walk(option, depth + 1);
        if (refusal) return refusal;
      }
    }
    return undefined;
  };
  return walk(schema, 0);
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isSafeInteger(value) ? "integer" : "number";
  return typeof value;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Whether `value` is one this schema allows, as far as its shaping keywords say. Undefined when it is. */
export function valueRefusal(schema: JsonSchema, value: unknown, depth = 0): string | undefined {
  const refused = "arguments-refused";
  if (depth > schemaLimits.depth + 2) return refused;
  if (depth === 0 && (value === undefined || Buffer.byteLength(JSON.stringify(value)) > schemaLimits.valueBytes)) return refused;
  if (typeof value === "number" && !Number.isFinite(value)) return refused;
  const declared = schema.type === undefined ? undefined : Array.isArray(schema.type) ? schema.type : [schema.type];
  const actual = typeOf(value);
  if (declared && !declared.some(t => t === actual || (t === "number" && actual === "integer"))) return refused;
  if (schema.enum && !schema.enum.some(item => same(item, value))) return refused;
  if (schema.const !== undefined && !same(schema.const, value)) return refused;
  if (schema.anyOf && !schema.anyOf.some(option => valueRefusal(option, value, depth + 1) === undefined)) return refused;
  if (schema.oneOf && schema.oneOf.filter(option => valueRefusal(option, value, depth + 1) === undefined).length !== 1) return refused;
  if (typeof value === "string") {
    const length = Array.from(value).length;
    if ((schema.maxLength !== undefined && length > schema.maxLength) || (schema.minLength !== undefined && length < schema.minLength)) return refused;
  }
  if (typeof value === "number") {
    if ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum) ||
        (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) ||
        (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum)) return refused;
  }
  if (Array.isArray(value)) {
    if (value.length > schemaLimits.items || (schema.maxItems !== undefined && value.length > schema.maxItems) ||
        (schema.minItems !== undefined && value.length < schema.minItems)) return refused;
    if (schema.items) for (const item of value) if (valueRefusal(schema.items, item, depth + 1)) return refused;
  }
  if (isObject(value)) {
    const properties = schema.properties ?? {};
    if (schema.required?.some(name => !Object.hasOwn(value, name))) return refused;
    for (const [key, child] of Object.entries(value)) {
      if (!argumentName.safeParse(key).success) return refused;
      const known = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (known) { if (valueRefusal(known, child, depth + 1)) return refused; continue; }
      if (schema.additionalProperties === false) return refused;
      if (isObject(schema.additionalProperties) && valueRefusal(schema.additionalProperties, child, depth + 1)) return refused;
    }
  }
  return undefined;
}

/** The schema's shaping keywords only: what the model is offered, with no server prose in it. With `hideLiterals`, no
 * `enum` or `const` string either (ADR 0072 P3): a string `const` or an all-string `enum` becomes `{ type: "string" }`,
 * and a mixed `enum` keeps its other values beside a plain string. `valueRefusal` still checks the full schema. */
export function structure(schema: JsonSchema, options: { hideLiterals?: boolean } = {}): JsonSchema {
  const hide = options.hideLiterals === true;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!shaping.has(key)) continue;
    if (key === "properties" && isObject(value)) out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, structure(child as JsonSchema, options)]));
    else if ((key === "items" || key === "additionalProperties") && isObject(value)) out[key] = structure(value, options);
    else if ((key === "anyOf" || key === "oneOf") && Array.isArray(value)) out[key] = value.map(option => structure(option as JsonSchema, options));
    else out[key] = structuredClone(value);
  }
  if (!hide) return out;
  if (typeof out["const"] === "string") { delete out["const"]; out["type"] = "string"; }
  const values = out["enum"];
  if (Array.isArray(values) && values.some(value => typeof value === "string")) {
    const others = values.filter(value => typeof value !== "string");
    delete out["enum"];
    if (others.length === 0) out["type"] = "string";
    else if (out["anyOf"] === undefined && out["oneOf"] === undefined) out["anyOf"] = [{ type: "string" }, { enum: others }];
  }
  return out;
}

/** Every string value of `enum` or `const` at any depth of a normalised schema (ADR 0072 P3), in the order met. */
export function schemaStringLiterals(schema: JsonSchema | undefined): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (!isObject(node)) return;
    if (typeof node["const"] === "string") out.push(node["const"]);
    if (Array.isArray(node["enum"])) for (const value of node["enum"]) if (typeof value === "string") out.push(value);
    if (isObject(node["properties"])) for (const child of Object.values(node["properties"])) walk(child);
    walk(node["items"]);
    walk(node["additionalProperties"]);
    for (const key of ["anyOf", "oneOf"]) if (Array.isArray(node[key])) for (const option of node[key]) walk(option);
  };
  walk(schema);
  return out;
}

/** Every property name at any depth of a normalised schema, once each: the only schema text a model sees before review. */
export function schemaPropertyNames(schema: JsonSchema | undefined): string[] {
  const out = new Set<string>();
  const walk = (node: unknown): void => {
    if (!isObject(node)) return;
    if (isObject(node["properties"])) for (const [name, child] of Object.entries(node["properties"])) { out.add(name); walk(child); }
    walk(node["items"]);
    walk(node["additionalProperties"]);
    for (const key of ["anyOf", "oneOf"]) if (Array.isArray(node[key])) for (const option of node[key]) walk(option);
  };
  walk(schema);
  return [...out];
}

/** The most Unicode characters a tool's schema string literals may hold together (ADR 0072 P3): over it, the tool is refused. */
export const schemaLiteralCap = 500;
/** `schema-literals-too-long` when the literals of all `schemas` together pass the cap; never a truncation. */
export function literalsRefusal(...schemas: (JsonSchema | undefined)[]): string | undefined {
  const length = schemas.flatMap(schemaStringLiterals).reduce((sum, literal) => sum + Array.from(literal).length, 0);
  return length > schemaLiteralCap ? "schema-literals-too-long" : undefined;
}

/** The keywords a local reference may sit beside: prose and vendor notes, never a shaping keyword it would have to meet. */
const beside = (key: string) => annotations.has(key) || extensionKeyword.test(key);
/** Where a local reference may point: `#/$defs/...` or `#/definitions/...`, each segment RFC 6901 escaped. */
const localRef = /^#\/(\$defs|definitions)\/([^%]+)$/;

/**
 * The schema with its local references inlined (ADR 0072 P3), or a fixed refusal. Only `#/$defs/...` and
 * `#/definitions/...` pointers into the document itself are followed, never fetched; a cycle, an unknown or external
 * target, or a shaping keyword beside a reference refuses. The byte, node and depth limits hold while it copies, and
 * every reference followed counts as a node, so a small document whose references fan out, loop or alias one another
 * in a long chain never grows or walks past them. `$ref`, `$defs` and `definitions` are left
 * out of what it returns, and `schemaRefusal` then checks the whole result.
 */
export function normalizeSchema(raw: unknown, root = true): { schema: JsonSchema } | { refusal: string } {
  if (!isObject(raw)) return { refusal: "schema-invalid" };
  class Refused extends Error {}
  const stop = (code: string): never => { throw new Refused(code); };
  let bytes = 0, nodes = 0;
  const spend = (count: number) => { bytes += count; if (bytes > schemaLimits.bytes) stop("schema-too-large"); };
  const target = (ref: unknown): Record<string, unknown> => {
    const match = typeof ref === "string" ? localRef.exec(ref) : null;
    if (match === null) return stop("schema-ref-unsupported");
    let at: unknown = raw[match[1] ?? ""];
    for (const segment of (match[2] ?? "").split("/").map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"))) {
      if (!isObject(at) || !Object.hasOwn(at, segment)) return stop("schema-ref-unresolved");
      at = at[segment];
    }
    return isObject(at) ? at : stop("schema-ref-unresolved");
  };
  // Plain JSON under a keyword that is not a schema (enum values, required names): copied and counted, never followed.
  const data = (value: unknown, level: number): unknown => {
    if (level > 32) stop("schema-too-deep");
    if (Array.isArray(value)) { spend(2); return value.map(item => { spend(1); return data(item, level + 1); }); }
    if (isObject(value)) {
      spend(2);
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(value)) { spend(Buffer.byteLength(JSON.stringify(key)) + 2); Object.defineProperty(out, key, { value: data(child, level + 1), enumerable: true, writable: true, configurable: true }); }
      return out;
    }
    spend(Buffer.byteLength(JSON.stringify(value)));
    return value;
  };
  // The references on the path from the root to the node being copied: entered on the way down, left on the way back.
  const onPath = new Set<string>();
  const node = (value: unknown, depth: number): unknown => {
    if (!isObject(value)) return data(value, depth);
    if (++nodes > schemaLimits.nodes) stop("schema-too-large");
    if (depth > schemaLimits.depth) stop("schema-too-deep");
    let source = value;
    const entered: string[] = [];
    // A reference, and a reference's target that is one, is replaced by what it points at; its prose stays beside it.
    // Every hop counts as a node, so a long chain of aliases stops at the same limit as a wide document.
    while (Object.hasOwn(source, "$ref")) {
      if (++nodes > schemaLimits.nodes) stop("schema-too-large");
      const ref = source["$ref"];
      if (typeof ref === "string" && onPath.has(ref)) stop("schema-ref-cycle");
      if (Object.keys(source).some(key => !["$ref", "$defs", "definitions"].includes(key) && !beside(key))) stop("schema-ref-unsupported");
      const resolved = target(ref);
      onPath.add(String(ref));
      entered.push(String(ref));
      source = { ...resolved, ...Object.fromEntries(Object.entries(source).filter(([key]) => key !== "$ref" && !Object.hasOwn(resolved, key))) };
    }
    spend(2);
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(source)) {
      if (key === "$ref" || key === "$defs" || key === "definitions") continue;
      spend(Buffer.byteLength(JSON.stringify(key)) + 2);
      let copied: unknown;
      if (key === "properties" && isObject(child)) {
        spend(2);
        const properties: Record<string, unknown> = {};
        for (const [name, schema] of Object.entries(child)) {
          spend(Buffer.byteLength(JSON.stringify(name)) + 2);
          Object.defineProperty(properties, name, { value: node(schema, depth + 1), enumerable: true, writable: true, configurable: true });
        }
        copied = properties;
      } else if ((key === "items" || key === "additionalProperties") && isObject(child)) copied = node(child, depth + 1);
      else if ((key === "anyOf" || key === "oneOf") && Array.isArray(child)) { spend(2); copied = child.map(option => { spend(1); return node(option, depth + 1); }); }
      else copied = data(child, depth + 1);
      Object.defineProperty(out, key, { value: copied, enumerable: true, writable: true, configurable: true });
    }
    for (const ref of entered) onPath.delete(ref);
    return out;
  };
  try {
    const schema = node(raw, 0) as JsonSchema;
    const refusal = schemaRefusal(schema, root);
    return refusal === undefined ? { schema } : { refusal };
  } catch (error) {
    if (error instanceof Refused) return { refusal: error.message };
    throw error;
  }
}

/** A plain `enum` or `const` value as schemaRefusal admits it: null, a boolean, a number or a string. */
type Plain = string | number | boolean | null;
const isPlain = (value: unknown): value is Plain => value === null || ["string", "number", "boolean"].includes(typeof value);
/** A zod literal for one plain value; anything else matches nothing. */
const literalOf = (value: unknown): z.ZodType => isPlain(value) ? z.literal(value) : z.never();

/** The zod form of a structural schema, for the tool the run offers the model. `valueRefusal` decides at the call. */
export function zodOf(schema: JsonSchema): z.ZodType {
  const options = schema.anyOf ?? schema.oneOf;
  if (options) return options.length === 1 && options[0] ? zodOf(options[0]) : z.union(options.map(zodOf) as [z.ZodType, z.ZodType, ...z.ZodType[]]);
  // Literals a provider's tool schema can carry (ADR 0072 P3); `valueRefusal` still checks each call exactly.
  if (schema.const !== undefined) return literalOf(schema.const);
  if (schema.enum) {
    const values = schema.enum;
    if (values.length > 0 && values.every((value): value is string => typeof value === "string")) return z.enum(values as [string, ...string[]]);
    // One multi-value literal serialises as a plain JSON Schema `enum` of numbers, booleans, null and strings alike.
    if (values.length > 0 && values.every(isPlain)) return z.literal(values as [Plain, ...Plain[]]);
    return z.never();
  }
  const declared = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  const one = (type: string): z.ZodType => {
    switch (type) {
      case "string": {
        let s = z.string();
        if (schema.maxLength !== undefined) s = s.max(schema.maxLength);
        if (schema.minLength !== undefined) s = s.min(schema.minLength);
        return s;
      }
      case "integer": return z.int();
      case "number": return z.number();
      case "boolean": return z.boolean();
      case "null": return z.null();
      case "array": return z.array(schema.items ? zodOf(schema.items) : z.unknown()).max(Math.min(schema.maxItems ?? schemaLimits.items, schemaLimits.items));
      default: {
        const required = new Set(schema.required ?? []);
        const shape = Object.fromEntries(Object.entries(schema.properties ?? {}).map(([name, child]) =>
          [name, required.has(name) ? zodOf(child) : zodOf(child).optional()]));
        if (schema.additionalProperties === false) return z.strictObject(shape);
        if (isObject(schema.additionalProperties)) return z.object(shape).catchall(zodOf(schema.additionalProperties as JsonSchema));
        return z.looseObject(shape);
      }
    }
  };
  if (declared.length === 0) return z.unknown();
  const [first, ...rest] = declared.map(one);
  return first !== undefined && rest.length === 0 ? first : z.union(declared.map(one) as [z.ZodType, z.ZodType, ...z.ZodType[]]);
}
