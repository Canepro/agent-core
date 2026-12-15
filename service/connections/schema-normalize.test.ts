import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Client } from "@modelcontextprotocol/client";
import { acceptTool, completeListing, definitionDigest, toolRefusal } from "./listing.ts";
import { normalizeSchema, schemaPropertyNames, schemaStringLiterals, structure, valueRefusal, zodOf, type JsonSchema } from "./schema.ts";

// Upstream JSON Schema normalisation (ADR 0072 P3) at the listing boundary: what a server lists is inlined, checked,
// capped and hashed once, on discovery and on every relist, before any definition is accepted. Every schema is synthetic.

const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: "object", properties, ...extra });
const refused = (raw: unknown) => { const done = normalizeSchema(raw); return "refusal" in done ? done.refusal : undefined; };
const schemaOf = (raw: unknown): JsonSchema => { const done = normalizeSchema(raw); if ("refusal" in done) throw new Error(done.refusal); return done.schema; };
/** A client stand-in that answers `tools/list` with one page of these tools, as completeListing reads it. */
const listing = (tools: unknown[]) => ({ request: () => Promise.resolve({ tools }) }) as unknown as Client;

describe("local reference expansion", () => {
  it("inlines #/$defs and #/definitions pointers, unescapes RFC 6901 segments and leaves no $ref, $defs or definitions", () => {
    const schema = schemaOf({
      type: "object",
      properties: { mode: { $ref: "#/$defs/mode" }, range: { $ref: "#/definitions/a~1b~0c" }, nested: { $ref: "#/$defs/outer/properties/inner" } },
      $defs: { mode: { type: "string", enum: ["fast", "slow"], description: "Synthetic mode." }, outer: { type: "object", properties: { inner: { type: "integer", maximum: 9 } } } },
      definitions: { "a/b~c": { type: "object", properties: { from: { type: "number" } }, required: ["from"] } },
    });
    expect(schema).toEqual({
      type: "object",
      properties: { mode: { type: "string", enum: ["fast", "slow"], description: "Synthetic mode." }, range: { type: "object", properties: { from: { type: "number" } }, required: ["from"] },
        nested: { type: "integer", maximum: 9 } },
    });
    expect(JSON.stringify(schema)).not.toMatch(/\$ref|\$defs|definitions/);
  });

  it("refuses a cycle, an external or non-definitions pointer and a missing target, never fetching anything", () => {
    expect(refused(object({ next: { $ref: "#/$defs/node" } }, { $defs: { node: object({ next: { $ref: "#/$defs/node" } }) } }))).toBe("schema-ref-cycle");
    for (const ref of ["https://schemas.example.invalid/node.json", "#/properties/other", "other.json#/$defs/node", "#/$defs/%6eode"])
      expect(refused(object({ next: { $ref: ref } }, { $defs: { node: { type: "string" } } }))).toBe("schema-ref-unsupported");
    expect(refused(object({ next: { $ref: "#/$defs/absent" } }, { $defs: {} }))).toBe("schema-ref-unresolved");
    expect(refused(object({ next: { $ref: "#/$defs/flag" } }, { $defs: { flag: true } }))).toBe("schema-ref-unresolved");
    // A shaping keyword beside a reference would have to meet its target; refused rather than guessed.
    expect(refused(object({ next: { $ref: "#/$defs/node", maxLength: 3 } }, { $defs: { node: { type: "string" } } }))).toBe("schema-ref-unsupported");
  });

  it("stops a small fan-out or deep chain of references at the node, byte and depth limits while copying", () => {
    // Each level names the next one 40 times: fully copied it would hold 40^5 nodes.
    const defs: Record<string, unknown> = { l5: { type: "string" } };
    for (let level = 4; level >= 0; level--) defs[`l${String(level)}`] = object(Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`p${String(n)}`, { $ref: `#/$defs/l${String(level + 1)}` }])));
    const started = performance.now();
    expect(refused(object({ root: { $ref: "#/$defs/l0" } }, { $defs: defs }))).toBe("schema-too-large");
    expect(performance.now() - started).toBeLessThan(1_000);
    const chain: Record<string, unknown> = { d9: { type: "string" } };
    for (let level = 8; level >= 0; level--) chain[`d${String(level)}`] = object({ next: { $ref: `#/$defs/d${String(level + 1)}` } });
    expect(refused(object({ next: { $ref: "#/$defs/d0" } }, { $defs: chain }))).toBe("schema-too-deep");
    // One long string literal reached through references many times passes the byte limit before it is all copied.
    const wide = Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`p${String(n)}`, { $ref: "#/$defs/big" }]));
    expect(refused(object(wide, { $defs: { big: { type: "string", enum: ["x".repeat(190), "y".repeat(190), "z".repeat(190)] } } }))).toBe("schema-too-large");
  });

  it("charges every hop of a reference alias chain to the node limit, so a long chain stops fast and a short one resolves", () => {
    // a0 -> a1 -> ... -> a5000, each only a reference to the next: the copy stays tiny, the walk does not.
    const length = 5_000;
    const defs: Record<string, unknown> = { [`a${String(length)}`]: { type: "string" } };
    for (let n = length - 1; n >= 0; n--) defs[`a${String(n)}`] = { $ref: `#/$defs/a${String(n + 1)}` };
    expect(refused(object({ p: { $ref: "#/$defs/a0" } }, { $defs: defs }))).toBe("schema-too-large");
    // Reached from 200 properties, the same chain still stops well inside the fan-out test's time.
    const sites = Object.fromEntries(Array.from({ length: 200 }, (_, n) => [`p${String(n)}`, { $ref: "#/$defs/a0" }]));
    const started = performance.now();
    expect(refused(object(sites, { $defs: defs }))).toBe("schema-too-large");
    expect(performance.now() - started).toBeLessThan(1_000);
    const short = { a2: { type: "string", maxLength: 8 }, a1: { $ref: "#/$defs/a2" }, a0: { $ref: "#/$defs/a1", description: "Synthetic alias." } };
    expect(schemaOf(object({ p: { $ref: "#/$defs/a0" }, q: { $ref: "#/$defs/a1" } }, { $defs: short })))
      .toEqual(object({ p: { type: "string", maxLength: 8, description: "Synthetic alias." }, q: { type: "string", maxLength: 8 } }));
  });

  it("refuses the whole tool for a prototype key or an unsupported keyword that a reference brings in", () => {
    for (const name of ["constructor", "__proto__", "prototype"]) {
      const defs = JSON.parse(`{"bad": {"type": "object", "properties": {"${name}": {"type": "string"}}}}`) as unknown;
      expect(refused(object({ held: { $ref: "#/$defs/bad" } }, { $defs: defs }))).toBe("schema-property-name-unsupported");
      expect(toolRefusal({ name: "lookup", inputSchema: object({ held: { $ref: "#/$defs/bad" } }, { $defs: defs }) })).toBe("schema-property-name-unsupported");
    }
    expect(refused(object({ held: { $ref: "#/$defs/bad" } }, { $defs: { bad: { allOf: [{ type: "string" }] } } }))).toBe("schema-keyword-unsupported");
  });
});

