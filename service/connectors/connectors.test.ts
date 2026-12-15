// Read-only connectors for page agents (decisions 446, 448, 455, 461), through the operator command and the connector
// runtime, against a fake MCP server that answers no frame without the connector's token. A token agent's run of these
// tools is in service/token-agent/connectors.test.ts.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as address from "../connections/address.ts";
import { frameBytesLimits } from "../connections/fetch.ts";
import { zoneOf } from "../connections/profile.ts";
import { mcpReceiver } from "../test/mcp-https.ts";
import { MAX_ZONE_PREVIEW_AGENTS, MAX_ZONE_PREVIEW_TOOLS } from "../admin-client/zone-preview.ts";
import { connectorCommand, type CommandContext, type ZonePreview } from "./command.ts";
import { catalogue, workspaceFilesTool } from "../tools/catalogue.ts";
import seatVectors from "../contract/fixtures/seat-record-vectors.json" with { type: "json" };
import { decodeRecord110 } from "../seats/record.ts";
import { setupZoneMeaning } from "../seats/setup.ts";
import { CONNECTOR_RECORD_ADVICE } from "../seats/tool-refusals.ts";
import * as discovery from "./discovery.ts";
import { addPersonalConnector, canonicalEndpoint, ConnectorRefusal, readDrops as readDropState, readStampedRegistry, setZone, writeRegistry } from "./registry.ts";
const readRegistry = (file: string) => readStampedRegistry(file).registry;
/** The definition drops the engine's drop file holds (its credential invalidations are checked on their own). */
const readDrops = (file: string) => readDropState(file).drops;
import { readSecret, SECRET_FILE_BYTES, setConnectorCredential } from "../consumers/connector.ts";
import { reveal, seal, Secret } from "../secrets/reveal.ts";
import { connectorRuntime } from "./runtime.ts";
import { connectorChecks, discoveryOperations, runOperations } from "./secret.ts";
import type { AttemptAuthority, ConnectionRequest } from "../connections/authority.ts";
import { connectorToolId } from "./tool-id.ts";

const token = "synthetic-connector-token-" + randomUUID();
const scope = "Reads one catalog record by term with the shared catalog reader account; anyone who can talk to the agent can trigger the read and see the answer.";
const lookupId = connectorToolId("catalog", "lookup");
interface Rpc { method: string; id?: number; params?: { name?: string; arguments?: Record<string, unknown> } }

