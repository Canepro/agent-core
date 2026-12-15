import type { ServerResponse } from "node:http";
import { fixturePost, fixtureWire } from "../test/mcp-wire.ts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { deferred } from "../test/interleavings.ts";
import { mcpReceiver } from "../test/mcp-https.ts";
import type { Destination } from "./profile.ts";
import { addressPolicy } from "./address.ts";
import { DialRefusal, frameBytes, frameBytesLimits, FrameTooLargeError, post, WireAuthRefusal, type AttemptWire, type WireFrame } from "./fetch.ts";

let fixture: Awaited<ReturnType<typeof mcpReceiver>>;
let pool: AttemptWire;
let respond: (response: ServerResponse) => void;
let received = 0;
beforeAll(async () => {
  fixture = await mcpReceiver((req, res) => {
    req.resume();
    req.on("end", () => { received++; respond(res); });
  });

});
afterAll(async () => {
  await new Promise<void>(resolve => fixture.server.close(() => { resolve(); }));
});

// A server's session id and an event stream are in profile (decision 462): the client checks them, not the wire.
it.each(["421", "redirect", "session id", "compression", "media", "duplicate header"])("one HTTP dispatch and no off-profile response for %s", async mode => {
  pool = fixtureWire(fixture.origin + "/mcp", fixture.ca.toString(), AbortSignal.timeout(5000));
  const start = received;
  respond = res => {
    if (mode === "421") res.writeHead(421).end();
    else if (mode === "redirect") res.writeHead(308, { location: fixture.origin + "/other" }).end();
    else if (mode === "session id") res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "synthetic id" }).end("{}");
    else if (mode === "compression") res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end();
    // Two lines of one header: the parsed object would merge them, so only the raw list shows the repeat.
    else if (mode === "duplicate header") res.writeHead(200, { "content-type": "application/json", "x-trace": ["one", "two"] }).end("{}");
    else res.writeHead(200, { "content-type": "text/html" }).end();
  };
  const signal = AbortSignal.timeout(3000);
  await expect(fixturePost(pool, { attemptId: "fixture", endpoint: fixture.origin + "/mcp", operation: "mcp-list", body: "{}", protocol: null, signal, current() { signal.throwIfAborted(); } }))
    .rejects.toThrow("connection-wire-refused");
  await pool.close();
  expect(received - start).toBe(1);
});

const plainFrame = (endpoint: string, signal: AbortSignal, current: () => void = () => { signal.throwIfAborted(); }): WireFrame =>
  ({ attemptId: "fixture", endpoint, operation: "mcp-list", body: "{}", protocol: null, signal, current });

it("hands back only the status, body, media kind and issued session for 200 and 202", async () => {
  const endpoint = fixture.origin + "/mcp", signal = AbortSignal.timeout(5000);
  pool = fixtureWire(endpoint, fixture.ca.toString(), signal);
  try {
    respond = res => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "mcp-session-id": "synthetic-session", "x-extra": "dropped" })
        .end('{"ok":true}');
    };
    expect(await fixturePost(pool, plainFrame(endpoint, signal))).toStrictEqual({ status: 200, text: '{"ok":true}', kind: "json", session: "synthetic-session" });
    respond = res => { res.writeHead(200, { "content-type": "text/event-stream", "transfer-encoding": "chunked" }).end("data: {}\n\n"); };
    expect(await fixturePost(pool, plainFrame(endpoint, signal))).toStrictEqual({ status: 200, text: "data: {}\n\n", kind: "events" });
    respond = res => { res.writeHead(202).end(); };
    expect(await fixturePost(pool, plainFrame(endpoint, signal))).toStrictEqual({ status: 202, text: "", kind: undefined });
  } finally { await pool.close(); }
});

it.each([401, 403])("refuses HTTP %s as a typed auth refusal that carries none of the reply", async code => {
  const endpoint = fixture.origin + "/mcp", signal = AbortSignal.timeout(5000);
  pool = fixtureWire(endpoint, fixture.ca.toString(), signal);
  respond = res => { res.writeHead(code, { "content-type": "application/json", "x-detail": "synthetic-detail" }).end('{"error":"synthetic-detail"}'); };
  try {
    const error: unknown = await fixturePost(pool, plainFrame(endpoint, signal)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WireAuthRefusal);
    expect((error as Error).message).toBe("connection-auth-refused");
    expect(String(error)).not.toContain("synthetic-detail");
  } finally { await pool.close(); }
});

