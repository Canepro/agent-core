import { type AddressInfo, connect, createServer, type Server } from "node:net";
import { afterEach, expect, it } from "vitest";
import { type GateArgument, parseGateArgument } from "./argument.ts";
import { createGate } from "./gate.ts";

// ADR 0081 T2: the gate on loopback in front of a fake Smokescreen, which answers CONNECT (403 for `denied.` names)
// and echoes the tunnel. A regression that lets a refused request or a bad ClientHello reach the upstream, or that
// stops a good tunnel or the allowance, breaks a row here.

interface Upstream { target: string; received: Buffer[]; closed: Promise<unknown> }
const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function start(overrides: Partial<GateArgument> = {}) {
  const upstreams: Upstream[] = [];
  const smokescreen = createServer((socket) => {
    const upstream: Upstream = { target: "", received: [], closed: new Promise((resolve) => socket.on("close", resolve)) };
    upstreams.push(upstream);
    let head = "";
    socket.on("error", () => undefined).on("data", (chunk: Buffer) => {
      if (upstream.target !== "") { upstream.received.push(chunk); socket.write(chunk); return; }
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      upstream.target = /^CONNECT (\S+) /.exec(head)?.[1] ?? "?";
      socket.write(upstream.target.startsWith("denied.") ? "HTTP/1.1 403 Forbidden\r\n\r\n" : "HTTP/1.1 200 Connection established\r\n\r\n");
    });
  });
  const argument = parseGateArgument(JSON.stringify({
    mode: "allow-list", hosts: ["*.cdn.example.com", "site.example.com"], ports: [443, 8443], resolvers: ["192.0.2.53:53"],
    denyCidrs: [], privateZones: ["corp.lan"], upstreamSubnet: "172.31.0.0/24", allowance: { outBytes: 1 << 20, inBytes: 1 << 20 }, ...overrides,
  }));
  if (argument === undefined) throw new Error("fixture argument refused");
  const port = await listen(createGate(argument, await listen(smokescreen)));
  return { port, upstreams };
}

// Every answer and close must come well inside the gate's 5-second reads, so a gate that rejects only by timing out
// fails here rather than passing late.
const deadlineMs = 2000;

/** Sends the first part, then one more part each time the gate answers; returns everything read until close or `until`. */
async function session(port: number, parts: (string | Buffer)[], until?: string, from?: string): Promise<string> {
  const socket = connect({ port, host: "127.0.0.1", localAddress: from });
  let seen = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`the gate neither closed nor answered within ${deadlineMs} ms`)); }, deadlineMs);
    const done = () => { clearTimeout(timer); socket.destroy(); resolve(seen); };
    socket.on("error", () => undefined).on("close", done).on("data", (chunk: Buffer) => {
      seen += chunk.toString("latin1");
      const next = parts.shift();
      if (until !== undefined && seen.includes(until)) done();
      else if (next !== undefined) socket.write(next);
    });
    socket.write(parts.shift() ?? "");
  });
}

const connectTo = (target: string) => `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`;
const ok = "HTTP/1.1 200 Connection established\r\n\r\n";
const u16 = (value: number) => Buffer.from([value >> 8, value & 0xff]);
const vector = (bytes: Buffer) => Buffer.concat([u16(bytes.length), bytes]);

/** A TLS record holding one handshake message, by default a ClientHello for site.example.com; `size` pads it to that length. */
function hello({ names = ["site.example.com"], extensions = [] as number[], type = 1, split = false, size = 0 } = {}): Buffer {
  const list = Buffer.concat(names.map((name) => Buffer.concat([Buffer.from([0]), vector(Buffer.from(name))])));
  const sni = names.length > 0 ? [Buffer.concat([u16(0), vector(vector(list))])] : [];
  const others = extensions.map((extension) => Buffer.concat([u16(extension), vector(Buffer.from([0, 0]))]));
  const build = (padding: Buffer[]) => {
    const body = Buffer.concat([u16(0x0303), Buffer.alloc(32), Buffer.from([0]), vector(u16(0x1301)), Buffer.from([1, 0]), vector(Buffer.concat([...sni, ...others, ...padding]))]);
    return Buffer.concat([Buffer.from([type, 0, body.length >> 8, body.length & 0xff]), split ? body.subarray(0, 20) : body]);
  };
  const short = build([]);
  // The padding extension (0x0015) takes 4 header bytes plus its content.
  const message = size > 0 ? build([Buffer.concat([u16(0x0015), vector(Buffer.alloc(size - short.length - 4))])]) : short;
  return Buffer.concat([Buffer.from([0x16, 3, 1]), u16(message.length), message]);
}

it.each([
  ["GET http://site.example.com/ HTTP/1.1\r\nHost: site.example.com\r\n\r\n", "plain-http"],
  [connectTo("site.example.com:25"), "port"],
  [connectTo("10.0.0.1:443"), "literal"],
  [connectTo("[::1]:443"), "literal"],
  [connectTo("metadata.internal:443"), "name"],
  [connectTo("build.corp.lan:443"), "name"],
  [connectTo("other.example.com:443"), "not-listed"],
  [connectTo("denied.cdn.example.com:443"), "destination"],
])("refuses %j before any tunnel as %s", async (request, reason) => {
  const { port, upstreams } = await start();
  expect(await session(port, [request])).toMatch(new RegExp(`^HTTP/1\\.1 403 [\\s\\S]*\\r\\n\\r\\negress-refused: ${reason}\\n$`));
  expect(upstreams.flatMap((one) => one.received)).toEqual([]);
});

