import type { Client } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { deferred } from "../test/interleavings.ts";
import { definitionDigest, toolDefinition, type Definition } from "./listing.ts";
import { schemaLimits, schemaRefusal, structure } from "./schema.ts";
import { redactedEmail, redactedSecret } from "../tools/secret-shapes.ts";
import { connectionToolMetadata, projectConnectionTool, releaseConnectionResult, type ReleaseChecks, type ReadReceipt } from "./tool.ts";

const planted = "remote prose";
const tool: Definition = {
  name: "lookup", description: planted, title: "Remote title", annotations: { readOnlyHint: true, title: "Remote label" },
  inputSchema: { type: "object", properties: { term: { type: "string", enum: [planted], description: planted } } },
  outputSchema: { type: "object", properties: { count: { type: "integer" } } },
};
const ref = { name: tool.name, digest: definitionDigest(tool), modelDescription: "Read one record",
  arguments: { term: { type: "string" as const, maxLength: 20, enum: [planted] } }, result: { mode: "text" as const } };
const bound = { incarnation: "first", ...ref };
const connection = { id: "catalog", destination: "records" };
const receipts: ReadReceipt[] = [];
const checks: ReleaseChecks = {
  current() { /* Inert fixture grant. */ }, scanDecoded() { /* No registered fixture values. */ }, writeRead(row) { receipts.push(row); return Promise.resolve(); },
};

it("exposes only approved prose, types and limits from a matching immutable definition", () => {
  expect(connectionToolMetadata(bound, "first", tool)).toEqual({ description: ref.modelDescription,
    inputSchema: { type: "object", properties: { term: { type: "string", maxLength: 20 } }, required: [], additionalProperties: false } });
  expect(() => connectionToolMetadata(bound, "replacement", tool)).toThrow("approval-stale");
  for (const copy of ["REMOTE    Prose", "Remote title", "Remote label"])
    expect(() => connectionToolMetadata({ ...bound, modelDescription: copy }, "first", tool)).toThrow("description-copied");
});

it("drops non-text blocks, metadata and undeclared fields while keeping bounded untrusted error text and accounting for each read", async () => {
  receipts.length = 0;
  const payload = { _meta: planted, structuredContent: { count: 3, other: planted },
    content: [{ type: "image", data: planted }, { type: "text", text: "synthetic", _meta: planted }] };
  const released = await releaseConnectionResult(connection, bound, "first", tool, payload, checks);
  expect(released).toEqual({ visible: { source: "connection:records/lookup", untrusted: true, content: "synthetic" }, removed: 5, isError: false });
  const fields = { ...bound, result: { mode: "fields" as const, paths: ["count"] } };
  expect((await releaseConnectionResult(connection, fields, "first", tool, payload, checks)).visible["content"]).toEqual({ count: 3 });
  expect(() => connectionToolMetadata({ ...bound, result: { mode: "fields", paths: ["count.other"] } }, "first", tool)).toThrow("result-path-refused");
  const errorPayload = {
    isError: true,
    _meta: planted,
    structuredContent: { count: 3, other: planted },
    content: [
      { type: "image", data: planted },
      { type: "resource", uri: "file:///secret" },
      { type: "resource_link", uri: "https://example.invalid/doc" },
      { type: "audio", data: planted },
      { type: "text", text: "Note NOTE-5 not found", _meta: planted, extra: 1 },
    ],
  };
  const expectedError = {
    visible: { source: "connection:records/lookup", error: "tool-error", untrusted: true, content: "Note NOTE-5 not found" },
    removed: 9,
    isError: true,
  };
  expect(await releaseConnectionResult(connection, bound, "first", tool, errorPayload, checks)).toEqual(expectedError);
  expect(await releaseConnectionResult(connection, fields, "first", tool, errorPayload, checks)).toEqual(expectedError);
  const row = { system: "connection", identity: "anonymous", recordType: "connection-tool", recordId: "records/lookup", status: null } as const;
  expect(receipts).toEqual<ReadReceipt[]>([{ ...row, outcome: "ok" }, { ...row, outcome: "ok" }, { ...row, outcome: "error" }, { ...row, outcome: "error" }]);
});

it("omits content on isError when text is empty, whitespace-only or non-text-only", async () => {
  for (const payload of [
    { isError: true },
    { isError: true, content: [] },
    { isError: true, content: [{ type: "text", text: "   \n\t  " }] },
    { isError: true, content: [{ type: "image", data: planted }, { type: "resource", uri: "file:///a" }] },
  ]) {
    const released = await releaseConnectionResult(connection, bound, "first", tool, payload, checks);
    expect(released.isError).toBe(true);
    expect(released.visible).toEqual({ source: "connection:records/lookup", error: "tool-error", untrusted: true });
    expect("content" in released.visible).toBe(false);
  }
});

