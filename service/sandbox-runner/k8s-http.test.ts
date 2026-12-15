import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import dns from "node:dns";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { ClientRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, createServer as createNetServer, getDefaultAutoSelectFamily, type Server as NetServer, setDefaultAutoSelectFamily, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, Server as TlsServer } from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { currentMatcher } from "../secrets/registered.ts";
import { K8sError, k8sHttp, type K8sHttpOptions } from "./k8s-http.ts";

// The runner's Kubernetes client against a local TLS server: which certificates it trusts, how a hung server is cut
// off, and that its ServiceAccount token never leaves except in the Authorization header. Every key and certificate
// is made by openssl for this run in a temporary folder; the tokens are synthetic.

let dir = "";
const pem = (name: string) => readFileSync(join(dir, name));
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });

/** A CA, and a server certificate it signs for `san`. */
function issue(ca: string, name: string, san: string): void {
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${ca}`, "-keyout", `${ca}.key`, "-out", `${ca}.crt`);
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${name}`, "-keyout", `${name}.key`, "-out", `${name}.csr`);
  writeFileSync(join(dir, `${name}.ext`), `subjectAltName=${san}\n`);
  openssl("x509", "-req", "-in", `${name}.csr`, "-CA", `${ca}.crt`, "-CAkey", `${ca}.key`, "-CAcreateserial", "-days", "1", "-extfile", `${name}.ext`, "-out", `${name}.crt`);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "k8s-http-"));
  issue("ca", "ip", "IP:127.0.0.1,IP:::1");
  issue("ca2", "local", "DNS:localhost");
  issue("ca3", "named", "DNS:api.invalid");
  issue("other", "stranger", "IP:127.0.0.1");
  writeFileSync(join(dir, "token"), "synthetic-k8s-token-first-0123456789\n");
}, 60_000); // eight RSA keys: past the default hook limit when other test files share the CPU
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

// On a TLS or HTTPS server, "connection" is the transport already owned by TLS. Close the secure
// socket instead. Failed handshakes stay with the server, whose close waits for them to drain.
const servers = new Map<NetServer, Set<Socket>>();
function held<T extends NetServer>(server: T): T {
  const sockets = new Set<Socket>();
  server.on(server instanceof TlsServer ? "secureConnection" : "connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => { sockets.delete(socket); });
  });
  servers.set(server, sockets);
  return server;
}
afterEach(async () => {
  vi.useRealTimers();
  delete process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
  const open = [...servers];
  servers.clear();
  await Promise.all(open.map(async ([server, sockets]) => {
    const closed = new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    await Promise.all([...sockets].map((socket) => new Promise<void>((resolve) => {
      socket.once("close", resolve);
      socket.destroy();
    })));
    await closed;
  }));
});

interface Seen { authorization: string | undefined; path: string | undefined }
/** An API server with `cert`, answering `status` with `body` (default: an empty item list). */
async function api(cert: string, host = "127.0.0.1", status = 200, body: (seen: Seen) => string = () => JSON.stringify({ items: [] }), headers: Record<string, string> = {}) {
  const seen: Seen[] = [];
  const server = held(createHttpsServer({ key: pem(`${cert}.key`), cert: pem(`${cert}.crt`) }, (req, res) => {
    const one = { authorization: req.headers.authorization, path: req.url };
    seen.push(one);
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(body(one));
  }));
  await new Promise<void>((resolve) => { server.listen(0, host, resolve); });
  return { seen, port: (server.address() as AddressInfo).port };
}
const options = (port: number, ca: string, overrides: Partial<K8sHttpOptions> = {}): K8sHttpOptions => ({
  apiHost: "127.0.0.1", apiPort: port, caFile: join(dir, `${ca}.crt`), tokenFile: join(dir, "token"), namespace: "agents", admissionPolicy: "box-policy", ...overrides,
});