describe("schema string literals", () => {
  const literalTool = (input: number, output = 0) => ({
    name: "lookup", annotations: { readOnlyHint: true },
    inputSchema: object({ mode: { $ref: "#/$defs/mode" } }, { $defs: { mode: { oneOf: [{ const: "a".repeat(input) }, { type: "integer" }] } } }),
    ...(output > 0 && { outputSchema: object({ kind: { type: "string", enum: ["b".repeat(output)] } }) }),
  });

  it("are every enum and const string at any depth, inlined ones included, beside every property name", () => {
    const schema = schemaOf(object({ a: { type: "string", enum: ["one", "two"] }, b: { anyOf: [{ const: "three" }, { const: 4 }] }, c: { type: "array", items: { $ref: "#/$defs/c" } },
      d: { type: "object", additionalProperties: { enum: ["five", true] } } }, { $defs: { c: object({ deep: { const: "six" } }) } }));
    expect(schemaStringLiterals(schema)).toEqual(["one", "two", "three", "six", "five"]);
    expect(schemaPropertyNames(schema)).toEqual(["a", "b", "c", "deep", "d"]);
  });

  it("refuse a tool whose input and output literals pass 500 characters together, never truncated, and accept 500", () => {
    // Each literal is at most 200 characters (decision 476), so the cap is met with three of them.
    const big = (lengths: number[]) => ({ name: "lookup", inputSchema: object(Object.fromEntries(lengths.map((n, i) => [`f${String(i)}`, { const: "é".repeat(n) }]))) });
    expect(acceptTool(big([200, 200, 100]))).toMatchObject({ tool: { name: "lookup" } });
    expect(acceptTool(big([200, 200, 101]))).toEqual({ refusal: "schema-literals-too-long" });
    expect(acceptTool({ ...literalTool(150), outputSchema: object(Object.fromEntries([1, 2].map((n) => [`o${String(n)}`, { enum: ["b".repeat(176)] }]))) })).toEqual({ refusal: "schema-literals-too-long" });
    expect(toolRefusal({ ...literalTool(150), outputSchema: object({ o: { enum: ["b".repeat(200), "c".repeat(151)] } }) })).toBe("schema-literals-too-long");
  });

  it("make completeListing refuse the tool by name on discovery and the whole listing on a run, and hash the one normalised definition", async () => {
    const signal = new AbortController().signal;
    const ok = literalTool(100);
    const tooLong = { ...literalTool(100), name: "wide", outputSchema: object(Object.fromEntries([0, 1, 2].map((n) => [`o${String(n)}`, { enum: ["b".repeat(150)] }]))) };
    const named = new Map<string, string>();
    const tools = await completeListing(listing([ok, tooLong]), signal, named);
    expect([[...tools.keys()], [...named]]).toEqual([["lookup"], [["wide", "schema-literals-too-long"]]]);
    const stored = tools.get("lookup");
    expect(stored?.inputSchema).toEqual(object({ mode: { oneOf: [{ const: "a".repeat(100) }, { type: "integer" }] } }));
    // The same listing again, as a relist reads it, gives the same digest; the raw form with its $defs never is the one hashed.
    const again = await completeListing(listing([structuredClone(ok)]), signal, new Map());
    expect(definitionDigest(again.get("lookup") ?? ok as never)).toBe(definitionDigest(stored ?? ok as never));
    await expect(completeListing(listing([ok, tooLong]), signal)).rejects.toThrow("listing-refused");
  });
});

