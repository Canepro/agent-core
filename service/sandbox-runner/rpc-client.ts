import { randomBytes } from "node:crypto";
import { request } from "node:http";
import type { z } from "zod";
import { sign } from "../signing.ts";
import { type BrowserAct, browserAnswer, type BrowserClose, browserClosed, type BrowserOpen, browserOpened, browserOpenMs, screenshotBytes } from "./browser-protocol.ts";
import {
  BrowserError, browserReasons, doctorBrowserOnlineHeader, doctorInternetHeader, doctorSchema, type ExecRequest, type ExecResult, nonceHeader, parseTarget, type RenderRequest, type RenderResult, renderResultSchema, renderSignatureHeader, renderSignedText,
  requestSignedText, responseSigned, responseSignatureHeader, resultSchema, type RevokeRequest, revokeResultSchema, type RunnerDoctor, RunnerError,
  runnerReasons, type RunExecRequest, type Settled, settledSchema, signatureHeader, timestampHeader,
} from "./protocol.ts";

// The engine's side of the runner contract. It imports no Docker client and nothing of the runner's driver
// (import-graph.test.ts holds that). Every request carries a fresh nonce and the request key's signature; every answer
// to it must carry the response key's signature over that nonce, the status and the exact bytes received, checked
// before anything is parsed. An unsigned, wrongly signed or replayed answer is refused as `auth`. A failure is marked
// `verified` in one place only: a signed non-200 answer naming a known reason.

export interface RpcClient {
  exec(request: ExecRequest, signal?: AbortSignal): Promise<ExecResult>;
  /** One page's viewport screenshot; size `maxResponseBytes` for a base64 PNG (protocol.ts maxPngBytes). */
  render(request: RenderRequest, signal?: AbortSignal): Promise<RenderResult>;
  /** Sends a run on the shared files volume by its id (`pvc` mode). */
  run(request: RunExecRequest, signal?: AbortSignal): Promise<ExecResult>;
  /** Asks the runner to stop every box of one run (`pvc` mode), within 30 s. */
  settle(runId: string): Promise<Settled>;
  doctor(): Promise<RunnerDoctor>;
  health(): Promise<boolean>;
  /** Tears down every online network and proxy of one agent under `incarnation`, answering how many it removed. */
  revoke(request: RevokeRequest): Promise<number>;
}

const settleTimeoutMs = 30_000;

const defaultMaxResponseBytes = 1_048_576;

/** Maps a transport failure to one fixed reason; a runner reason passes through. */
function transportError(error: unknown): RunnerError {
  if (error instanceof RunnerError) return error;
  const { code, name } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; name?: unknown };
  if (name === "AbortError" || name === "TimeoutError" || code === "ABORT_ERR") return new RunnerError("timeout");
  if (code === "EACCES" || code === "EPERM") return new RunnerError("auth");
  if (code === "ECONNREFUSED" || code === "ENOENT" || code === "ECONNRESET" || code === "EPIPE") return new RunnerError("transport");
  return new RunnerError("runner-failed");
}

const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/**
 * The client. `target` is `unix:/path` or `http://host[:port]`, fixed in configuration; `keys` come from readSecret.
 * Size `maxResponseBytes >= 12 * maxOutputBytes + 4096` for dual-stream JSON escaping (default 1 MiB for 64 KiB
 * streams), and `timeoutMs` from rpcDeadlineMs (protocol.ts) so the runner's own deadline and teardown finish first.
 */
