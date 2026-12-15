// The connector registry's version 2 (ADR 0072 P2): per-tool classes under strict default policy, the note and review
// lifecycle across a definition change, the network door, the drop file's credential invalidations, a whole-address
// secret's public parts and scanner registration, one credential read per attempt, and the card byte bound. Pure
// functions and files only; the call path is in service/token-agent/connector-calls.test.ts. Every value is synthetic.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addressPolicy, isPrivateRange } from "../connections/address.ts";
import type { AttemptAuthority, ConnectionRequest } from "../connections/authority.ts";
import type { Connection } from "../connections/profile.ts";
import { definitionDigest, type Definition } from "../connections/listing.ts";
import { connectionFence } from "../connections/profile.ts";
import { connectorUrl, credentialFingerprint, protectConnectorUrl, wholeAddress } from "../consumers/connector.ts";
import { checkJson } from "../secrets/handoff.ts";
import { seal } from "../secrets/types.ts";
import { approvalCardMaxBytes } from "../workspace/config.ts";
import {
  addConnector, approvedTools, approveTool, changedDescription, classifyTool, connectorFence, emptyRegistry, markFreeReads, modelDescription,
  find, readDrops, readRuntimeRegistry, readStampedRegistry, recordListing, relaxed, reviewTools, setPolicy, strictPolicy, toolClass, unclassTool, unreviewedDescription, untrustedDescriptionPrefix, writeDrops,
  type ConnectorRegistry,
} from "./registry.ts";
import { connectorChecks } from "./secret.ts";
import { connectorFixture } from "../test/connector-fixture.ts";

const note = "Reads one catalog record by term with the shared catalog reader account; anyone who can talk to the agent can trigger the read and see the answer.";
const tool = (name: string, annotations?: Definition["annotations"], description = `Synthetic ${name}`): Definition => ({
  name, description, inputSchema: { type: "object", properties: { term: { type: "string", maxLength: 16 } } }, ...(annotations && { annotations }),
});
const listing = (readDescription = "Reads a record") => [
  tool("read", { readOnlyHint: true }, readDescription), tool("omitted"), tool("write", { readOnlyHint: false }), tool("erase", { destructiveHint: true }),
];
const registryWith = (definitions = listing()): ConnectorRegistry =>
  recordListing(addConnector(emptyRegistry, { name: "catalog", url: "https://mcp.example.invalid/mcp", auth: "none" }), "catalog", definitions).registry;
const toolOf = (registry: ConnectorRegistry, name: string) => registry.connectors[0]!.tools.find((t) => t.name === name)!;
const refusal = (run: () => unknown) => { try { run(); return undefined; } catch (error) { return (error as { code?: string }).code; } };
/** A synthetic key of `length` letters only: no digit, as about one random 22-character token in fifty is. */
const letters = (length: number) => Array.from(randomBytes(length), (byte) => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"[byte % 52]).join("");

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "registry-v2-")); dirs.push(dir); return dir; };

