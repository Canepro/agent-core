// The engine admin API's client (ADR 0079 PR 3), with no dependency beyond
// Node: a Class 1 bearer, `If-Match` revisions, `?dryRun=true`, and the
// engine's fixed refusal codes. The `remote` CLI driver and later commands
// call it; it opens no shell and execs into no pod.
//
// What it holds to:
// - The bearer goes only to the one admin origin the operator set: HTTPS, or
//   plain HTTP on a literal loopback address (an SSH tunnel or a
//   port-forward), never a name that could resolve elsewhere. A
//   redirect is refused, never followed.
// - The bearer stays sealed; only service/consumers/admin-api.ts reveals it,
//   into the one header that carries it, and a bot's sealed token into the one
//   body that sets it. Neither enters an error. An error carries a fixed code, the HTTP status, and the
//   field names and revision the engine sent; never a body's text.
// - A reply larger than 1 MiB, or not JSON, is refused.

const originShape = /^(https:\/\/[A-Za-z0-9.-]+|http:\/\/(127\.0\.0\.1|\[::1\]))(:[1-9]\d{0,4})?\/?$/;

/**
 * The admin origin: HTTPS to any host, or HTTP to loopback only, with no path, a port from 1 when given, and one
 * `URL.canParse()` accepts, which also refuses a port past 65535. One definition for the client and the target list
 * (tools/cli/targets.ts).
 */
export const adminOrigin = { test: (value: string): boolean => originShape.test(value) && URL.canParse(value) };

import { adminBody, adminFetch, bearerFits, sameBearer } from "../consumers/admin-api.ts";
import { refusalFields } from "./agent-fields.ts";
import { shapes } from "./agent-views.ts";
import type { Secret } from "../secrets/types.ts";

const prefix = "/v1/admin";
const replyCap = 1024 * 1024;
const timeoutMs = 30_000;
const codeShape = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A refusal or failure with a code safe to print: the engine's own fixed code, or one of this client's. */
export class AdminError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly fields: readonly string[] | undefined;
  readonly revision: number | undefined;
  constructor(code: string, details: { status?: number; fields?: readonly string[]; revision?: number } = {}) {
    super(code);
    this.name = "AdminError";
    this.code = code;
    this.status = details.status;
    this.fields = details.fields;
    this.revision = details.revision;
  }
}

export interface Reply<T = unknown> { status: number; body: T }

export interface WriteOptions {
  /** A JSON value, or bytes sent as they are with `contentType`. */
  body?: unknown;
  contentType?: string;
  /** The revision this write replaces, sent as `If-Match: "rev-<n>"`. */
  ifMatch?: number;
  /** Ask the engine what the write would do, without doing it. */
  dryRun?: boolean;
}

export interface AdminClient {
  /** The admin origin, for messages; never the bearer. */
  readonly origin: string;
  get<T = unknown>(path: readonly string[]): Promise<Reply<T>>;
  write<T = unknown>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: readonly string[], options?: WriteOptions): Promise<Reply<T>>;
  /** Whether a token is this client's own bearer, by its file or its value; neither leaves. */
  holds(token: Secret): boolean;
}

/** `/v1/admin/<segment>/...`, each segment encoded; an empty, `.` or `..` segment is refused, so no path leaves the prefix. */
function pathOf(segments: readonly string[]): string {
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) throw new AdminError("path-invalid");
  return `${prefix}/${segments.map(encodeURIComponent).join("/")}`;
}

async function readCapped(response: Response): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > replyCap) throw new AdminError("reply-too-large", { status: response.status });
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    length += part.value.length;
    if (length > replyCap) { await reader.cancel(); throw new AdminError("reply-too-large", { status: response.status }); }
    parts.push(part.value);
  }
  return Buffer.concat(parts);
}

/** A transport failure as a fixed code; the cause is dropped, since an upstream message is not ours to print. */
const failure = (error: unknown): AdminError =>
  new AdminError(error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "unreachable");

/** The engine's refusal `{ error, fields?, revision? }` as an AdminError; anything else becomes `http-<status>`. */
function refusalOf(status: number, body: unknown): AdminError {
  const raw = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
  const code = typeof raw["error"] === "string" && codeShape.test(raw["error"]) ? raw["error"] : `http-${String(status)}`;
  const listed: unknown = raw["fields"];
  const fields = Array.isArray(listed) ? refusalFields(code, listed, shapes) : undefined;
  const revision = Number.isSafeInteger(raw["revision"]) ? raw["revision"] as number : undefined;
  return new AdminError(code, { status, ...(fields === undefined ? {} : { fields }), ...(revision === undefined ? {} : { revision }) });
}

/** A client for one admin origin with one bearer. Refuses an origin `adminOrigin` refuses or a bearer outside the engine's grammar. */
export function adminClient(options: { url: string; token: Secret }): AdminClient {
  if (!adminOrigin.test(options.url)) throw new AdminError("admin-url-invalid");
  if (!bearerFits(options.token)) throw new AdminError("token-invalid");
  const origin = new URL(options.url).origin;
  const token = options.token;

  async function call<T>(method: string, segments: readonly string[], write: WriteOptions = {}): Promise<Reply<T>> {
    const path = pathOf(segments);
    const headers: Record<string, string> = { accept: "application/json" };
    if (method !== "GET" && segments[0] === "skills") headers["x-agent-core-interface"] = "cli";
    let body: BodyInit | undefined;
    if (write.body instanceof Uint8Array) {
      headers["content-type"] = write.contentType ?? "application/octet-stream";
      body = new Uint8Array(write.body);
    } else if (write.body !== undefined) {
      headers["content-type"] = "application/json";
      body = adminBody(write.body);
    }
    if (write.ifMatch !== undefined) {
      const provider = method === "PUT" && segments[0] === "providers" && segments.length === 2;
      if (!Number.isSafeInteger(write.ifMatch) || write.ifMatch < (provider ? 0 : 1)) throw new AdminError("revision-invalid");
      headers["if-match"] = `"rev-${String(write.ifMatch)}"`;
    }
    const url = `${origin}${path}${write.dryRun === true ? "?dryRun=true" : ""}`;
    let response: Response;
    try {
      response = await adminFetch(url, token, headers, { method, redirect: "manual", signal: AbortSignal.timeout(timeoutMs), ...(body === undefined ? {} : { body }) });
    } catch (error) { throw failure(error); }
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      throw new AdminError("redirect-refused", { status: response.status });
    }
    const bytes = await readCapped(response).catch((error: unknown) => { throw error instanceof AdminError ? error : failure(error); });
    let parsed: unknown;
    try { parsed = bytes.length === 0 ? undefined : JSON.parse(new TextDecoder().decode(bytes)); } catch {
      if (response.ok) throw new AdminError("reply-invalid", { status: response.status });
      parsed = undefined;
    }
    if (!response.ok) throw refusalOf(response.status, parsed);
    return { status: response.status, body: parsed as T };
  }

  return {
    origin,
    get: (path) => call("GET", path),
    write: (method, path, options = {}) => call(method, path, options),
    holds: (other) => sameBearer(token, other),
  };
}
