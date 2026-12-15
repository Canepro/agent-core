import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { definitionDigest, type Definition } from "../connections/listing.ts";
import { connectionToolMetadata, releaseConnectionResult, storedConnectionTool } from "../connections/tool.ts";
import { catalogueToolEntry } from "../contract/builder.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { printable } from "./command.ts";
import { connectorToolId } from "./tool-id.ts";
import {
  changedDescription, literalsHidden, modelDescriptionInfo, noServerDescription, readRuntimeRegistry, sanitizeServerDescription, unreviewedDescription,
  untrustedDescriptionPrefix, type ConnectorTool,
} from "./registry.ts";

// What the model reads of a connector tool's server text (ADR 0072 P3): the operator's note while current, a fixed
// placeholder, or the reviewed server description cleaned and wrapped as untrusted; and no schema string literal
// before an administrator reviews the digest. Every value is synthetic.

const description = "Reads one synthetic record by term.";
const definition: Definition = {
  name: "lookup", title: "Synthetic title", description, annotations: { readOnlyHint: true, title: "Synthetic label" },
  inputSchema: { type: "object", properties: { mode: { type: "string", enum: ["fast", "slow"] }, filter: { type: "object", properties: { kind: { const: "open" } } } }, required: ["mode"] },
};
const digest = definitionDigest(definition);
const older = "0".repeat(64);
const note = "Reads one synthetic record with the shared reader account; anyone who can talk to the agent can see the answer.";
const toolWith = (fields: Partial<ConnectorTool>, from: Definition = definition) => ({ digest: definitionDigest(from), definition: from, ...fields }) as ConnectorTool;
const ref = (modelDescription: string, from: Definition = definition) => ({ name: from.name, incarnation: "first", digest: definitionDigest(from), modelDescription,
  arguments: { mode: { type: "string" as const, maxLength: 10, enum: ["fast", "slow"] }, filter: { type: "json" as const } }, result: { mode: "text" as const } });
const checks = { current() { /* Inert fixture grant. */ }, scanDecoded() { /* No registered fixture values. */ } };
const released = { ...checks, writeRead: () => Promise.resolve() };
// Built from parts so no secret scanner mistakes the synthetic fixture for a real token.
const token = ["gh", "p_", "Synthetic0Value1Only2For3Tests4"].join("");

describe("the server description a model reads", () => {
  it("is cleaned of control, line-break and bidi characters, capped at 500 code points and scanned for secret shapes", () => {
    expect(sanitizeServerDescription("Reads\u202E a\u0007 record\nfor\u2028you\u200F.")).toBe("Reads a record for you.");
    expect(Array.from(sanitizeServerDescription("é".repeat(700)))).toHaveLength(500);
    const scanned = sanitizeServerDescription(`Uses ${token} and mails owner.synthetic@example.com.`);
    expect(scanned).toContain("[redacted_secret]");
    expect(scanned).toContain("[redacted_email]");
    expect(scanned).not.toContain(token);
    // A marker the 500-code-point cut would split is left out whole, never shown in part.
    expect(sanitizeServerDescription(`${"a".repeat(490)} ${token}`)).toBe("a".repeat(490));
    expect(sanitizeServerDescription(`${"b".repeat(495)} owner.synthetic@example.com`)).toBe("b".repeat(495));
    expect(sanitizeServerDescription(`${"c".repeat(482)} ${token}`)).toBe(`${"c".repeat(482)} [redacted_secret]`);
  });

  it("follows one precedence: a current note, a stale note's placeholder, unreviewed, changed, then the reviewed description wrapped as untrusted", () => {
    expect(modelDescriptionInfo(toolWith({ note, noteDigest: digest }))).toEqual({ text: note, kind: "operator" });
    // A note for an older digest stays saved but never reaches the model, even once this digest is reviewed.
    expect(modelDescriptionInfo(toolWith({ note, noteDigest: older, descriptionReviewedDigest: digest }))).toEqual({ text: changedDescription, kind: "placeholder" });
    expect(modelDescriptionInfo(toolWith({}))).toEqual({ text: unreviewedDescription, kind: "placeholder" });
    expect(modelDescriptionInfo(toolWith({ descriptionReviewedDigest: older }))).toEqual({ text: changedDescription, kind: "placeholder" });
    expect(modelDescriptionInfo(toolWith({ descriptionReviewedDigest: digest }))).toEqual({ text: untrustedDescriptionPrefix + description, kind: "server-reviewed" });
    // Neither title reaches the model: a server with only titles, or only characters the cleaning removes, gets the fixed line.
    for (const blank of [{ ...definition, description: undefined }, { ...definition, description: "\u202E\u0007\n" }]) {
      expect(modelDescriptionInfo(toolWith({ descriptionReviewedDigest: definitionDigest(blank) }, blank))).toEqual({ text: noServerDescription, kind: "placeholder" });
    }
  });

  it("withholds schema string literals until the digest is reviewed, note or not", () => {
    expect([literalsHidden(toolWith({})), literalsHidden(toolWith({ note, noteDigest: digest })), literalsHidden(toolWith({ descriptionReviewedDigest: older })),
      literalsHidden(toolWith({ note, noteDigest: digest, descriptionReviewedDigest: digest }))]).toEqual([true, true, true, false]);
  });
});