describe("tool classes under strict default policy", () => {
  it("derives ask or ask-once, refuses widening classes the policy does not allow, and records who set each class and when", () => {
    const registry = registryWith();
    expect(["read", "omitted", "write", "erase"].map((name) => toolClass(toolOf(registry, name)))).toEqual(["ask", "ask-once", "ask-once", "ask-once"]);
    expect(registry.connectors[0]!.policy).toEqual(strictPolicy);
    for (const [name, cls] of [["omitted", "free-read"], ["write", "free-read"], ["erase", "free-read"], ["erase", "routine"], ["erase", "ask"]] as const)
      expect(refusal(() => classifyTool(registry, "catalog", name, cls, "ops.admin")), `${name} ${cls}`).toBe("connector-class-refused");
    expect(refusal(() => classifyTool(registry, "catalog", "read", "free-read", "not an actor"))).toBe("connector-actor-invalid");
    const at = "2026-12-06T10:00:00.000Z";
    const classed = classifyTool(classifyTool(registry, "catalog", "read", "free-read", "ops.admin", at), "catalog", "erase", "ask-once", "ops.admin", at);
    expect(toolOf(classed, "read")).toMatchObject({ class: "free-read", classifiedBy: "ops.admin", classifiedAt: at });
    expect(relaxed(toolOf(classed, "read"))).toBe(false);
    expect([...approvedTools(classed).keys()]).toEqual(["connection_catalog_read"]);
    // A mark-down back to the default, and the default again once the class is removed.
    expect(toolClass(toolOf(unclassTool(classed, "catalog", "read"), "read"))).toBe("ask");
    expect(approvedTools(unclassTool(classed, "catalog", "read")).size).toBe(0);
  });

  it("lets a relaxed policy class a tool visibly, and still never runs a tool that is not read-only before approval cards exist", () => {
    const relaxedPolicy = setPolicy(setPolicy(registryWith(), "catalog", { freeReadOnNonReadOnly: true }), "catalog", { routineOnDestructive: true });
    const classed = classifyTool(classifyTool(relaxedPolicy, "catalog", "write", "free-read", "ops.admin"), "catalog", "erase", "routine", "ops.admin");
    expect([relaxed(toolOf(classed, "write")), relaxed(toolOf(classed, "erase"))]).toEqual([true, true]);
    // Connector tools stay read-only in code until ADR 0072 P3 to P5 land: a relaxed free read on a writing tool waits.
    expect(approvedTools(classed).size).toBe(0);
    // A free read in a zone that remembers or shares is a visible relaxation too.
    const read = toolOf(classifyTool(classed, "catalog", "read", "free-read", "ops.admin"), "read");
    expect(relaxed(read, { name: "z", connectors: ["catalog"], groups: [], publicTools: false, memory: true })).toBe(true);
    expect(relaxed(read, { name: "z", connectors: ["catalog"], groups: [], publicTools: false, memory: false })).toBe(false);
    expect(relaxed(read, { name: "z", connectors: ["catalog"], groups: [], publicTools: false, memory: false, sandbox: true })).toBe(true);
    expect(relaxed(read, { name: "z", connectors: ["catalog"], groups: [], publicTools: false, memory: false, sandbox: false })).toBe(false);
  });

  it("marks only declared read-only tools in one free-reads step and validates the approver options", () => {
    const { registry, marked } = markFreeReads(registryWith(), "catalog", "ops.admin");
    expect(marked).toEqual(["read"]);
    expect(toolClass(toolOf(registry, "omitted"))).toBe("ask-once");
    expect(setPolicy(registry, "catalog", { approvers: "named_approvers", namedApprovers: ["u1abc", "role:support-lead"] }).connectors[0]!.policy)
      .toMatchObject({ approvers: "named_approvers", namedApprovers: ["u1abc", "role:support-lead"] });
    for (const bad of [{ approvers: "named_approvers" as const }, { approvers: "askerOnly" as const, namedApprovers: ["u1abc"] }, { approvers: "named_approvers" as const, namedApprovers: ["role:"] }])
      expect(refusal(() => setPolicy(registry, "catalog", bad)), JSON.stringify(bad)).toBe("connector-policy-invalid");
    // The rule names the mode the command takes.
    try { setPolicy(registry, "catalog", { approvers: "named_approvers" }); } catch (error) { expect((error as { rule?: string }).rule).toMatch(/^--approvers named_approvers needs --approver /); }
    expect(setPolicy(setPolicy(registry, "catalog", { approvers: "named_approvers", namedApprovers: ["u1abc"] }), "catalog", { approvers: "nobody" }).connectors[0]!.policy)
      .toMatchObject({ approvers: "nobody", namedApprovers: [] });
    // `--by` is checked even when no tool is left to mark.
    expect(refusal(() => markFreeReads(registry, "catalog", "not an actor"))).toBe("connector-actor-invalid");
  });
});

