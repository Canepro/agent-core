import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Definition, definitionDigest } from "../connections/listing.ts";
import { buildConnectorListingPayload, chunkConnectorListing } from "../seats/setup.ts";
import { connectorFixture } from "../test/connector-fixture.ts";

// The operator's connector registry as the Agents page sees it (registry.ts, command.ts, runtime.ts, seats/setup.ts).
// Each connector carries a durable registration id the page keys its stored listing by; a registry written before
// ids existed is migrated once, and until then the page is shown nothing for that connector while the operator can
// still list and revoke. The setup view keeps every host and zone inside the page's receiver rules, and a listing
// larger than one request goes up in bounded chunks. A regression here shows the page a connector it cannot key,
// locks an operator out of revoking, or sends the page a body it refuses. Every id and value is synthetic.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** The page refuses a connector-definitions request body above 96 KiB. */
const PAGE_CHUNK_BODY_BYTES = 96 * 1024;
const SCOPE = "Reads one catalog record by term with the shared catalog reader account; anyone who can talk to the agent can trigger the read and see the answer.";

/** Independent canonical JSON serializer (UTF-16 sorted keys, undefined omitted) matching the page receiver. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, child]) => `${JSON.stringify(k)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined); });

/** A registry with one added connector, `catalog`, over the loopback MCP fixture. */
async function registry() {
  const fixture = await connectorFixture();
  cleanups.push(() => fixture.close());
  expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
  return fixture;
}

