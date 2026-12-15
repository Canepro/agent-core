import { createHmac } from "node:crypto";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { connect, createServer, isIP, isIPv4, type Server, type Socket } from "node:net";
import { pipeline, Transform } from "node:stream";
import { canonicalHost, hostListed } from "../workspace/egress-policy.ts";
import { type GateArgument, subnet } from "./argument.ts";

// ADR 0081 section 3: the gate a box's proxy setting names, in front of Smokescreen on loopback. It refuses what
// Smokescreen cannot check (plain HTTP, ports, names, the TLS server name, Encrypted Client Hello) and closes tunnels
// at the conversation's caps. It never resolves a name and writes no log: a box sees a fixed refusal or a close.

const headBytes = 8192;
const recordBytes = 16384;
const readMs = 5000;
// Smokescreen gives up connecting after 10 seconds and then answers, so its answer comes within this.
const upstreamMs = 15_000;
const established = "HTTP/1.1 200 Connection established\r\n\r\n";
type Refusal = "plain-http" | "port" | "literal" | "name" | "not-listed" | "destination" | "cap";

function refuse(client: Socket, reason: Refusal): void {
  const body = `egress-refused: ${reason}\n`;
  // Closed once the answer is flushed, so a box that keeps sending cannot hold a refused socket open.
  client.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`, () => client.destroy());
}

const headComplete = (data: Buffer) => { const end = data.indexOf("\r\n\r\n"); return end >= 0 && end + 4 <= headBytes; };
// Whole once the first record is in, or once its header claims more than a TLS record may hold, which helloName
// refuses before parsing; bytes after the record never count toward the limit.
const recordComplete = (data: Buffer) => data.length >= 5 && (data.readUInt16BE(3) > recordBytes || data.length >= 5 + data.readUInt16BE(3));

/** Reads until `complete` holds, within `max` bytes and `ms`; undefined on overflow, timeout or close. */
function collect(socket: Socket, first: Buffer, max: number, ms: number, complete: (data: Buffer) => boolean): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    let data = first;
    const finish = (value?: Buffer) => { clearTimeout(timer); socket.off("data", take).off("end", stop).off("close", stop).pause(); resolve(value); };
    const stop = () => { finish(); };
    const take = (chunk: Buffer) => { data = Buffer.concat([data, chunk]); if (complete(data)) finish(data); else if (data.length > max) finish(); };
    const timer = setTimeout(stop, ms);
    // A socket an earlier read paused stays paused when a listener is added, so it is resumed here.
    socket.on("data", take).on("end", stop).on("close", stop).resume();
    if (complete(data)) finish(data);
  });
}

/**
 * The one server name of the ClientHello that fills the first TLS record, lowercased, or undefined: the only parser of
 * untrusted bytes here. It refuses a name with any byte above 0x7f before decoding it, so no Unicode character can
 * lowercase into a listed host. It never reads past a length it checked, never joins records, and refuses a repeated
 * extension, any name count but one, and Encrypted Client Hello (0xfe0d, and 0xffce from the encrypted-SNI draft).
 */
function helloName(data: Buffer): string | undefined {
  const cursor = (bytes: Buffer) => {
    let at = 0;
    const take = (size: number) => {
      if (at + size > bytes.length) throw new RangeError("short");
      at += size;
      return bytes.subarray(at - size, at);
    };
    const vector = (size: number) => take(take(size).readUIntBE(0, size));
    return { take, vector, done: () => at === bytes.length };
  };
  try {
    const record = cursor(data);
    if (record.take(3)[0] !== 0x16 || data.readUInt16BE(3) > recordBytes) return undefined;
    const message = cursor(record.vector(2));
    if (message.take(1)[0] !== 0x01) return undefined;
    const body = cursor(message.vector(3));
    // Version and random, then the session id, cipher suites and compression methods.
    body.take(34); body.vector(1); body.vector(2); body.vector(1);
    const extensions = cursor(body.vector(2));
    if (!body.done() || !message.done()) return undefined;
    const seen = new Set<number>();
    const names: string[] = [];
    while (!extensions.done()) {
      const type = extensions.take(2).readUInt16BE(0);
      const content = extensions.vector(2);
      if (seen.has(type) || type === 0xfe0d || type === 0xffce) return undefined;
      seen.add(type);
      if (type !== 0) continue;
      const outer = cursor(content);
      const list = cursor(outer.vector(2));
      if (!outer.done()) return undefined;
      while (!list.done()) {
        if (list.take(1)[0] !== 0) return undefined;
        const name = list.vector(2);
        if (name.some((byte) => byte > 0x7f)) return undefined;
        names.push(name.toString().toLowerCase());
      }
    }
    return names.length === 1 ? names[0] : undefined;
  } catch {
    return undefined;
  }
}

/** A CONNECT through Smokescreen on loopback, or undefined when it refuses, fails or answers late. */
function openUpstream(port: number, target: string): Promise<Socket | undefined> {
  return new Promise((resolve) => {
    const upstream = connect(port, "127.0.0.1");
    upstream.on("error", () => { resolve(undefined); }).once("connect", () => {
      upstream.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      void collect(upstream, Buffer.alloc(0), headBytes, upstreamMs, headComplete).then((head) => {
        const text = head?.toString() ?? "";
        const accepted = /^HTTP\/1\.[01] 200 /.test(text) && text.indexOf("\r\n\r\n") + 4 === text.length;
        if (!accepted) upstream.destroy();
        resolve(accepted ? upstream : undefined);
      });
    });
  });
}

/** The gate for one conversation, with its own caps; `smokescreenPort` is Smokescreen's port on 127.0.0.1. `bytes`
 *  answers what its tunnels carried so far, the count its allowance is charged against. */
export function createGate(argument: GateArgument, smokescreenPort: number): Server & { bytes(): { out: number; in: number } } {
  const upstreamNetwork = subnet(argument.upstreamSubnet);
  const open = new Set<[Socket, Socket]>();
  const attempts: number[] = [];
  const used = { out: 0, in: 0 };
  // CONNECTs waiting on Smokescreen count as open, so a burst cannot pass the tunnel cap before any of them connects.
  let pending = 0;
  // Connections with no tunnel yet, held at twice the tunnel cap so idle or refused ones cannot exhaust descriptors.
  let unopened = 0;
  const over = () => used.out > argument.allowance.outBytes || used.in > argument.allowance.inBytes;
  const spent = () => used.out >= argument.allowance.outBytes || used.in >= argument.allowance.inBytes;

  const meter = (direction: "out" | "in") => new Transform({
    transform(chunk: Buffer, _encoding, done) {
      used[direction] += chunk.length;
      if (!over()) { done(null, chunk); return; }
      for (const pair of open) for (const socket of pair) socket.destroy();
      done(new Error("allowance used"));
    },
  });

  const verdict = (method: string, target: string): Refusal | { host: string; port: number } => {
    if (method !== "CONNECT") return "plain-http";
    const split = /^(.*):(\d{1,5})$/.exec(target);
    const host = split?.[1] ?? target;
    if (host.startsWith("[") || isIP(host) !== 0) return "literal";
    const port = Number(split?.[2]);
    if (!argument.ports.includes(port)) return "port";
    const canonical = canonicalHost(host);
    if (canonical === undefined || argument.privateZones.some((zone) => canonical === zone || canonical.endsWith(`.${zone}`))) return "name";
    if (argument.mode === "allow-list" && !hostListed(canonical, argument.hosts)) return "not-listed";
    return open.size + pending >= argument.tunnels || attempts.length > argument.attemptsPerMinute || spent() ? "cap" : { host: canonical, port };
  };

  async function handle(client: Socket): Promise<void> {
    // Either end on the upstream network (it arrived from there, or is addressed to the gate's address there) drops it.
    const ends = [client.localAddress, client.remoteAddress].map((address) => (address ?? "").replace(/^::ffff:/, ""));
    if (ends.some((address) => !isIPv4(address) || upstreamNetwork.check(address, "ipv4")) || unopened >= 2 * argument.tunnels) {
      client.destroy();
      return;
    }
    let waiting = true;
    const release = () => { if (waiting) unopened -= 1; waiting = false; };
    unopened += 1;
    client.once("close", release);
    const now = Date.now();
    while ((attempts[0] ?? now) <= now - 60_000) attempts.shift();
    attempts.push(now);
    client.setTimeout(argument.idleSeconds * 1000, () => client.destroy());
    const head = await collect(client, Buffer.alloc(0), headBytes, readMs, headComplete);
    if (head === undefined) { client.destroy(); return; }
    const line = /^(\S+) (\S+) HTTP\/1\.[01]\r\n/.exec(head.toString());
    const decided = line === null ? "plain-http" : verdict(line[1] ?? "", line[2] ?? "");
    if (typeof decided === "string") { refuse(client, decided); return; }
    pending += 1;
    const upstream = await openUpstream(smokescreenPort, `${decided.host}:${decided.port}`);
    pending -= 1;
    if (upstream === undefined) { refuse(client, "destination"); return; }
    const pair: [Socket, Socket] = [client, upstream];
    const close = () => { open.delete(pair); client.destroy(); upstream.destroy(); };
    open.add(pair);
    client.on("close", close);
    upstream.on("close", close);
    if (client.destroyed) { close(); return; }
    client.write(established);
    const first = await collect(client, head.subarray(head.indexOf("\r\n\r\n") + 4), recordBytes + 5, readMs, recordComplete);
    if (first === undefined || helloName(first) !== decided.host) { close(); return; }
    // The checked bytes go back in front of the stream, so Smokescreen's tunnel gets them first and they are charged.
    client.unshift(first);
    release();
    pipeline(client, meter("out"), upstream, close);
    pipeline(upstream, meter("in"), client, close);
  }

  const server = createServer((client) => {
    client.on("error", () => undefined);
    handle(client).catch(() => client.destroy());
  });
  return Object.assign(server, { bytes: () => ({ ...used }) });
}

/** The header carrying a stats answer's HMAC over `${nonce}\n${out}\n${in}` with the gate's stats key. */
export const statsSignatureHeader = "x-gate-signature";
export const statsSignature = (key: string, nonce: string, bytes: { out: number; in: number }): string =>
  createHmac("sha256", Buffer.from(key, "hex")).update(`${nonce}\n${String(bytes.out)}\n${String(bytes.in)}`).digest("hex");

/**
 * The byte counts on Kubernetes (ADR 0081 section 11 amendment): `GET /bytes?nonce=<32 hex>` answers the counts and their
 * HMAC under the key the runner gave this gate alone, so a read from another gate (an IP reused) fails the runner's check.
 */
export function createStats(key: string, bytes: () => { out: number; in: number }): HttpServer {
  return createHttpServer((req, res) => {
    const nonce = /^\/bytes\?nonce=([0-9a-f]{32})$/.exec(req.url ?? "")?.[1];
    if (req.method !== "GET" || nonce === undefined) { res.writeHead(404).end(); return; }
    const now = bytes();
    res.writeHead(200, { "content-type": "application/json", [statsSignatureHeader]: statsSignature(key, nonce, now) }).end(JSON.stringify(now));
  });
}