describe("notes and reviews across a definition change", () => {
  it("keeps the operator's note but gives the model only the changed placeholder, drops widening classes and keeps mark-downs", () => {
    let registry = approveTool(registryWith(), "catalog", "read", note);
    registry = classifyTool(registry, "catalog", "omitted", "ask-once", "ops.admin");
    registry = reviewTools(registry, "catalog", undefined, "ops.admin");
    expect(modelDescription(toolOf(registry, "read"))).toBe(note);
    // Reviewed with no note: the server's own description, wrapped as untrusted (ADR 0072 P3).
    expect(modelDescription(toolOf(registry, "omitted"))).toBe(untrustedDescriptionPrefix + "Synthetic omitted");
    expect(approvedTools(registry).get("connection_catalog_read")?.description).toBe(note);
    const changed = recordListing(registry, "catalog", listing("Reads a record, and now says something else"));
    expect(changed.dropped).toEqual(["read"]);
    const read = toolOf(changed.registry, "read");
    expect(read).toMatchObject({ note, noteDigest: toolOf(registry, "read").digest });
    expect(read.class).toBeUndefined();
    expect(modelDescription(read)).toBe(changedDescription);
    // A mark-down never widens, so it survives; an unchanged tool keeps its current review.
    expect(toolOf(changed.registry, "omitted").class).toBe("ask-once");
    expect(toolOf(changed.registry, "omitted").descriptionReviewedDigest).toBe(toolOf(changed.registry, "omitted").digest);
    // A review of an older digest, with no note, reads as changed.
    expect(toolOf(changed.registry, "read").descriptionReviewedDigest).toBe(toolOf(registry, "read").digest);
    expect(modelDescription({ ...read, note: undefined, noteDigest: undefined })).toBe(changedDescription);
    expect(approvedTools(changed.registry).size).toBe(0);
    // Confirming the note for the new digest makes it current again.
    expect(modelDescription(toolOf(approveTool(changed.registry, "catalog", "read", note), "read"))).toBe(note);
    expect(modelDescription(toolOf(registryWith(), "read"))).toBe(unreviewedDescription);
  });

  it("keeps a mark-down across a new definition only while it is no wider than the new default", () => {
    let registry = classifyTool(classifyTool(registryWith(), "catalog", "read", "ask", "ops.admin"), "catalog", "omitted", "ask-once", "ops.admin");
    const relisted = (read: Definition) => recordListing(registry, "catalog", [read, ...listing().slice(1)]).registry;
    // A new description on a tool still declared read-only keeps the operator's ask.
    expect(toolOf(relisted(tool("read", { readOnlyHint: true }, "Reads a record, reworded")), "read").class).toBe("ask");
    // A tool that turned destructive, or stopped declaring read-only, falls back to its new default, ask-once.
    for (const annotations of [{ readOnlyHint: true, destructiveHint: true }, { readOnlyHint: false }, undefined]) {
      const read = toolOf(relisted(tool("read", annotations)), "read");
      expect([read.class, toolClass(read)], JSON.stringify(annotations)).toEqual([undefined, "ask-once"]);
    }
    registry = recordListing(registry, "catalog", [tool("read", { readOnlyHint: true }), tool("omitted", { destructiveHint: true }), ...listing().slice(2)]).registry;
    expect(toolOf(registry, "omitted").class).toBe("ask-once");
  });

  it("upgrades a version 1 file in memory: approvals become free reads, an attested one a visible relaxation by its attester", () => {
    const dir = scratch();
    const omitted = tool("omitted");
    const read = tool("read", { readOnlyHint: true });
    const entry = (t: Definition, extra: Record<string, unknown>) => ({ name: t.name, readOnly: t.annotations?.readOnlyHint === true, digest: definitionDigest(t), arguments: { term: { type: "string", maxLength: 16 } }, definition: t, ...extra });
    writeFileSync(join(dir, "v1.json"), JSON.stringify({ version: 1, zones: [], connectors: [{ name: "catalog", registrationId: randomUUID(), origin: "https://mcp.example.invalid", path: "/mcp", auth: "none", refused: [],
      tools: [entry(read, { note }), entry(omitted, { note, attestedBy: "ops.admin" })] }] }));
    const loaded = readRuntimeRegistry(join(dir, "v1.json"));
    expect(loaded.legacy).toBe(true);
    const [readTool, attested] = loaded.registry.connectors[0]!.tools;
    expect(readTool).toMatchObject({ class: "free-read", classifiedBy: "registry-migration", noteDigest: readTool!.digest });
    expect(attested).toMatchObject({ class: "free-read", classifiedBy: "ops.admin", attestedBy: "ops.admin" });
    expect([relaxed(readTool!), relaxed(attested!)]).toEqual([false, true]);
    expect(readTool!.descriptionReviewedDigest).toBeUndefined();
    expect([...approvedTools(loaded.registry).keys()].sort()).toEqual(["connection_catalog_omitted", "connection_catalog_read"]);
  });
});