const version2Connector = ["credentialGeneration", "fingerprint", "urlSecret", "privateRanges", "plaintextInPrivateRange", "policy"];
const version2Tool = ["noteDigest", "class", "classifiedBy", "classifiedAt", "descriptionReviewedDigest", "reviewedBy", "reviewedAt"];
const strip = (value: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

/**
 * Rewrites the registry as it was before ADR 0072 P2: version 1. By default the first connector also loses its id, as
 * before registration ids; `keepIds` leaves every id, as a 0.9.2 engine's file has them. Returns the version 1 text.
 */
function dropRegistrationId(registryFile: string, keepIds = false) {
  const raw = JSON.parse(readFileSync(registryFile, "utf8")) as { version: number; connectors: Record<string, unknown>[] };
  const connectors = raw.connectors.map((c, i) => strip({ ...c, tools: (c["tools"] as Record<string, unknown>[]).map((t) => strip(t, version2Tool)) },
    i === 0 && !keepIds ? [...version2Connector, "registrationId"] : version2Connector));
  const text = JSON.stringify({ ...raw, version: 1, connectors }, null, 2) + "\n";
  writeFileSync(registryFile, text, { mode: 0o600 });
  return text;
}

/** The version 1 backups `migrate-registrations` kept beside the registry. */
const backupsBeside = (registryFile: string) => readdirSync(dirname(registryFile)).filter((name) => name.startsWith(`${basename(registryFile)}.v1-backup-`));
const backupName = /\.v1-backup-\d{8}T\d{6}Z(?:-\d{1,2})?\.json$/;
/** A backup is a regular, owner-only file holding the version 1 bytes exactly. */
function expectBackupOf(backupFile: string, version1: string) {
  const stat = lstatSync(backupFile);
  expect(stat.isFile()).toBe(true);
  expect(stat.mode & 0o777).toBe(0o600);
  expect(readFileSync(backupFile, "utf8")).toBe(version1);
}

describe("connector registration ids", () => {
  it("mints a durable UUID registrationId on add and keeps pageApproval absent", async () => {
    const fixture = await registry();
    const saved = JSON.parse(readFileSync(fixture.registryFile, "utf8")) as { connectors: Record<string, unknown>[] };
    expect(saved.connectors).toHaveLength(1);
    const entry = saved.connectors[0]!;
    expect(typeof entry["registrationId"]).toBe("string");
    expect(UUID_PATTERN.test(entry["registrationId"] as string)).toBe(true);
    expect("pageApproval" in entry).toBe(false);
  });

  it("migrate-registrations assigns durable UUIDs once, upgrades approvals to free reads with seeded fingerprints, and is idempotent", async () => {
    const fixture = await registry();
    await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", SCOPE);
    const version1 = dropRegistrationId(fixture.registryFile);
    const legacy = fixture.runtime(["seat-1"]);
    // Before migration the credential was never seeded: its approved tool stays closed (ADR 0072 P2).
    expect(legacy.approved("connection_catalog_lookup")).toBe(false);

    const first = await fixture.command("migrate-registrations");
    expect(first).toEqual({ ok: true, migrated: ["catalog"], total: 1, unseeded: [], backupFile: expect.stringMatching(backupName) as unknown });
    // The version 1 file is kept, owner-only, beside the registry, so an earlier engine can be restored onto it.
    if (!first.ok) throw new Error("expected migration to succeed");
    const backupFile = first["backupFile"] as string;
    expect(dirname(backupFile)).toBe(dirname(fixture.registryFile));
    expectBackupOf(backupFile, version1);
    const afterFirstText = readFileSync(fixture.registryFile, "utf8");
    const afterFirst = JSON.parse(afterFirstText) as { version: number; connectors: { registrationId?: string; credentialGeneration: number; fingerprint?: string; tools: Record<string, unknown>[] }[] };
    const assigned = afterFirst.connectors[0]?.registrationId;
    expect(assigned).toBeDefined();
    expect(UUID_PATTERN.test(assigned!)).toBe(true);
    expect(afterFirst).toMatchObject({ version: 2, connectors: [{ credentialGeneration: 1, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown }] });
    const lookup = afterFirst.connectors[0]!.tools.find((t) => t["name"] === "lookup")!;
    // Free read, classed by the migration, its note pinned to its digest, its server description still unreviewed.
    expect(lookup).toMatchObject({ class: "free-read", classifiedBy: "registry-migration", note: SCOPE, noteDigest: lookup["digest"] });
    expect(Object.hasOwn(lookup, "descriptionReviewedDigest")).toBe(false);
    expect(fixture.runtime(["seat-1"]).approved("connection_catalog_lookup")).toBe(true);

    const second = await fixture.command("migrate-registrations");
    expect(second).toEqual({ ok: true, migrated: [], total: 1, unseeded: [] });
    expect(readFileSync(fixture.registryFile, "utf8")).toBe(afterFirstText);
    // A version 2 file needs no backup: the second run keeps none.
    expect(backupsBeside(fixture.registryFile)).toEqual([basename(backupFile)]);
  });

  it("migrate-registrations backs up a 0.9.2 registry whose connectors all have ids, and never follows a link planted at the backup name", async () => {
    const fixture = await registry();
    await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", SCOPE);
    const version1 = dropRegistrationId(fixture.registryFile, true);
    const outside = mkdtempSync(join(tmpdir(), "backup-target-"));
    cleanups.push(async () => { rmSync(outside, { recursive: true, force: true }); });
    const target = join(outside, "target.json");
    writeFileSync(target, "not the registry\n", { mode: 0o644 });
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(async () => { vi.useRealTimers(); });
    vi.setSystemTime(new Date("2026-12-06T10:00:00.000Z"));
    const planted = `${fixture.registryFile}.v1-backup-20261206T100000Z.json`;
    symlinkSync(target, planted);

    const first = await fixture.command("migrate-registrations");
    expect(first).toEqual({ ok: true, migrated: [], total: 1, unseeded: [], backupFile: `${fixture.registryFile}.v1-backup-20261206T100000Z-1.json` });
    if (!first.ok) throw new Error("expected migration to succeed");
    const backupFile = first["backupFile"] as string;
    expectBackupOf(backupFile, version1);
    // The planted link and what it points at are as they were.
    expect(lstatSync(planted).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("not the registry\n");
    expect(JSON.parse(readFileSync(fixture.registryFile, "utf8"))).toMatchObject({ version: 2 });
    expect(fixture.runtime(["seat-1"]).approved("connection_catalog_lookup")).toBe(true);
    expect(await fixture.command("migrate-registrations")).toEqual({ ok: true, migrated: [], total: 1, unseeded: [] });
    expect(backupsBeside(fixture.registryFile).sort()).toEqual([basename(planted), basename(backupFile)].sort());
  });

  it("loading a pre-migration registry omits setup entries for unmigrated connectors and reports registration-migration-required", async () => {
    const fixture = await registry();
    dropRegistrationId(fixture.registryFile);

    const logs: Record<string, unknown>[] = [];
    const runtime = fixture.runtime(["seat-1"], (line) => { logs.push(line); });
    expect(logs).toContainEqual({
      event: "connector-registration-migration-required",
      reason: "registration-migration-required",
      connectors: ["catalog"],
    });
    const view = runtime.setup();
    expect(view.connectors).toEqual([]);
    expect(view.unmigrated).toEqual([{ name: "catalog", reason: "registration-migration-required" }]);
  });

  it("allows read-only and revocation CLI verbs before migration while refusing registration-requiring verbs", async () => {
    const fixture = await registry();
    await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", SCOPE);
    await fixture.command("zone", "--zone", "catalog-zone", "--connectors", "catalog", "--groups", "github");
    dropRegistrationId(fixture.registryFile);

    // Read-only list succeeds before migration and omits registrationId on unmigrated entries.
    const listed = await fixture.command("list");
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw new Error("expected list to succeed");
    const listedConnectors = listed["connectors"] as Record<string, unknown>[];
    expect(listedConnectors).toHaveLength(1);
    expect("registrationId" in listedConnectors[0]!).toBe(false);

    // Widening / registration-requiring verbs still refuse with registration-migration-required.
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", SCOPE))
      .toMatchObject({ ok: false, reason: "registration-migration-required" });
    expect(await fixture.command("zone", "--zone", "other-zone", "--connectors", "catalog"))
      .toMatchObject({ ok: false, reason: "registration-migration-required" });

    // Tightening / revocation verbs work immediately before migration without blocking operators.
    expect(await fixture.command("unapprove", "--name", "catalog", "--tool", "lookup"))
      .toEqual({ ok: true, connector: "catalog", tool: "lookup", approved: false });
    expect(await fixture.command("unzone", "--zone", "catalog-zone"))
      .toEqual({ ok: true, zone: "catalog-zone", removed: true });
    expect(await fixture.command("remove", "--name", "catalog"))
      .toEqual({ ok: true, connector: "catalog", removed: true, erased: 0, revokedAtProvider: 0, skipped: 0, skippedBecause: {} });
  });
});

describe("the setup view the page receives", () => {
  it("formats IPv6 hosts the receiver accepts, deduplicates zone groups, and moves receiver-incompatible definitions to refused", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 35; i += 1) deep = { nested: deep };
    const normalDef = {
      name: "lookup",
      description: "Reads a record",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: { term: { type: "string", maxLength: 16 } }, required: ["term"] },
    };
    const ctorMetaDef = {
      name: "meta_ctor",
      description: "Tool carrying inert constructor key in _meta",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 16 } } },
      _meta: { constructor: "record" },
    };
    const deepDefaultDef = {
      name: "deep_schema",
      description: "Tool carrying deeply nested default",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", default: deep, properties: { q: { type: "string", maxLength: 16 } } },
    };
    const pingDef = {
      name: "ping",
      description: "Checks health",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: {} },
    };
    const digestOf = (def: unknown) => definitionDigest(def as Definition);
    writeFileSync(fixture.registryFile, JSON.stringify({
      version: 1,
      connectors: [
        {
          name: "v6port",
          registrationId: "00000000-0000-4000-8000-00000000c601",
          origin: "https://[2001:db8::1]:8443",
          path: "/mcp",
          auth: "none",
          tools: [
            { name: "lookup", readOnly: true, digest: digestOf(normalDef), arguments: { term: { type: "string", maxLength: 16 } }, definition: normalDef, note: SCOPE },
            { name: "meta_ctor", readOnly: true, digest: digestOf(ctorMetaDef), arguments: { id: { type: "string", maxLength: 16 } }, definition: ctorMetaDef, note: SCOPE },
            { name: "deep_schema", readOnly: true, digest: digestOf(deepDefaultDef), arguments: { q: { type: "string", maxLength: 16 } }, definition: deepDefaultDef },
          ],
          refused: [],
        },
        {
          name: "v6bare",
          registrationId: "00000000-0000-4000-8000-00000000c602",
          origin: "https://[2001:db8::2]",
          path: "/mcp",
          auth: "none",
          tools: [
            { name: "ping", readOnly: true, digest: digestOf(pingDef), arguments: {}, definition: pingDef },
          ],
          refused: [],
        },
      ],
      zones: [
        { name: "dup-zone", connectors: ["v6port"], groups: ["github", "github"], publicTools: false, memory: false },
      ],
    }, null, 2) + "\n", { mode: 0o600 });

    // A version 1 file loads upgraded in memory; with no credential to fingerprint, its approved tools keep running.
    const runtime = fixture.runtime(["seat-1"]);
    // Live execution for locally approved meta_ctor stays open (the setup view does not tighten live execution).
    expect(runtime.approved("connection_v6port_meta_ctor")).toBe(true);

    const setup = runtime.setup();
    expect(setup.connectors.find((c) => c.name === "v6port")?.host).toBe("2001:db8::1-port-8443");
    expect(setup.connectors.find((c) => c.name === "v6bare")?.host).toBe("2001:db8::2");
    expect(setup.zones[0]?.groups).toEqual(["github"]);
    const v6port = setup.listings.find((listing) => listing.connectorName === "v6port");
    expect(v6port?.tools.map((t) => t.name)).toEqual(["lookup"]);
    expect(v6port?.refused).toEqual([
      { name: "deep_schema", reason: "definition-incompatible-for-setup" },
      { name: "meta_ctor", reason: "definition-incompatible-for-setup" },
    ]);
  });

  it("splits a listing larger than one request into contiguous chunks with independent chunk and listing digests that fit the page's body limit", () => {
    // Six valid ~21 KiB tools (> 96 KiB combined, each under the per-tool limit) plus one refused tool.
    const bigTool = (i: number): Definition => ({
      name: `read_bucket_${String(i)}`,
      title: `Read bucket ${String(i)}`,
      description: "Synthetic read-only tool description " + "x".repeat(1800),
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(Array.from({ length: 20 }, (_, field) => [
          `field_${String(field)}`, { type: "string", description: `Param ${String(field)} ` + "p".repeat(600), maxLength: 64 },
        ])),
      },
      _meta: { padding: "m".repeat(4500) },
    });
    const connectorName = "catalog";
    const registrationId = "00000000-0000-4000-8000-00000000c603";
    const listing = buildConnectorListingPayload({
      connectorName,
      registrationId,
      tools: Array.from({ length: 6 }, (_, i) => bigTool(i)),
      refused: [{ name: "unsupported_ref", reason: "schema-keyword-unsupported" }],
    });

    const chunks = chunkConnectorListing("engine-1", listing);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(JSON.stringify(chunk), "utf8")).toBeLessThanOrEqual(PAGE_CHUNK_BODY_BYTES);
      expect(chunk.chunkDigest).toBe(sha256Hex(canonicalJson({
        chunkIndex: chunk.chunkIndex,
        chunkCount: chunk.chunkCount,
        tools: chunk.tools,
        refused: chunk.refused,
      })));
    }
    expect(chunks.map((chunk) => [chunk.chunkIndex, chunk.chunkCount, chunk.listingDigest])).toEqual(chunks.map((_, i) => [i, chunks.length, listing.listingDigest]));
    // Reassembled in index order, the chunks are the listing the digest names: nothing lost, repeated or reordered.
    const allTools = chunks.flatMap((chunk) => chunk.tools);
    const allRefused = chunks.flatMap((chunk) => chunk.refused);
    expect(allTools).toEqual(listing.tools);
    expect(allRefused).toEqual(listing.refused);
    const expectedListingDigest = sha256Hex(canonicalJson({
      connectorName,
      registrationId,
      tools: allTools,
      refused: allRefused,
    }));
    expect(listing.listingDigest).toBe(expectedListingDigest);
    for (const chunk of chunks) expect(chunk.listingDigest).toBe(expectedListingDigest);
  });
});
