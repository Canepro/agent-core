import { chmod, lstat, realpath, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import { writeLog } from "../log-line.ts";
import { SettingError } from "../setting-error.ts";
import { maxSkewSeconds, verify } from "../signing.ts";
import { checkOnline } from "./egress-lease.ts";
import { type BoxDriver, toRunnerError } from "./driver.ts";
import {
  BrowserError, doctorBrowserOnlineHeader, doctorInternetHeader, type ExecRequest, type ExecResult, execSchema, maxPageBytes, nonceHeader, noncePattern, type RenderRequest, type RenderResult, renderSchema, renderSignatureHeader, renderSignedText,
  requestSignedText, responseSignatureHeader, revokeSchema, type RunnerDoctor, RunnerError, type RunnerReason, type RunExecRequest, type Settled,
  settleSchema, signatureHeader, signResponse, timestampHeader,
} from "./protocol.ts";

// The runner's side of the contract (protocol.ts): POST /v1/exec, POST /v1/render, POST /v1/settle,
// POST /v1/egress/revoke and GET /v1/doctor, each signed with the request key over a single-use nonce, the method, the
// path and the exact body. Every answer after that check is signed with the response key over the request's nonce, the
// status and the exact body. GET /healthz answers "ok" and nothing else. A client that goes away before its answer
// cancels its box (driver.ts). A render carries no egress field: a browser box never has a network. The runner holds no
// engine, model, database or webhook secret.

const maxBody = 65_536;
/** A render carries one page as base64 (protocol.ts maxPageBytes) and its small envelope. */
const maxRenderBody = Math.ceil(maxPageBytes / 3) * 4 + 4096;
// verify() floors Date.now() to whole seconds, so one timestamp stays valid for (2 * maxSkewSeconds + 1) s - 1 ms.
const wallWindowMs = (maxSkewSeconds + 1) * 1000;
const nonceTtlMs = (2 * maxSkewSeconds + 2) * 1000;
const headersTimeoutMs = 10_000;
const requestTimeoutMs = 30_000;
const livenessMs = 1000;

/**
 * Seen nonces. Each is kept until it has expired on the monotonic clock and its own timestamp has fallen out of the
 * signature window on the wall clock, and an evicted entry raises the wall-clock floor so stepping the wall clock back
 * after eviction cannot make a captured request valid again.
 */
class Nonces {
  readonly #seen = new Map<string, { mono: number; wall: number }>();
  readonly #max: number;
  #evictedWallFloorMs = -Infinity;
  constructor(max: number) {
    this.#max = max;
  }
  claim(nonce: string, timestampSeconds: number, nowMonoMs: number, nowWallMs: number): boolean {
    for (const [seen, expires] of this.#seen) {
      if (expires.mono > nowMonoMs) break;
      if (expires.wall <= nowWallMs) {
        this.#evictedWallFloorMs = Math.max(this.#evictedWallFloorMs, expires.wall - wallWindowMs);
        this.#seen.delete(seen);
      }
    }
    if (timestampSeconds * 1000 <= this.#evictedWallFloorMs) return false;
    if (this.#seen.has(nonce) || this.#seen.size >= this.#max) return false;
    this.#seen.set(nonce, { mono: nowMonoMs + nonceTtlMs, wall: timestampSeconds * 1000 + wallWindowMs });
    return true;
  }
}

export interface RpcHandlers {
  concurrency: number;
  sessionCap?: number;
  sessions?: Pick<BoxDriver["sessions"], "open" | "act" | "close">;
  /** `signal` aborts when the client goes away before its answer. */
  exec(request: ExecRequest, signal: AbortSignal): Promise<ExecResult>;
  /** One page screenshot in a browser box (browser.ts); `signal` as for exec. */
  render(request: RenderRequest, signal: AbortSignal): Promise<RenderResult>;
  doctor(): Promise<RunnerDoctor>;
  /** ADR 0081's online boxes; absent, every online exec and every revoke is `internet-not-available`. */
  egress?: { incarnation: string; revoke(agentId: string, egressEpoch: number): Promise<number> } | undefined;
  /**
   * A run on the shared files volume, by its id, and the stop of every box of one run with whether all are gone. Only
   * the Kubernetes driver has runs; without these the runner answers both with `runner-failed`.
   */
  run?: (request: RunExecRequest, signal: AbortSignal) => Promise<ExecResult>;
  settle?: (runId: string) => Promise<Settled>;
}

async function readBody(req: IncomingMessage, cap: number): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > cap) return undefined;
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
}

const statusByReason: Readonly<Partial<Record<RunnerReason, number>>> = {
  capacity: 503, "isolation-unavailable": 503, "box-not-admitted": 503, "runner-node-mismatch": 503, "k8s-token-unreadable": 503, "egress-busy": 503, "egress-teardown-failed": 503, "egress-image-missing": 503, timeout: 504,
  "internet-not-available": 403, "policy-invalid": 403, "policy-stale": 409, "runner-restarted": 409, "lease-too-short": 422, "allowance-used": 429,
};
const statusOf = (reason: RunnerReason) => statusByReason[reason] ?? 500;
const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/** The server. `keys` come from readSecret (secret.ts). */
export function createRpcServer(keys: { requestKey: string; responseKey: string }, handlers: RpcHandlers, maxNonces = 100_000): Server {
  const nonces = new Nonces(maxNonces);
  /** One answer; signed for a request whose own signature held. */
  const send = (res: ServerResponse, status: number, body: unknown, nonce?: string): void => {
    if (res.headersSent || res.destroyed) return;
    const text = JSON.stringify(body);
    const signed = nonce === undefined ? {} : { [responseSignatureHeader]: signResponse(keys.responseKey, nonce, status, text) };
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...signed }).end(text);
  };
  const handle = async (req: IncomingMessage, res: ServerResponse, signed: { nonce?: string }) => {
    const method = req.method ?? "";
    const path = req.url ?? "";
    if (method === "GET" && path === "/healthz") { send(res, 200, { status: "ok" }); return; }
    const route = `${method} ${path}`;
    const session = route === "POST /v1/browser/open" || route === "POST /v1/browser/act" || route === "POST /v1/browser/close";
    if (!session && route !== "POST /v1/exec" && route !== "POST /v1/render" && route !== "POST /v1/settle" && route !== "POST /v1/egress/revoke" && route !== "GET /v1/doctor") { send(res, 404, { error: "not-found" }); return; }
    const header = (name: string) => { const value = req.headers[name]; return typeof value === "string" ? value : undefined; };
    const nonce = header(nonceHeader) ?? "";
    const timestamp = header(timestampHeader);
    const signature = header(signatureHeader);
    const renderPage = route === "POST /v1/render" || route === "POST /v1/browser/open";
    const cap = route === "POST /v1/browser/open" ? maxRenderBody + 1024 * 1024 : renderPage ? maxRenderBody : maxBody;
    const length = Number(header("content-length"));
    if (length > cap || (renderPage && !Number.isSafeInteger(length))) { send(res, 413, { error: "invalid-request" }); return; }
    const claim = () => nonces.claim(nonce, Number(timestamp), performance.now(), Date.now());
    // Reserve a valid offer once, before buffering. The original MAC still has to match the bytes received.
    if (renderPage && (!noncePattern.test(nonce) || signature === undefined
      || !verify(keys.requestKey, header(renderSignatureHeader), timestamp, renderSignedText(nonce, length, signature, path)) || !claim())) {
      send(res, 401, { error: "auth" }); return;
    }
    if (req.headers.expect !== undefined) res.writeContinue();
    const body = await readBody(req, cap);
    if (body === undefined) { send(res, 413, { error: "invalid-request" }); return; }
    if (!noncePattern.test(nonce) || !verify(keys.requestKey, signature, timestamp, requestSignedText(method, path, nonce, body)) || (!renderPage && !claim())) {
      send(res, 401, { error: "auth" }); return;
    }
    signed.nonce = nonce;
    if (route === "GET /v1/doctor") {
      const report = await handlers.doctor();
      // Older readers reject any new key. Only a client advertising each extension gets its fields.
      send(res, 200, {
        ...report,
        ...(header(doctorInternetHeader) === "1" ? {} : { internetCeiling: undefined, commandImage: undefined }),
        ...(header(doctorBrowserOnlineHeader) === "1" ? {} : { browserOnlineIsolation: undefined }),
      }, nonce);
      return;
    }
    if (route === "POST /v1/egress/revoke") {
      const revoke = revokeSchema.safeParse(parseJson(body));
      if (!revoke.success) { send(res, 400, { error: "invalid-request" }, nonce); return; }
      const egress = handlers.egress;
      if (egress === undefined) throw new RunnerError("internet-not-available");
      if (egress.incarnation !== revoke.data.incarnation) throw new RunnerError("runner-restarted");
      send(res, 200, { revoked: await egress.revoke(revoke.data.agentId, revoke.data.egressEpoch) }, nonce);
      return;
    }
    if (session) {
      const sessions = handlers.sessions;
      if (!sessions) throw new BrowserError("sessions-unsupported");
      const abort = new AbortController();
      res.on("close", () => { if (!res.writableEnded) abort.abort(); });
      const input = parseJson(body);
      const answer = path === "/v1/browser/open" ? await sessions.open(input, abort.signal)
        : path === "/v1/browser/act" ? await sessions.act(input, abort.signal) : await sessions.close(input);
      send(res, 200, answer, nonce);
      return;
    }
    if (route === "POST /v1/render") {
      const render = renderSchema.safeParse(parseJson(body));
      if (!render.success) { send(res, 400, { error: "invalid-request" }, nonce); return; }
      // As for exec below: a client that closes before its answer is written cancels the box at once.
      const cancel = new AbortController();
      res.on("close", () => { if (!res.writableEnded) cancel.abort(); });
      send(res, 200, await handlers.render(render.data, cancel.signal), nonce);
      return;
    }
    if (route === "POST /v1/settle") {
      const settle = settleSchema.safeParse(parseJson(body));
      if (!settle.success) { send(res, 400, { error: "invalid-request" }, nonce); return; }
      if (handlers.settle === undefined) throw new RunnerError("runner-failed");
      send(res, 200, await handlers.settle(settle.data.runId), nonce);
      return;
    }
    const parsed = execSchema.safeParse(parseJson(body));
    if (!parsed.success) { send(res, 400, { error: "invalid-request" }, nonce); return; }
    const online = parsed.data.egress;
    if (online !== undefined) checkOnline(handlers.egress, { ...parsed.data, egress: online });
    // A client that closes before its answer is written cancels the box at once.
    const abort = new AbortController();
    res.on("close", () => { if (!res.writableEnded) abort.abort(); });
    const { data } = parsed;
    if ("runId" in data) {
      const run = handlers.run;
      if (run === undefined) throw new RunnerError("runner-failed");
      // A run's signed reason tells the engine its boxes are gone (protocol.ts runnerReasons). Only a RunnerError the
      // driver threw on purpose carries that; any other failure of a run may have left a box: `cleanup-unconfirmed`.
      send(res, 200, await run(data, abort.signal).catch((error: unknown) => { throw error instanceof RunnerError ? error : new RunnerError("cleanup-unconfirmed"); }), nonce);
      return;
    }
    send(res, 200, await handlers.exec(data, abort.signal), nonce);
  };
  const receive = (req: IncomingMessage, res: ServerResponse) => {
    const signed: { nonce?: string } = {};
    handle(req, res, signed).catch((error: unknown) => {
      const failure = error instanceof BrowserError ? error : toRunnerError(error);
      const { reason } = failure;
      writeLog({ event: "sandbox-runner-error", reason });
      send(res, failure instanceof BrowserError ? 409 : statusOf(failure.reason), { error: reason }, signed.nonce);
    });
  };
  const server = createServer(receive);
  server.on("checkContinue", receive);
  server.maxConnections = 2 * handlers.concurrency + 2 * (handlers.sessionCap ?? 0);
  server.headersTimeout = headersTimeoutMs;
  server.requestTimeout = requestTimeoutMs;
  return server;
}

