import { parseRecord } from "../contract/json-object.ts";
import { isConnectionSender } from "./client.ts";
import { bodyDigest, setupMethods, type ConnectionChecks, type ConnectionOperation, type ConnectionRequest } from "./authority.ts";
import { Headers, type Dispatcher } from "undici";

/** Outbound request body cap: 64 KiB. */
export const requestFrameBytes = 64 * 1024;
/** Default inbound response frame cap: 256 KiB. */
export const frameBytes = 256 * 1024;
/** Configurable bounds for inbound response frame cap: 64 KiB minimum, 256 KiB default, 1 MiB ceiling. */
export const frameBytesLimits = Object.freeze({ min: 64 * 1024, default: frameBytes, max: 1024 * 1024 });

/** Resolves an optional inbound response frame cap (integer in [65_536, 1_048_576], defaulting to 262_144). */
export function resolveMaxFrameBytes(value: number | undefined): number {
  if (value === undefined) return frameBytesLimits.default;
  if (!Number.isSafeInteger(value) || value < frameBytesLimits.min || value > frameBytesLimits.max) {
    throw new Error("invalid-max-frame-bytes");
  }
  return value;
}

/** A server-issued Streamable HTTP session id: visible ASCII only, bounded. */
const sessionId = /^[\x21-\x7e]{1,256}$/;
/** One reply as the wire hands it back: the body, its media kind and any session id the server issued. */
export interface WireReply { status: number; text: string; kind: "json" | "events" | undefined; session?: string }
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface AttemptWire { close(): Promise<void> }
export class DialRefusal extends Error {}
export class WireAuthRefusal extends Error {}
/** Typed refusal when an inbound MCP response exceeds the active frame cap; carries integer byte counts only, never body text. */
export class FrameTooLargeError extends Error {
  readonly code = "connection-reply-too-large" as const;
  readonly capBytes: number;
  readonly receivedBytes: number;
  constructor(capBytes: number, receivedBytes: number) {
    super("connection-reply-too-large");
    this.name = "FrameTooLargeError";
    this.capBytes = capBytes;
    this.receivedBytes = receivedBytes;
  }
}
/** The longest wait passed on from a rate-limited reply; a longer or unreadable one is reported as unstated. */
const retryCapSeconds = 60 * 60;
/**
 * Typed refusal for a 429: the server is limiting this credential, not refusing it. Carries only how long until it
 * may be tried again, in whole seconds, from the reply's headers; never body text. A 429 before the tool call left is
 * `connection-rate-limited`: nothing ran. A 429 on the call itself does not say whether the server acted first, so it
 * is `connection-outcome-unknown` like any other ambiguous end after the frame left (ADR 0072), keeping the wait.
 */
export class RateLimitedError extends Error {
  readonly retryAfterSeconds: number | undefined;
  readonly afterCall: boolean;
  constructor(retryAfterSeconds: number | undefined, afterCall = false) {
    super(afterCall ? "connection-outcome-unknown" : "connection-rate-limited");
    this.name = "RateLimitedError";
    this.retryAfterSeconds = retryAfterSeconds;
    this.afterCall = afterCall;
  }
}
/**
 * Seconds until a 429 may be retried, or undefined when the reply does not say so within `retryCapSeconds`.
 * `retry-after` in delta seconds (RFC 9110) comes first. Otherwise `x-ratelimit-reset`, which servers write as delta
 * seconds, epoch seconds or epoch milliseconds; the three ranges do not overlap, so its size says which it is.
 */
function retryAfterSeconds(headers: ReadonlyMap<string, string>): number | undefined {
  const after = headers.get("retry-after"), reset = headers.get("x-ratelimit-reset");
  let wait: number | undefined;
  if (after !== undefined && /^\d{1,7}$/.test(after)) wait = Number(after);
  else if (reset !== undefined && /^\d{1,16}$/.test(reset)) {
    const value = Number(reset);
    wait = value < 1e9 ? value : value < 1e12 ? value - Date.now() / 1000 : (value - Date.now()) / 1000;
  }
  return wait === undefined || wait > retryCapSeconds ? undefined : Math.max(0, Math.ceil(wait));
}
const owners = new WeakMap<AttemptWire, { dispatcher: Dispatcher; attemptId: string; endpoint: string }>();

export function bindWire(token: unknown, dispatcher: Dispatcher, attemptId: string, endpoint: string, destroy: () => Promise<void>): AttemptWire {
  if (!isConnectionSender(token)) throw new Error("operation-refused");
  const wire = Object.freeze({ close() { owners.delete(wire); return destroy(); } });
  owners.set(wire, { dispatcher, attemptId, endpoint });
  return wire;
}

export interface WireFrame {
  attemptId: string; endpoint: string; operation: ConnectionOperation; body: string; protocol: string | null;
  signal: AbortSignal; current(): void;
  /** Optional inbound response frame cap in bytes (65,536 to 1,048,576; defaults to `frameBytes`). */
  maxFrameBytes?: number | undefined;
  /** The session this attempt's server issued at initialise, sent back on each later frame of the same attempt. */
  session?: string | undefined;
  slot?: { request: ConnectionRequest; recheck: () => void; generation: number; checks: Pick<ConnectionChecks, "prepareAttachment"> };
}
// The bound operation comes from the credential consumer. Check its runtime
// value at the handoff: the frame's own operation, and the method that operation carries.
function boundFrame(operation: ConnectionOperation, boundOperation: ConnectionOperation, body: string) {
  const method = parseRecord(body)["method"];
  return boundOperation === operation && typeof method === "string" &&
    (operation === "mcp-call" ? method === "tools/call" : setupMethods[operation].includes(method));
}

/** A single HTTP/1.1 request. No Fetch redirect, 421 retry, pipelined
 * replay or body stream. Undici invokes onRequestStart immediately before write. */