describe("which API server the client trusts", () => {
  it("starts one HTTPS request only after TCP has selected the peer for a host name", async () => {
    // While connect is pending Node can replace the TCP handle to try another address. A TLS socket
    // wrapped around the first handle cannot follow it. Observe the peer when HTTP hands off the bytes.
    const server = await api("local");
    const client = await k8sHttp(options(server.port, "ca2", { apiHost: "localhost" }));
    const starts = channel("http.client.request.start");
    const peers: (number | undefined)[] = [];
    const observe = (event: unknown) => {
      if (event && typeof event === "object" && "request" in event && event.request instanceof ClientRequest) {
        peers.push(event.request.socket?.remotePort);
      }
    };
    starts.subscribe(observe);
    try {
      await client.createJob({ metadata: { name: "box-synthetic" } });
    } finally {
      starts.unsubscribe(observe);
    }
    expect(peers).toEqual([server.port]);
    expect(server.seen).toHaveLength(1);
  });

  it("wraps TLS around the TCP handle that connected after the first address of a name is refused", async () => {
    // The name has two addresses: ::1, where nothing listens on this port, then the server on 127.0.0.1. With family
    // autoselection Node closes the refused TCP handle and dials the next address on a new one, under the same socket.
    // When the TCP socket connects, the TLS socket must report the same peer: a TLS socket wrapped around the first
    // handle stays bound to that closed handle and has no peer.
    const server = await api("named");
    const client = await k8sHttp(options(server.port, "ca3", { apiHost: "api.invalid" }));
    const lookup = dns.lookup;
    const autoSelect = getDefaultAutoSelectFamily();
    const dials = channel("net.client.socket");
    const starts = channel("http.client.request.start");
    const requests: ClientRequest[] = [];
    let tcp: Socket | undefined;
    let observed: (value: [number | undefined, number | undefined]) => void = () => undefined;
    const peers = new Promise<[number | undefined, number | undefined]>((resolve) => { observed = resolve; });
    const onDial = (event: unknown) => {
      const socket = (event as { socket: Socket }).socket;
      tcp = socket;
      socket.once("connect", () => {
        const early = requests[0]?.socket;
        if (early) {
          // TLS was wrapped before TCP connected. Its own connect handler runs after this one and starts the handshake
          // on its handle, so a TLS socket left on the closed first handle is destroyed here and reported below.
          observed([socket.remotePort, early.remotePort]);
          if (early.remotePort === undefined) early.destroy();
          return;
        }
        // Read once this tick's connect handlers and the request's socket hand-off have run.
        process.nextTick(() => { observed([socket.remotePort, requests[0]?.socket?.remotePort]); });
      });
    };
    const onStart = (event: unknown) => { if (event && typeof event === "object" && "request" in event && event.request instanceof ClientRequest) requests.push(event.request); };
    const stop = new AbortController();
    setDefaultAutoSelectFamily(true);
    (dns as { lookup: unknown }).lookup = (host: string, opts: unknown, done: (error: Error | null, addresses: dns.LookupAddress[]) => void) => {
      if (host !== "api.invalid") { (lookup as (...args: unknown[]) => void)(host, opts, done); return; }
      setImmediate(() => { done(null, [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }]); });
    };
    let stalled: NodeJS.Timeout | undefined;
    dials.subscribe(onDial);
    starts.subscribe(onStart);
    try {
      const call = client.createJob({ metadata: { name: "box-synthetic" } }, stop.signal);
      // The peers settle only on connect. A call that ends before it, or never connects, fails the test here, so the
      // finally block below always restores the lookup, autoselection and observers for the tests after this one.
      const early = call.then(
        () => { throw new Error("the call answered before TCP connected"); },
        (error: unknown) => { throw new Error(`the call failed before TCP connected: ${(error as Error).message}`, { cause: error }); },
      );
      early.catch(() => undefined);
      const limit = new Promise<never>((_resolve, reject) => { stalled = setTimeout(() => { reject(new Error("TCP did not connect within 3 s")); }, 3000); });
      expect(await Promise.race([peers, early, limit])).toEqual([server.port, server.port]);
      expect(tcp?.autoSelectFamilyAttemptedAddresses).toEqual([`::1:${String(server.port)}`, `127.0.0.1:${String(server.port)}`]);
      expect(await call).toEqual({ items: [] });
      expect(requests).toHaveLength(1);
      expect(server.seen).toHaveLength(1);
    } finally {
      clearTimeout(stalled);
      stop.abort();
      dials.unsubscribe(onDial);
      starts.unsubscribe(onStart);
      dns.lookup = lookup;
      setDefaultAutoSelectFamily(autoSelect);
    }
  });

  it("checks an IP host against the certificate's IP SAN and a name against its DNS SAN, with no way to turn it off", async () => {
    const warnings: string[] = [];
    const untrusted: Seen[][] = [];
    const onWarning = (warning: Error) => { warnings.push(warning.name + String((warning as { code?: unknown }).code)); };
    process.on("warning", onWarning);
    try {
      const ip = await api("ip");
      expect(await (await k8sHttp(options(ip.port, "ca"))).listJobs("a=b")).toEqual([]);
      const v6 = await api("ip", "::1");
      expect(await (await k8sHttp(options(v6.port, "ca", { apiHost: "::1" }))).listJobs("a=b")).toEqual([]);
      const local = await api("local");
      expect(await (await k8sHttp(options(local.port, "ca2", { apiHost: "localhost" }))).listJobs("a=b")).toEqual([]);
      const refusals: [string, () => Promise<unknown>][] = [
        ["a localhost-only certificate for an IP host", () => k8sHttp(options(local.port, "ca2")).then((client) => client.listJobs("a=b"))],
        ["a name the certificate does not hold", () => api("named").then(async (named) => (await k8sHttp(options(named.port, "ca3", { apiHost: "localhost" }))).listJobs("a=b"))],
        ["another CA", () => api("stranger").then(async (stranger) => { untrusted.push(stranger.seen); return (await k8sHttp(options(stranger.port, "ca"))).listJobs("a=b"); })],
      ];
      for (const [name, call] of refusals) await expect(call(), name).rejects.toBeInstanceOf(K8sError);
      process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0";
      const stranger = await api("stranger");
      untrusted.push(stranger.seen);
      await expect((await k8sHttp(options(stranger.port, "ca"))).listJobs("a=b")).rejects.toBeInstanceOf(K8sError);
      // The TLS handshake failed before any request: the untrusted server never got the token.
      expect(untrusted).toEqual([[], []]);
      await expect(k8sHttp(options(ip.port, "ca", { apiHost: "" }))).rejects.toBeInstanceOf(K8sError);
      expect(warnings.filter((one) => one.includes("DEP0123"))).toEqual([]);
    } finally {
      process.off("warning", onWarning);
    }
  });
});

