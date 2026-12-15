import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request } from "node:https";
import { isIP, Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { registerDerived, releaseDerived } from "../secrets/registered.ts";

// The runner's own Kubernetes client: node:https and nothing else, no client library. It speaks to one API server, by
// the address the Pod was given, trusting only the cluster's CA, as the runner's ServiceAccount. It has exactly the
// calls the driver needs on Jobs, Pods, the files volume's claim and NetworkPolicies (creating Pods and policies only
// for browser sessions and online members): no Pod logs, no exec, no attach, no Secrets. Every call ends within 10 s: past that the request is dropped and the TCP connection under TLS is reset,
// so a hung API server cannot hold the runner. Nothing is retried here. The ServiceAccount token is read from its file
// for every call, so a rotated token is used at once, and is registered with the log scanner (log-line.ts) before it
// is sent; no error this client makes carries the token, a header or an answer's body.

const callDeadlineMs = 10_000;
const maxAnswerBytes = 8 * 1024 * 1024;

// TLS owns the connected socket and calls destroy on it during teardown. On timeout change that
// close to a reset, without closing the transport behind TLS. A pending dial just needs cancelling.
// Two Node v22.23.4 internals carry the reset. lib/internal/tls/wrap.js, TLSWrap.prototype.close: while
// the TLS handle's parent is still this socket's handle, it calls this socket's destroy() rather than
// closing the handle itself. lib/net.js, Socket.prototype.resetAndDestroy: _reset sets resetAndClosing
// and calls destroy() again, and _destroy then closes with handle.reset. If either changes, the reset
// test in k8s-http.test.ts fails.
type Destroyed = (error: Error | null) => void;
class ApiSocket extends Socket {
  resetOnClose = false;
  private afterReset: Destroyed | undefined;

  override destroy(error?: Error, callback?: Destroyed): this {
    if (this.resetOnClose && !this.connecting && !this.destroyed && !error) {
      this.resetOnClose = false;
      this.afterReset = callback; // resetAndDestroy calls destroy again at once to finish the reset.
      return this.resetAndDestroy();
    }
    const done = callback ?? this.afterReset;
    this.afterReset = undefined;
    // Node's destroy takes the callback too; the declared type stops at the error.
    const destroy = super.destroy.bind(this) as (error?: Error, callback?: Destroyed) => Socket;
    destroy(error, done);
    return this;
  }
}

/**
 * The ValidatingAdmissionPolicy an API server's denial names, or undefined. The server puts its own fixed prefix before
 * the policy's words: `jobs.batch "<name>" is forbidden: ` for a rule whose reason is Forbidden (403), or
 * `The jobs "<name>" is invalid: : ` for the default reason (422). Anything else names no policy.
 */
export function deniedBy(message: string): string | undefined {
  return /^(?:[a-z0-9.]{1,253} "[a-z0-9.-]{0,253}" is forbidden: |The [a-z0-9.]{1,253} "[a-z0-9.-]{0,253}" is invalid: : )?ValidatingAdmissionPolicy '([a-z0-9.-]{1,253})' with binding '[^']*' denied request:/.exec(message)?.[1];
}

/** One failed call: the HTTP status (0 when no answer came) and which admission policy, if any, denied it. */
export class K8sError extends Error {
  readonly status: number;
  /** A 403 or 422 whose message names the configured ValidatingAdmissionPolicy as the one that denied the request. */
  readonly admission: boolean;
  /** The ValidatingAdmissionPolicy a 403 or 422 names as the one that denied the request, if any. */
  readonly deniedBy: string | undefined;
  constructor(reason: "k8s-token-unreadable" | "transport" | "timeout" | "answer", status = 0, admission = false, deniedBy?: string) {
    super(reason);
    this.status = status;
    this.admission = admission;
    this.deniedBy = deniedBy;
  }
}

export type Json = Record<string, unknown>;

/**
 * The calls the driver makes. Each takes the caller's budget as `signal`: once it fires, a call not yet sent is never
 * sent, and one in flight is dropped with its TCP connection reset, answering `timeout`.
 */