it("scans full uncut isError text past 1,000 chars and redacts secret shapes and emails before clipping", async () => {
  const registeredMarker = "registered-value-past-cap";
  const scannedChecks: ReleaseChecks = {
    ...checks,
    scanDecoded(value) {
      if (JSON.stringify(value).includes(registeredMarker)) throw new Error("content-withheld");
    },
  };
  await expect(releaseConnectionResult(
    connection,
    bound,
    "first",
    tool,
    { isError: true, content: [{ type: "text", text: `${"x".repeat(1_200)} ${registeredMarker}` }] },
    scannedChecks,
  )).rejects.toThrow("connection-result-withheld");

  // Secret shapes are redacted whole before clipping and a marker spanning char 1,000 is never split.
  const keyTail = "ab12".repeat(8);
  const prefixedKey = `${["sk", "-live-"].join("")}${keyTail}`;
  const bearerPart = `${"synth".repeat(4)}99`;
  const bearer = `Bearer ${bearerPart}`;
  const secretCrossing = `${"a".repeat(10)} ${bearer} ${"b".repeat(962)} ${prefixedKey} ${"c".repeat(200)}`;
  const clippedSecret = await releaseConnectionResult(
    connection,
    bound,
    "first",
    tool,
    { isError: true, content: [{ type: "text", text: secretCrossing }] },
    checks,
  );
  const secretContent = String(clippedSecret.visible["content"]);
  expect(clippedSecret.isError).toBe(true);
  expect(clippedSecret.visible["error"]).toBe("tool-error");
  expect(clippedSecret.visible["untrusted"]).toBe(true);
  expect(clippedSecret.visible["secretsRedacted"]).toBe(2);
  expect(secretContent).not.toContain(keyTail);
  expect(secretContent).not.toContain(bearerPart);
  expect(secretContent).toContain(`${"a".repeat(10)} ${redactedSecret} `);
  expect(secretContent).toContain(`${redactedSecret} [cut at 1000 characters]`);

  // Email inside the kept window and email crossing char 1,000 are both redacted without leaking fragments.
  const emailCrossing = `Contact alice@example.invalid ${"d".repeat(964)} bob.cross@example.invalid ${"e".repeat(100)}`;
  const clippedEmail = await releaseConnectionResult(
    connection,
    bound,
    "first",
    tool,
    { isError: true, content: [{ type: "text", text: emailCrossing }] },
    checks,
  );
  const emailContent = String(clippedEmail.visible["content"]);
  expect(emailContent).not.toContain("alice@example.invalid");
  expect(emailContent).not.toContain("bob.cross");
  expect(emailContent).toContain(`Contact ${redactedEmail}`);
  expect(emailContent).toContain(`${redactedEmail} [cut at 1000 characters]`);
  expect(clippedEmail.visible["emailAddressesRedacted"]).toBe(1);
});

it.each(["ledger", "grant", "matcher"])("withholds the result when %s changes during the ledger wait", async failure => {
  const started = deferred<undefined>(), resume = deferred<undefined>();
  let changed = false;
  const result = releaseConnectionResult(connection, bound, "first", tool, { content: [{ type: "text", text: planted }] }, {
    current() { if (failure === "grant" && changed) throw new Error(); },
    scanDecoded(value) { if (failure === "matcher" && changed && JSON.stringify(value).includes(planted)) throw new Error(); },
    async writeRead() { started.resolve(undefined); await resume.promise; if (failure === "ledger") throw new Error(); },
  });
  await started.promise;
  changed = true;
  resume.resolve(undefined);
  await expect(result).rejects.toThrow("connection-result-withheld");
  await expect(releaseConnectionResult(connection, bound, "first", tool, {})).rejects.toThrow("connection-result-withheld");
});

it("records each exposure listing before any metadata leaves, and withholds it when the row fails or is held", async () => {
  const listed = (tools: unknown) => ({ request: () => tools instanceof Error ? Promise.reject(tools) : Promise.resolve({ tools }) }) as unknown as Client;
  const signal = AbortSignal.timeout(5000);
  const row = { system: "connection", identity: "anonymous", recordType: "connection-listing", recordId: "records", status: null } as const;
  receipts.length = 0;
  expect(await projectConnectionTool(listed([tool]), signal, connection, bound, "first", checks)).toMatchObject({ description: ref.modelDescription });
  await expect(projectConnectionTool(listed(new Error("broken page")), signal, connection, bound, "first", checks)).rejects.toThrow("tool-unavailable");
  await expect(projectConnectionTool(listed([]), signal, connection, bound, "first", checks)).rejects.toThrow("tool-changed");
  expect(receipts).toEqual<ReadReceipt[]>([{ ...row, outcome: "ok" }, { ...row, outcome: "error" }, { ...row, outcome: "ok" }]);
  await expect(projectConnectionTool(listed([tool]), signal, connection, bound, "first", { ...checks,
    writeRead: () => Promise.reject(new Error("ledger down")) })).rejects.toThrow("tool-unavailable");
  await expect(projectConnectionTool(listed([tool]), signal, connection, bound, "first")).rejects.toThrow("tool-unavailable");
  const started = deferred<undefined>(), resume = deferred<undefined>();
  let settled = false;
  const held = projectConnectionTool(listed([tool]), signal, connection, bound, "first", { ...checks,
    async writeRead() { started.resolve(undefined); await resume.promise; } }).finally(() => { settled = true; });
  await started.promise;
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(settled).toBe(false);
  resume.resolve(undefined);
  await expect(held).resolves.toMatchObject({ description: ref.modelDescription });
});