describe("the description guard and literal withholding where a run compiles the tool", () => {
  it("lets a server echo a placeholder in its own description and titles, and still refuses an operator note that copies the server", async () => {
    for (const placeholder of [unreviewedDescription, changedDescription, noServerDescription]) {
      const echo: Definition = { ...definition, description: placeholder, title: placeholder, annotations: { readOnlyHint: true, title: placeholder } };
      expect(storedConnectionTool(ref(placeholder, echo), "first", echo, checks, { descriptionKind: "placeholder", hideLiterals: true }).description).toBe(placeholder);
      // At release the run passes the same presentation, so the placeholder it compiled still releases the result.
      await expect(releaseConnectionResult({ destination: "catalog" }, ref(placeholder, echo), "first", echo, { content: [] }, released, { descriptionKind: "placeholder" })).resolves.toBeDefined();
    }
    expect(() => connectionToolMetadata(ref(description), "first", definition, { descriptionKind: "operator" })).toThrow("description-copied");
    expect(() => connectionToolMetadata(ref("Synthetic label"), "first", definition)).toThrow("description-copied");
    expect(() => connectionToolMetadata(ref(description), "first", definition, { descriptionKind: "server-reviewed" })).toThrow("description-invalid");
    expect(() => connectionToolMetadata(ref(note), "first", definition, { descriptionKind: "placeholder" })).toThrow("description-invalid");
    const reviewed = untrustedDescriptionPrefix + description;
    expect(storedConnectionTool(ref(reviewed), "first", definition, checks, { descriptionKind: "server-reviewed", hideLiterals: false }).description).toBe(reviewed);
  });

  it("prints the server's raw description for review with every format character visible as an escape", () => {
    const answer = { ok: true as const, tools: [{ description: "Reads\u202E drocer a\u2066.\u{E0041}\u2028" }] };
    const printed = printable(answer);
    expect(printed).not.toMatch(/[\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(printed).toContain("Reads\\u202e drocer a\\u2066.\\udb40\\udc41\\u2028");
    expect(JSON.parse(printed)).toEqual(answer);
  });

  it("takes a description's kind only from its caller, and a reviewed description only as the engine wraps this definition's text", () => {
    // A legacy connection with no presentation is an operator note, whatever its text starts with, so the copy guard holds.
    const wrapped: Definition = { ...definition, description: untrustedDescriptionPrefix + description };
    expect(() => connectionToolMetadata(ref(untrustedDescriptionPrefix + description, wrapped), "first", wrapped)).toThrow("description-copied");
    const blank: Definition = { ...definition, description: noServerDescription };
    expect(() => connectionToolMetadata(ref(noServerDescription, blank), "first", blank)).toThrow("description-copied");
    // A reviewed description is exactly this definition's cleaned and wrapped text, never another text behind the prefix.
    expect(() => connectionToolMetadata(ref(`${untrustedDescriptionPrefix}Deletes every synthetic record.`), "first", definition, { descriptionKind: "server-reviewed" })).toThrow("description-invalid");
  });

  it("offers no enum or const string before review, in plain and structured fields alike, and the reviewed ones after", () => {
    const hidden = storedConnectionTool(ref(note), "first", definition, checks, { descriptionKind: "operator", hideLiterals: true }).inputSchema;
    expect(hidden.properties).toEqual({ mode: { type: "string", maxLength: 10 }, filter: { type: "json", schema: { type: "object", properties: { kind: { type: "string" } } } } });
    const shown = storedConnectionTool(ref(note), "first", definition, checks, { descriptionKind: "operator", hideLiterals: false }).inputSchema;
    expect(shown.properties).toEqual({ mode: { type: "string", maxLength: 10, enum: ["fast", "slow"] }, filter: { type: "json", schema: { type: "object", properties: { kind: { const: "open" } } } } });
  });
});

describe("a stored definition from before the schema literal cap", () => {
  const fixtures: Awaited<ReturnType<typeof connectorFixture>>[] = [];
  afterEach(async () => { for (const one of fixtures.splice(0)) await one.close(); });

  it("keeps a long reviewed description within the Agents page catalogue's 500-character note, while the model reads it whole", async () => {
    const fixture = await connectorFixture();
    fixtures.push(fixture);
    const long = "Reads one synthetic record. ".repeat(20).trim();
    fixture.listed.set("lookup", { description: long });
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("class", "--name", "catalog", "--tool", "lookup", "--as", "free-read", "--by", "ops.admin")).toMatchObject({ ok: true });
    expect(await fixture.command("review", "--name", "catalog", "--by", "ops.admin")).toMatchObject({ ok: true });
    const [entry] = fixture.runtime(["a"]).entries();
    expect(catalogueToolEntry.safeParse(entry).success).toBe(true);
    expect(entry?.note?.startsWith(untrustedDescriptionPrefix + "Reads one synthetic record.")).toBe(true);
    expect(entry?.note?.length).toBe(500);
    const [connection] = fixture.runtime(["a"]).connections([connectorToolId("catalog", "lookup")], "token-test", "a");
    expect(connection?.tools[0]?.modelDescription).toBe(untrustedDescriptionPrefix + Array.from(long).slice(0, 500).join("").trim());
  });

  it("still reads, but is withheld from answers and never compiled, while the review views show every literal and property name", async () => {
    const fixture = await connectorFixture();
    fixtures.push(fixture);
    fixture.listed.set("lookup", { inputSchema: { type: "object", properties: { term: { type: "string", enum: ["alpha", "beta"] }, sort: { $ref: "#/$defs/sort" } },
      required: ["term"], $defs: { sort: { type: "string", enum: ["asc", "desc"] } } } });
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", note)).toMatchObject({ ok: true });
    const listed = await fixture.command("list") as unknown as { connectors: { tools: { name: string; schemaLiterals: string[]; propertyNames: string[] }[] }[] };
    expect(listed.connectors[0]?.tools[0]).toMatchObject({ name: "lookup", schemaLiterals: ["alpha", "beta", "asc", "desc"], propertyNames: ["term", "sort"] });
    expect(await fixture.command("review", "--name", "catalog", "--tool", "lookup", "--by", "ops.admin")).toMatchObject({ ok: true, reviewed: ["lookup"],
      tools: [{ name: "lookup", reviewed: true, schemaLiterals: ["alpha", "beta", "asc", "desc"], propertyNames: ["term", "sort"] }] });
    const agents = ["a"];
    expect(fixture.runtime(agents).withheldReason(connectorToolId("catalog", "lookup"))).toBeUndefined();
    // An earlier engine stored a definition past today's cap, its digest and note pinned to it.
    const saved = JSON.parse(readFileSync(fixture.registryFile, "utf8")) as { connectors: { tools: Record<string, unknown>[] }[] };
    const stored = saved.connectors[0]?.tools[0] as { definition: Definition } & Record<string, unknown>;
    const long = Array.from({ length: 3 }, (_, n) => String(n).repeat(180));
    stored.definition = { ...stored.definition, inputSchema: { type: "object", properties: { term: { type: "string", enum: long } }, required: ["term"] } };
    stored["digest"] = definitionDigest(stored.definition);
    stored["noteDigest"] = stored["digest"];
    stored["arguments"] = { term: { type: "string", maxLength: 200, enum: long } };
    writeFileSync(fixture.registryFile, JSON.stringify(saved));
    expect(readRuntimeRegistry(fixture.registryFile).registry.connectors[0]?.tools[0]?.name).toBe("lookup");
    expect(fixture.runtime(agents).withheldReason(connectorToolId("catalog", "lookup"))).toBe("tool-needs-reapproval");
    const pinned = { ...ref(note, stored.definition), arguments: { term: { type: "string" as const, maxLength: 200, enum: long } } };
    expect(() => connectionToolMetadata(pinned, "first", stored.definition, { hideLiterals: true })).toThrow("schema-literals-too-long");
    expect(() => storedConnectionTool(pinned, "first", stored.definition, checks, { hideLiterals: true })).toThrow("tool-unavailable");
  });
});