export interface K8sApi {
  createJob(job: Json, signal?: AbortSignal): Promise<Json>;
  dryRunCreateJob(job: Json, signal?: AbortSignal): Promise<Json>;
  /** `Foreground` removes the Job after its Pods; 404 counts as done. */
  deleteJob(name: string, signal?: AbortSignal): Promise<void>;
  getJob(name: string, signal?: AbortSignal): Promise<Json | undefined>;
  listJobs(labelSelector: string, signal?: AbortSignal): Promise<Json[]>;
  listPods(labelSelector: string, signal?: AbortSignal): Promise<Json[]>;
  getPod(name: string, signal?: AbortSignal): Promise<Json | undefined>;
  /** Deletes only the Pod with this UID, with a grace of at least one second; 404 counts as done. */
  deletePod(name: string, uid: string, graceSeconds: number, signal?: AbortSignal): Promise<void>;
  getPvc(name: string, signal?: AbortSignal): Promise<Json | undefined>;
  listNetworkPolicies(signal?: AbortSignal, labelSelector?: string): Promise<Json[]>;
  /** Sessions and online egress (ADR 0081 section 11 amendment): a session Pod and per-member policies. */
  createPod(pod: Json, signal?: AbortSignal): Promise<Json>;
  dryRunCreatePod(pod: Json, signal?: AbortSignal): Promise<Json>;
  createNetworkPolicy(policy: Json, signal?: AbortSignal): Promise<Json>;
  dryRunCreateNetworkPolicy(policy: Json, signal?: AbortSignal): Promise<Json>;
  /** 404 counts as done. */
  deleteNetworkPolicy(name: string, signal?: AbortSignal): Promise<void>;
  /** A delete the API server runs through admission and then discards (`dryRun=All`): nothing is removed. */
  dryRunDeleteNetworkPolicy(name: string, signal?: AbortSignal): Promise<void>;
}

export interface K8sHttpOptions {
  /** The API server's address as the Pod sees it (KUBERNETES_SERVICE_HOST): an IP or a host name, never empty. */
  apiHost: string;
  apiPort: number;
  caFile: string;
  tokenFile: string;
  namespace: string;
  /** The admission policy whose denial counts as `box-not-admitted`. */
  admissionPolicy: string;
}

/** Reads the token file: a missing, empty, unreadable or unscannable token is `k8s-token-unreadable`, naming no path. */
async function readToken(file: string, held: { value?: string }): Promise<string> {
  const value = (await readFile(file, "utf8").catch(() => "")).trim();
  if (value === "") throw new K8sError("k8s-token-unreadable");
  if (value !== held.value) {
    try { registerDerived("sandbox-runner-k8s", value); } catch { throw new K8sError("k8s-token-unreadable"); }
    if (held.value !== undefined) releaseDerived("sandbox-runner-k8s", held.value);
    held.value = value;
  }
  return value;
}