it("an abort mid-body refuses the frame and destroys the socket before the reply ends", async () => {
  const endpoint = fixture.origin + "/mcp";
  pool = fixtureWire(endpoint, fixture.ca.toString(), AbortSignal.timeout(5000));
  const stop = new AbortController();
  const wrote = deferred<undefined>();
  const closed = deferred<boolean>();
  respond = res => {
    res.on("close", () => { closed.resolve(res.writableEnded); });
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"partial":', () => { wrote.resolve(undefined); });
  };
  try {
    const pending = fixturePost(pool, plainFrame(endpoint, stop.signal));
    await wrote.promise;
    stop.abort();
    await expect(pending).rejects.toThrow("connection-wire-refused");
    // The server sees its socket close while its reply is still open.
    expect(await closed.promise).toBe(false);
  } finally { await pool.close(); }
});

it("refuses a complete reply when the frame lost its owner while the request was on the wire", async () => {
  const endpoint = fixture.origin + "/mcp", signal = AbortSignal.timeout(5000);
  pool = fixtureWire(endpoint, fixture.ca.toString(), signal);
  let owner = true;
  const start = received;
  respond = res => { owner = false; res.writeHead(200, { "content-type": "application/json" }).end("{}"); };
  try {
    const error: unknown = await fixturePost(pool, plainFrame(endpoint, signal, () => { if (!owner) throw new Error("synthetic-owner-change"); }))
      .catch((e: unknown) => e);
    expect(error).toEqual(new Error("connection-wire-refused"));
    expect(received - start).toBe(1);
  } finally { await pool.close(); }
});

it("admits replies up to 256 KiB by default, enforces configurable maxFrameBytes up to 1 MiB, and throws FrameTooLargeError with byte counts only", async () => {
  const endpoint = fixture.origin + "/mcp";
  const signal = AbortSignal.timeout(5000);
  const frame = (maxFrameBytes?: number) => ({
    attemptId: "fixture", endpoint, operation: "mcp-list" as const, body: "{}", protocol: null, signal,
    current() { signal.throwIfAborted(); },
    ...(maxFrameBytes !== undefined && { maxFrameBytes }),
  });
  pool = fixtureWire(endpoint, fixture.ca.toString(), signal);
  try {
    // 1. Default 256 KiB cap: reply > 64 KiB and <= 256 KiB passes.
    expect(frameBytes).toBe(262_144);
    const mediumPayload = `{"data":"${"a".repeat(120_000)}"}`;
    respond = res => { res.writeHead(200, { "content-type": "application/json" }).end(mediumPayload); };
    const medium = await fixturePost(pool, frame());
    expect(medium.text).toBe(mediumPayload);

    // 2. Oversize reply with content-length rejects with typed FrameTooLargeError carrying integer capBytes and receivedBytes (no body text).
    const secretBody = `{"leak":"${"Z".repeat(frameBytes + 100)}"}`;
    respond = res => { res.writeHead(200, { "content-type": "application/json" }).end(secretBody); };
    const errFixed: unknown = await fixturePost(pool, frame()).catch((e: unknown) => e);
    expect(errFixed).toBeInstanceOf(FrameTooLargeError);
    expect((errFixed as FrameTooLargeError).code).toBe("connection-reply-too-large");
    expect((errFixed as FrameTooLargeError).message).toBe("connection-reply-too-large");
    expect((errFixed as FrameTooLargeError).capBytes).toBe(frameBytes);
    expect((errFixed as FrameTooLargeError).receivedBytes).toBe(Buffer.byteLength(secretBody));
    expect(String(errFixed)).not.toContain("ZZZZ");

    // 3. Oversize chunked reply (no content-length) enforces custom maxFrameBytes during streaming and aborts immediately.
    const customCap = frameBytesLimits.min;
    respond = res => {
      res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
      res.write(`{"chunk":"${"b".repeat(40_000)}`);
      res.end(`${"c".repeat(40_000)}"}`);
    };
    const errChunked: unknown = await fixturePost(pool, frame(customCap)).catch((e: unknown) => e);
    expect(errChunked).toBeInstanceOf(FrameTooLargeError);
    expect((errChunked as FrameTooLargeError).capBytes).toBe(customCap);
    expect((errChunked as FrameTooLargeError).receivedBytes).toBeGreaterThan(customCap);

    // 4. Higher configured cap up to 1 MiB ceiling admits a 300 KiB reply.
    const largePayload = `{"data":"${"d".repeat(300_000)}"}`;
    respond = res => { res.writeHead(200, { "content-type": "application/json" }).end(largePayload); };
    const large = await fixturePost(pool, frame(frameBytesLimits.max));
    expect(large.text).toBe(largePayload);

    // 5. Out-of-bounds maxFrameBytes (< 64 KiB, > 1 MiB, non-integer) refuses before dispatch.
    const beforeInvalid = received;
    for (const bad of [frameBytesLimits.min - 1, frameBytesLimits.max + 1, 100_000.5, Number.NaN]) {
      expect(() => fixturePost(pool, frame(bad))).toThrow("invalid-max-frame-bytes");
    }
    expect(received).toBe(beforeInvalid);
  } finally { await pool.close(); }
});