export function post(token: unknown, wire: AttemptWire, frame: WireFrame) {
  const owner = owners.get(wire);
  if (!owner || !isConnectionSender(token)) throw new Error("operation-refused");
  if (owner.attemptId !== frame.attemptId || owner.endpoint !== frame.endpoint)
    throw new Error("operation-refused");
  const { dispatcher } = owner;
  const { body, protocol, signal, slot } = frame;
  const capBytes = resolveMaxFrameBytes(frame.maxFrameBytes);
  const endpoint = new URL(frame.endpoint);
  // Plain `http:` reaches here only for a fence entry that allows it, dialled to its private ranges alone (address.ts).
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") throw new Error("connection-wire-refused");
  return new Promise<WireReply>((resolve, reject) => {
    let abortWire: ((error: Error) => void) | undefined;
    let tooLarge: FrameTooLargeError | undefined;
    const refused = () => new Error("connection-wire-refused");
    const cancel = () => { finished(); reject(refused()); abortWire?.(refused()); };
    const failTooLarge = (receivedBytes: number) => {
      tooLarge = new FrameTooLargeError(capBytes, receivedBytes);
      finished();
      reject(tooLarge);
      abortWire?.(tooLarge);
    };
    const finished = () => { signal.removeEventListener("abort", cancel); };
    let handedOff = false;
    let status = 0;
    let bytes = 0;
    let kind: WireReply["kind"];
    let session: string | undefined;
    const chunks: Buffer[] = [];
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const headers = new Headers({ accept: "application/json, text/event-stream", "content-type": "application/json" });
      if (protocol) headers.set("mcp-protocol-version", protocol);
      if (frame.session !== undefined) {
        if (!sessionId.test(frame.session)) throw refused();
        headers.set("mcp-session-id", frame.session);
      }
      if (slot) {
        const request = slot.request;
        const bound = request.identity.kind === "agent-slot" ? request.identity.slot.generation : undefined;
        if (!boundFrame(frame.operation, request.operation, body) || request.receiver !== frame.endpoint ||
            request.attemptId !== frame.attemptId || bound !== slot.generation ||
            request.bodyDigest !== bodyDigest(body)) throw refused();
        frame.current();
        slot.recheck();
        const attachment = slot.checks.prepareAttachment(request);
        slot.recheck();
        let attached = 0;
        attachment.apply({
          set(name: string, value: string) {
            if (!name.trim() || !value.trim()) throw refused();
            headers.set(name, value);
            attached++;
          },
        }, request);
        if (attached === 0) throw refused();
      }
      dispatcher.dispatch({
        origin: endpoint.origin, path: endpoint.pathname + endpoint.search, method: "POST", body: Buffer.from(body), idempotent: false,
        headers,
      }, {
        // Undici's dispatch handler: each hook gets the request's controller. Refusing aborts through the
        // controller, which ends the request and destroys its socket; nothing waits on a paused stream.
        onRequestStart(controller) {
          abortWire = reason => { controller.abort(reason); };
          try {
            if (handedOff) throw refused();
            signal.throwIfAborted();
            frame.current();
            slot?.recheck();
            handedOff = true;
          } catch { cancel(); }
        },
        onResponseStart(controller, code) {
          status = code;
          if (code === 401 || code === 403) {
            finished();
            reject(new WireAuthRefusal("connection-auth-refused"));
            controller.abort(refused());
            return;
          }
          // The raw header list, not the parsed object, so a repeated header is seen and refused.
          const raw = controller.rawHeaders;
          if (!Array.isArray(raw) || raw.length % 2 !== 0) { cancel(); return; }
          const values = new Map<string, string>();
          for (let i = 0; i < raw.length; i += 2) {
            const key = raw[i]?.toString().toLowerCase() ?? "";
            if (values.has(key)) { cancel(); return; }
            values.set(key, raw[i + 1]?.toString() ?? "");
          }
          // A 429 says when to try again, and nothing else from it is read.
          if (code === 429) {
            finished();
            reject(new RateLimitedError(retryAfterSeconds(values)));
            controller.abort(refused());
            return;
          }
          // Uncompressed JSON or an event stream, and at most the server's session id; no other response header is
          // passed on (decision 462).
          const media = values.get("content-type")?.split(";")[0]?.trim().toLowerCase();
          const issued = values.get("mcp-session-id");
          if ((code !== 200 && code !== 202) || values.has("content-encoding") || (issued !== undefined && !sessionId.test(issued)) ||
              (code === 200 && media !== "application/json" && media !== "text/event-stream")) {
            cancel(); return;
          }
          const contentLength = values.get("content-length");
          if (contentLength !== undefined) {
            if (!/^(?:0|[1-9]\d*)$/.test(contentLength)) { cancel(); return; }
            const declared = Number(contentLength);
            if (!Number.isSafeInteger(declared)) { cancel(); return; }
            if (declared > capBytes) { failTooLarge(declared); return; }
          }
          kind = media === "text/event-stream" ? "events" : media === "application/json" ? "json" : undefined;
          session = issued;
        },
        onResponseData(_controller, chunk) {
          bytes += chunk.length;
          if (bytes > capBytes) { failTooLarge(bytes); return; }
          chunks.push(Buffer.from(chunk));
        },
        onResponseEnd() {
          finished();
          try { frame.current(); resolve({ status, text: utf8.decode(Buffer.concat(chunks)), kind, ...(session !== undefined && { session }) }); }
          catch { reject(refused()); }
        },
        onResponseError(_controller, error) {
          finished();
          reject(error instanceof DialRefusal || error instanceof FrameTooLargeError || error instanceof RateLimitedError ? error : tooLarge ?? refused());
        },
      });
    } catch { finished(); reject(refused()); }
  });
}