/** The client. Refuses at once an empty API host, a CA that cannot be read and a token that cannot be read. */
export async function k8sHttp(options: K8sHttpOptions): Promise<K8sApi> {
  const { apiHost, apiPort, namespace } = options;
  if (apiHost === "" || !Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65_535) throw new K8sError("transport");
  const ca = readFileSync(options.caFile);
  const held: { value?: string } = {};
  await readToken(options.tokenFile, held);

  const call = async (method: string, path: string, body: Json | undefined, signal: AbortSignal | undefined): Promise<{ status: number; json: Json }> => {
    // Checked again after the token read: a signal that fired during it fires no listener later.
    const spent = () => signal?.aborted === true;
    if (spent()) throw new K8sError("timeout");
    const token = await readToken(options.tokenFile, held);
    if (spent()) throw new K8sError("timeout");
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const raw = new ApiSocket();
      let owner: Socket | ClientRequest = raw;
      let settled = false;
      const finish = () => {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cut);
      };
      const fail = (error: K8sError) => {
        if (settled) return;
        finish();
        owner.destroy();
        reject(error);
      };
      const cut = () => { raw.resetOnClose = true; fail(new K8sError("timeout")); };
      const transport = () => { fail(new K8sError("transport")); };
      const receive = (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => { size += chunk.length; if (size > maxAnswerBytes) { fail(new K8sError("answer")); } else chunks.push(chunk); });
        res.on("error", transport);
        res.on("end", () => {
          if (settled) return;
          let json: Json = {};
          try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json; } catch { /* a body that is not JSON is only its status */ }
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) { finish(); resolve({ status, json }); return; }
          const message = typeof json["message"] === "string" ? json["message"] : "";
          const denied = status === 403 || status === 422 ? deniedBy(message) : undefined;
          fail(new K8sError("answer", status, denied === options.admissionPolicy, denied));
        });
      };
      // During address selection Node can replace a failed TCP handle. Wrap only the one that
      // connected, keeping the same budget through DNS, TCP, TLS and the response.
      const timer = setTimeout(cut, callDeadlineMs);
      timer.unref();
      signal?.addEventListener("abort", cut, { once: true });
      raw.on("error", transport); // Every error, not only the first: a reset that fails emits one more.
      raw.once("connect", () => {
        if (settled) return;
        try {
          // Node checks the certificate against servername || host. Only a name goes as SNI.
          const secure = tlsConnect({ socket: raw, ca, host: apiHost, rejectUnauthorized: true, ...(isIP(apiHost) === 0 ? { servername: apiHost } : {}) });
          owner = secure;
          // No agent: even agent: false would dial a second connection instead of using this one.
          const req = request({
            method, path, createConnection: () => secure,
            headers: { accept: "application/json", authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }) },
          }, receive);
          owner = req;
          req.on("error", transport);
          req.end(payload);
        } catch { transport(); }
      });
      if (spent()) { cut(); return; }
      try { raw.connect({ host: apiHost, port: apiPort }); } catch { transport(); }
    });
  };
  const absent = (error: unknown) => { if (error instanceof K8sError && error.status === 404) return undefined; throw error; };
  const items = (json: Json): Json[] => (Array.isArray(json["items"]) ? json["items"] as Json[] : []);
  const ns = `/namespaces/${encodeURIComponent(namespace)}`;
  const jobs = `/apis/batch/v1${ns}/jobs`;
  const pods = `/api/v1${ns}/pods`;
  const policies = `/apis/networking.k8s.io/v1${ns}/networkpolicies`;
  const selector = (labels: string) => `?labelSelector=${encodeURIComponent(labels)}`;

  return {
    // Strict: a field the API server does not know refuses the Job, never drops it with a warning.
    createJob: async (job, signal) => (await call("POST", `${jobs}?fieldValidation=Strict`, job, signal)).json,
    dryRunCreateJob: async (job, signal) => (await call("POST", `${jobs}?dryRun=All&fieldValidation=Strict`, job, signal)).json,
    deleteJob: async (name, signal) => { await call("DELETE", `${jobs}/${encodeURIComponent(name)}`, { kind: "DeleteOptions", apiVersion: "v1", propagationPolicy: "Foreground" }, signal).catch(absent); },
    getJob: async (name, signal) => (await call("GET", `${jobs}/${encodeURIComponent(name)}`, undefined, signal).catch(absent))?.json,
    listJobs: async (labels, signal) => items((await call("GET", `${jobs}${selector(labels)}`, undefined, signal)).json),
    listPods: async (labels, signal) => items((await call("GET", `${pods}${selector(labels)}`, undefined, signal)).json),
    getPod: async (name, signal) => (await call("GET", `${pods}/${encodeURIComponent(name)}`, undefined, signal).catch(absent))?.json,
    deletePod: async (name, uid, graceSeconds, signal) => {
      // Never zero: a zero grace removes the API object before the kubelet has stopped the container.
      const grace = Math.max(1, Math.floor(graceSeconds));
      await call("DELETE", `${pods}/${encodeURIComponent(name)}`, { kind: "DeleteOptions", apiVersion: "v1", gracePeriodSeconds: grace, preconditions: { uid } }, signal).catch(absent);
    },
    getPvc: async (name, signal) => (await call("GET", `/api/v1${ns}/persistentvolumeclaims/${encodeURIComponent(name)}`, undefined, signal).catch(absent))?.json,
    listNetworkPolicies: async (signal, labels) => items((await call("GET", `${policies}${labels === undefined ? "" : selector(labels)}`, undefined, signal)).json),
    createPod: async (pod, signal) => (await call("POST", `${pods}?fieldValidation=Strict`, pod, signal)).json,
    dryRunCreatePod: async (pod, signal) => (await call("POST", `${pods}?dryRun=All&fieldValidation=Strict`, pod, signal)).json,
    createNetworkPolicy: async (policy, signal) => (await call("POST", `${policies}?fieldValidation=Strict`, policy, signal)).json,
    dryRunCreateNetworkPolicy: async (policy, signal) => (await call("POST", `${policies}?dryRun=All&fieldValidation=Strict`, policy, signal)).json,
    deleteNetworkPolicy: async (name, signal) => { await call("DELETE", `${policies}/${encodeURIComponent(name)}`, undefined, signal).catch(absent); },
    dryRunDeleteNetworkPolicy: async (name, signal) => { await call("DELETE", `${policies}/${encodeURIComponent(name)}?dryRun=All`, undefined, signal); },
  };
}