it("excludes special-use addresses even when private or loopback subnets are listed", () => {
  const allowed = addressPolicy(["10.0.0.0/8", "fc00::/7"], ["10.20.0.0/16"]);
  for (const ip of ["127.0.0.1", "::1", "::", "255.255.255.255", "169.254.169.254", "fd00:ec2::254", "224.0.0.1", "ff02::1",
    "198.18.0.1", "100.64.0.1", "2001:20::1", "2001:db8::1", "::ffff:10.2.3.4", "64:ff9b::a02:304", "10.20.0.1", "192.168.1.5"])
    expect(allowed(ip), ip).toBe(false);
  for (const ip of ["10.1.2.3", "fd01::1", "8.8.8.8", "2606:4700::1111"]) expect(allowed(ip), ip).toBe(true);
  // Production addressPolicy is never spied: explicitly opting into loopback or
  // ORCHIDv2 still refuses them because the reserved table runs first.
  const optedIn = addressPolicy(["127.0.0.1/32", "::1/128", "169.254.0.0/16", "2001:20::/28"], []);
  for (const ip of ["127.0.0.1", "::1", "169.254.169.254", "2001:20::1"]) expect(optedIn(ip), ip).toBe(false);
});

it("admits only listed private addresses on an https endpoint while the offline profile is on", () => {
  // The same https policy admits public addresses with the profile off (the test above): offline, none of them, nor a
  // private address the operator did not list.
  vi.stubEnv("AGENT_CORE_OFFLINE", "true");
  try {
    const allowed = addressPolicy(["10.0.0.0/8"], []);
    for (const ip of ["8.8.8.8", "2606:4700::1111", "::ffff:8.8.8.8", "192.168.1.5"]) expect(allowed(ip), ip).toBe(false);
    expect(allowed("10.1.2.3")).toBe(true);
  } finally { vi.unstubAllEnvs(); }
});

it("destroys the socket before undici onRequestStart when a grant dies during the TCP/TLS handshake", async () => {
  let dialGrant = true;
  let frameCurrentCalls = 0;
  let handshakeSeen = false;
  const start = received;
  const revokeOnConnect = () => {
    handshakeSeen = true;
    dialGrant = false;
  };
  fixture.server.once("connection", revokeOnConnect);
  const signal = AbortSignal.timeout(3000);
  const wire = fixtureWire(fixture.origin + "/mcp", fixture.ca.toString(), signal, () => () => {
    if (!dialGrant) throw new Error("revoked-in-tls");
  }, true, "post-tls");
  try {
    // Keep frame.current distinct from the dial-side check so only address.ts's
    // post-TLS socket check can stop this request with DialRefusal("grant-revoked")
    // before undici hands the socket to onRequestStart.
    const error: unknown = await fixturePost(wire, {
      attemptId: "post-tls", endpoint: fixture.origin + "/mcp", operation: "mcp-list",
      body: "{}", protocol: null, signal,
      current() { frameCurrentCalls++; },
    }).catch((e: unknown) => e);
    expect(handshakeSeen).toBe(true);
    expect(error).toBeInstanceOf(DialRefusal);
    expect((error as Error).message).toBe("grant-revoked");
    expect(frameCurrentCalls).toBe(0);
    expect(received - start).toBe(0);
  } finally {
    fixture.server.off("connection", revokeOnConnect);
    await wire.close();
  }
});