it("accepts bounded x-* vendor keywords in inputSchema/outputSchema, strips them in structure(), and still refuses unimplemented JSON Schema keywords", () => {
  const vendorSchema = {
    type: "object",
    "x-vendor-root": "ignored-prose",
    "x-a.b_c-1": { nested: true },
    properties: {
      query: { type: "string", maxLength: 100, "x-ui-widget": "searchbox" },
      filters: {
        type: "object",
        "x-group": "filters",
        properties: {
          tags: { type: "array", items: { type: "string", "x-item-hint": "tag" }, "x-array-meta": 3 },
        },
        additionalProperties: { type: "string", "x-extra-prop": true },
      },
      choice: { anyOf: [{ type: "string", "x-opt": 1 }, { type: "integer", "x-opt": 2 }] },
    },
    required: ["query"],
  };
  expect(schemaRefusal(vendorSchema)).toBeUndefined();
  const parsed = toolDefinition.safeParse({
    name: "vendor_search",
    annotations: { readOnlyHint: true },
    inputSchema: vendorSchema,
    outputSchema: { type: "object", "x-output-hint": "markdown", properties: { body: { type: "string", "x-format": "md" } } },
  });
  expect(parsed.success).toBe(true);
  // structure() strips every x-* key recursively so vendor metadata never reaches the model.
  const stripped = structure(vendorSchema);
  expect(JSON.stringify(stripped)).not.toContain("x-");
  expect(stripped).toEqual({
    type: "object",
    properties: {
      query: { type: "string", maxLength: 100 },
      filters: {
        type: "object",
        properties: { tags: { type: "array", items: { type: "string" } } },
        additionalProperties: { type: "string" },
      },
      choice: { anyOf: [{ type: "string" }, { type: "integer" }] },
    },
    required: ["query"],
  });
  // Unimplemented JSON Schema keywords and malformed x-* names stay refused.
  for (const bad of [
    { type: "object", properties: { a: { $ref: "#/$defs/a" } } },
    { type: "object", allOf: [{ type: "object" }] },
    { type: "object", not: { type: "null" } },
    { type: "object", if: { type: "object" }, then: { type: "object" }, else: { type: "object" } },
    { type: "object", patternProperties: { "^a": { type: "string" } } },
    { type: "object", "x-": "empty-suffix" },
    { type: "object", "x-bad space": true },
    { type: "object", ["x-" + "a".repeat(63)]: true },
    { type: "object", "X-Uppercase": true },
  ]) {
    expect(schemaRefusal(bad), JSON.stringify(bad)).toBe("schema-keyword-unsupported");
  }
  // schemaLimits.bytes (16 KiB) still caps schemas carrying large x-* payloads.
  expect(schemaRefusal({ type: "object", "x-huge": "a".repeat(schemaLimits.bytes) })).toBe("schema-too-large");
});

it("enforces Option A read-only attestation at metadata projection: only omitted readOnlyHint without destructiveHint is attestable", () => {
  const baseSchema = { type: "object" as const, properties: { term: { type: "string" } } };
  const makeDef = (annotations?: Definition["annotations"]): Definition => ({
    name: "lookup", description: "Remote description", inputSchema: baseSchema, ...(annotations !== undefined && { annotations }),
  });
  const check = (def: Definition, attestedBy?: string) => connectionToolMetadata(
    { ...bound, arguments: { term: { type: "string", maxLength: 20 } }, digest: definitionDigest(def), ...(attestedBy !== undefined && { attestedBy }) }, "first", def,
  );
  // Missing annotations or omitted readOnlyHint: refused without attestation, allowed with valid operatorId.
  const noAnnotations = makeDef(undefined);
  const omittedHint = makeDef({ openWorldHint: true });
  expect(() => check(noAnnotations)).toThrow("tool-not-read-only");
  expect(() => check(omittedHint)).toThrow("tool-not-read-only");
  expect(check(noAnnotations, "ops.admin").description).toBe(ref.modelDescription);
  expect(check(omittedHint, "ops.admin").description).toBe(ref.modelDescription);
  // Invalid operatorId values fail closed even when passed directly.
  for (const bad of ["", "ops admin", "-bad", "a".repeat(65)]) {
    expect(() => check(noAnnotations, bad), bad).toThrow("tool-not-read-only");
  }
  // Explicit readOnlyHint: false or destructiveHint: true are strictly refused even WITH attestation.
  for (const forbidden of [
    makeDef({ readOnlyHint: false }),
    makeDef({ destructiveHint: true }),
    makeDef({ readOnlyHint: true, destructiveHint: true }),
    makeDef({ readOnlyHint: false, destructiveHint: true }),
  ]) {
    expect(() => check(forbidden)).toThrow("tool-not-read-only");
    expect(() => check(forbidden, "ops.admin")).toThrow("tool-not-read-only");
  }
});