const site = "site.example.com";
it.each([
  ["no server name", hello({ names: [] }), site],
  ["another server name", hello({ names: ["other.example.com"] }), site],
  ["two server names", hello({ names: [site, site] }), site],
  ["Encrypted Client Hello", hello({ extensions: [0xfe0d] }), site],
  ["the encrypted-SNI draft", hello({ extensions: [0xffce] }), site],
  ["a handshake that is not a ClientHello", hello({ type: 2 }), site],
  ["a ClientHello split across records", hello({ split: true }), site],
  ["a repeated extension type", hello({ extensions: [0x002b, 0x002b] }), site],
  // U+212A KELVIN SIGN lowercases to an ASCII "k".
  ["a non-ASCII server name that lowercases into the host", hello({ names: ["\u212Ait.cdn.example.com"] }), "kit.cdn.example.com"],
])("closes the tunnel on %s and the upstream gets no byte", async (_case, record, host) => {
  const { port, upstreams } = await start();
  expect(await session(port, [connectTo(`${host}:443`), record])).toBe(ok);
  await upstreams[0]?.closed;
  expect(upstreams.map((one) => [one.target, one.received.length])).toEqual([[`${host}:443`, 0]]);
});

it("replays the ClientHello, passes bytes both ways, and opens an added port on that port", async () => {
  const { port, upstreams } = await start();
  const seen = await session(port, [connectTo("site.example.com:8443"), Buffer.concat([hello(), Buffer.from("ping")])], "ping");
  expect(seen.startsWith(ok + hello().toString("latin1"))).toBe(true);
  expect(upstreams[0]?.target).toBe("site.example.com:8443");
  expect(Buffer.concat(upstreams[0]?.received ?? []).subarray(0, hello().length)).toEqual(hello());
});

it.each([{ size: 16384, passes: true }, { size: 16385, passes: false }])("bounds the first record at 16 KiB: $size bytes in one chunk, passes $passes", async ({ size, passes }) => {
  const { port, upstreams } = await start();
  const record = hello({ size });
  expect(record.readUInt16BE(3)).toBe(size);
  const seen = await session(port, [connectTo("site.example.com:443"), Buffer.concat([record, Buffer.from("ping")])], passes ? "ping" : undefined);
  if (!passes) await upstreams[0]?.closed;
  expect(seen === ok).toBe(!passes);
  expect(Buffer.concat(upstreams[0]?.received ?? []).subarray(0, record.length).equals(record)).toBe(passes);
});

it("closes every tunnel once the allowance is used, then refuses as cap", async () => {
  const { port, upstreams } = await start({ allowance: { outBytes: hello().length + 4, inBytes: 1 << 20 } });
  await session(port, [connectTo("site.example.com:443"), hello(), Buffer.alloc(64, 1)]);
  await upstreams[0]?.closed;
  expect(Buffer.concat(upstreams[0]?.received ?? [])).toEqual(hello());
  expect(await session(port, [connectTo("site.example.com:443")])).toMatch(/egress-refused: cap\n$/);
});

// The gate listens on 127.0.0.1; the box connects from 127.0.0.2, so each row puts only one end on the upstream network.
it.each([["the gate's own address", "127.0.0.1/32"], ["the sender's address", "127.0.0.2/32"]])(
  "drops a connection with %s on the upstream network", async (_end, upstreamSubnet) => {
    const { port, upstreams } = await start({ upstreamSubnet });
    expect(await session(port, [connectTo("site.example.com:443")], undefined, "127.0.0.2")).toBe("");
    expect(upstreams).toEqual([]);
  });

it("closes a refused connection although the box keeps sending", async () => {
  const { port } = await start();
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  let seen = "";
  socket.on("error", () => undefined).on("data", (chunk: Buffer) => { seen += chunk.toString("latin1"); });
  const trickle = setInterval(() => socket.write("x"), 100);
  socket.write("GET / HTTP/1.1\r\n\r\n");
  const closed = await new Promise<boolean>((resolve) => {
    socket.on("close", () => { resolve(true); });
    setTimeout(() => { resolve(false); }, deadlineMs);
  });
  clearInterval(trickle);
  socket.destroy();
  expect([closed, seen.endsWith("egress-refused: plain-http\n")]).toEqual([true, true]);
});

it("destroys a connection past twice the tunnel cap before reading it", async () => {
  const { port } = await start({ tunnels: 1 });
  const idle = [connect(port, "127.0.0.1"), connect(port, "127.0.0.1")];
  for (const socket of idle) socket.on("error", () => undefined);
  await Promise.all(idle.map((socket) => new Promise((resolve) => socket.once("connect", resolve))));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(await session(port, [connectTo("site.example.com:443")])).toBe("");
  for (const socket of idle) socket.destroy();
});