it("a revoked grant wins while the socket is waiting for DNS", async () => {
  const entry: Destination = { id: "records", generation: 1, agents: ["seat-one"],
    mcp: { origin: fixture.origin.replace("127.0.0.1", "localhost"), path: "/mcp" }, privateRanges: [], identity: "anonymous" };
  let current = true;
  let checks = 0;
  const lookupStarted = deferred<undefined>();
  const open = (signal: AbortSignal, check: () => () => void) => fixtureWire(entry.mcp.origin + "/mcp", fixture.ca.toString(), signal, check, false);
  let check = () => {
    if (++checks === 2) lookupStarted.resolve(undefined);
    if (!current) throw new Error("revoked");
  };
  const handle = open(AbortSignal.timeout(3000), () => check);
  const sibling = open(AbortSignal.timeout(3000), () => () => { if (!fixture.server.listening) throw new Error("fixture closed"); });
  const start = received;
  try {
    const pending = fixturePost(handle, { attemptId: "fixture", endpoint: entry.mcp.origin + "/mcp", operation: "mcp-list", body: "{}", protocol: null, signal: AbortSignal.timeout(3000), current() { /* Inert fixture grant. */ } });
    await Promise.race([lookupStarted.promise, pending.then(() => { throw new Error("fixture DNS lookup never started"); })]);
    const second = fixturePost(sibling, { attemptId: "fixture", endpoint: entry.mcp.origin + "/mcp", operation: "mcp-list", body: "{}", protocol: null, signal: AbortSignal.timeout(3000), current() { /* Inert fixture grant. */ } });
    current = false;
    // A later frame has its own valid check while the older DNS lookup finishes.
    check = () => { if (!fixture.server.listening) throw new Error(); };
    await Promise.all([expect(pending).rejects.toThrow("grant-revoked"), expect(second).rejects.toThrow("address-refused")]);
    expect(checks).toBeGreaterThan(0);
    expect(received).toBe(start);
  } finally { await Promise.all([handle.close(), sibling.close()]); }
});

it("limits a single attempt to three dials, and starts the sibling's budget independently", async () => {
  const entry: Destination = { id: "records", generation: 1, agents: ["seat-one"],
    mcp: { origin: fixture.origin.replace("127.0.0.1", "localhost"), path: "/mcp" }, privateRanges: [], identity: "anonymous" };
  const open = (signal: AbortSignal, check: () => () => void) => fixtureWire(entry.mcp.origin + "/mcp", fixture.ca.toString(), signal, check, false);
  const signal = AbortSignal.timeout(5000);
  const first = open(signal, () => () => { signal.throwIfAborted(); });
  const sibling = open(signal, () => () => { signal.throwIfAborted(); });
  const read = (wire: typeof first) => fixturePost(wire, { attemptId: "fixture", endpoint: entry.mcp.origin + "/mcp", operation: "mcp-list", body: "{}", protocol: null, signal: AbortSignal.timeout(3000), current() { /* Inert fixture grant. */ } });
  try {
    for (let count = 0; count < 3; count++) await expect(read(first)).rejects.toThrow("address-refused");
    await expect(read(first)).rejects.toThrow("dial-limit");
    await expect(read(sibling)).rejects.toThrow("address-refused");
  } finally { await Promise.all([first.close(), sibling.close()]); }
});

it("refuses a foreign token even with a genuine open wire and the complete request binding", async () => {
  const start = received;
  const endpoint = fixture.origin + "/mcp", signal = AbortSignal.timeout(3000);
  const wire = fixtureWire(endpoint, fixture.ca.toString(), signal);
  respond = res => { res.writeHead(202).end(); };
  const frame = { attemptId: "fixture", endpoint, operation: "mcp-list" as const, body: "{}", protocol: null,
    signal, current() { signal.throwIfAborted(); } };
  try {
    const error: unknown = await Promise.resolve().then(() => post(Symbol(), wire, frame)).catch((e: unknown) => e);
    expect(received - start).toBe(0);
    expect(error).toEqual(new Error("operation-refused"));
    await fixturePost(wire, frame);
    expect(received - start).toBe(1);
  } finally { await wire.close(); }
});
