import { createHash } from "node:crypto";
import { fixturePost, fixtureWire } from "../test/mcp-wire.ts";
import { expect, it } from "vitest";
import { deferred } from "../test/interleavings.ts";
import { mcpReceiver } from "../test/mcp-https.ts";
import { closedConnectionChecks, slotCall, type Attachment, type ConnectionRequest } from "./authority.ts";
import type { WireFrame } from "./fetch.ts";
import { connectionFence, vettedDestination, type Scope } from "./profile.ts";

/** Fixture consumer attachment: keeps the bound request opaque (no `.request`
 * property readable by the sender), checks exact request identity inside `apply`,
 * and allows one-shot use only. */
function opaqueAttachment(bound: ConnectionRequest, onApply?: () => void): Attachment {
  let spent = false;
  return Object.freeze({
    apply(headers: Pick<Headers, "set">, target: ConnectionRequest) {
      if (spent || target !== bound) throw new Error("attachment-binding-mismatch");
      spent = true;
      headers.set("authorization", "fixture");
      onApply?.();
    },
  }) as unknown as Attachment;
}

it("a prepared fixture attachment cannot cross a request, replay, or survive a password rotation in the write queue", async () => {
  const held = deferred<() => void>(), prepared = deferred<undefined>();
  const paths: string[] = [];
  const receiver = await mcpReceiver((req, res) => {
    paths.push(req.url ?? "");
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (Buffer.concat(chunks).toString() === "fixture-hold") held.resolve(() => { res.writeHead(202).end(); });
      else res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const signal = AbortSignal.timeout(5000);
  const endpoint = new URL("/mcp", receiver.origin);
  const pool = fixtureWire(endpoint.href, receiver.ca.toString(), signal, undefined, true, "first");
  const mcp = { origin: endpoint.origin, path: endpoint.pathname };
  const identity = "agent-slot/lookup";
  let generation = 1;
  const fence = connectionFence.parse({ enabled: true, destinations: [{ id: "records", generation: 1, agents: ["seat-one"], identity,
    mcp, privateRanges: [], readOnlyByContract: { mcp, identity, signIn: "none", slotGeneration: 1 } }] });
  const scope: Scope = { installationId: "site", agentId: "seat-one",
    connection: { id: "catalog", destination: "records", name: "Records", enabled: true, signIn: "none", tools: [] } };
  const { incarnation } = vettedDestination(fence, scope, () => generation);
  const permit = { name: "lookup", digest: "a".repeat(64), args: "{}" };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: {} } });
  const current = () => { signal.throwIfAborted(); };
  const request = (id: string) => slotCall(id, body, permit, incarnation, scope, () => fence, () => generation, current, signal);
  const first = request("first"), sibling = request("sibling");
  // Only the fixture simulates the consumer identity. The attachment exposes no
  // readable `.request` field and verifies the target inside `apply`.
  const sample = opaqueAttachment(first.request);
  expect("request" in sample).toBe(false);
  const checks = { prepareAttachment: (req: ConnectionRequest) => opaqueAttachment(req, () => { prepared.resolve(undefined); }) };
  const frame: WireFrame = { attemptId: "first", endpoint: endpoint.href, operation: "mcp-call", body, protocol: null, signal, current,
    slot: { ...first, checks, generation } };
  try {
    await expect(fixturePost(pool, { ...frame, slot: { ...sibling, checks, generation } })).rejects.toThrow("connection-wire-refused");
    await expect(fixturePost(pool, { ...frame, body: body + " " })).rejects.toThrow("connection-wire-refused");
    await expect(fixturePost(pool, { ...frame, slot: { ...first, checks: closedConnectionChecks, generation } })).rejects.toThrow("connection-wire-refused");
    // A faulty consumer could report a matching digest for a list frame. The
    // wire also checks the RPC method itself before allowing any header.
    const listBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const mislabeled = { ...first.request, bodyDigest: createHash("sha256").update(listBody).digest("hex") };
    const mismatched = { prepareAttachment: () => opaqueAttachment(mislabeled) };
    await expect(fixturePost(pool, { ...frame, body: listBody, slot: { request: mislabeled, recheck: first.recheck, checks: mismatched, generation } }))
      .rejects.toThrow("connection-wire-refused");
    // A consumer attachment bound to a sibling request is rejected inside `apply`.
    await expect(fixturePost(pool, { ...frame, slot: { ...first, generation,
      checks: { prepareAttachment: () => opaqueAttachment(sibling.request) } } })).rejects.toThrow("connection-wire-refused");
    // A consumer attachment that omits the authorization header is refused.
    const emptyHeader = Object.freeze({ apply() { /* No authorization header written. */ } }) as unknown as Attachment;
    await expect(fixturePost(pool, { ...frame, slot: { ...first, generation,
      checks: { prepareAttachment: () => emptyHeader } } })).rejects.toThrow("connection-wire-refused");
    for (const change of [{ operation: "mcp-list" as const }, { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) },
      { slot: { ...first, checks, generation: generation + 1 } }])
      await expect(fixturePost(pool, { ...frame, ...change })).rejects.toThrow("connection-wire-refused");
    for (const change of [{ endpoint: endpoint.origin + "/other" }, { endpoint: "https://other.invalid/mcp" }, { attemptId: "another" }])
      expect(() => fixturePost(pool, { ...frame, ...change })).toThrow("operation-refused");
    // Each binding field alone. The consumer returns an attachment bound to
    // that same request, so only the wire's own field check can refuse it.
    const crossed: ConnectionRequest[] = [
      { ...first.request, receiver: "https://other.invalid" + endpoint.pathname },
      { ...first.request, receiver: endpoint.origin + "/other" },
      { ...first.request, attemptId: "sibling" },
      { ...first.request, operation: "mcp-list" },
      { ...first.request, bodyDigest: createHash("sha256").update(body + " ").digest("hex") },
      { ...first.request, identity: { kind: "agent-slot", slot: { name: identity, generation: generation + 1 } } },
    ];
    for (const bound of crossed)
      await expect(fixturePost(pool, { ...frame, slot: { request: bound, recheck: first.recheck, generation,
        checks: { prepareAttachment: () => opaqueAttachment(bound) } } })).rejects.toThrow("connection-wire-refused");
    // Replaying an already-applied one-shot attachment is refused inside `apply`.
    const once = opaqueAttachment(first.request);
    once.apply(new Headers(), first.request);
    await expect(fixturePost(pool, { ...frame, slot: { ...first, generation,
      checks: { prepareAttachment: () => once } } })).rejects.toThrow("connection-wire-refused");
    // The request side refuses anything but the checked call itself.
    for (const other of [JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { name: "lookup", arguments: {} } }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { name: "lookup", arguments: {} } }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: { term: "other" } } })])
      expect(() => slotCall("first", other, permit, incarnation, scope, () => fence, () => generation, current, signal))
        .toThrow("operation-refused");
    const hold = fixturePost(pool, { ...frame, slot: undefined, body: "fixture-hold" });
    const resume = await Promise.race([held.promise, hold.then(() => { throw new Error("fixture queue was never occupied"); })]);
    const pending = fixturePost(pool, frame);
    try {
      await Promise.race([prepared.promise, pending.then(() => { throw new Error("fixture attachment was never prepared"); })]);
      generation++;
      fence.destinations[0]!.readOnlyByContract!.slotGeneration = generation;
    } finally { resume(); }
    const outcome = await pending.catch((reason: unknown) => reason);
    await hold;
    expect(paths).toEqual(["/mcp"]);
    expect(outcome).toEqual(new Error("connection-wire-refused"));
  } finally {
    await pool.close();
    receiver.server.closeAllConnections();
    await new Promise<void>(resolve => { receiver.server.close(() => { resolve(); }); });
  }
});