export function rpcClient(target: string, keys: { requestKey: string; responseKey: string }, timeoutMs: number, maxResponseBytes = defaultMaxResponseBytes) {
  const where = parseTarget(target);
  const call = (method: "GET" | "POST", path: string, body = "", signal?: AbortSignal, deadlineMs = timeoutMs) => new Promise<{ status: number; text: string; signature: string | undefined; nonce: string }>((resolve, reject) => {
    const nonce = randomBytes(24).toString("base64url");
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = sign(keys.requestKey, timestamp, requestSignedText(method, path, nonce, body));
    const headers: Record<string, string> = { "content-type": "application/json", [timestampHeader]: String(timestamp), [nonceHeader]: nonce, [signatureHeader]: signature };
    if (path === "/v1/doctor") {
      headers[doctorInternetHeader] = "1";
      headers[doctorBrowserOnlineHeader] = "1";
    }
    if (path === "/v1/render" || path === "/v1/browser/open") {
      const length = Buffer.byteLength(body);
      headers["content-length"] = String(length);
      headers[renderSignatureHeader] = sign(keys.requestKey, timestamp, renderSignedText(nonce, length, signature, path));
    }
    const signals = [AbortSignal.timeout(deadlineMs), ...(signal === undefined ? [] : [signal])];
    const req = request({ ...where, method, path, headers, signal: AbortSignal.any(signals) }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= (path === "/v1/browser/act" ? screenshotBytes : maxResponseBytes)) chunks.push(chunk);
        else {
          reject(new RunnerError("runner-failed"));
          res.destroy();
        }
      });
      res.on("end", () => {
        const given = res.headers[responseSignatureHeader];
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8"), signature: typeof given === "string" ? given : undefined, nonce });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
  const checked = async (method: "GET" | "POST", path: string, body?: string, signal?: AbortSignal, deadlineMs?: number): Promise<unknown> => {
    const answer = await call(method, path, body, signal, deadlineMs).catch((error: unknown) => { throw transportError(error); });
    // The answer's bytes are checked against its signature before any of them is parsed.
    if (!responseSigned(keys.responseKey, answer.nonce, answer.status, answer.text, answer.signature)) throw new RunnerError("auth");
    const json = parseJson(answer.text);
    if (answer.status === 200) return json;
    const code = (json as { error?: unknown } | undefined)?.error;
    const browserReason = browserReasons.find(known => known === code);
    if (path.startsWith("/v1/browser/") && browserReason) throw new BrowserError(browserReason, true);
    const reason = runnerReasons.find(known => known === code);
    // The one place a failure is the runner's own word: a signed answer naming a known reason.
    throw reason === undefined ? new RunnerError("runner-failed") : new RunnerError(reason, true);
  };
  const result = async (body: ExecRequest | RunExecRequest, signal?: AbortSignal): Promise<ExecResult> => {
    const parsed = resultSchema.safeParse(await checked("POST", "/v1/exec", JSON.stringify(body), signal));
    if (!parsed.success) throw new RunnerError("runner-failed");
    return parsed.data;
  };
  const session = async <T>(verb: string, body: unknown, schema: z.ZodType<T>, signal?: AbortSignal) => {
    const parsed = schema.safeParse(await checked("POST", "/v1/browser/" + verb, JSON.stringify(body), signal, browserOpenMs + 10_000));
    if (!parsed.success) throw new RunnerError("runner-failed");
    return parsed.data;
  };
  const browser = {
    open: (request: BrowserOpen, signal?: AbortSignal) => session("open", request, browserOpened, signal),
    act: (request: BrowserAct, signal?: AbortSignal) => session("act", request, browserAnswer, signal),
    close: (request: BrowserClose) => session("close", request, browserClosed),
  };
  const client: RpcClient = {
    exec: (execRequest, signal) => result(execRequest, signal),
    run: (runRequest, signal) => result(runRequest, signal),
    settle: async (runId) => {
      const parsed = settledSchema.safeParse(await checked("POST", "/v1/settle", JSON.stringify({ runId }), undefined, settleTimeoutMs));
      if (!parsed.success) throw new RunnerError("runner-failed");
      return parsed.data;
    },
    render: async (renderRequest, signal) => {
      const parsed = renderResultSchema.safeParse(await checked("POST", "/v1/render", JSON.stringify(renderRequest), signal));
      if (!parsed.success) throw new RunnerError("runner-failed");
      return parsed.data;
    },
    doctor: async () => {
      const parsed = doctorSchema.safeParse(await checked("GET", "/v1/doctor"));
      if (!parsed.success) throw new RunnerError("runner-failed");
      return parsed.data;
    },
    health: () => call("GET", "/healthz").then(({ status }) => status === 200, () => false),
    revoke: async (revokeRequest) => {
      const parsed = revokeResultSchema.safeParse(await checked("POST", "/v1/egress/revoke", JSON.stringify(revokeRequest)));
      if (!parsed.success) throw new RunnerError("runner-failed");
      return parsed.data.revoked;
    },
  };
  return { ...client, browser };
}