describe("read-only connectors for page agents", () => {
  let server: Awaited<ReturnType<typeof mcpReceiver>>["server"];
  let url: string;
  let ca: string;
  let dir: string;
  let context: CommandContext;
  let lookupDescription: string;
  /** How the fake server answers (decision 462): stateless JSON, Streamable HTTP sessions, or event-stream replies. */
  let wire: "json" | "session" | "events";
  let issued = 0;
  const sessions = new Set<string>();
  /** Decision 471: a header key instead of a bearer, a listing with real-world schemas, and listings that fail. */
  let keyHeader: string | undefined;
  let authRequired: boolean;
  let requiredQuery: string | undefined;
  let authStatus: 401 | 403;
  let richListing: boolean;
  let listingFails: boolean;
  let customTools: unknown[] | undefined;
  let customCallText: string | undefined;
  let customCallStructured: Record<string, unknown> | undefined;
  const received: unknown[] = [];
  const calls: { method: string; authorization: string | undefined; session?: string | undefined }[] = [];
  const receivedHeaders: IncomingMessage["headers"][] = [];

  beforeAll(async () => {
    // Loopback only at the test socket dispatcher; the address policy, client and fence run unspied.
    const open = address.destinationDispatcher;
    vi.spyOn(address, "destinationDispatcher").mockImplementation((sender, attemptId, endpoint, allowed, signal, check, cert) =>
      open(sender, attemptId, endpoint, new URL(endpoint).hostname === "127.0.0.1" ? (ip: string) => ip === "127.0.0.1" || allowed(ip) : allowed, signal, check, cert));
    const fixture = await mcpReceiver((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (part: Buffer) => chunks.push(part));
      req.on("end", () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Rpc;
        const held = req.headers["mcp-session-id"];
        const session = typeof held === "string" ? held : undefined;
        calls.push({ method: rpc.method, authorization: req.headers.authorization, ...(session !== undefined && { session }) });
        receivedHeaders.push({ ...req.headers });
        const answer = (result: unknown) => {
          const reply = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result });
          const headers: Record<string, string> = { "content-type": wire === "events" ? "text/event-stream" : "application/json" };
          if (wire === "session" && rpc.method === "initialize") {
            const id = `synthetic-session-${String(++issued)}`;
            sessions.add(id);
            headers["mcp-session-id"] = id;
          }
          // An event stream: a comment, a progress notification, then the reply, each event with an id.
          res.writeHead(200, headers).end(wire === "events"
            ? `: stream\nid: 1\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 1, progress: 1 } })}\n\nid: 2\nevent: message\ndata: ${reply}\n\n`
            : reply);
        };
        // The token check, as most real servers do it: no setup, listing or call without the connector's token.
        if (requiredQuery !== undefined && !req.url?.endsWith(requiredQuery)) { res.writeHead(400).end(); return; }
        if (authRequired) {
          const presented = keyHeader === undefined ? req.headers.authorization : req.headers[keyHeader];
          if (presented !== (keyHeader === undefined ? `Bearer ${token}` : token)) { res.writeHead(authStatus).end(); return; }
        }
        // A session server answers only frames that carry a session it issued, after initialise.
        if (wire === "session" && rpc.method !== "initialize" && (session === undefined || !sessions.has(session))) { res.writeHead(400).end(); return; }
        if (rpc.method === "notifications/initialized") { res.writeHead(202).end(); return; }
        if (rpc.method === "initialize") { answer({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }); return; }
        if (rpc.method === "tools/list" && listingFails) { res.writeHead(503).end(); return; }
        if (rpc.method === "tools/list") {
          if (customTools !== undefined) { answer({ tools: customTools }); return; }
          answer({ tools: [
            ...(richListing ? [
              // A nested object with an enum, an array, a nullable union and open additional properties, as servers list them.
              { name: "searchIssues", title: "Search issues", description: "Searches issues by filter", annotations: { readOnlyHint: true, openWorldHint: true },
                inputSchema: { type: "object", $schema: "http://json-schema.org/draft-07/schema#", additionalProperties: true, required: ["filter"], properties: {
                  filter: { type: "object", additionalProperties: false, required: ["status"], properties: {
                    status: { type: "string", enum: ["open", "closed"], description: "Issue state" },
                    labels: { type: "array", items: { type: "string", maxLength: 40 }, maxItems: 5 } } },
                  limit: { type: ["integer", "null"], minimum: 1, maximum: 50 } } } },
              { name: "broken", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { item: { $ref: "#/$defs/item" } } } },
            ] : []),
            { name: "lookup", description: lookupDescription, annotations: { readOnlyHint: true },
              inputSchema: { type: "object", properties: { term: { type: "string", maxLength: 16 } }, required: ["term"] } },
            { name: "update", description: "Changes a record", inputSchema: { type: "object", properties: { term: { type: "string" } } } },
          ] });
          return;
        }
        received.push(rpc.params?.arguments);
        const text = customCallText ?? `synthetic record for ${typeof rpc.params?.arguments?.["term"] === "string" ? rpc.params.arguments["term"] : "search"}`;
        answer({ content: [{ type: "text", text }], ...(customCallStructured !== undefined && { structuredContent: customCallStructured }) });
      });
    });
    server = fixture.server;
    url = fixture.origin + "/mcp";
    ca = fixture.ca.toString();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "connectors-"));
    writeFileSync(join(dir, "catalog-token"), token + "\n", { mode: 0o600 });
    context = { registryFile: join(dir, "connectors.json"), secrets: { dir }, discovery: { ca } };
    lookupDescription = "Reads a record";
    wire = "json";
    keyHeader = undefined;
    authRequired = true;
    requiredQuery = undefined;
    authStatus = 401;
    richListing = false;
    listingFails = false;
    customTools = undefined;
    customCallText = undefined;
    customCallStructured = undefined;
    received.length = 0;
    calls.length = 0;
    receivedHeaders.length = 0;
    return () => { rmSync(dir, { recursive: true, force: true }); };
  });

  const command = (...argv: string[]) => connectorCommand(argv, context);
  const addAndApprove = async () => {
    expect(await command("add", "--name", "catalog", "--url", url, "--secret", "file:catalog-token")).toMatchObject({ ok: true, connector: "catalog",
      tools: [{ name: "lookup", readOnly: true, approved: false }, { name: "update", readOnly: false, approved: false }] });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true, approved: true });
  };

  it("A6 lists only with a single-use discovery credential, never persists it and refuses an echoed value", async () => {
    const { registry, stamp } = readStampedRegistry(context.registryFile);
    const issuer = "https://issuer.example.test";
    writeRegistry(context.registryFile, addPersonalConnector(registry, { name: "catalog", url, personal: { issuer,
      authorizationEndpoint: issuer + "/authorize", tokenEndpoint: issuer + "/token", clientId: "synthetic-client", tokenAuth: "none",
      issParameter: true, scopes: ["read"], emailMatch: "required" } }), stamp);
    const refresh = (...flags: string[]) => command("refresh", "--name", "catalog", ...flags);
    expect(await refresh()).toMatchObject({ ok: false, reason: "personal-discovery-token-required" });
    expect(calls).toHaveLength(0);
    const list = () => refresh("--discovery-token", "file:catalog-token");
    expect(await list()).toMatchObject({ ok: true });
    expect(calls.map(c => c.method)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(calls.every(c => c.authorization === "Bearer " + token)).toBe(true);
    const saved = JSON.stringify(readRegistry(context.registryFile));
    expect([token, "file:catalog-token", "fingerprint"].some(value => saved.includes(value))).toBe(false);
    expect(readRegistry(context.registryFile).connectors[0]?.credentialGeneration).toBe(1);
    lookupDescription = token;
    expect(await list()).toMatchObject({ ok: false });
    expect(JSON.stringify(readRegistry(context.registryFile)) === saved).toBe(true);
  });

  it("uses the preset destination and declares its kind without approving a tool", async () => {
    expect(() => canonicalEndpoint("https://example.test/mcp//")).toThrow("connector-url-invalid");
    expect(() => canonicalEndpoint("https://example.test//mcp")).toThrow("connector-url-invalid");
    const listing = vi.spyOn(discovery, "discoverConnector").mockResolvedValue({ definitions: [], refused: [] });
    try {
      for (const [id, destination] of [["jira", "https://mcp.atlassian.com/v2/mcp"], ["github", "https://api.githubcopilot.com/mcp/"]] as const) {
        expect(await command("add", "--name", "work-" + id, "--preset", id, "--secret", "file:catalog-token")).toMatchObject({ ok: true, tools: [] });
        const connector = listing.mock.calls.at(-1)?.[0];
        expect(connector && connector.origin + connector.path).toBe(destination);
        expect(readRegistry(context.registryFile).connectors.at(-1)?.satisfies).toEqual([id]);
      }
      for (const flags of [["--preset", "missing"], ["--preset", "jira", "--url", url], ["--preset", "jira", "--url-secret", "file:missing"],
        ["--preset", "github", "--private-ranges", "10.0.0.0/8"], ["--preset", "zoho-desk", "--url", url]]) {
        expect(await command("add", "--name", "bad", "--auth", "none", ...flags)).toMatchObject({ ok: false, reason: "connector-input-invalid" });
      }
      expect(await command("list", "--preset", "jira")).toMatchObject({ ok: false, reason: "connector-input-invalid" });
      expect(listing).toHaveBeenCalledTimes(2);
    } finally { listing.mockRestore(); }
  });

  it("discovers tools through private provider addresses without printing or storing the query", async () => {
    requiredQuery = "?key=synthetic-query-value";
    writeFileSync(join(dir, "private-url"), url + requiredQuery, { mode: 0o600 });
    for (const kind of ["zoho-desk", "zoho-crm"]) {
      expect(await command("add", "--name", kind, "--preset", kind, "--personal", "--issuer", "https://example.test",
        "--client-id", "client", "--scopes", "read", "--url", "https://example.test/mcp/synthetic0path0value0123"))
        .toMatchObject({ ok: false, reason: "connector-url-carries-key" });
      const add = ["add", "--name", kind, "--preset", kind, "--url-secret", "file:private-url"];
      expect(await command(...add, "--auth", "none")).toMatchObject({ ok: false, reason: "connector-input-invalid" });
      const result = await command(...add, "--secret", "file:catalog-token");
      expect(result).toMatchObject({ ok: true, tools: [{ name: "lookup", approved: false }, { name: "update", approved: false }] });
      expect(JSON.stringify(result)).not.toContain("synthetic-query-value");
      const saved = readRegistry(context.registryFile);
      expect(saved.connectors.find((c) => c.name === kind)?.satisfies).toEqual([kind]);
      expect(JSON.stringify(saved)).not.toContain("synthetic-query-value");
      expect(JSON.stringify([result, saved])).not.toContain(token);
    }
    expect(calls.filter(({ method }) => method === "tools/list")).toHaveLength(2);
    expect(received).toEqual([]);
  });

  it("lists with the token, refuses an unreadable secret reference by name, and a tool that does not claim read-only", async () => {
    expect(await command("add", "--name", "catalog", "--url", url, "--secret", "file:missing-token"))
      .toEqual({ ok: false, reason: "connector-secret-missing", subject: "file:missing-token" });
    expect(calls).toEqual([]);
    await addAndApprove();
    expect(await command("approve", "--name", "catalog", "--tool", "update", "--scope", scope))
      .toEqual({ ok: false, reason: "connector-tool-not-read-only", subject: "update" });
    // Discovery signed its setup and listing with the token, and called nothing.
    const signed = { authorization: `Bearer ${token}` };
    expect(calls).toEqual([{ method: "initialize", ...signed }, { method: "notifications/initialized", ...signed }, { method: "tools/list", ...signed }]);
  });

  it("drops an approval when the tool's definition digest changes", async () => {
    await addAndApprove();
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: () => undefined, ca });
    expect(runtime.approved(lookupId)).toBe(true);
    lookupDescription = "Reads a record, and now says something else";
    expect(await command("refresh", "--name", "catalog")).toMatchObject({ ok: true, dropped: ["lookup"],
      tools: [{ name: "lookup", readOnly: true, approved: false }, { name: "update", readOnly: false, approved: false }] });
    expect(runtime.approved(lookupId)).toBe(false);
    expect(runtime.entries()).toEqual([]);
  });

  it("allows unzoned connectors with other tools and memory, and enforces an optional declared zone when set", async () => {
    await addAndApprove();
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-1"], log: () => undefined, ca });
    const base = seatVectors.publishedPublicDocs.record;
    const publish = (tools: string[], retentionDays: number) => decodeRecord110(JSON.stringify({ ...base, tools, memory: { retentionDays } }),
      { isSeat: true, allowedRooms: ["room-general"], templateCeiling: ["docs_search", "docs_read"], connectors: runtime });
    // Unzoned connectors allow mixing with built-in tools and memory (ADR 0083 per-answer data guard).
    expect(publish(["docs_search", lookupId], 7).record.tools).toEqual(["docs_search", lookupId]);
    // Declaring a strict zone still refuses memory and mixed tools at publish time with fixed advice.
    expect(await command("zone", "--zone", "catalog-strict", "--connectors", "catalog")).toMatchObject({ ok: true });
    expect(() => publish(["docs_search", lookupId], 7)).toThrow("connector-memory-off");
    expect(() => publish(["docs_search", lookupId], 0)).toThrow("connector-zone-mixed");
    expect(CONNECTOR_RECORD_ADVICE["connector-zone-mixed"]).toMatch(/ask the operator to put them in one zone/);
    const zoned = await command("zone", "--zone", "catalog-strict", "--connectors", "catalog", "--public", "--memory");
    expect(zoned).toMatchObject({ ok: true, meaning: expect.stringContaining("every public read tool") as unknown });
    expect(publish(["docs_search", lookupId], 7).record.tools).toEqual(["docs_search", lookupId]);
  });

  it("saves a timer drop before counting it, closes the connector while the save fails, and keeps the engine up", async () => {
    await addAndApprove();
    const dropsFile = join(dir, "engine", "drops.json");
    const logs: Record<string, unknown>[] = [];
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: (line) => { logs.push(line); }, ca, dropsFile });
    lookupDescription = "Reads a record, and now says something else";
    await runtime.relist();
    expect(logs).toContainEqual({ event: "connector-drops-save-failed", reason: "connector-drops-unwritable" });
    expect(runtime.approved(lookupId)).toBe(false);
    // The save that finally succeeds happens while the operator's file cannot be read: it keeps the drop.
    const registryText = readFileSync(context.registryFile, "utf8");
    writeFileSync(context.registryFile, "{");
    mkdirSync(join(dir, "engine"));
    await runtime.relist();
    expect(readDrops(dropsFile)).toEqual([expect.objectContaining({ connector: "catalog", tool: "lookup" })]);
    // With no credential invalidation the file stays version 1, which an earlier engine still reads.
    expect(JSON.parse(readFileSync(dropsFile, "utf8"))).toStrictEqual({ version: 1, drops: [expect.objectContaining({ tool: "lookup" })] });
    writeFileSync(context.registryFile, registryText);
    // A restart reads the saved drop: the approval stays closed.
    const restarted = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: () => undefined, ca, dropsFile });
    expect(restarted.approved(lookupId)).toBe(false);
    // Unapproving and approving the same dropped digest does not reopen it: refresh and approve the new definition.
    context = { ...context, dropsFile };
    expect(await command("unapprove", "--name", "catalog", "--tool", "lookup")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: false, reason: "connector-tool-dropped" });
    expect(readDrops(dropsFile)).toEqual([expect.objectContaining({ connector: "catalog", tool: "lookup" })]);
  });

  it("reads a secret file only as a regular file inside the secret folder, and an environment entry only with the connector prefix", async () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    try {
      writeFileSync(join(outside, "token"), token, { mode: 0o600 });
      symlinkSync(join(outside, "token"), join(dir, "linked-token"));
      expect(() => readSecret("file:linked-token", { dir })).toThrow("connector-secret-outside");
      writeFileSync(join(dir, "large-token"), "x".repeat(SECRET_FILE_BYTES + 1), { mode: 0o600 });
      expect(() => readSecret("file:large-token", { dir })).toThrow("connector-secret-too-large");
      execFileSync("mkfifo", [join(dir, "fifo-token")]);
      expect(() => readSecret("file:fifo-token", { dir })).toThrow("connector-secret-not-file");
      writeFileSync(join(dir, "open-token"), token, { mode: 0o640 });
      expect(() => readSecret("file:open-token", { dir })).toThrow("connector-secret-open");
      expect(await command("add", "--name", "catalog", "--url", url, "--secret", "env:AGENT_CORE_OPENROUTER_API_KEY"))
        .toEqual({ ok: false, reason: "connector-secret-reference-invalid" });
      expect(reveal(readSecret("env:AGENT_CORE_CONNECTOR_SECRET_CATALOG", { env: { AGENT_CORE_CONNECTOR_SECRET_CATALOG: token } }))).toBe(token);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it("hands a module outside the consumers only a sealed credential, from a file or an environment entry", () => {
    writeFileSync(join(dir, "sealed-token"), token, { mode: 0o600 });
    for (const held of [readSecret("file:sealed-token", { dir }),
      readSecret("env:AGENT_CORE_CONNECTOR_SECRET_SEALED", { env: { AGENT_CORE_CONNECTOR_SECRET_SEALED: token } })]) {
      expect(held).toBeInstanceOf(Secret);
      expect([String(held), JSON.stringify({ held }), Object.values(held).join("")].join(" ")).not.toContain(token);
    }
  });

  it("lists every approved connector at start-up before its tools open", async () => {
    await addAndApprove();
    // The definition changed while the engine was down.
    lookupDescription = "Reads a record, and now says something else";
    const logs: Record<string, unknown>[] = [];
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: (line) => { logs.push(line); }, ca });
    const stop = runtime.startRelist(15);
    try {
      expect(runtime.approved(lookupId)).toBe(false);
      await vi.waitFor(() => { expect(logs).toContainEqual({ event: "connector-tool-dropped", connector: "catalog", tool: lookupId, reason: "tool-changed" }); }, { timeout: 10_000 });
      expect(runtime.approved(lookupId)).toBe(false);
    } finally { stop(); }
  });

  it("closes a connector whose listing fails twice running, and reopens it when a listing succeeds", async () => {
    await addAndApprove();
    const logs: Record<string, unknown>[] = [];
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: (line) => { logs.push(line); }, ca });
    listingFails = true;
    await runtime.relist();
    expect(runtime.approved(lookupId)).toBe(true);
    await runtime.relist();
    expect(runtime.approved(lookupId)).toBe(false);
    expect(logs).toContainEqual({ event: "connector-closed", connector: "catalog", reason: "relist-failed" });
    listingFails = false;
    await runtime.relist();
    expect(runtime.approved(lookupId)).toBe(true);
  });

  it("keeps both a timer drop and an operator save made meanwhile, and clears the drop when a new digest is approved", async () => {
    await addAndApprove();
    const logs: Record<string, unknown>[] = [];
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: (line) => { logs.push(line); }, ca });
    lookupDescription = "Reads a record, and now says something else";
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const stop = runtime.startRelist(15);
      vi.advanceTimersByTime(15 * 60_000);
      stop();
    } finally { vi.useRealTimers(); }
    // While the timer's listing is in flight, the operator saves a zone.
    expect(await command("zone", "--zone", "catalog-only", "--connectors", "catalog")).toMatchObject({ ok: true });
    const saved = readStampedRegistry(context.registryFile);
    await vi.waitFor(() => { expect(logs).toContainEqual({ event: "connector-tool-dropped", connector: "catalog", tool: lookupId, reason: "tool-changed" }); }, { timeout: 10_000 });
    expect(runtime.approved(lookupId)).toBe(false);
    // The engine wrote only its own drop file: the operator's file still holds the zone and the approval, shown dropped.
    expect(readStampedRegistry(context.registryFile).stamp).toBe(saved.stamp);
    expect(await command("list")).toMatchObject({ zones: [{ name: "catalog-only" }],
      connectors: [{ name: "catalog", tools: [{ name: "lookup", approved: true, dropped: true }, { name: "update", approved: false }] }] });
    // A save from a stale read refuses instead of losing the other edit.
    expect(() => { writeRegistry(context.registryFile, saved.registry, "0".repeat(64)); }).toThrow("connector-registry-changed");
    // Refresh stores the new definition; approving its new digest clears the drop.
    expect(await command("refresh", "--name", "catalog")).toMatchObject({ ok: true, dropped: ["lookup"] });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true });
    expect(runtime.approved(lookupId)).toBe(true);
  });

  const defaultDropsFile = () => `${context.registryFile}.drops.json`;
  const lookupSetup = (runtime: ReturnType<typeof connectorRuntime>) => runtime.setup().connectors.find((c) => c.name === "catalog")?.tools.find((t) => t.name === "lookup");
  const refreshAndApprove = async (description: string) => {
    lookupDescription = description;
    expect(await command("refresh", "--name", "catalog")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true });
  };

  it("reopens a definition that changed back once it is approved again, without a restart (#533)", async () => {
    const first = "Reads a record";
    const second = "Reads a record, and now says something else";
    await addAndApprove();
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: () => undefined, ca });
    const firstDigest = lookupSetup(runtime)?.digest;
    lookupDescription = second;
    await runtime.relist();
    await refreshAndApprove(second);
    expect(runtime.approved(lookupId)).toBe(true);
    // The server changes back: the second digest drops, and the first, no longer listed, leaves the drop file.
    lookupDescription = first;
    await runtime.relist();
    expect(runtime.approved(lookupId)).toBe(false);
    await refreshAndApprove(first);
    expect(runtime.approved(lookupId)).toBe(true);
    expect(runtime.withheldReason(lookupId)).toBeUndefined();
    expect(lookupSetup(runtime)).toMatchObject({ digest: firstDigest, approved: true, dropped: false });
    expect(readDrops(defaultDropsFile()).map((d) => d.digest)).not.toContain(firstDigest);
  });

  it("forgets a drop once the operator's file stops listing its digest, and keeps it while listed or unreadable (#533, decision 476)", async () => {
    await addAndApprove();
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: () => undefined, ca });
    lookupDescription = "Reads a record, and now says something else";
    await runtime.relist();
    expect(runtime.withheldReason(lookupId)).toBe("tool-needs-reapproval");
    const held = readDrops(defaultDropsFile());
    expect(held).toHaveLength(1);
    // Still listed: unapproving and approving the same digest stays refused, and the drop stays.
    expect(await command("unapprove", "--name", "catalog", "--tool", "lookup")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: false, reason: "connector-tool-dropped" });
    expect(lookupSetup(runtime)).toMatchObject({ approved: false, dropped: true });
    expect(readDrops(defaultDropsFile())).toEqual(held);
    // Refreshed away to the new definition, with no new drop: an unreadable registry or drop file prunes nothing.
    expect(await command("refresh", "--name", "catalog")).toMatchObject({ ok: true });
    const registryText = readFileSync(context.registryFile, "utf8");
    writeFileSync(context.registryFile, "{");
    expect(runtime.withheldReason(lookupId)).toBe("connector-registry-unreadable");
    expect(readDrops(defaultDropsFile())).toEqual(held);
    writeFileSync(context.registryFile, registryText);
    const dropsText = readFileSync(defaultDropsFile(), "utf8");
    writeFileSync(defaultDropsFile(), "{");
    expect(connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: () => undefined, ca }).approved(lookupId)).toBe(false);
    expect(readFileSync(defaultDropsFile(), "utf8")).toBe("{");
    writeFileSync(defaultDropsFile(), dropsText);
    // Both readable: the unlisted digest leaves the drop file and memory, so the old definition reopens once approved again.
    expect(runtime.approved(lookupId)).toBe(false);
    expect(readDrops(defaultDropsFile())).toEqual([]);
    await refreshAndApprove("Reads a record");
    expect(runtime.approved(lookupId)).toBe(true);
    expect(lookupSetup(runtime)).toMatchObject({ digest: held[0]?.digest, approved: true, dropped: false });
  });

  it("keeps drops while the operator's file is absent, and retries a failed prune on the next relist (#533)", async () => {
    const dropsFile = join(dir, "absent-drops", "drops.json");
    await addAndApprove();
    context = { ...context, dropsFile };
    const logs: Record<string, unknown>[] = [];
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: (line) => { logs.push(line); }, ca, dropsFile });
    lookupDescription = "Reads a record, and now says something else";
    await runtime.relist();
    expect(logs).toContainEqual({ event: "connector-drops-save-failed", reason: "connector-drops-unwritable" });
    // The pending drop is saved while the operator's file is missing: an absent file lists nothing knowable, so it stays.
    const registryText = readFileSync(context.registryFile, "utf8");
    rmSync(context.registryFile);
    mkdirSync(join(dir, "absent-drops"));
    await runtime.relist();
    expect(readDrops(dropsFile)).toEqual([expect.objectContaining({ connector: "catalog", tool: "lookup" })]);
    expect(logs).toContainEqual({ event: "connector-tool-dropped", connector: "catalog", tool: lookupId, reason: "tool-changed" });
    expect(runtime.withheldReason(lookupId)).toBe("tool-unapproved");
    expect(readDrops(dropsFile)).toHaveLength(1);
    writeFileSync(context.registryFile, registryText);
    expect(runtime.withheldReason(lookupId)).toBe("tool-needs-reapproval");
    expect(readDrops(dropsFile)).toHaveLength(1);
    // A prune whose write fails keeps the drop; the next relist retries it without another edit to the operator's file.
    const savedDrops = readFileSync(dropsFile, "utf8");
    rmSync(join(dir, "absent-drops"), { recursive: true });
    expect(await command("refresh", "--name", "catalog")).toMatchObject({ ok: true });
    logs.length = 0;
    expect(runtime.withheldReason(lookupId)).toBe("tool-unapproved");
    expect(logs).toContainEqual({ event: "connector-drops-save-failed", reason: "connector-drops-unwritable" });
    mkdirSync(join(dir, "absent-drops"));
    writeFileSync(dropsFile, savedDrops);
    expect(readDrops(dropsFile)).toHaveLength(1);
    await runtime.relist();
    expect(readDrops(dropsFile)).toEqual([]);
    await refreshAndApprove("Reads a record");
    expect(runtime.approved(lookupId)).toBe(true);
    expect(runtime.withheldReason(lookupId)).toBeUndefined();
  });

  it("supports explicit --auth none for public MCP servers without a secretDir and fails closed on misuse", async () => {
    authRequired = false;
    const publicContext: CommandContext = { registryFile: join(dir, "public-connectors.json"), secrets: {}, discovery: { ca } };
    const publicCommand = (...argv: string[]) => connectorCommand(argv, publicContext);
    const publicLookupId = connectorToolId("public-catalog", "lookup");
    const transportHeaders = new Set(["accept", "content-type", "mcp-protocol-version", "mcp-session-id", "host", "connection", "content-length"]);
    const expectNoAuth = (count: number) => {
      expect(receivedHeaders).toHaveLength(count);
      for (const headers of receivedHeaders) {
        expect(headers.authorization).toBeUndefined();
        for (const key of Object.keys(headers)) expect(transportHeaders.has(key.toLowerCase())).toBe(true);
      }
    };

    expect(await publicCommand("add", "--name", "public-catalog", "--url", url, "--auth", "none")).toMatchObject({ ok: true, connector: "public-catalog" });
    expectNoAuth(3);
    const stored = JSON.parse(readFileSync(publicContext.registryFile, "utf8")) as { connectors: Record<string, unknown>[] };
    expect(stored.connectors[0]?.["auth"]).toBe("none");
    expect(Object.hasOwn(stored.connectors[0] ?? {}, "secret")).toBe(false);
    expect(await publicCommand("approve", "--name", "public-catalog", "--tool", "update", "--scope", scope))
      .toEqual({ ok: false, reason: "connector-tool-not-read-only", subject: "update" });
    expect(await publicCommand("approve", "--name", "public-catalog", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true, approved: true });

    const logs: Record<string, unknown>[] = [];
    const runtime = connectorRuntime({ registryFile: publicContext.registryFile, secrets: {}, agents: ["seat-a"], log: (line) => { logs.push(line); }, ca });

    // Drifted digest still drops under --auth none.
    calls.length = 0; receivedHeaders.length = 0;
    lookupDescription = "Reads a public record, now changed";
    await runtime.relist();
    expectNoAuth(3);
    expect(runtime.approved(publicLookupId)).toBe(false);

    // Negative controls: invalid flags, tampered registries, invalid auth attachment, 401/403, invalid/private URLs.
    const negContext: CommandContext = { registryFile: join(dir, "neg-connectors.json"), secrets: {}, discovery: { ca } };
    const negCommand = (...argv: string[]) => connectorCommand(argv, negContext);
    for (const [argv, expected] of [
      [["add", "--name", "catalog", "--url", url], { ok: false, reason: "connector-input-invalid" }],
      [["add", "--name", "catalog", "--url", url, "--auth", "bearer"], { ok: false, reason: "connector-input-invalid" }],
      [["add", "--name", "catalog", "--url", url, "--auth", "none", "--secret", "file:catalog-token"], { ok: false, reason: "connector-input-invalid", rule: "An --auth none connector takes no --secret reference." }],
      [["add", "--name", "public-catalog", "--url", "http://127.0.0.1/mcp", "--auth", "none"], { ok: false, reason: "connector-url-invalid" }],
      [["add", "--name", "public-catalog", "--url", "https://example.invalid/mcp?x=1", "--auth", "none"], { ok: false, reason: "connector-url-invalid" }],
      [["add", "--name", "public-catalog", "--url", "https://10.0.0.1/mcp", "--auth", "none"], { ok: false, reason: "connector-listing-refused", subject: "public-catalog" }],
      // A key in a public connector's path would reach the Agents page in every report.
      [["add", "--name", "public-catalog", "--url", "https://example.invalid/mcp/synthetic0path0value0123", "--auth", "none"], { ok: false, reason: "connector-url-carries-key", rule: "An --auth none URL must not carry a key in its path. Give the key with --secret and --auth bearer or --auth header:<Name>, or give the whole address with --url-secret." }],
    ] as const) {
      expect(await negCommand(...argv), argv.join(" ")).toEqual(expected);
    }
    expect(readStampedRegistry(negContext.registryFile).stamp).toBe("absent");
    for (const bad of [
      { auth: "none", secret: "file:tok" },
      { auth: "bearer" },
      { auth: "none", path: "/v1/synthetic0path0value0123456" },
    ]) {
      const file = join(dir, `tampered-${bad.auth}-${String("path" in bad)}.json`);
      writeFileSync(file, JSON.stringify({ version: 1, connectors: [{ name: "catalog", origin: "https://example.invalid", path: "/mcp", ...bad, tools: [], refused: [] }], zones: [] }));
      expect(() => readRegistry(file)).toThrow("connector-registry-invalid");
    }
    const written: [string, string][] = [];
    const headers = { set(name: string, value: string) { written.push([name, value]); } };
    for (const invalid of ["none", "basic", "header:Authorization"]) {
      expect(() => { setConnectorCredential(headers, invalid, seal(token)); }).toThrow(ConnectorRefusal);
    }
    expect(written).toEqual([]);
    const authority = { check() { /* valid */ } } as unknown as AttemptAuthority;
    const baseRequest = { attemptId: "att-1", incarnation: "inc-1", receiver: url, bodyDigest: "0".repeat(64) };
    const anon = (operation: ConnectionRequest["operation"]): ConnectionRequest => ({ ...baseRequest, operation, identity: { kind: "anonymous" } });
    const slot = (operation: ConnectionRequest["operation"]): ConnectionRequest => ({ ...baseRequest, operation, identity: { kind: "agent-slot", slot: { name: "agent-slot/public-catalog", generation: 1 } } });
    for (const [checks, allowedOp, deniedOp] of [
      [connectorChecks("seat-a", authority, "public-catalog", undefined, runOperations, "none"), "mcp-call", "mcp-list"],
      [connectorChecks("seat-a", authority, "public-catalog", undefined, discoveryOperations, "none"), "mcp-list", "mcp-call"],
    ] as const) {
      expect(() => { checks.current(anon(allowedOp)); }).not.toThrow();
      expect(() => { checks.current(anon(deniedOp)); }).toThrow("operation-refused");
      expect(() => { checks.current(slot(allowedOp)); }).toThrow("slot-unavailable");
      expect(() => checks.prepareAttachment(anon(allowedOp))).toThrow("slot-unavailable");
    }
    authRequired = true;
    for (const status of [401, 403] as const) {
      authStatus = status;
      expect(await negCommand("add", "--name", "public-catalog", "--url", url, "--auth", "none"))
        .toEqual({ ok: false, reason: "connector-credential-refused", subject: "public-catalog" });
    }
  });

  it("accepts x-* vendor schema keywords on discovery, strips them from offered schemas, and keeps unimplemented keywords refused", async () => {
    authRequired = false;
    customTools = [
      {
        name: "search_docs",
        description: "Searches documentation",
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          "x-vendor-root": "do-not-expose",
          properties: {
            filter: {
              type: "object",
              "x-ui.section": "primary",
              properties: { query: { type: "string", maxLength: 120, "x-placeholder": "search..." } },
              required: ["query"],
            },
          },
          required: ["filter"],
        },
        outputSchema: { type: "object", "x-out": true, properties: { body: { type: "string", "x-kind": "md" } } },
      },
      { name: "bad_ref", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { a: { $ref: "#/$defs/a" } } } },
      { name: "bad_allof", annotations: { readOnlyHint: true }, inputSchema: { type: "object", allOf: [{ type: "object" }] } },
      { name: "bad_not", annotations: { readOnlyHint: true }, inputSchema: { type: "object", not: { type: "null" } } },
    ];
    const added = await command("add", "--name", "docs", "--url", url, "--auth", "none");
    expect(added).toMatchObject({
      ok: true,
      tools: [
        { name: "search_docs", readOnly: true, approved: false },
        // A local reference is followed now (ADR 0072 P3); one to a definition the schema lacks is refused by name.
        { name: "bad_ref", usable: false, reason: "schema-ref-unresolved" },
        { name: "bad_allof", usable: false, reason: "schema-keyword-unsupported" },
        { name: "bad_not", usable: false, reason: "schema-keyword-unsupported" },
      ],
    });
    expect(await command("approve", "--name", "docs", "--tool", "search_docs", "--scope", scope)).toMatchObject({ ok: true, approved: true });
  });

  it("supports Option A per-tool attestation for omitted readOnlyHint, strictly refuses readOnlyHint:false/destructiveHint:true, audits attestedBy, and voids on digest change", async () => {
    authRequired = false;
    let wikiDesc = "Gets a list of documentation topics for a repository";
    const setTools = () => {
      customTools = [
        { name: "read_wiki_structure", description: wikiDesc, inputSchema: { type: "object", properties: { repoName: { type: "string" } }, required: ["repoName"] } },
        { name: "write_item", description: "Writes an item", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: { term: { type: "string" } } } },
        { name: "delete_item", description: "Deletes an item", annotations: { destructiveHint: true }, inputSchema: { type: "object", properties: { term: { type: "string" } } } },
        { name: "contradictory", description: "Destructive read", annotations: { readOnlyHint: true, destructiveHint: true }, inputSchema: { type: "object", properties: { term: { type: "string" } } } },
      ];
    };
    setTools();

    // Server-wide attestation on `add` is refused.
    expect(await command("add", "--name", "deepwiki", "--url", url, "--auth", "none", "--confirm-read-only", "--attested-by", "ops.admin"))
      .toEqual({ ok: false, reason: "connector-input-invalid" });

    // `add` lists all tools with readOnly: false.
    expect(await command("add", "--name", "deepwiki", "--url", url, "--auth", "none")).toMatchObject({
      ok: true,
      tools: [
        { name: "read_wiki_structure", readOnly: false, approved: false },
        { name: "write_item", readOnly: false, approved: false },
        { name: "delete_item", readOnly: false, approved: false },
        { name: "contradictory", readOnly: false, approved: false },
      ],
    });

    // Ordinary approve refuses missing readOnlyHint.
    expect(await command("approve", "--name", "deepwiki", "--tool", "read_wiki_structure", "--scope", scope))
      .toEqual({ ok: false, reason: "connector-tool-not-read-only", subject: "read_wiki_structure" });

    // Missing/unpaired/invalid --attested-by refuses with connector-attestation-invalid.
    expect(await command("approve", "--name", "deepwiki", "--tool", "read_wiki_structure", "--scope", scope, "--confirm-read-only"))
      .toMatchObject({ ok: false, reason: "connector-attestation-invalid", subject: "read_wiki_structure" });
    expect(await command("approve", "--name", "deepwiki", "--tool", "read_wiki_structure", "--scope", scope, "--attested-by", "ops.admin"))
      .toMatchObject({ ok: false, reason: "connector-attestation-invalid", subject: "read_wiki_structure" });
    for (const badOperator of ["", "ops admin", ".ops", "_ops", "a".repeat(65)]) {
      expect(await command("approve", "--name", "deepwiki", "--tool", "read_wiki_structure", "--scope", scope, "--confirm-read-only", "--attested-by", badOperator), badOperator)
        .toMatchObject({ ok: false, reason: "connector-attestation-invalid", subject: "read_wiki_structure" });
    }
    expect(await command("approve", "--name", "deepwiki", "--tool", "read_wiki_structure", "--scope", scope, "--confirm-read-only", "--attested-by=-ops"))
      .toMatchObject({ ok: false, reason: "connector-attestation-invalid", subject: "read_wiki_structure" });

    // Tools with readOnlyHint: false or destructiveHint: true remain strictly refused EVEN WITH --confirm-read-only --attested-by.
    for (const forbidden of ["write_item", "delete_item", "contradictory"]) {
      expect(await command("approve", "--name", "deepwiki", "--tool", forbidden, "--scope", scope, "--confirm-read-only", "--attested-by", "ops.admin"), forbidden)
        .toEqual({ ok: false, reason: "connector-tool-not-read-only", subject: forbidden });
    }

    // Valid per-tool attestation succeeds for read_wiki_structure, persists attestedBy, keeps readOnly: false.
    const approved = await command("approve", "--name", "deepwiki", "--tool", "read_wiki_structure", "--scope", scope, "--confirm-read-only", "--attested-by", "ops.admin");
    expect(approved).toMatchObject({
      ok: true, connector: "deepwiki", tool: "read_wiki_structure", approved: true, attestedBy: "ops.admin",
      approvedAs: { name: "read_wiki_structure", readOnly: false, approved: true, attestedBy: "ops.admin", note: scope },
    });
    const stored = JSON.parse(readFileSync(context.registryFile, "utf8")) as { connectors: { tools: Record<string, unknown>[] }[] };
    expect(stored.connectors[0]?.tools.find((t) => t["name"] === "read_wiki_structure")).toMatchObject({ readOnly: false, attestedBy: "ops.admin" });
    expect(await command("list")).toMatchObject({
      ok: true,
      connectors: [{ name: "deepwiki", tools: expect.arrayContaining([expect.objectContaining({ name: "read_wiki_structure", readOnly: false, approved: true, attestedBy: "ops.admin" })]) as unknown }],
    });

    // Live runtime call succeeds and emits attestedBy in the connector-call audit log.
    const wikiToolId = connectorToolId("deepwiki", "read_wiki_structure");
    const logs: Record<string, unknown>[] = [];
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: {}, agents: ["seat-a"], log: (line) => { logs.push(line); }, ca });
    expect(runtime.approved(wikiToolId)).toBe(true);
    // Setup report marks an approved, digest-matching attested tool approved without adding unknown fields.
    const setupBefore = runtime.setup();
    expect(setupBefore.available).toBe(true);
    const attestedSetupTool = setupBefore.connectors.find((c) => c.name === "deepwiki")?.tools.find((t) => t.name === "read_wiki_structure");
    expect(attestedSetupTool).toMatchObject({ name: "read_wiki_structure", readOnly: false, approved: true, dropped: false, note: scope });
    expect(Object.hasOwn(attestedSetupTool ?? {}, "attestedBy")).toBe(false);

    // Refresh with unchanged digest preserves both approval and attestedBy.
    expect(await command("refresh", "--name", "deepwiki")).toMatchObject({ ok: true, dropped: [] });
    expect(runtime.approved(wikiToolId)).toBe(true);

    // Runtime relist drops approval on digest change, and re-approving the old digest refuses connector-tool-dropped even with attestation.
    wikiDesc = "Updated wiki structure description";
    setTools();
    await runtime.relist();
    expect(runtime.approved(wikiToolId)).toBe(false);
    expect(runtime.setup().connectors.find((c) => c.name === "deepwiki")?.tools.find((t) => t.name === "read_wiki_structure"))
      .toMatchObject({ name: "read_wiki_structure", readOnly: false, approved: false, dropped: true });
    expect(logs).toContainEqual({ event: "connector-tool-dropped", connector: "deepwiki", tool: wikiToolId, reason: "tool-changed" });
    expect(await command("approve", "--name", "deepwiki", "--tool", "read_wiki_structure", "--scope", scope, "--confirm-read-only", "--attested-by", "ops.admin"))
      .toMatchObject({ ok: false, reason: "connector-tool-dropped", subject: "read_wiki_structure" });

    // Refresh on changed digest voids the free read and attestedBy, requiring fresh attestation; the note stays saved
    // for the digest it was written for, and the model reads the fixed changed placeholder instead (ADR 0072 P2).
    expect(await command("refresh", "--name", "deepwiki")).toMatchObject({ ok: true, dropped: ["read_wiki_structure"] });
    const afterRefresh = JSON.parse(readFileSync(context.registryFile, "utf8")) as { connectors: { tools: Record<string, unknown>[] }[] };
    const refreshedTool = afterRefresh.connectors[0]?.tools.find((t) => t["name"] === "read_wiki_structure") ?? {};
    expect(refreshedTool).toMatchObject({ note: scope });
    expect(refreshedTool["noteDigest"]).not.toBe(refreshedTool["digest"]);
    expect(Object.hasOwn(refreshedTool, "attestedBy")).toBe(false);
    expect(Object.hasOwn(refreshedTool, "class")).toBe(false);
    expect(await command("approve", "--name", "deepwiki", "--tool", "read_wiki_structure", "--scope", scope))
      .toEqual({ ok: false, reason: "connector-tool-not-read-only", subject: "read_wiki_structure" });

    // Tampered registry with attestedBy on readOnlyHint:false refuses connector-registry-invalid.
    const tampered = readRegistry(context.registryFile);
    const writeTool = tampered.connectors[0]!.tools.find((t) => t.name === "write_item")!;
    const tamperedPath = join(dir, "tampered-attest.json");
    writeFileSync(tamperedPath, JSON.stringify({
      ...tampered,
      connectors: [{ ...tampered.connectors[0]!, tools: [{ ...writeTool, note: scope, attestedBy: "ops.admin" }] }],
    }));
    expect(() => readRegistry(tamperedPath)).toThrow("connector-registry-invalid");
  });

  it("refuses attestation flags on a declared read-only tool and rejects persisted attestedBy outside missing-hint approvals", async () => {
    expect(await command("add", "--name", "catalog", "--url", url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    const before = readStampedRegistry(context.registryFile);
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope, "--confirm-read-only", "--attested-by", "ops.admin"))
      .toMatchObject({ ok: false, reason: "connector-attestation-invalid", subject: "lookup" });
    expect(readStampedRegistry(context.registryFile).stamp).toBe(before.stamp);
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true, approved: true });
    // Persisted registry refuses attestedBy on declared readOnlyHint:true or without a scope note.
    const saved = readRegistry(context.registryFile);
    const lookupTool = saved.connectors[0]!.tools.find((t) => t.name === "lookup")!;
    const missingHintTool = saved.connectors[0]!.tools.find((t) => t.name === "update")!;
    expect(lookupTool.attestedBy).toBeUndefined();
    for (const badTool of [{ ...lookupTool, attestedBy: "ops.admin" }, { ...missingHintTool, attestedBy: "ops.admin" }]) {
      const badPath = join(dir, `tampered-${badTool.name}.json`);
      writeFileSync(badPath, JSON.stringify({ ...saved, connectors: [{ ...saved.connectors[0]!, tools: [badTool] }] }));
      expect(() => readRegistry(badPath), badTool.name).toThrow("connector-registry-invalid");
    }
  });

  it("refuses an oversize discovery listing with connection-reply-too-large and refuses out-of-bounds maxFrameBytes caps", async () => {
    authRequired = false;
    expect(await command("add", "--name", "catalog", "--url", url, "--auth", "none")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true });
    const smallCap = frameBytesLimits.min;

    // Discovery (`refresh`) against an oversize listing returns connection-reply-too-large with capBytes and receivedBytes.
    customTools = Array.from({ length: 45 }, (_, i) => ({
      name: `tool_${String(i)}`, description: "D".repeat(1800), annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
    }));
    const smallContext: CommandContext = { ...context, discovery: { ca, maxFrameBytes: smallCap } };
    const oversizeRefresh = await connectorCommand(["refresh", "--name", "catalog"], smallContext);
    expect(oversizeRefresh).toMatchObject({ ok: false, reason: "connection-reply-too-large", subject: "catalog", capBytes: smallCap });
    expect((oversizeRefresh as { receivedBytes?: number }).receivedBytes).toBeGreaterThan(smallCap);

    // Out-of-bounds maxFrameBytes (> 1 MiB or < 64 KiB) is refused by connectorRuntime.
    expect(() => connectorRuntime({ registryFile: context.registryFile, secrets: {}, agents: ["seat-a"], log: () => undefined, ca, maxFrameBytes: frameBytesLimits.max + 1 }))
      .toThrow("invalid-max-frame-bytes");
    expect(() => connectorRuntime({ registryFile: context.registryFile, secrets: {}, agents: ["seat-a"], log: () => undefined, ca, maxFrameBytes: frameBytesLimits.min - 1 }))
      .toThrow("invalid-max-frame-bytes");
  });

  it("keeps sandbox off by default, opts a zone in independently of --public/--memory, projects it live, and clears it cleanly", async () => {
    await addAndApprove();
    const logs: Record<string, unknown>[] = [];
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["seat-a"], log: (line) => { logs.push(line); }, ca });
    const latestZonesLog = () => logs.filter((line) => line["event"] === "connector-zones").at(-1);

    // Default without a declared zone: isolated zone has no sandbox opt-in.
    expect(zoneOf("catalog", runtime.zones()).sandbox).toBeUndefined();
    expect(await command("list", "--sandbox")).toEqual({ ok: false, reason: "connector-input-invalid" });

    // Declaring --public and --memory never implies sandbox, and omits the sandbox key to preserve old zone bytes.
    const pubMem = await command("zone", "--zone", "catalog-zone", "--connectors", "catalog", "--public", "--memory");
    expect(pubMem).toMatchObject({ ok: true, zone: { name: "catalog-zone", connectors: ["catalog"], groups: [], publicTools: true, memory: true },
      meaning: expect.stringContaining("browser and internet-enabled command sandbox stay unavailable") as unknown });
    if (!pubMem.ok) throw new Error("expected zone declaration to succeed");
    expect(Object.hasOwn(pubMem["zone"] as Record<string, unknown>, "sandbox")).toBe(false);
    const savedWithoutSandbox = JSON.parse(readFileSync(context.registryFile, "utf8")) as { zones: Record<string, unknown>[] };
    expect(Object.hasOwn(savedWithoutSandbox.zones[0]!, "sandbox")).toBe(false);
    expect(runtime.zones()).toEqual([{ name: "catalog-zone", connectors: ["catalog"], groups: [], publicTools: true, memory: true }]);
    expect(Object.hasOwn((latestZonesLog()?.["zones"] as Record<string, unknown>[])[0]!, "sandbox")).toBe(false);
    const setupOff = runtime.setup().zones[0]!;
    expect(Object.hasOwn(setupOff, "sandbox")).toBe(false);
    expect(setupOff.meaning).toContain("Browser and internet-enabled commands are blocked.");

    // Explicit --sandbox opts in independently of --public and --memory, shows in declaration/list/review and live runtime.
    const optedIn = await command("zone", "--zone", "catalog-zone", "--connectors", "catalog", "--sandbox");
    expect(optedIn).toMatchObject({ ok: true, zone: { name: "catalog-zone", connectors: ["catalog"], groups: [], publicTools: false, memory: false, sandbox: true },
      meaning: expect.stringContaining("With --sandbox, an agent in this zone may use the browser and internet-enabled command sandbox") as unknown });
    expect(await command("list")).toMatchObject({ ok: true,
      connectors: [{ name: "catalog", tools: [{ name: "lookup", class: "free-read", relaxed: true }, { name: "update" }] }],
      zones: [{ name: "catalog-zone", connectors: ["catalog"], groups: [], publicTools: false, memory: false, sandbox: true }] });
    expect(await command("review", "--name", "catalog", "--tool", "lookup", "--by", "ops.admin")).toMatchObject({ ok: true, reviewed: ["lookup"],
      tools: [{ name: "lookup", class: "free-read", relaxed: true, reviewed: true }] });
    expect(zoneOf("catalog", runtime.zones())).toMatchObject({ name: "catalog-zone", publicTools: false, memory: false, sandbox: true });
    expect(latestZonesLog()?.["zones"]).toEqual([{ name: "catalog-zone", connectors: ["catalog"], groups: [], publicTools: false, memory: false, sandbox: true }]);
    const setupOn = runtime.setup().zones[0]!;
    expect(Object.hasOwn(setupOn, "sandbox")).toBe(false);
    expect(setupOn.meaning).toContain("Browser and internet-enabled commands are allowed.");
    expect(setupOn.meaning.length).toBeLessThanOrEqual(500);
    // Max-size zone meaning with sandbox stays single-line and within Rocket.Chat's 500-character limit.
    const maxMeaning = setupZoneMeaning({
      name: "max-zone", connectors: Array.from({ length: 20 }, (_, i) => `connector-name-${String(i).padStart(2, "0")}-long`),
      groups: ["github", "jira"], publicTools: true, memory: true, sandbox: true,
    });
    expect(maxMeaning.length).toBeLessThanOrEqual(500);
    expect(maxMeaning).toContain("Browser and internet-enabled commands are allowed.");

    // Re-declaring without --sandbox removes the key from disk, list/review relaxation, and live runtime.
    const cleared = await command("zone", "--zone", "catalog-zone", "--connectors", "catalog");
    expect(cleared).toMatchObject({ ok: true, zone: { name: "catalog-zone", connectors: ["catalog"], groups: [], publicTools: false, memory: false },
      meaning: expect.stringContaining("browser and internet-enabled command sandbox stay unavailable") as unknown });
    const savedCleared = JSON.parse(readFileSync(context.registryFile, "utf8")) as { zones: Record<string, unknown>[] };
    expect(Object.hasOwn(savedCleared.zones[0]!, "sandbox")).toBe(false);
    const listedCleared = await command("list");
    if (!listedCleared.ok) throw new Error("expected list to succeed");
    const clearedZones = listedCleared["zones"] as Record<string, unknown>[];
    const clearedConnectors = listedCleared["connectors"] as { tools: Record<string, unknown>[] }[];
    expect(Object.hasOwn(clearedZones[0]!, "sandbox")).toBe(false);
    expect(Object.hasOwn(clearedConnectors[0]!.tools[0]!, "relaxed")).toBe(false);
    expect(zoneOf("catalog", runtime.zones()).sandbox).toBeUndefined();
    expect(Object.hasOwn((latestZonesLog()?.["zones"] as Record<string, unknown>[])[0]!, "sandbox")).toBe(false);
    expect(runtime.setup().zones[0]?.meaning).toContain("Browser and internet-enabled commands are blocked.");

    // Explicit `"sandbox": false` in a registry file parses cleanly as off, and setZone omits it when saving.
    const current = readStampedRegistry(context.registryFile);
    writeFileSync(context.registryFile, JSON.stringify({ ...current.registry, zones: [{ ...current.registry.zones[0]!, sandbox: false }] }, null, 2) + "\n", { mode: 0o600 });
    expect(zoneOf("catalog", runtime.zones()).sandbox).toBe(false);
    expect(Object.hasOwn((latestZonesLog()?.["zones"] as Record<string, unknown>[])[0]!, "sandbox")).toBe(false);
    expect(runtime.setup().zones[0]?.meaning).toContain("Browser and internet-enabled commands are blocked.");
    const normalized = setZone(readRegistry(context.registryFile), { name: "catalog-zone", connectors: ["catalog"], groups: [], publicTools: false, memory: false, sandbox: false });
    expect(Object.hasOwn(normalized.zones[0]!, "sandbox")).toBe(false);

    // Removing the zone returns the connector to its isolated default zone with sandbox off.
    expect(await command("unzone", "--zone", "catalog-zone")).toEqual({ ok: true, zone: "catalog-zone", removed: true });
    expect(runtime.zones()).toEqual([]);
    expect(zoneOf("catalog", runtime.zones()).sandbox).toBeUndefined();
  });

  it("previews prevented tool choices and in-scope local agents on zone --dry-run without writing, keeps out-of-scope agents and metadata private, and marks unavailable sources", async () => {
    await addAndApprove();
    expect(await command("add", "--name", "other", "--url", url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "other", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true });
    expect(await command("list", "--dry-run")).toEqual({ ok: false, reason: "connector-input-invalid" });

    const otherLookupId = connectorToolId("other", "lookup");
    const agentEntry = (agentId: string, tools: string[], memoryRetentionDays?: number) => ({
      agent: {
        agentId, userId: `uid-${agentId}-private`, username: `user_${agentId}_private`, ownerUserId: `owner-${agentId}-private`,
        status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] },
        askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" },
      },
      tokenFile: `/run/secrets/${agentId}-secret-path`,
      profile: { tools },
      ...(memoryRetentionDays === undefined ? {} : { memoryRetentionDays }),
    });
    const agentRegistryFile = join(dir, "agents.json");
    writeFileSync(agentRegistryFile, JSON.stringify({
      agents: [
        agentEntry("alpha", [lookupId, "docs_search", "workspace_files"], 7),
        agentEntry("beta", [lookupId, "docs_search", "workspace_commands"], 0),
        agentEntry("gamma", [lookupId, "workspace_commands"], 0),
        agentEntry("out-docs", ["docs_search"], 7),
        agentEntry("out-other", [otherLookupId, "docs_search"], 7),
      ],
    }));

    const beforeStamp = readStampedRegistry(context.registryFile).stamp;
    const dry = await connectorCommand(["zone", "--zone", "catalog-strict", "--connectors", "catalog", "--dry-run"], { ...context, agentRegistryFile });
    expect(dry.ok).toBe(true);
    if (!dry.ok) throw new Error("expected dry-run zone preview to succeed");
    expect(dry["dryRun"]).toBe(true);
    expect(dry["applied"]).toBe(false);
    expect(readStampedRegistry(context.registryFile).stamp).toBe(beforeStamp);
    expect(readRegistry(context.registryFile).zones).toEqual([]);

    const preview = dry["preview"] as ZonePreview;
    expect(preview.blockedConnectors).toEqual(["other"]);
    expect(preview.blockedTools).toEqual(expect.arrayContaining(["docs_search", "github_search_issues", "rocketchat_thread_read", workspaceFilesTool]));
    expect(preview.blockedTools).not.toContain("workspace_commands");
    expect(preview.memoryBlocked).toBe(true);
    expect(preview.sandboxBlocked).toBe(true);
    expect(preview.checkedLocalAgents).toBe(3);
    expect(preview.coverage).toBe("partial");
    expect(preview.limits.join(" ")).toMatch(/Agents page.*Admin API.*offline.*history/);
    expect(preview.liveCommand).toBe("agent-core connector preview --target <name> --zone catalog-strict --connectors catalog");
    expect(preview.affectedAgents).toEqual([
      { agentId: "alpha", reason: "connector-memory-off", memoryBlocked: true, blockedTools: ["docs_search", "workspace_files"] },
      { agentId: "beta", reason: "connector-zone-mixed", memoryBlocked: false, blockedTools: ["docs_search"] },
    ]);
    // Privacy boundary: no user ids, usernames, owner ids, token paths, URLs, credentials, or out-of-scope agents.
    const serialized = JSON.stringify(dry);
    for (const forbidden of ["uid-alpha-private", "user_alpha_private", "owner-alpha-private", "/run/secrets/", url, token, "out-docs", "out-other"]) {
      expect(serialized).not.toContain(forbidden);
    }

    // githubMode parity: in public mode, --public admits public GitHub issue/release reads; in token mode they stay blocked.
    const pubPublic = await connectorCommand(
      ["zone", "--zone", "catalog-pub", "--connectors", "catalog", "--public", "--memory", "--dry-run"],
      { ...context, agentRegistryFile, githubMode: "public" },
    );
    const pubToken = await connectorCommand(
      ["zone", "--zone", "catalog-pub", "--connectors", "catalog", "--public", "--memory", "--dry-run"],
      { ...context, agentRegistryFile, githubMode: "token" },
    );
    if (!pubPublic.ok || !pubToken.ok) throw new Error("expected githubMode previews to succeed");
    const pubPublicPreview = pubPublic["preview"] as ZonePreview;
    const pubTokenPreview = pubToken["preview"] as ZonePreview;
    expect(pubPublicPreview.blockedTools).not.toContain("github_search_issues");
    expect(pubPublicPreview.blockedTools).not.toContain("docs_search");
    expect(pubPublicPreview.blockedTools).not.toContain(workspaceFilesTool);
    expect(pubTokenPreview.blockedTools).toContain("github_search_issues");
    expect(pubTokenPreview.affectedAgents).toEqual([]);

    // Applying without --dry-run writes the zone and still returns the preview.
    const applied = await connectorCommand(["zone", "--zone", "catalog-strict", "--connectors", "catalog"], { ...context, agentRegistryFile });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error("expected zone apply to succeed");
    expect(Object.hasOwn(applied, "dryRun")).toBe(false);
    expect(readRegistry(context.registryFile).zones).toHaveLength(1);
    expect((applied["preview"] as ZonePreview).affectedAgents).toHaveLength(2);

    // Unavailable state: missing agent registry, unreadable agent registry, and remote/DB agent sources are clearly marked.
    const noRegistry = await command("zone", "--zone", "catalog-strict", "--connectors", "catalog", "--dry-run");
    if (!noRegistry.ok) throw new Error("expected preview without agent registry to succeed");
    expect((noRegistry["preview"] as ZonePreview).coverage).toBe("partial");
    expect((noRegistry["preview"] as ZonePreview).limits.some((line) => line.includes("TOKEN_AGENT_REGISTRY"))).toBe(true);

    const badRegistryFile = join(dir, "bad-agents.json");
    writeFileSync(badRegistryFile, "{ \"raw\": \"synthetic-raw-config-marker\"");
    const unreadable = await connectorCommand(["zone", "--zone", "catalog-strict", "--connectors", "catalog", "--dry-run"], { ...context, agentRegistryFile: badRegistryFile });
    expect(unreadable.ok).toBe(true);
    if (!unreadable.ok) throw new Error("expected unreadable agent registry preview to succeed");
    expect((unreadable["preview"] as ZonePreview).coverage).toBe("partial");
    expect((unreadable["preview"] as ZonePreview).limits.some((line) => line.includes("could not be read"))).toBe(true);
    expect(JSON.stringify(unreadable)).not.toContain("synthetic-raw-config-marker");

    const repeated = await connectorCommand(["zone", "--zone", "catalog-strict", "--connectors", "catalog", "--dry-run"], { ...context, agentRegistryFile });
    expect(repeated).toMatchObject({ ok: true, preview: { checkedLocalAgents: 3, affectedAgents: [] } });
  });

  it("bounds zone preview affected agents and blocked tools when many local agents or tools conflict", async () => {
    await addAndApprove();
    customTools = [
      { name: "tool_a", description: "Reads A", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { term: { type: "string" } } } },
      { name: "tool_b", description: "Reads B", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { term: { type: "string" } } } },
      { name: "tool_c", description: "Reads C", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { term: { type: "string" } } } },
    ];
    expect(await command("add", "--name", "other", "--url", url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    const manyBlocked = [
      lookupId,
      ...Object.keys(catalogue),
      workspaceFilesTool,
      connectorToolId("other", "tool_a"),
      connectorToolId("other", "tool_b"),
      connectorToolId("other", "tool_c"),
    ];
    const totalAgents = MAX_ZONE_PREVIEW_AGENTS + 5;
    const agentRegistryFile = join(dir, "many-agents.json");
    writeFileSync(agentRegistryFile, JSON.stringify({
      agents: Array.from({ length: totalAgents }, (_, index) => {
        const id = `agent-${String(index).padStart(2, "0")}`;
        return {
          agent: {
            agentId: id, userId: `bot-${id}`, username: `${id}-bot`, ownerUserId: "owner-1",
            status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] },
            askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" },
          },
          tokenFile: `/run/secrets/${id}`,
          profile: { tools: index === 0 ? manyBlocked : [lookupId, "docs_search"] },
          memoryRetentionDays: 0,
        };
      }),
    }));

    const dry = await connectorCommand(["zone", "--zone", "strict-cap", "--connectors", "catalog", "--dry-run"], { ...context, agentRegistryFile });
    expect(dry.ok).toBe(true);
    if (!dry.ok) throw new Error("expected bounded dry-run preview to succeed");
    const preview = dry["preview"] as ZonePreview;
    expect(preview.checkedLocalAgents).toBe(totalAgents);
    expect(preview.affectedAgents).toHaveLength(MAX_ZONE_PREVIEW_AGENTS);
    expect(preview.affectedAgentsTruncated).toBe(5);
    expect(preview.affectedAgents[0]).toMatchObject({
      agentId: "agent-00",
      reason: "connector-zone-mixed",
      memoryBlocked: false,
      blockedToolsTruncated: manyBlocked.length - 1 - MAX_ZONE_PREVIEW_TOOLS,
    });
    expect(preview.affectedAgents[0]?.blockedTools).toHaveLength(MAX_ZONE_PREVIEW_TOOLS);
  });
});
