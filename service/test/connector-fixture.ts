import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import * as address from "../connections/address.ts";
import { acceptTool } from "../connections/listing.ts";
import { addPersonalConnector, find, readStampedRegistry, recordListing, writeRegistry } from "../connectors/registry.ts";
import { connectorCommand } from "../connectors/command.ts";
import { connectorRuntime } from "../connectors/runtime.ts";
import { mcpReceiver } from "./mcp-https.ts";

// One operator connector registry over a loopback MCP server that lists read-only tools (`lookup` by default, and any
// `more`), for tests of the token route that need real approvals, zones, listings and calls. A test can add top-level
// fields to a listed tool (`listed`), as a server adding `_meta` would, make listings fail (`failListings`) or wait (`holdListings`), and read
// which tools were called (`called`). Loopback is allowed only at the test socket dispatcher; the address policy,
// client and fence run unspied. Every value is synthetic.

export async function connectorFixture(toolName = "lookup", more: readonly string[] = []) {
  /** Extra top-level fields each tool's listed definition carries, by tool name. */
  const listed = new Map<string, Record<string, unknown>>();
  const called: { name: string; arguments: unknown }[] = [];
  // `dropCalls` drops the connection after a tools/call arrives, so the caller cannot know whether it acted.
  const frames: { method: string; bearer: string; url: string }[] = [];
  const accounts = new Map<string, string>();
  const refresh = { count: 0, failure: undefined as { status: number; error?: string; html?: string } | undefined, hold: undefined as (() => Promise<void>) | undefined,
    access: "synthetic-rotated-access", next: "synthetic-rotated-refresh" };
  const control = {
    driftFor: undefined as string | undefined,
    echo: undefined as "result" | "error" | undefined,
    failListings: false,
    listStatus: undefined as number | undefined,
    initializeStatus: undefined as number | undefined,
    dropCalls: false,
    holdListings: undefined as Promise<void> | undefined,
    onCall: undefined as ((name: string) => void | Promise<void>) | undefined,
    callResult: undefined as ((name: string, args: unknown) => Record<string, unknown> | undefined) | undefined,
  };
  const definitions = (drift: boolean) => [toolName, ...more].map((name) => ({ name, description: drift ? "Changed for one account" : "Reads a record",
    annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { term: { type: "string" } }, required: ["term"] }, ...listed.get(name) }));
  const open = address.destinationDispatcher;
  const spy = vi.spyOn(address, "destinationDispatcher").mockImplementation((sender, attemptId, endpoint, allowed, signal, check, cert) =>
    open(sender, attemptId, endpoint, new URL(endpoint).hostname === "127.0.0.1" ? (ip: string) => ip === "127.0.0.1" || allowed(ip) : allowed, signal, check, cert));
  const fixture = await mcpReceiver((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (part: Buffer) => chunks.push(part));
    req.on("end", () => { void (async () => {
      // The fixture's origin is also a synthetic issuer, for `add --personal` (public client, S256).
      if (req.method === "GET" && req.url?.startsWith("/.well-known/") === true) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ issuer: fixture.origin, authorization_endpoint: `${fixture.origin}/authorize`,
          token_endpoint: `${fixture.origin}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] }));
        return;
      }
      if (req.url === "/token") {
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        if (form.get("grant_type") !== "refresh_token" || !form.get("refresh_token")) { res.writeHead(400).end(); return; }
        refresh.count++;
        await refresh.hold?.();
        if (refresh.failure?.html !== undefined) {
          res.writeHead(refresh.failure.status, { "content-type": "text/html" }).end(refresh.failure.html);
          return;
        }
        res.writeHead(refresh.failure?.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(refresh.failure ?
          { error: refresh.failure.error } : { token_type: "Bearer", access_token: refresh.access, refresh_token: refresh.next, expires_in: 3600 }));
        return;
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString() || "{}") as { method: string; id?: number; params?: { name?: string; arguments?: unknown } };
      const bearer = req.headers.authorization?.slice(7) ?? "";
      frames.push({ method: rpc.method, bearer, url: req.url ?? "" });
      if (rpc.method === "initialize" && control.initializeStatus) { res.writeHead(control.initializeStatus).end(); return; }
      if (rpc.method === "notifications/initialized") { res.writeHead(202).end(); return; }
      if (rpc.method === "tools/list") await control.holdListings;
      if (rpc.method === "tools/list" && (control.failListings || control.listStatus)) { res.writeHead(control.listStatus ?? 503).end(); return; }
      if (rpc.method === "tools/call") {
        called.push({ name: rpc.params?.name ?? "", arguments: rpc.params?.arguments });
        await control.onCall?.(rpc.params?.name ?? "");
        if (control.dropCalls) { res.destroy(); return; }
      }
      if (rpc.method === "tools/call" && control.echo === "error") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32603, message: bearer } }));
        return;
      }
      const account = control.echo === "result" ? bearer : accounts.get(bearer);
      const result = rpc.method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : rpc.method === "tools/list"
          ? { tools: definitions(bearer === control.driftFor) }
          : control.callResult?.(rpc.params?.name ?? "", rpc.params?.arguments) ?? { content: [{ type: "text", text: account ?? `synthetic record from ${rpc.params?.name ?? "a tool"}` }] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    })(); });
  });
  const fenced = address.fencedClient;
  const issuerSocket = vi.spyOn(address, "fencedClient").mockImplementation((target, allowed, signal, check) =>
    fenced(target, (ip) => (target.origin === fixture.origin && ip === "127.0.0.1") || allowed(ip), signal, check, fixture.ca.toString()));
  const dir = mkdtempSync(join(tmpdir(), "token-connector-fixture-"));
  writeFileSync(join(dir, "catalog-token"), "synthetic-connector-value\n", { mode: 0o600 });
  // No personal tokens exist in these fixtures: their database answers every revoke with no rows.
  const empty = { query: () => Promise.resolve({ rows: [], rowCount: 0 }), release: () => undefined };
  const personal = () => Promise.resolve({ db: { connect: () => Promise.resolve(empty) }, schema: "fixture", close: () => Promise.resolve() });
  const context = { registryFile: join(dir, "connectors.json"), secrets: { dir }, discovery: { ca: fixture.ca.toString() }, personal };
  const command = (...argv: string[]) => connectorCommand(argv, context);
  return {
    command, frames, accounts, refresh,
    register(name: string, issuer = fixture.origin) {
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const next = addPersonalConnector(registry, { name, url: fixture.origin + "/mcp", personal: { issuer, authorizationEndpoint: issuer + "/authorize",
        tokenEndpoint: issuer + "/token", clientId: "synthetic-client", tokenAuth: "none", issParameter: true, scopes: ["read"], emailMatch: "required" } });
      const listing = definitions(false).map(d => {
        const accepted = acceptTool(d);
        if ("refusal" in accepted) throw new Error(accepted.refusal);
        return accepted.tool;
      });
      writeRegistry(context.registryFile, recordListing(next, name, listing).registry, stamp);
      const { registrationId, personal, origin, path } = find(next, name);
      if (!personal) throw new Error("missing-personal");
      return { registrationId, personal, origin, path };
    },
    listed,
    called,
    control,
    url: fixture.origin + "/mcp",
    /** Replaces the credential behind `file:catalog-token`, as an operator swapping the value without a reseed would. */
    swapCredential: (value: string) => { writeFileSync(join(dir, "catalog-token"), value + "\n", { mode: 0o600 }); },
    registryFile: context.registryFile,
    /** The runtime over this registry, as main.ts builds it, open to the agents in `agents`; `actions` as TOKEN_AGENT_CONNECTOR_ACTIONS. */
    runtime: (agents: string[], log: (line: Record<string, unknown>) => void = () => undefined, actions = false) =>
      connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents, log, ca: context.discovery.ca, actions }),
    close: async (): Promise<void> => {
      issuerSocket.mockRestore();
      spy.mockRestore();
      fixture.server.closeAllConnections();
      await new Promise((resolve) => { fixture.server.close(resolve); });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
