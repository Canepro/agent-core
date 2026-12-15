import { createHash } from "node:crypto";
import { mcpReceiver } from "../test/mcp-https.ts";
import type { ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { fixtureAuthority, fixturePost, fixtureWire, openedWires } from "../test/mcp-wire.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deferred } from "../test/interleavings.ts";
import { ConnectionCapacity } from "./capacity.ts";
import { closedConnectionChecks, type Attachment, type ConnectionChecks, type ConnectionRequest } from "./authority.ts";
import { ConnectionClient } from "./client.ts";
import type { AttemptAuthority } from "./gate.ts";
import { admitConnections, vettedDestination, connectionFence, type ConnectionFence, type Scope } from "./profile.ts";

const lookup = {
  name: "lookup", inputSchema: { type: "object", properties: { term: { type: "string", enum: ["café"] } }, required: ["term"] },
  annotations: { readOnlyHint: true },
};
// Independent SHA-256 of the sorted, UTF-8 projection above.
const approved = { name: "lookup", digest: "1f7e9cfe67cd5db1f1a388781b6872f12ef60c5282de1574ff95b47b622d0e92", fields: { term: { type: "string" as const, maxLength: 20 } }, arguments: { term: "café" } };
const scope: Scope = { installationId: "install-one", agentId: "seat-one", connection: {
  id: "catalog", name: "Catalog", destination: "records", enabled: true, signIn: "none", tools: [],
} };
const setup = ["initialize", "notifications/initialized"];
const list = "tools/list", call = "tools/call";

interface Rpc { method: string; id?: number; params?: { cursor?: string } }
function result(res: ServerResponse, rpc: Rpc, value: unknown) {
  res.writeHead(200, { "content-type": "application/json" });
  return res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: value }));
}