const listenInvalid = () => new SettingError(["SANDBOX_RUNNER_LISTEN"], "setting-invalid: SANDBOX_RUNNER_LISTEN");

/** Whether something accepts connections on the socket now; only a refused connection proves the file is stale. */
function socketLive(path: string): Promise<"live" | "stale" | "unknown"> {
  return new Promise((resolve) => {
    const socket = connect({ path });
    const done = (answer: "live" | "stale" | "unknown") => { socket.destroy(); resolve(answer); };
    socket.setTimeout(livenessMs, () => { done("unknown"); });
    socket.once("connect", () => { done("live"); });
    socket.once("error", (error: NodeJS.ErrnoException) => { done(error.code === "ECONNREFUSED" ? "stale" : "unknown"); });
  });
}

/**
 * The socket's folder: a real directory, no link anywhere on its path, owned by this process's user, mode 0700. The
 * engine shares it, so nobody else can reach the socket or plant a file in its place.
 */
async function checkSocketDir(dir: string): Promise<void> {
  const info = await lstat(dir).catch(() => undefined);
  const real = await realpath(dir).catch(() => undefined);
  if (info?.isDirectory() !== true || real !== dir || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw listenInvalid();
}

function listenServer(server: Server, opts: { path: string } | { host: string | undefined; port: number }): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => { reject(error); };
    server.once("error", onError);
    const onListen = () => {
      server.off("error", onError);
      server.on("error", (error: unknown) => { writeLog({ event: "sandbox-runner-error", reason: toRunnerError(error).reason }); });
      resolve();
    };
    if ("path" in opts) server.listen(opts.path, onListen);
    else server.listen(opts.port, opts.host, onListen);
  });
}

/**
 * Listens on `unix:<path>` or `<IPv4>:<port>`. A socket file left behind is removed only once a connection to it is
 * refused; a live listener stops this start instead. The socket is made under umask 0177, so it is 0600 from its first
 * moment, and its mode is checked again after.
 */
export async function listenRunner(server: Server, listen: string): Promise<void> {
  if (!listen.startsWith("unix:")) {
    const [host, port] = listen.split(":");
    await listenServer(server, { host, port: Number(port) });
    return;
  }
  const socketPath = listen.slice("unix:".length);
  await checkSocketDir(dirname(socketPath));
  const existing = await lstat(socketPath).catch((error: unknown) => {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing !== undefined) {
    if (!existing.isSocket() || await socketLive(socketPath) !== "stale") throw listenInvalid();
    await unlink(socketPath);
  }
  const previous = process.umask(0o177);
  try {
    await listenServer(server, { path: socketPath });
  } finally {
    process.umask(previous);
  }
  await chmod(socketPath, 0o600);
  const made = await lstat(socketPath);
  if (!made.isSocket() || (made.mode & 0o777) !== 0o600) throw listenInvalid();
}
