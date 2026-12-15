import { addressPolicy, fencedClient } from "./address.ts";
import { DialRefusal } from "./fetch.ts";
import { refreshServiceAddresses } from "../service-addresses.ts";

/** One request the OAuth wire may send: this method to exactly this URL. */
export interface AuthRoute { method: "GET" | "POST"; url: string }
export interface AuthFetchOptions {
  /** Whole-request limit, dial to last byte. Default 10 s. */
  timeoutMs?: number | undefined;
  /** Notify a refresh caller of an issuer outage before the SDK interprets any OAuth error body. */
  onUnavailable?: () => void;
  /** Setup only: origins whose `/.well-known/` metadata may be read with GET (RFC 8414, RFC 9728, OIDC Discovery). */
  wellKnown?: readonly string[] | undefined;
}
export type AuthFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

const replyBytes = 64 * 1024;
const requestBytes = 16 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function pinned(raw: string | URL) {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("auth-route-refused");
  return url;
}

/**
 * The OAuth wire for personal sign-in (ADR 0072, design section 5): a `fetch` for the pinned
 * `@modelcontextprotocol/client` functions that sends only the listed requests. Each one goes over https to an exact
 * URL the registry or the operator's setup named, through the connector fence's socket rules (address.ts
 * `fencedClient`): public addresses only, the engine's own refused, TLS verified. A redirect is refused, not
 * followed, so a server cannot name another host; a reply over 64 KiB and a request body over 16 KiB are refused.
 */
export function authFetch(routes: readonly AuthRoute[], options: AuthFetchOptions = {}): AuthFetch {
  const allowedRoutes = routes.map(route => ({ method: route.method, href: pinned(route.url).href }));
  const metadataOrigins = (options.wellKnown ?? []).map(origin => pinned(origin).origin);
  return async (input, init = {}) => {
    const url = pinned(input);
    const method = (init.method ?? "GET").toUpperCase();
    const metadata = method === "GET" && url.pathname.startsWith("/.well-known/") && metadataOrigins.includes(url.origin);
    if (!metadata && !allowedRoutes.some(route => route.method === method && route.href === url.href)) throw new Error("auth-route-refused");
    const body = init.body === undefined || init.body === null ? undefined
      : typeof init.body === "string" ? init.body
      : init.body instanceof URLSearchParams ? init.body.toString()
      : undefined;
    if (init.body != null && body === undefined) throw new Error("auth-request-refused");
    if (body !== undefined && Buffer.byteLength(body) > requestBytes) throw new Error("auth-request-refused");
    const signals = [AbortSignal.timeout(options.timeoutMs ?? 10_000)];
    if (init.signal) signals.push(init.signal);
    const signal = AbortSignal.any(signals);
    await refreshServiceAddresses();
    const allowed = addressPolicy([], []);
    const { client, close } = fencedClient(url, allowed, signal, () => () => { signal.throwIfAborted(); });
    try {
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
      const failed = (error: unknown): never => {
        if (signal.aborted || !(error instanceof DialRefusal) || error.message === "connection-failed") options.onUnavailable?.();
        throw error;
      };
      const reply = await client.request({ method, path: url.pathname + url.search, headers, body, signal }).catch(failed);
      if (options.onUnavailable && (reply.statusCode === 429 || (reply.statusCode >= 500 && reply.statusCode < 600))) {
        reply.body.destroy();
        options.onUnavailable();
        throw new Error("auth-issuer-unavailable");
      }
      if (reply.statusCode >= 300 && reply.statusCode < 400) {
        reply.body.destroy();
        throw new Error("auth-redirect-refused");
      }
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of reply.body as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > replyBytes) break;
          chunks.push(chunk);
        }
      } catch (error) { failed(error); }
      if (size > replyBytes) throw new Error("auth-reply-too-large");
      const text = utf8.decode(Buffer.concat(chunks));
      const kind = reply.headers["content-type"];
      const empty = reply.statusCode === 204 || reply.statusCode === 205 || reply.statusCode === 304;
      return new Response(empty ? null : text, { status: reply.statusCode, headers: typeof kind === "string" ? { "content-type": kind } : {} });
    } finally { await close(); }
  };
}