describe("stateless MCP over HTTPS", () => {
  let server: Awaited<ReturnType<typeof mcpReceiver>>["server"];
  let origin: string;
  let fence: ConnectionFence;
  let approvedIncarnation: string;
  let reply: (rpc: Rpc, res: ServerResponse) => void;
  let requests: { method: string; path: string; bearer: boolean; cursor?: string; digest: string }[];
  let checked: ConnectionRequest[];
  let db: DatabaseSync;
  let ca: Buffer;
  let tcpConnections = 0;
  let rejectInit: number | undefined;
  const controller = new AbortController();
  let afterFrame: (() => void) | undefined;
  const checks: ConnectionChecks = { ...closedConnectionChecks, current(request) { controller.signal.throwIfAborted(); checked.push(request); },
    scanDecoded(_value, boundary) { controller.signal.throwIfAborted(); if (boundary === "frame") afterFrame?.(); } };
  const entry = () => fence.destinations[0]!;
  const options = () => ({ ca: ca.toString(), authority: fixtureAuthority(() => { controller.signal.throwIfAborted(); }) });
  const wire = (mode: "run" | "discovery" = "run") =>
    new ConnectionClient(scope, () => fence, mode, controller.signal, checks, options());
  const run = (w = wire(), ref = approved) => w.attempt({ ...ref, incarnation: approvedIncarnation });
  const methods = () => requests.map(r => r.method);

  beforeAll(async () => {
    db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE facts (label TEXT); INSERT INTO facts VALUES ('synthetic'); PRAGMA query_only=ON");
    const fixture = await mcpReceiver((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (buf: Buffer) => chunks.push(buf));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        const rpc = JSON.parse(raw.toString() || "{}") as Rpc;
        requests.push({ method: rpc.method, path: req.url ?? "", bearer: !!req.headers.authorization, cursor: rpc.params?.cursor,
          digest: createHash("sha256").update(raw).digest("hex") });
        if (rpc.method === "initialize" && rejectInit) res.writeHead(rejectInit).end();
        else if (rpc.method === "initialize") result(res, rpc, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
        else if (rpc.method === "notifications/initialized") res.writeHead(202).end();
        else reply(rpc, res);
      });
    });
    ({ ca, origin, server } = fixture);
    server.on("connection", () => { tcpConnections++; });
  });
  beforeEach(() => {
    const mcp = { origin, path: "/mcp" };
    fence = connectionFence.parse({ enabled: true, destinations: [{
      id: "records", generation: 1, agents: ["seat-one"], privateRanges: [], mcp, identity: "anonymous",
      readOnlyByContract: { mcp, signIn: "none", identity: "anonymous" },
    }] });
    approvedIncarnation = vettedDestination(fence, scope).incarnation;
    openedWires.length = 0;
    requests = [];
    checked = [];
    tcpConnections = 0;
    rejectInit = undefined;
    afterFrame = undefined;
    reply = (rpc, res) => {
      if (rpc.method === list) result(res, rpc, { tools: [lookup] });
      else if (rpc.method === call) result(res, rpc, { content: [{ type: "text", text: String(db.prepare("SELECT label FROM facts").get()?.["label"]) }] });
      else res.writeHead(404).end();
    };
  });
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => { resolve(); }));
    db.close();
  });

  it("reads with the receiver's read-only identity after a complete two-page listing", async () => {
    const normal = reply;
    reply = (rpc, res) => {
      if (rpc.method === list && !rpc.params?.cursor) result(res, rpc, { tools: [], nextCursor: "page2" });
      else normal(rpc, res);
    };
    expect(() => { db.exec("INSERT INTO facts VALUES ('would change')"); }).toThrow(/readonly/i);
    await run();
    expect(methods()).toEqual([...setup, list, list, call]);
    expect(requests[3]?.cursor).toBe("page2");
    expect(requests.every(r => r.path === "/mcp" && !r.bearer)).toBe(true);
  });

  it("ignores result fields it does not use on a listing page and still calls the approved tool", async () => {
    const normal = reply;
    reply = (rpc, res) => {
      if (rpc.method === list) result(res, rpc, { tools: [lookup], ttlMs: 60_000, cacheScope: "session", _meta: { note: "unused" } });
      else normal(rpc, res);
    };
    await run();
    expect(methods()).toEqual([...setup, list, call]);
  });

  it.each(["421", "401", "403", "broken socket", "header mismatch", "307", "308"])("one send after the receiver reads the call and returns %s", async outcome => {
    const normal = reply;
    reply = (rpc, res) => {
      if (rpc.method !== call) { normal(rpc, res); return; }
      if (outcome === "broken socket") res.destroy();
      else if (outcome === "header mismatch") res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32020, message: "header mismatch" } }));
      else res.writeHead(Number(outcome), { location: origin + "/other", "www-authenticate": 'Bearer resource_metadata="' + origin + '/metadata"' }).end();
    };
    await expect(run()).rejects.toThrow("connection-outcome-unknown");
    expect(methods()).toEqual([...setup, list, call]);
    expect(requests.map(r => r.path)).toEqual(Array<string>(4).fill("/mcp"));
  });

  it.each([401, 403])("keeps HTTP %s on initialize and listing distinct from failure after spending the call", async status => {
    rejectInit = status;
    await expect(run()).rejects.toThrow(/^auth-required-before-call$/);
    expect(methods()).toEqual(["initialize"]);
    rejectInit = undefined;
    requests.length = 0;
    reply = (_rpc, res) => { res.writeHead(status).end(); };
    await expect(run()).rejects.toThrow(/^auth-required-before-call$/);
    expect(methods()).toEqual([...setup, list]);
  });

  it("one permit cannot dispatch the same checked call twice", async () => {
    const w = wire();
    const arrived = deferred<() => void>();
    const normal = reply;
    reply = (rpc, res) => {
      if (rpc.method === call && methods().filter(m => m === call).length === 1) {
        arrived.resolve(() => { normal(rpc, res); });
      } else normal(rpc, res);
    };
    const first = run(w);
    const release = await Promise.race([arrived.promise, first.then(() => { throw new Error("missing receiver call"); })]);
    const second = w.fetch(w.endpoint, { method: "POST", body: JSON.stringify({
      jsonrpc: "2.0", id: 88, method: call, params: { name: approved.name, arguments: approved.arguments },
    }) }).catch((err: unknown) => err);
    release();
    await first;
    const outcome = await second;
    expect(methods()).toEqual([...setup, list, call]);
    expect(outcome).toEqual(new Error("operation-refused"));
  });

  it("checks each request by its own binding: attempt, operation, incarnation, receiver, body, identity and permit", async () => {
    await run();
    const distinct = [...new Set(checked)];
    expect(distinct.map(r => r.operation)).toEqual(["mcp-session", "mcp-session", "mcp-list", "mcp-call"]);
    expect(distinct.map(r => r.bodyDigest)).toEqual(requests.map(r => r.digest));
    expect(new Set(distinct.map(r => r.attemptId)).size).toBe(1);
    for (const r of distinct) {
      expect([r.incarnation, r.receiver, r.identity]).toEqual([approvedIncarnation, origin + "/mcp", { kind: "anonymous" }]);
      expect(Object.isFrozen(r)).toBe(true);
    }
    expect(distinct.map(r => r.permit)).toEqual([undefined, undefined, undefined,
      { name: approved.name, digest: approved.digest, args: JSON.stringify(approved.arguments) }]);
  });

  // The in-flight guard above refuses a concurrent second call. This one
  // arrives after the first response is read, so only the spent permit stops it.
  it("runs the attempt's authority, the fence and the capability in that order, and a refusal stops the rest first", async () => {
    const order: string[] = [];
    const ordered = (authority: () => void) => new ConnectionClient(scope, () => { order.push("fence"); return fence; }, "run",
      controller.signal, { ...checks, current() { order.push("capability"); } }, { ...options(), authority: fixtureAuthority(authority) });
    await run(ordered(() => { order.push("authority"); }));
    const capability = order.flatMap((step, i) => step === "capability" ? [order.slice(i - 2, i + 1)] : []);
    expect(capability.length).toBeGreaterThanOrEqual(4);
    for (const triple of capability) expect(triple).toEqual(["authority", "fence", "capability"]);
    expect(methods()).toEqual([...setup, list, call]);
    requests = [];
    tcpConnections = 0;
    order.length = 0;
    const outcome: unknown = await run(ordered(() => { order.push("authority"); throw new Error("grant-revoked"); })).catch((e: unknown) => e);
    expect(outcome).toEqual(new Error("connection-refused"));
    expect(order.filter(step => step !== "fence")).toEqual(["authority"]);
    expect(requests).toHaveLength(0);
    expect(tcpConnections).toBe(0);
    const closed = new ConnectionClient(scope, () => fence, "run", controller.signal, checks, { ca: ca.toString() });
    await expect(run(closed)).rejects.toThrow("connection-refused");
    const forged = new ConnectionClient(scope, () => fence, "run", controller.signal, checks,
      { ca: ca.toString(), authority: { check() { /* Unminted witness. */ } } as unknown as AttemptAuthority });
    await expect(run(forged)).rejects.toThrow("connection-refused");
    expect(requests).toHaveLength(0);
    expect(tcpConnections).toBe(0);
    // The slot call's own recheck goes through the same gate.
    entry().identity = entry().readOnlyByContract!.identity = "agent-slot/lookup";
    entry().readOnlyByContract!.slotGeneration = 1;
    approvedIncarnation = vettedDestination(fence, scope, () => 1).incarnation;
    order.length = 0;
    await run(new ConnectionClient(scope, () => { order.push("fence"); return fence; }, "run", controller.signal, { ...checks,
      current(request) { order.push(request.identity.kind === "agent-slot" ? "slot-capability" : "capability"); },
      prepareAttachment: bound => ({
        apply(headers: Pick<Headers, "set">, target: ConnectionRequest) {
          if (target !== bound) throw new Error("attachment-binding-mismatch");
          headers.set("authorization", "fixture");
        },
      }) as unknown as Attachment,
    }, { ...options(), currentSlot: () => 1, authority: fixtureAuthority(() => { order.push("authority"); }) }));
    const slotChecks = order.flatMap((step, i) => step === "slot-capability" ? [order.slice(i - 2, i + 1)] : []);
    expect(slotChecks.length).toBeGreaterThanOrEqual(3);
    for (const triple of slotChecks) expect(triple).toEqual(["authority", "fence", "slot-capability"]);
    expect(requests.map(r => [r.method, r.bearer])).toEqual([...setup.map(m => [m, false]), [list, false], [call, true]]);
  });

  it("a spent permit refuses a second call issued after the first response and before close", async () => {
    const w = wire();
    let second: Promise<unknown> | undefined;
    afterFrame = () => {
      second ??= methods().includes(call) ? w.fetch(w.endpoint, { method: "POST", body: JSON.stringify({
        jsonrpc: "2.0", id: 88, method: call, params: { name: approved.name, arguments: approved.arguments },
      }) }).catch((err: unknown) => err) : undefined;
    };
    await run(w);
    expect(await second).toEqual(new Error("operation-refused"));
    expect(methods()).toEqual([...setup, list, call]);
  });

  it.each(["repeated cursor", "duplicate name", "failed page", "missing tools", "empty cursor", "page cap",
    "duplicate key", "schema identity", "unsolicited", "wrong id", "SSE"])("rejects incomplete or invalid listing: %s", async failure => {
    reply = (rpc, res) => {
      if (rpc.method === call) return result(res, rpc, { content: [] });
      if (!rpc.params?.cursor) return result(res, rpc, { tools: [lookup], nextCursor: "next" });
      const other = { ...lookup, name: "second" };
      switch (failure) {
        case "repeated cursor": return result(res, rpc, { tools: [], nextCursor: "next" });
        case "duplicate name": return result(res, rpc, { tools: [lookup] });
        case "failed page": res.destroy(); return;
        case "missing tools": return result(res, rpc, {});
        case "empty cursor": return result(res, rpc, { tools: [], nextCursor: "" });
        case "page cap": return result(res, rpc, { tools: [], nextCursor: "next" + String(requests.length) });
        case "duplicate key": res.writeHead(200, { "content-type": "application/json" }).end(
          '{"jsonrpc":"2.0","id":' + String(rpc.id) + ',"result":{"tools":[0],"to\\u006fls":[]}}'); return;
        case "schema identity": return result(res, rpc, { tools: [other, { ...other, name: "third" }].map(t => ({
          ...t, inputSchema: { ...t.inputSchema, $id: "shared-local-schema" },
        })) });
        case "unsolicited": res.writeHead(200, { "content-type": "application/json" }).end('{"jsonrpc":"2.0","id":45,"method":"ping"}'); return;
        case "wrong id": return result(res, { ...rpc, id: 9999 }, { tools: [] });
        case "SSE": res.writeHead(200, { "content-type": "text/event-stream" }).end("event: endpoint\ndata: /other\n\n"); return;
      }
    };
    const outcome: unknown = await run().catch((error: unknown) => error);
    expect(methods()).toEqual([...setup, ...Array<string>(failure === "page cap" ? 4 : 2).fill(list)]);
    expect(outcome).toEqual(new Error("connection-refused"));
  });

  it.each(["missing", "description", "output schema", "annotation", "new input property"])("does not call a changed tool: %s", async change => {
    const changed = structuredClone(lookup);
    const variants: Record<string, unknown[]> = {
      missing: [], description: [{ ...changed, description: "Updated" }],
      "output schema": [{ ...changed, outputSchema: changed.inputSchema }],
      annotation: [{ ...changed, annotations: { ...changed.annotations, openWorldHint: false } }],
      "new input property": [{ ...changed, inputSchema: { ...changed.inputSchema,
        properties: { ...changed.inputSchema.properties, count: { type: "integer" } } } }],
    };
    const normal = reply;
    reply = (rpc, res) => {
      if (rpc.method === list) result(res, rpc, { tools: variants[change] });
      else normal(rpc, res);
    };
    const outcome: unknown = await run().catch((err: unknown) => err);
    expect(methods()).toEqual([...setup, list]);
    expect(outcome).toEqual(new Error("connection-refused"));
  });

  it("distinguishes Unicode schema literals even when the argument stays valid in both schemas", async () => {
    const makeTool = (literal: string) => ({ ...lookup, inputSchema: { ...lookup.inputSchema,
      properties: { term: { type: "string", enum: ["common", literal] } },
    } });
    const variant = { ...approved, arguments: { term: "common" }, digest: "513bd938573bba0969088467110d5bed1bf682be47fb3502186144a9cb6b395c" };
    let offered = makeTool("café");
    const normal = reply;
    reply = (rpc, res) => { if (rpc.method === list) result(res, rpc, { tools: [offered] }); else normal(rpc, res); };
    await run(wire(), variant);
    offered = makeTool("cafe\u0301");
    await expect(run(wire(), variant)).rejects.toThrow("connection-refused");
    expect(methods()).toEqual([...setup, list, call, ...setup, list]);
  });

  it("checks the required properties, enum and administrator's narrower length before sending", async () => {
    const w = () => wire();
    for (const values of [{}, { term: "else" }, { term: "café", extra: true }])
      await expect(w().attempt({ ...approved, incarnation: approvedIncarnation, arguments: values })).rejects.toThrow("connection-refused");
    await expect(w().attempt({ ...approved, incarnation: approvedIncarnation, fields: { term: { type: "string", maxLength: 2 } } })).rejects.toThrow("connection-refused");
    expect(methods()).toEqual(Array.from({ length: 4 }, () => [...setup, list]).flat());
  });


  it.each([
    { hint: { readOnlyHint: true, destructiveHint: true }, digest: "ce87c0f5614562c29762ab3cc68e095693eb8838910df1d414943f0322cce38f" },
    { hint: {}, digest: "100d3313c90d7b370e1f3714fd9ceb456d42d8db0270752cc2a7b4daa4800a04" },
  ])("refuses a matching definition without a safe annotation", async ({ hint, digest }) => {
    const normal = reply;
    reply = (rpc, res) => { if (rpc.method === list) result(res, rpc, { tools: [{ ...lookup, annotations: hint }] }); else normal(rpc, res); };
    const outcome: unknown = await run(wire(), { ...approved, digest }).catch((err: unknown) => err);
    expect(methods()).toEqual([...setup, list]);
    expect(outcome).toEqual(new Error("connection-refused"));
  });

  it.each(["discovery", "run"] as const)("a missing %s authority never contacts the receiver", async kind => {
    const client = new ConnectionClient(scope, () => fence, kind, controller.signal, closedConnectionChecks, options());
    await expect(client.attempt(kind === "run" ? { ...approved, incarnation: approvedIncarnation } : undefined)).rejects.toThrow("connection-refused");
    expect(tcpConnections).toBe(0);
  });

  it("allocates one dispatcher per attempt and closes it on a failed listing and on success", async () => {
    const attempt = () => wire("discovery").attempt();
    const normal = reply;
    reply = (_rpc, res) => { res.writeHead(400).end(); };
    await expect(attempt()).rejects.toThrow("connection-refused");
    reply = normal;
    await attempt();
    expect(openedWires).toHaveLength(2);
    expect(new Set(openedWires.map(w => w.attemptId)).size).toBe(2);
    for (const { wire: old, attemptId } of openedWires) {
      expect(() => fixturePost(old, { attemptId, endpoint: origin + "/mcp", operation: "mcp-list", body: "{}", protocol: null,
        signal: controller.signal, current() { /* Inert fixture grant. */ } })).toThrow("operation-refused");
    }
    expect(methods()).toEqual([...setup, list, ...setup, list]);
  });

  it("discovery cannot spend a run permit or send a batch or a DELETE", async () => {
    const w = wire("discovery");
    await expect(w.attempt({ ...approved, incarnation: approvedIncarnation })).rejects.toThrow("operation-refused");
    for (const data of [[{ method: list }], { jsonrpc: "2.0", id: 1, method: call, params: {} }])
      await expect(w.fetch(w.endpoint, { method: "POST", body: JSON.stringify(data) })).rejects.toThrow();
    await expect(w.fetch(w.endpoint, { method: "DELETE" })).rejects.toThrow();
    await expect(w.fetch(w.endpoint, { method: "GET" })).resolves.toHaveProperty("status", 405);
    expect(tcpConnections).toBe(0);
  });

  it.each(["unvetted", "wrong endpoint", "other agent", "connections off", "identity changed"])("requires operator vetting at record admission and discovery: %s", async reason => {
    const c = entry();
    if (reason === "unvetted") delete c.readOnlyByContract;
    if (reason === "wrong endpoint") c.mcp.path = "/other";
    if (reason === "other agent") c.agents = ["seat-two"];
    if (reason === "connections off") fence.enabled = false;
    if (reason === "identity changed") c.identity = "agent-slot/lookup";
    expect(() => admitConnections({ memory: { retentionDays: 0 }, connections: [scope.connection], tools: [] }, fence, scope.installationId, scope.agentId)).toThrow();
    await expect(async () => wire("discovery").attempt()).rejects.toThrow();
    expect(requests).toHaveLength(0);
  });

  it("removing operator vetting after a fresh listing stops the approved dispatch", async () => {
    const normal = reply;
    reply = (rpc, res) => {
      if (rpc.method === list) delete entry().readOnlyByContract;
      normal(rpc, res);
    };
    await expect(run()).rejects.toThrow("connection-refused");
    expect(methods()).toEqual([...setup, list]);
  });

  it("rechecks operator vetting after a call is queued for the socket", async () => {
    // Occupy the same one-socket pool just before listing finishes. The
    // run's grant callback observes handoff, before Undici can write.
    const handedOff = deferred<undefined>();
    const occupied = deferred<ServerResponse>();
    const normal = reply;
    let held = Promise.resolve();
    reply = (rpc, res) => {
      if (rpc.method === "fixture-hold") { occupied.resolve(res); return; }
      if (rpc.method === list) {
        const active = openedWires.at(-1)!;
        held = fixturePost(active.wire, { attemptId: active.attemptId, endpoint: origin + "/mcp", operation: "mcp-list", protocol: null,
          body: JSON.stringify({ method: "fixture-hold" }), signal: controller.signal, current() { /* Inert fixture grant. */ } }).then(() => undefined);
      }
      normal(rpc, res);
    };
    const client = new ConnectionClient(scope, () => fence, "run", controller.signal, {
      ...checks, current(request) { if (request.operation === "mcp-call") handedOff.resolve(undefined); },
    }, options());
    const outcome = client.attempt({ ...approved, incarnation: approvedIncarnation }).catch((err: unknown) => err);
    const blocker = await Promise.race([occupied.promise, outcome.then(() => { throw new Error("fixture queue was never occupied"); })]);
    try {
      await Promise.race([handedOff.promise, outcome.then(() => { throw new Error("no handoff"); })]);
      delete entry().readOnlyByContract;
    } finally { blocker.writeHead(202).end(); }
    await held;
    const result = await outcome;
    expect(methods()).toEqual([...setup, list, "fixture-hold"]);
    expect(result).toEqual(new Error("connection-outcome-unknown"));
  });

  it("a previous successful call grants nothing after the operator withdraws vetting", async () => {
    await run();
    const old = wire();
    delete entry().readOnlyByContract;
    const outcome: unknown = await run(old).catch((err: unknown) => err);
    expect(methods()).toEqual([...setup, list, call]);
    expect(outcome).toEqual(new Error("connection-refused"));
  });

  it("a fresh attempt refuses the previous approval even when the replacement offers the same definition", async () => {
    entry().generation++;
    await expect(run()).rejects.toThrow("approval-stale");
    expect(tcpConnections).toBe(0);
    approvedIncarnation = vettedDestination(fence, scope).incarnation;
    await run();
    expect(methods()).toEqual([...setup, list, call]);
  });

  it("rejects a named operator slot before discovery, even with a matching attestation", async () => {
    entry().identity = entry().readOnlyByContract!.identity = "agent-slot/lookup";
    entry().readOnlyByContract!.slotGeneration = 1;
    const client = new ConnectionClient(scope, () => fence, "discovery", controller.signal, checks, { ...options(), currentSlot: () => 1 });
    await expect(client.attempt()).rejects.toThrow("connection-refused");
    expect(requests).toHaveLength(0);
  });

  it("a slot destination sets up and lists without a credential and attaches only to the one checked call", async () => {
    entry().identity = entry().readOnlyByContract!.identity = "agent-slot/lookup";
    entry().readOnlyByContract!.slotGeneration = 1;
    const slot = { ...options(), currentSlot: () => 1 };
    approvedIncarnation = vettedDestination(fence, scope, slot.currentSlot).incarnation;
    // The closed slot: anonymous setup and listing still happen, no call does.
    const closed = new ConnectionClient(scope, () => fence, "run", controller.signal, checks, slot);
    await expect(run(closed)).rejects.toThrow("connection-outcome-unknown");
    expect(requests.map(r => [r.method, r.bearer])).toEqual([...setup, list].map(m => [m, false]));
    requests = [];
    // A fixture consumer stands in for the slot owner. No credential store is involved.
    const fixture: ConnectionChecks = { ...checks, prepareAttachment: bound => ({
      apply(headers: Pick<Headers, "set">, target: ConnectionRequest) {
        if (target !== bound) throw new Error("attachment-binding-mismatch");
        headers.set("authorization", "fixture");
      },
    }) as unknown as Attachment };
    await run(new ConnectionClient(scope, () => fence, "run", controller.signal, fixture, slot));
    expect(requests.map(r => [r.method, r.bearer])).toEqual([...setup.map(m => [m, false]), [list, false], [call, true]]);
  });

  it("admits a vetted and incarnation-bound approval but grants no wire or model authority", () => {
    expect(admitConnections({ tools: [] }, fence, scope.installationId, scope.agentId)).toEqual([]);
    expect(() => admitConnections({ memory: { retentionDays: 0 }, connections: [scope.connection], tools: [] }, fence, scope.installationId, scope.agentId)).toThrow("tool-not-discovered");
    const reference = { incarnation: vettedDestination(fence, scope).incarnation, name: approved.name, digest: approved.digest, modelDescription: "Read one record",
      arguments: { term: { type: "string" } }, result: { mode: "text" } };
    expect(admitConnections({ memory: { retentionDays: 0 }, connections: [{ ...scope.connection, tools: [reference] }], tools: [] }, fence, scope.installationId, scope.agentId)).toHaveLength(1);
    expect(requests).toHaveLength(0);
    for (const record of [{ ...scope.connection, signIn: "person" }, { ...scope.connection, signIn: "shared" },
      { ...scope.connection, path: "/other" }, { ...scope.connection, readOnlyByContract: true }])
      expect(() => admitConnections({ memory: { retentionDays: 0 }, connections: [record], tools: [] }, fence, scope.installationId, scope.agentId)).toThrow();
  });

  it("refuses ambiguous operator addresses before URL normalization", () => {
    const bad = [
      { origin: "https://127.1", path: "/mcp" }, { origin: "https://records.invalid.", path: "/mcp" },
      { origin: "https://user@records.invalid", path: "/mcp" }, { origin: "http://records.invalid", path: "/mcp" },
      { origin: "https://récords.invalid", path: "/mcp" }, { origin: "https://records.invalid:443", path: "/mcp" },
      ...["/a/../mcp", "/%2e/mcp", "/a%2fmcp", "/mcp?", "/mcp#x", "//mcp", "/a\\mcp"].map(path => ({ origin, path })),
    ];
    for (const mcp of bad)
      expect(connectionFence.safeParse({ ...fence, destinations: [{ ...entry(), mcp }] }).success, JSON.stringify(mcp)).toBe(false);
  });

  it("replacing the fence generation invalidates a client with the same operator endpoint", async () => {
    const old = wire();
    entry().generation++;
    await expect(run(old)).rejects.toThrow("connection-refused");
    await expect(run()).rejects.toThrow("approval-stale");
    expect(methods()).toEqual([]);
    approvedIncarnation = vettedDestination(fence, scope).incarnation;
    await run();
    expect(methods()).toEqual([...setup, list, call]);
  });

  it("refuses concurrent work at both caps and frees the reservation after failure", async () => {
    const capacity = new ConnectionCapacity(2, 1);
    const open = (personKey: string) => new ConnectionClient(scope, () => fence, "discovery", controller.signal, checks, { ...options(), capacity, personKey });
    const arrived = deferred<ServerResponse>();
    const normal = reply;
    reply = (rpc, res) => {
      if (rpc.method === list) arrived.resolve(res);
      else normal(rpc, res);
    };
    const first = open("a").attempt().catch((err: unknown) => err);
    const held = await Promise.race([arrived.promise, first.then(() => { throw new Error("fixture listing never arrived"); })]);
    await expect(open("a").attempt()).rejects.toThrow("connection-busy");
    const second = open("b").attempt();
    await expect(open("c").attempt()).rejects.toThrow("connection-busy");
    reply = normal;
    held.destroy();
    await expect(first).resolves.toEqual(new Error("connection-refused"));
    await second;
    await open("a").attempt();
    expect(methods().filter(m => m === list)).toHaveLength(3);
  });

  it("the production socket policy refuses the fixture by literal and by resolver answer", async () => {
    const signal = controller.signal;
    const check = () => () => { signal.throwIfAborted(); };
    expect(() => fixtureWire(origin + "/mcp", ca.toString(), signal, check, false)).toThrow("address-refused");
    const endpoint = origin.replace("127.0.0.1", "localhost") + "/mcp";
    const handle = fixtureWire(endpoint, ca.toString(), signal, check, false);
    try { await expect(fixturePost(handle, { attemptId: "fixture", endpoint, operation: "mcp-list", body: "{}", protocol: null,
      signal, current() { /* Inert fixture grant. */ } })).rejects.toThrow("address-refused"); }
    finally { await handle.close(); }
    expect(requests).toHaveLength(0);
    expect(tcpConnections).toBe(0);
  });

  it("E1: of two runs on one incarnation, the run revoked while its listing is held sends nothing more; the other completes with one call", async () => {
    let revoked = false, holding = true;
    const held = deferred<() => void>();
    const normal = reply;
    reply = (rpc, res) => {
      if (rpc.method === list && holding) { holding = false; held.resolve(() => { result(res, rpc, { tools: [lookup] }); }); }
      else normal(rpc, res);
    };
    const make = (authority: () => void) => new ConnectionClient(scope, () => fence, "run", controller.signal, checks, {
      ca: ca.toString(), authority: fixtureAuthority(authority), capacity: new ConnectionCapacity(),
    });
    const first = run(make(() => { if (revoked) throw new Error("grant-revoked"); })).catch((error: unknown) => error);
    const release = await Promise.race([held.promise, first.then(() => { throw new Error("listing was never held"); })]);
    revoked = true;
    await run(make(() => undefined));
    release();
    expect(await first).toEqual(new Error("connection-refused"));
    expect(methods().filter(m => m === call)).toHaveLength(1);
    expect(tcpConnections).toBe(2);
  });
});