describe("the network door", () => {
  it("opens only private ranges, plain http only into them, and never loopback, link-local or metadata addresses", () => {
    expect(["10.20.0.0/16", "172.16.4.0/24", "192.168.1.0/24", "fd12:3456::/48"].map(isPrivateRange)).toEqual([true, true, true, true]);
    expect(["127.0.0.0/8", "169.254.169.254/32", "8.8.8.0/24", "10.0.0.0/7", "fe80::/10", "::1/128"].map(isPrivateRange)).toEqual([false, false, false, false, false, false]);
    // Only a whole prefix length in range for its family, never a range wider than the private base it falls in.
    for (const bad of ["10.0.0.1/abc", "10.0.0.1/33", "10.0.0.0/-8", "10.0.0.0/8.5", "10.0.0.0/08", "10.0.0.0/", "10.0.0.0", "10.0.0.0/8/8", "fd00::/129",
      "fd00::1%eth0/128", "172.0.0.0/8", "172.32.0.0/16", "100.64.0.0/10", "::ffff:10.0.0.0/104", "0.0.0.0/0", "::/0"])
      expect(isPrivateRange(bad), bad).toBe(false);
    const add = (input: Partial<Parameters<typeof addConnector>[1]>) => refusal(() => addConnector(emptyRegistry, { name: "lan", url: "https://mcp.lan.example/mcp", auth: "none", ...input }));
    expect(add({ privateRanges: ["127.0.0.0/8"] })).toBe("connector-network-invalid");
    expect(add({ privateRanges: ["10.0.0.1/abc"] })).toBe("connector-network-invalid");
    expect(add({ privateRanges: ["10.0.0.1/33"] })).toBe("connector-network-invalid");
    expect(add({ plaintextInPrivateRange: true })).toBe("connector-network-invalid");
    expect(add({ url: "http://mcp.lan.example/mcp" })).toBe("connector-url-invalid");
    const lan = addConnector(emptyRegistry, { name: "lan", url: "http://mcp.lan.example/mcp", auth: "none", privateRanges: ["10.20.0.0/16"], plaintextInPrivateRange: true });
    const destination = connectorFence(lan, ["seat-a"]).destinations[0]!;
    expect(destination).toMatchObject({ privateRanges: ["10.20.0.0/16"], plaintextInPrivateRange: true, mcp: { origin: "http://mcp.lan.example" } });
    // The fence itself refuses a plain http endpoint without the operator's door.
    expect(connectionFence.safeParse({ enabled: true, destinations: [{ ...destination, plaintextInPrivateRange: undefined }] }).success).toBe(false);
    const plain = addressPolicy(["10.20.0.0/16", "fd12:3456::/48"], [], true);
    expect(["10.20.3.4", "fd12:3456::1", "10.21.0.1", "fd99::1", "93.184.216.34"].map(plain)).toEqual([true, true, false, false, false]);
    // Plain http admits nothing reserved even inside the door: loopback, metadata, mapped, multicast, unspecified.
    for (const refused of ["127.0.0.1", "::1", "169.254.169.254", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:10.20.3.4", "224.0.0.1", "ff02::1", "0.0.0.0", "::"])
      expect(plain(refused), refused).toBe(false);
    const secure = addressPolicy(["10.20.0.0/16"], []);
    expect(["10.20.3.4", "10.21.0.1", "93.184.216.34", "127.0.0.1"].map(secure)).toEqual([true, false, true, false]);
  });
});

describe("the engine's drop file", () => {
  it("reads a version 1 file with no invalidations, writes version 2 with both lists, and refuses a malformed file", () => {
    const file = join(scratch(), "drops.json");
    const digest = "a".repeat(64);
    writeFileSync(file, JSON.stringify({ version: 1, drops: [{ connector: "catalog", tool: "read", digest }] }));
    expect(readDrops(file)).toEqual({ drops: [{ connector: "catalog", tool: "read", digest }], credentialInvalidations: [] });
    const invalidation = { registrationId: randomUUID(), credentialGeneration: 2, fingerprint: "b".repeat(64) };
    writeDrops(file, { drops: [], credentialInvalidations: [invalidation] });
    expect(readDrops(file)).toEqual({ drops: [], credentialInvalidations: [invalidation] });
    // Only a seeded fingerprint is ever recorded: an entry without one is refused like any malformed file.
    for (const bad of ["{", JSON.stringify({ version: 2, drops: [] }), JSON.stringify({ version: 2, drops: [], credentialInvalidations: [{ registrationId: "x", credentialGeneration: 0, fingerprint: null }] }),
      JSON.stringify({ version: 2, drops: [], credentialInvalidations: [{ registrationId: randomUUID(), credentialGeneration: 1, fingerprint: null }] })]) {
      writeFileSync(file, bad);
      expect(refusal(() => readDrops(file)), bad).toBe("connector-drops-invalid");
    }
  });

  it("writes version 1 while no credential invalidation is recorded, so an earlier engine still reads its drops, and version 2 only while one is", () => {
    const file = join(scratch(), "drops.json");
    const onDisk = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const saved = { connector: "catalog", tool: "read", digest: "b".repeat(64) };
    for (const drops of [[], [saved]]) {
      writeDrops(file, { drops, credentialInvalidations: [] });
      expect(onDisk()).toStrictEqual({ version: 1, drops });
    }
    const invalidation = { registrationId: randomUUID(), credentialGeneration: 1, fingerprint: "c".repeat(64) };
    writeDrops(file, { drops: [saved], credentialInvalidations: [invalidation] });
    expect(onDisk()).toStrictEqual({ version: 2, drops: [saved], credentialInvalidations: [invalidation] });
    // Once the last invalidation is gone, the file goes back to version 1.
    writeDrops(file, { drops: [saved], credentialInvalidations: [] });
    expect(onDisk()).toStrictEqual({ version: 1, drops: [saved] });
    expect(readDrops(file)).toEqual({ drops: [saved], credentialInvalidations: [] });
  });
});

describe("credentials", () => {
  it("keeps a whole-address secret's key out of its public parts, dials only its own origin, and registers each key-bearing part", () => {
    const key = "k" + randomUUID().replaceAll("-", "");
    const secret = seal(`https://mcp.example.invalid/v1/${key}0/mcp?api_key=${key}&region=eu`);
    expect(wholeAddress(secret, "file:catalog-url")).toEqual({ origin: "https://mcp.example.invalid", path: "/v1/redacted/mcp" });
    for (const bad of ["http://mcp.example.invalid/mcp", "https://user:pw@mcp.example.invalid/mcp", "https://mcp.example.invalid/mcp#key", "not a url"])
      expect(refusal(() => wholeAddress(seal(bad), "file:catalog-url")), bad).toBe("connector-url-invalid");
    expect(wholeAddress(seal("http://mcp.lan.example/mcp?key=1"), "file:catalog-url", true).origin).toBe("http://mcp.lan.example");
    expect(connectorUrl(secret, "https://mcp.example.invalid/v1/redacted/mcp")).toContain(key);
    expect(() => connectorUrl(secret, "https://other.example.invalid/v1/redacted/mcp")).toThrow("connection-not-in-fence");
    // A value whose public path moved never dials, even on the registered origin.
    expect(() => connectorUrl(seal(`https://mcp.example.invalid/v1/${key}0/admin?api_key=${key}`), "https://mcp.example.invalid/v1/redacted/mcp")).toThrow("connection-not-in-fence");
    protectConnectorUrl("catalog", "file:catalog-url", secret);
    expect(() => { checkJson(JSON.stringify({ echoed: key })); }).toThrow("content-withheld");
    expect(() => { checkJson(JSON.stringify({ echoed: `api_key=${key}&region=eu` })); }).toThrow("content-withheld");
  });

  it("shows a letters-only path segment only below the matcher's floor, and registers every segment at or above it", () => {
    const key = letters(22);
    const secret = seal(`https://mcp.example.invalid/v1/${key}/mcp/streamable_http?region=eu`);
    expect(wholeAddress(secret, "file:catalog-url").path).toBe("/v1/redacted/mcp/redacted");
    expect(wholeAddress(seal("https://mcp.example.invalid/api/v2/sse-feed"), "file:catalog-url").path).toBe("/api/v2/sse-feed");
    protectConnectorUrl("catalog", "file:catalog-url", secret);
    expect(() => { checkJson(JSON.stringify({ echoed: key })); }).toThrow("content-withheld");
    expect(() => { checkJson(JSON.stringify({ echoed: "streamable_http" })); }).toThrow("content-withheld");
  });

  it("fingerprints under the installation key, the registration and every credential byte", () => {
    const id = randomUUID();
    const keyA = Buffer.alloc(32, 1), keyB = Buffer.alloc(32, 2);
    const base = credentialFingerprint(keyA, id, { token: seal("synthetic-token-value-one") });
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(credentialFingerprint(keyA, id, { token: seal("synthetic-token-value-one") })).toBe(base);
    expect(new Set([
      credentialFingerprint(keyB, id, { token: seal("synthetic-token-value-one") }),
      credentialFingerprint(keyA, randomUUID(), { token: seal("synthetic-token-value-one") }),
      credentialFingerprint(keyA, id, { token: seal("synthetic-token-value-two") }),
      credentialFingerprint(keyA, id, { token: seal("synthetic-token-value-one"), url: seal("https://mcp.example.invalid/mcp?k=1") }),
    ]).has(base)).toBe(false);
  });

  it("reads the credential once for an attempt and carries that one value on each of its frames", () => {
    let reads = 0;
    const authority = { check() { /* open */ } } as unknown as AttemptAuthority;
    const checks = connectorChecks("seat-a", authority, "catalog", () => { reads += 1; return { token: seal(`synthetic-token-${String(reads)}-value`) }; });
    const request = (operation: "mcp-session" | "mcp-call"): ConnectionRequest => ({ attemptId: "attempt-1", operation, incarnation: "i", receiver: "https://mcp.example.invalid/mcp", bodyDigest: "d",
      identity: { kind: "agent-slot", slot: { name: "agent-slot/catalog", generation: 1 } } });
    const headers: string[] = [];
    for (const operation of ["mcp-session", "mcp-session", "mcp-call"] as const) {
      const one = request(operation);
      checks.prepareAttachment(one).apply({ set: (_name: string, value: string) => { headers.push(value); } }, one);
    }
    expect(reads).toBe(1);
    expect(new Set(headers)).toEqual(new Set(["Bearer synthetic-token-1-value"]));
  });

  it("dials a personal connector's protected address from one operator read, with the person's token as the only header", () => {
    let reads = 0;
    const authority = { check() { /* open */ } } as unknown as AttemptAuthority;
    const address = `https://mcp.example.invalid/mcp?key=${letters(24)}`;
    const url = seal(address);
    const person = seal("synthetic-person-access-1");
    const checks = connectorChecks("seat-a", authority, "catalog", () => { reads += 1; return { url }; }, undefined, "bearer", true, person);
    expect(checks.endpoint?.("https://mcp.example.invalid/mcp")).toBe(address);
    const headers: string[] = [];
    for (const operation of ["mcp-session", "mcp-list", "mcp-call"] as const) {
      const one: ConnectionRequest = { attemptId: "attempt-1", operation, incarnation: "i", receiver: "https://mcp.example.invalid/mcp", bodyDigest: "d",
        identity: { kind: "agent-slot", slot: { name: "agent-slot/catalog", generation: 1 } } };
      checks.prepareAttachment(one).apply({ set: (_name: string, value: string) => { headers.push(value); } }, one);
    }
    expect([reads, [...new Set(headers)]]).toEqual([1, ["Bearer synthetic-person-access-1"]]);
    // An operator value that carries a token is never sent in the person's place, and a whole address needs the operator's read.
    const shared = connectorChecks("seat-a", authority, "catalog", () => ({ token: seal("synthetic-shared-token-1"), url }), undefined, "bearer", true, person);
    expect(() => shared.endpoint?.("https://mcp.example.invalid/mcp")).toThrow("slot-unavailable");
    expect(() => connectorChecks("seat-a", authority, "catalog", undefined, undefined, "bearer", true, person)).toThrow("slot-unavailable");
    expect(() => connectorChecks("seat-a", authority, "catalog", () => ({ url }), undefined, "bearer", false, person)).toThrow("slot-unavailable");
  });
});

describe("TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES", () => {
  it("defaults to 3072 and refuses start-up outside 1024 to 4000", () => {
    expect(approvalCardMaxBytes({})).toBe(3072);
    expect([approvalCardMaxBytes({ TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES: "1024" }), approvalCardMaxBytes({ TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES: "4000" })]).toEqual([1024, 4000]);
    for (const value of ["1023", "4001", "3072.5", "abc"])
      expect(() => approvalCardMaxBytes({ TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES: value }), value).toThrow(/TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES must be a whole number from 1024 to 4000/);
  });
});

describe("the operator command's ADR 0072 P2 verbs", () => {
  it("classes, reviews, marks free reads, sets policy and the network door, reseeds, and lists what each tool is", async () => {
    const fixture = await connectorFixture("lookup", ["search"]);
    try {
      const { command } = fixture;
      expect(await command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true,
        tools: [{ name: "lookup", class: "ask", approved: false, reviewed: false }, { name: "search", class: "ask", approved: false }] });
      // Every class change and review names who made it.
      expect(await command("class", "--name", "catalog", "--tool", "lookup", "--as", "free-read")).toEqual({ ok: false, reason: "connector-input-invalid" });
      expect(await command("class", "--name", "catalog", "--tool", "lookup", "--as", "sometimes", "--by", "ops.admin")).toEqual({ ok: false, reason: "connector-input-invalid" });
      expect(await command("review", "--name", "catalog", "--tool", "lookup")).toEqual({ ok: false, reason: "connector-input-invalid" });
      expect(await command("free-reads", "--name", "catalog", "--by", "ops.admin")).toMatchObject({ ok: true, connector: "catalog", marked: ["lookup", "search"],
        tools: [{ name: "lookup", class: "free-read", schemaLiterals: [], propertyNames: ["term"] }, { name: "search", class: "free-read" }] });
      expect(fixture.runtime(["seat-a"]).approved("connection_catalog_lookup")).toBe(true);
      expect(await command("unclass", "--name", "catalog", "--tool", "search")).toEqual({ ok: true, connector: "catalog", tool: "search", class: "ask" });
      expect(await command("class", "--name", "catalog", "--tool", "search", "--as", "ask-once", "--by", "ops.admin"))
        .toMatchObject({ ok: true, classifiedAs: { name: "search", class: "ask-once", classifiedBy: "ops.admin" } });
      // `--digest` pins the review to the definition the administrator read: one tool only, and only while it still matches.
      const shownNow = await command("list") as unknown as { connectors: { tools: { name: string; digest: string; reviewed: boolean }[] }[] };
      const read = shownNow.connectors[0]?.tools.find((t) => t.name === "lookup")?.digest ?? "";
      expect(read).toMatch(/^[0-9a-f]{64}$/);
      expect(await command("review", "--name", "catalog", "--digest", read, "--by", "ops.admin")).toEqual({ ok: false, reason: "connector-input-invalid" });
      expect(await command("review", "--name", "catalog", "--tool", "lookup", "--digest", "0".repeat(64), "--by", "ops.admin")).toMatchObject({ ok: false, reason: "connector-digest-mismatch", subject: "lookup" });
      expect(await command("list")).toMatchObject({ connectors: [{ tools: [{ name: "lookup", reviewed: false }, { name: "search" }] }] });
      expect(await command("review", "--name", "catalog", "--tool", "lookup", "--digest", read, "--by", "ops.admin")).toMatchObject({ ok: true, connector: "catalog", reviewed: ["lookup"], tools: [{ name: "lookup", digest: read, reviewed: true }] });
      expect(await command("review", "--name", "catalog", "--tool", "lookup", "--by", "ops.admin")).toMatchObject({ ok: true, connector: "catalog", reviewed: ["lookup"], tools: [{ name: "lookup", reviewed: true }] });
      expect(await command("policy", "--name", "catalog", "--free-read-on-non-read-only", "on", "--approvers", "named_approvers", "--approver", "u1abc,role:support-lead"))
        .toMatchObject({ ok: true, policy: { freeReadOnNonReadOnly: true, routineOnDestructive: false, approvers: "named_approvers", namedApprovers: ["u1abc", "role:support-lead"] } });
      expect(await command("policy", "--name", "catalog", "--routine-on-destructive", "maybe")).toEqual({ ok: false, reason: "connector-input-invalid" });
      expect(await command("network", "--name", "catalog", "--private-ranges", "127.0.0.0/8")).toMatchObject({ ok: false, reason: "connector-network-invalid" });
      expect(await command("network", "--name", "catalog", "--private-ranges", "10.20.0.0/16")).toEqual({ ok: true, connector: "catalog", privateRanges: ["10.20.0.0/16"], plaintextInPrivateRange: false });
      // A reseed changes only what the connector was added with, and bumps the generation.
      expect(await command("reseed", "--name", "catalog", "--url-secret", "file:catalog-token")).toMatchObject({ ok: false, reason: "connector-input-invalid" });
      expect(await command("reseed", "--name", "catalog")).toEqual({ ok: true, connector: "catalog", credentialGeneration: 2 });
      expect(await command("add", "--name", "both", "--url", fixture.url, "--url-secret", "file:catalog-token", "--auth", "none")).toEqual({ ok: false, reason: "connector-input-invalid" });
      const listed = await command("list");
      expect(listed).toMatchObject({ ok: true, connectors: [{ name: "catalog", credentialGeneration: 2, credentialSeeded: true, privateRanges: ["10.20.0.0/16"], plaintextInPrivateRange: false,
        policy: { approvers: "named_approvers" }, tools: [{ name: "lookup", class: "free-read", classifiedBy: "ops.admin", reviewed: true, modelDescription: untrustedDescriptionPrefix + "Reads a record" },
          { name: "search", class: "ask-once", reviewed: false }] }] });
      // The fingerprint itself is never printed.
      expect(JSON.stringify(listed)).not.toContain('"fingerprint"');
    } finally { await fixture.close(); }
  });

  it("refuses what would widen or misreport: a dropped digest as routine, --by with nothing to mark, a reseed with no credential", async () => {
    const fixture = await connectorFixture("lookup", ["write"]);
    fixture.listed.set("write", { annotations: { readOnlyHint: false } });
    try {
      const { command } = fixture;
      expect(await command("add", "--name", "open", "--url", fixture.url, "--auth", "none")).toMatchObject({ ok: true });
      // A connector with no credential has nothing to reseed, and the fingerprint key is never created for it.
      expect(await command("reseed", "--name", "open")).toEqual({ ok: false, reason: "connector-secret-reference-invalid", subject: "open" });
      expect(existsSync(fixture.registryFile + ".key")).toBe(false);
      expect(await command("free-reads", "--name", "open", "--by", "ops.admin")).toMatchObject({ ok: true, connector: "open", marked: ["lookup"] });
      expect(await command("free-reads", "--name", "open", "--by", "not an actor")).toMatchObject({ ok: false, reason: "connector-actor-invalid" });
      // A relaxed free read on a writing tool is stored, shown relaxed, and not reported as approved: it does not run.
      expect(await command("policy", "--name", "open", "--free-read-on-non-read-only", "on")).toMatchObject({ ok: true });
      expect(await command("class", "--name", "open", "--tool", "write", "--as", "free-read", "--by", "ops.admin"))
        .toMatchObject({ ok: true, classifiedAs: { name: "write", class: "free-read", relaxed: true, approved: false } });
      // Neither class that runs without a card goes back on a digest the engine dropped; a mark-down still does.
      const digest = (JSON.parse(readFileSync(fixture.registryFile, "utf8")) as { connectors: { tools: { name: string; digest: string }[] }[] }).connectors[0]!.tools.find((t) => t.name === "lookup")!.digest;
      writeDrops(fixture.registryFile + ".drops.json", { drops: [{ connector: "open", tool: "lookup", digest }], credentialInvalidations: [] });
      for (const cls of ["free-read", "routine"])
        expect(await command("class", "--name", "open", "--tool", "lookup", "--as", cls, "--by", "ops.admin"), cls).toMatchObject({ ok: false, reason: "connector-tool-dropped", subject: "lookup" });
      expect(await command("class", "--name", "open", "--tool", "lookup", "--as", "ask-once", "--by", "ops.admin")).toMatchObject({ ok: true });
    } finally { await fixture.close(); }
  });

  it("never stores, prints or reports a letters-only key in a whole-address path, and registers it with the matcher", async () => {
    const fixture = await connectorFixture("lookup");
    try {
      const key = letters(22);
      const origin = new URL(fixture.url).origin;
      writeFileSync(join(dirname(fixture.registryFile), "catalog-url"), `${origin}/v1/${key}/mcp\n`, { mode: 0o600 });
      const added = await fixture.command("add", "--name", "catalog", "--url-secret", "file:catalog-url", "--auth", "none");
      expect(added).toMatchObject({ ok: true, url: `${origin}/v1/redacted/mcp` });
      expect(await fixture.command("free-reads", "--name", "catalog", "--by", "ops.admin")).toMatchObject({ ok: true, marked: ["lookup"] });
      const report = fixture.runtime(["seat-a"]).setup();
      expect(report.connectors[0]?.path).toBe("/v1/redacted/mcp");
      for (const text of [JSON.stringify(added), readFileSync(fixture.registryFile, "utf8"), JSON.stringify(await fixture.command("list")), JSON.stringify(report)])
        expect(text).not.toContain(key);
      expect(() => { checkJson(JSON.stringify({ echoed: key })); }).toThrow("content-withheld");
    } finally { await fixture.close(); }
  });

  it("signs each person in to a server behind the operator's protected address without storing its key or sharing a token", async () => {
    const fixture = await connectorFixture("lookup");
    try {
      const key = "k" + randomUUID().replaceAll("-", "");
      const origin = new URL(fixture.url).origin;
      const write = (file: string, value: string) => { writeFileSync(join(dirname(fixture.registryFile), file), value + "\n", { mode: 0o600 }); };
      write("zoho-url", `${origin}/mcp/?key=${key}`);
      write("person-token", "synthetic-person-access-value");
      const signIn = ["--issuer", origin, "--client-id", "synthetic-client", "--scopes", "read"];
      // One address flag, no shared credential, and a key only in the query: the stored path is the server's real one.
      expect(await fixture.command("add", "--personal", "--name", "zoho", "--url", fixture.url, "--url-secret", "file:zoho-url", ...signIn)).toEqual({ ok: false, reason: "connector-input-invalid" });
      expect(await fixture.command("add", "--personal", "--name", "zoho", "--url-secret", "file:zoho-url", "--secret", "file:catalog-token", ...signIn)).toEqual({ ok: false, reason: "connector-input-invalid" });
      write("path-url", `${origin}/mcp/${key}`);
      expect(await fixture.command("add", "--personal", "--name", "pathkey", "--url-secret", "file:path-url", ...signIn)).toMatchObject({ ok: false, reason: "connector-personal-invalid", subject: "pathkey" });
      const added = await fixture.command("add", "--personal", "--name", "zoho", "--preset", "zoho-desk", "--url-secret", "file:zoho-url", ...signIn);
      expect(added).toMatchObject({ ok: true, connector: "zoho", url: `${origin}/mcp/`, personal: { issuer: origin } });
      const saved = find(readStampedRegistry(fixture.registryFile).registry, "zoho");
      expect(saved).toMatchObject({ origin, path: "/mcp/", satisfies: ["zoho-desk"], urlSecret: "file:zoho-url" });
      expect(saved.fingerprint).toMatch(/^[0-9a-f]{64}$/);

      // Discovery dials the operator's checked address with the person's token as the only bearer.
      expect(await fixture.command("refresh", "--name", "zoho")).toMatchObject({ ok: false, reason: "personal-discovery-token-required" });
      expect(await fixture.command("refresh", "--name", "zoho", "--discovery-token", "file:person-token")).toMatchObject({ ok: true, tools: [{ name: "lookup" }] });
      expect(fixture.frames.length).toBeGreaterThan(0);
      expect(fixture.frames.every((f) => f.url === `/mcp/?key=${key}` && f.bearer === "synthetic-person-access-value")).toBe(true);

      // A live attempt: the address comes from the fingerprinted read, the token only from the person; none, no slot.
      const authority = { check() { /* open */ } } as unknown as AttemptAuthority;
      const runPolicy = () => fixture.runtime(["seat-a"]).runPolicy({ agentId: "seat-a", revision: 1, zone: "z", authority, refusal: () => undefined, log: () => undefined });
      const connection = { destination: "zoho", signIn: "person" } as unknown as Connection;
      const person = seal("synthetic-person-access-value");
      expect(runPolicy().checks(connection, person).endpoint?.(`${origin}/mcp/`)).toBe(`${origin}/mcp/?key=${key}`);
      expect(() => runPolicy().checks(connection)).toThrow("slot-unavailable");
      for (const text of [JSON.stringify(added), readFileSync(fixture.registryFile, "utf8"), JSON.stringify(await fixture.command("list")), JSON.stringify(fixture.runtime(["seat-a"]).setup())])
        expect(text).not.toContain(key);

      // A changed value refuses every attempt until the operator reseeds; a reseed keeps the server and takes no shared token.
      write("zoho-url", `${origin}/mcp/?key=${key}2`);
      expect(refusal(() => runPolicy().checks(connection, person).endpoint?.(`${origin}/mcp/`))).toBe("credential-changed");
      expect(await fixture.command("refresh", "--name", "zoho", "--discovery-token", "file:person-token")).toMatchObject({ ok: false, reason: "credential-changed" });
      expect(await fixture.command("reseed", "--name", "zoho", "--secret", "file:catalog-token")).toMatchObject({ ok: false, reason: "connector-input-invalid" });
      for (const path of ["/mcp", "/mcp//", "/other/", "/mcp/" + key]) {
        write("moved-url", `${origin}${path}?key=${key}`);
        expect(await fixture.command("reseed", "--name", "zoho", "--url-secret", "file:moved-url")).toMatchObject({ ok: false, reason: "connector-input-invalid" });
      }
      expect(await fixture.command("reseed", "--name", "zoho")).toEqual({ ok: true, connector: "zoho", credentialGeneration: 2 });
      expect(runPolicy().checks(connection, person).endpoint?.(`${origin}/mcp/`)).toBe(`${origin}/mcp/?key=${key}2`);
    } finally { await fixture.close(); }
  });
});