describe("a hung API server", () => {
  // Regression: a server that took the connection and never answered held a command until the engine gave up.
  it("is cut off after 10 s with a TCP reset under TLS, and the client keeps working", async () => {
    const resets: string[] = [];
    let got: () => void = () => undefined;
    const arrived = new Promise<void>((resolve) => { got = resolve; });
    const hung = held(createTlsServer({ key: pem("ip.key"), cert: pem("ip.crt") }, (socket: Socket) => {
      socket.on("data", () => { got(); });
      socket.on("error", (error: NodeJS.ErrnoException) => { resets.push(String(error.code)); });
    }));
    await new Promise<void>((resolve) => { hung.listen(0, "127.0.0.1", resolve); });
    const client = await k8sHttp(options((hung.address() as AddressInfo).port, "ca"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const call = client.createJob({ metadata: { name: "box-synthetic" } }).catch((error: unknown) => error);
    await arrived;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await call).toMatchObject({ message: "timeout" });
    vi.useRealTimers();
    await vi.waitFor(() => { expect(resets).toContain("ECONNRESET"); }, { timeout: 5000 });
    const ok = await api("ip");
    expect(await (await k8sHttp(options(ok.port, "ca"))).listJobs("a=b")).toEqual([]);
  });

  // Regression: cut dropped the request first, which closed the TCP socket under TLS plainly, so the reset it sent next
  // found no socket and the server saw an ordinary close. This server speaks TLS 1.2, which sends nothing after the
  // handshake, so no unread data on the client can make the kernel reset the connection by itself: a reset is cut's.
  it("resets the TCP connection when the caller's budget or the 10 s deadline cuts a call in flight", async () => {
    for (const cause of ["budget", "deadline"] as const) {
      const seen: string[] = [];
      let got: () => void = () => undefined;
      const arrived = new Promise<void>((resolve) => { got = resolve; });
      const server = held(createTlsServer({ key: pem("ip.key"), cert: pem("ip.crt"), maxVersion: "TLSv1.2" }, (socket: Socket) => {
        socket.on("data", () => { got(); });
        socket.on("error", (error: NodeJS.ErrnoException) => { seen.push(String(error.code)); });
        socket.on("close", () => { seen.push("close"); });
      }));
      await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
      const client = await k8sHttp(options((server.address() as AddressInfo).port, "ca"));
      const caller = new AbortController();
      if (cause === "deadline") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const call = client.createJob({ metadata: { name: "box-synthetic" } }, caller.signal).catch((error: unknown) => error);
      await arrived;
      if (cause === "budget") caller.abort();
      else await vi.advanceTimersByTimeAsync(10_000);
      expect(await call, cause).toMatchObject({ message: "timeout" });
      vi.useRealTimers();
      await vi.waitFor(() => { expect(seen, cause).toContain("close"); }, { timeout: 5000 });
      expect(seen, cause).toEqual(["ECONNRESET", "close"]);
    }
  });
});

describe("a server that resets or never answers", () => {
  it("fails the call with a fixed word, and neither the error nor any log line carries the token", async () => {
    const written: string[] = [];
    const capture = (stream: NodeJS.WriteStream) => vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => { written.push(String(chunk)); return true; });
    // A reset is sent from a plain TCP server as the client's TLS hello arrives (a TLS socket cannot reset its TCP
    // connection); a server that never answers completes the handshake and then says nothing.
    const answers: [string, () => NetServer, string][] = [
      ["a reset", () => createNetServer((socket: Socket) => { socket.on("error", () => undefined); socket.once("data", () => { socket.resetAndDestroy(); }); }), "transport"],
      ["no answer", () => createTlsServer({ key: pem("ip.key"), cert: pem("ip.crt") }, (socket: Socket) => { socket.on("error", () => undefined); }), "timeout"],
    ];
    for (const [name, make, word] of answers) {
      const server = held(make());
      await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
      const spies = [capture(process.stdout), capture(process.stderr)];
      try {
        const client = await k8sHttp(options((server.address() as AddressInfo).port, "ca"));
        const call = client.listPods("a=b").catch((error: unknown) => error);
        const error = await call;
        expect(error, name).toMatchObject({ message: word });
        expect(JSON.stringify({ ...(error as object), message: (error as Error).message, stack: (error as Error).stack }) + written.join(""), name).not.toMatch(/synthetic-k8s-token|Bearer/);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }
  }, 20_000);
});

describe("an admission denial", () => {
  // The bodies Kubernetes API servers sent for a box Job the ValidatingAdmissionPolicy denied, on disposable playgrounds:
  // 403 with the Forbidden prefix (k3s), and 422 with the default reason's double colon (kubeadm 1.37).
  const denial = (policy: string, prefix = 'jobs.batch "box-1" is forbidden: ') => {
    const text = `ValidatingAdmissionPolicy '${policy}' with binding '${policy}-agents' denied request: a box Job runs one Pod once`;
    return JSON.stringify({ kind: "Status", status: "Failure", message: `${prefix}${text}`, reason: "Invalid", details: { name: "box-1", group: "batch", kind: "jobs", causes: [{ message: text }] }, code: 422 });
  };
  it("counts only a denial that names the configured policy, as the API server words it", async () => {
    for (const [name, status, body, admission] of [
      ["the API server's wording", 422, denial("box-policy"), true],
      ["the policy text alone", 403, JSON.stringify({ message: "ValidatingAdmissionPolicy 'box-policy' with binding 'b' denied request: no" }), true],
      ["the default reason's wording", 422, denial("box-policy", 'The jobs "box-wrong-shape" is invalid: : '), true],
      ["another policy", 422, denial("other-policy"), false],
      ["the words after some other prefix", 422, denial("box-policy", "admission webhook said: "), false],
      ["a schema refusal", 422, JSON.stringify({ message: 'Job.batch "box-1" is invalid: spec.template: Required value' }), false],
      ["a role refusal", 403, JSON.stringify({ message: 'jobs.batch is forbidden: User "x" cannot create resource "jobs"' }), false],
    ] as const) {
      const server = await api("ip", "127.0.0.1", status, () => body);
      const client = await k8sHttp(options(server.port, "ca"));
      expect(await client.dryRunCreateJob({}).catch((error: unknown) => error), name).toMatchObject({ status, admission });
    }
  });
});

describe("the ServiceAccount token", () => {
  it("is read for every call, registered for scrubbing, and in no error, even one whose body echoes the header", async () => {
    const echo = await api("ip", "127.0.0.1", 403, (seen) => JSON.stringify({ message: `denied for ${seen.authorization ?? ""}` }));
    const client = await k8sHttp(options(echo.port, "ca"));
    const first = await client.listPods("a=b").catch((error: unknown) => error);
    writeFileSync(join(dir, "token"), "synthetic-k8s-token-second-0123456789\n");
    const second = await client.listPods("a=b").catch((error: unknown) => error);
    expect(echo.seen.map((one) => one.authorization)).toEqual(["Bearer synthetic-k8s-token-first-0123456789", "Bearer synthetic-k8s-token-second-0123456789"]);
    expect(currentMatcher().has(Buffer.from("log synthetic-k8s-token-second-0123456789 line"))).toBe(true);
    for (const error of [first, second]) {
      expect(error).toMatchObject({ status: 403, admission: false });
      expect(JSON.stringify({ ...(error as object), message: (error as Error).message, stack: (error as Error).stack })).not.toMatch(/synthetic-k8s-token|Bearer/);
    }
  });

  it("refuses at start without a token, and fails a later call whose token went missing without sending it", async () => {
    const seen = await api("ip");
    const token = join(dir, "token");
    writeFileSync(token, "synthetic-k8s-token-third-0123456789\n");
    const client = await k8sHttp(options(seen.port, "ca"));
    // Empty, blank, missing, and unreadable (a folder where the token file should be).
    const breaks: [string, () => void][] = [
      ["empty", () => { writeFileSync(token, ""); }],
      ["blank", () => { writeFileSync(token, "\n"); }],
      ["missing", () => undefined],
      ["unreadable", () => { mkdirSync(token); }],
    ];
    for (const [name, broken] of breaks) {
      broken();
      await expect(k8sHttp(options(seen.port, "ca")), `${name} at start`).rejects.toMatchObject({ message: "k8s-token-unreadable" });
      await expect(client.listJobs("a=b"), `${name} later`).rejects.toMatchObject({ message: "k8s-token-unreadable" });
      rmSync(token, { recursive: true, force: true });
    }
    writeFileSync(token, "synthetic-k8s-token-first-0123456789\n");
    expect(seen.seen).toEqual([]);
    expect(currentMatcher().has(Buffer.from("x  x"))).toBe(false);
    writeFileSync(join(dir, "token"), "synthetic-k8s-token-first-0123456789\n");
  });

  it("never follows a redirect", async () => {
    const moved = await api("ip", "127.0.0.1", 302, () => "", { location: "https://127.0.0.1:1/elsewhere" });
    await expect((await k8sHttp(options(moved.port, "ca"))).listJobs("a=b")).rejects.toMatchObject({ status: 302 });
    expect(moved.seen).toHaveLength(1);
  });
});