describe("the model's view of a normalised schema", () => {
  const schema = schemaOf(object({
    pick: { oneOf: [object({ kind: { const: "id" }, id: { type: "integer" } }, { required: ["kind", "id"] }), object({ kind: { const: "name" }, name: { type: "string", maxLength: 20 } }, { required: ["kind", "name"] })] },
    level: { type: "integer", enum: [1, 2, 3] }, strict: { type: "boolean", enum: [true] }, mixed: { enum: ["auto", 0, null] }, sort: { $ref: "#/$defs/sort", title: "Synthetic title" },
  }, { required: ["pick"], $defs: { sort: { type: "string", enum: ["asc", "desc"], description: "Synthetic prose.", "x-note": "Synthetic." } } }));

  it("compiles oneOf, const and numeric, boolean, string and mixed enums to a schema a provider accepts, with no custom type", () => {
    const zod = zodOf(structure(schema));
    const json = z.toJSONSchema(zod) as { properties: Record<string, unknown> };
    expect(JSON.stringify(json)).not.toMatch(/custom|description|title|x-note/);
    expect(json.properties["level"]).toMatchObject({ enum: [1, 2, 3] });
    expect(JSON.stringify(json.properties["pick"])).toContain('"const":"id"');
    expect(json.properties["sort"]).toMatchObject({ enum: ["asc", "desc"] });
    expect(zod.safeParse({ pick: { kind: "name", name: "Synthetic" }, level: 2, strict: true, mixed: 0, sort: "asc" }).success).toBe(true);
    expect(zod.safeParse({ pick: { kind: "id", id: 4 }, level: 4 }).success).toBe(false);
    // valueRefusal checks the same accepted schema at the call.
    expect(valueRefusal(schema, { pick: { kind: "id", id: 4 }, level: 3, mixed: null })).toBeUndefined();
    expect(valueRefusal(schema, { pick: { kind: "id", id: 4 }, level: 3, mixed: "manual" })).toBe("arguments-refused");
    expect(valueRefusal(schema, { pick: { kind: "id" } })).toBe("arguments-refused");
  });

  it("withholds every schema string literal when asked, keeping shapes and non-string values, and strips prose at every depth", () => {
    const hidden = structure(schema, { hideLiterals: true });
    expect(schemaStringLiterals(hidden)).toEqual([]);
    expect(hidden.properties?.["sort"]).toEqual({ type: "string" });
    expect(hidden.properties?.["pick"]?.oneOf?.[0]?.properties?.["kind"]).toEqual({ type: "string" });
    expect(hidden.properties?.["level"]).toEqual({ type: "integer", enum: [1, 2, 3] });
    expect(hidden.properties?.["mixed"]).toEqual({ anyOf: [{ type: "string" }, { enum: [0, null] }] });
    const json = JSON.stringify(z.toJSONSchema(zodOf(hidden)));
    for (const literal of ["asc", "desc", "auto", "Synthetic"]) expect(json).not.toContain(literal);
  });
});
