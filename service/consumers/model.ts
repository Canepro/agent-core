import { randomUUID } from "node:crypto";
import { readText } from "../tools/http.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { ModelRouterLanguageModel, type MastraModelConfig } from "@mastra/core/llm";
import type { ModelRoute } from "../config.ts";
import { anthropicAddress, nativeProviderBase } from "../model-destinations.ts";
import { reveal } from "../secrets/reveal.ts";
import { managedKey, seal, type Secret } from "../secrets/types.ts";
import { KEY_LIMIT_MAX_BYTES, KeyReadCapability } from "../spend/capability.ts";
import { isRawNumber, isRawObject, parseRawJson, type RawValue } from "../spend/raw-json.ts";

// Mastra 1.85 creates the provider and reads global fetch. Only the SDK call in
// this async context may exchange its inert placeholder for the configured key.
interface Sending { credential: Secret; base?: string; marker: string }
const sending = new AsyncLocalStorage<Sending>();
const installed = new WeakSet<typeof fetch>();
const markers = new WeakMap<Secret, string>();
// A route is known by the key it was built with. A key file read again after rotation gives the route a new key
// (token-agent/route-health.ts) without rebuilding its dispatch; a watcher hears the route's 401 and 403 answers.
const replacements = new WeakMap<Secret, Secret>();
const statusWatchers = new WeakMap<Secret, (status: number) => void>();
const currentKey = (credential: Secret): Secret => replacements.get(credential) ?? credential;
/** The key the route built with `route` sends now: its rotated key file's once installed (route admission, model-routes.ts). */
export const currentRouteKey = currentKey;

/** From now on the route built with `route` sends `next`; the caller registers `next` with the scanner first. */
export function replaceRouteKey(route: Secret, next: Secret): void { replacements.set(route, next); }

/** Hears each 401 or 403 a model call of the route built with `route` is answered with; returns its removal. */
export function watchRouteStatus(route: Secret, watcher: (status: number) => void): () => void {
  statusWatchers.set(route, watcher);
  return () => { if (statusWatchers.get(route) === watcher) statusWatchers.delete(route); };
}

/** Authentication-family header names (lowercased, design §§1.4 & 4.7, S20). */
const authFamilyHeaders = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-goog-api-key",
]);

/** Returns true if a header map contains any authentication-family header (case-insensitive). */
function hasAuthFamilyHeader(headers: Readonly<Record<string, string>> | Headers | undefined): boolean {
  if (headers === undefined) return false;
  if (headers instanceof Headers) {
    let found = false;
    headers.forEach((_value, name) => {
      if (authFamilyHeaders.has(name.toLowerCase())) found = true;
    });
    return found;
  }
  return Object.keys(headers).some((name) => authFamilyHeaders.has(name.toLowerCase()));
}

// A copy, so nothing the callee does to it can change what is sent; the transport never rewrites the body.
function bodyBytes(body: BodyInit | null | undefined): Uint8Array<ArrayBuffer> | undefined {
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
  if (ArrayBuffer.isView(body)) {
    const out = new Uint8Array(new ArrayBuffer(body.byteLength));
    out.set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    return out;
  }
  return undefined;
}

function install(): typeof fetch {
  const inner = globalThis.fetch;
  if (installed.has(inner)) return inner;
  const transport: typeof fetch = async (input, init) => {
    const route = sending.getStore();
    if (!route) return inner(input, init);
    // The destination, method, headers and body are fixed here; nothing the caller changes afterwards reaches the wire.
    const request = input instanceof Request ? input : undefined;
    const url = new URL(input instanceof Request ? input.url : input instanceof URL ? input.href : input);
    const destination = url.href;
    if (!route.base && url.protocol !== "https:") throw new Error("model-destination-refused");
    if (route.base && !destination.startsWith(route.base.replace(/\/$/, "") + "/")) throw new Error("model-destination-refused");
    const method = init?.method ?? request?.method ?? "GET";
    const headers = new Headers(init?.headers ?? request?.headers);
    const signal = init?.signal ?? request?.signal;
    const given = init?.body;
    // A string cannot change; bytes are copied, so the caller's buffer stays apart from what is sent.
    const sent = typeof given === "string" ? given : bodyBytes(given);
    // Find the marker headers without revealing anything; the key is read only just before the inner fetch.
    const slots = ["authorization", "x-api-key", "api-key", "x-goog-api-key"].flatMap((name): [string, string][] => {
      const value = headers.get(name);
      return value === route.marker ? [[name, ""]] : value === "Bearer " + route.marker ? [[name, "Bearer "]] : [];
    });
    if (slots.length === 0) throw new Error("model-credential-unsupported");
    // Every key header must be one the engine fills: any other value beside it (an ambient token) is refused.
    for (const name of authFamilyHeaders) {
      const value = headers.get(name);
      if (value !== null && value !== route.marker && value !== "Bearer " + route.marker) throw new Error("model-credential-unsupported");
    }
    const key = reveal(currentKey(route.credential));
    for (const [name, prefix] of slots) headers.set(name, prefix + key);
    // The caller's other options and a Request input's own body are kept.
    const options = { ...init, method, headers, body: sent ?? given, redirect: "error" as const, signal };
    const response = await sending.exit(() => request ? inner(new Request(request, options)) : inner(destination, options));
    // Only the status leaves: never the body, which may echo the request. The watcher runs outside this send's context,
    // so a probe it starts (route-health.ts) is never taken for a model call, whichever fetch it is given.
    if (response.status === 401 || response.status === 403) {
      const watcher = statusWatchers.get(route.credential);
      const { status } = response;
      try { sending.exit(() => { watcher?.(status); }); } catch { /* a watcher never changes the answer */ }
    }
    return response;
  };
  installed.add(transport);
  globalThis.fetch = transport;
  return transport;
}

function keyOf(route: ModelRoute): Secret {
  if (route.apiKey === managedKey) {
    if (!route.credential) throw new Error("slot-unavailable");
    return route.credential;
  }
  return seal(route.apiKey);
}

export function modelRouteFromConfig(
  model: { readonly provider: string; readonly id: string; readonly apiKey: string; readonly credential?: Secret | undefined },
): ModelRoute {
  return {
    id: `${model.provider}/${model.id}`,
    apiKey: model.apiKey,
    ...(model.credential === undefined ? {} : { credential: model.credential }),
  };
}

/**
 * The headers that carry a key on a bodyless read of `url`, the one definition for every caller (a route's unpaid key
 * check here, an administrator's model list read in admin/model-list.ts): Anthropic's own address takes `x-api-key`
 * and `anthropic-version`, as Mastra's native Anthropic client sends them; every other address a bearer token.
 */
export function keyHeaders(key: Secret, url: string): [string, string][] {
  const value = reveal(key);
  return anthropicAddress(url) ? [["x-api-key", value], ["anthropic-version", "2023-06-01"]] : [["authorization", "Bearer " + value]];
}

/**
 * The unpaid check that the provider still takes a route's key (token-agent/route-health.ts): one bodyless GET under
 * a pinned single-use capability, OpenRouter's `key-limit-read` (GET https://openrouter.ai/api/v1/key) or
 * `health-models` (GET <base>/models), the key in the header the address takes (keyHeaders), with no redirect and nothing read back but the HTTP status. No model call.
 */
export async function probeRouteKey(parts: { readonly route: ModelRoute; readonly capability: KeyReadCapability; readonly signal?: AbortSignal; readonly transport?: typeof fetch }): Promise<number> {
  if (!(parts.capability instanceof KeyReadCapability)) throw new Error("key-read-capability-required");
  if (hasAuthFamilyHeader(parts.route.headers)) throw new Error("model-credential-ambiguous");
  const signal = parts.signal ?? AbortSignal.timeout(3000);
  signal.throwIfAborted();
  const url = parts.capability.url;
  parts.capability.commit({ purpose: parts.capability.purpose, method: "GET", url, hasBody: false });
  const headers = new Headers(parts.route.headers);
  for (const [name, value] of keyHeaders(currentKey(keyOf(parts.route)), url)) headers.set(name, value);
  const response = await (parts.transport ?? fetch)(url, { method: "GET", headers, redirect: "error", signal });
  await response.body?.cancel().catch(() => undefined);
  return response.status;
}

/** Narrow five-field projection returned by OpenRouter `GET /api/v1/key` (design §2.2 & §19.1). */
interface OpenRouterKeyLimitFields {
  readonly limit: string | null | undefined;
  readonly limit_reset: string | null | undefined;
  readonly limit_remaining: string | null | undefined;
  readonly usage: string | null | undefined;
  readonly usage_daily: string | null | undefined;
}

export interface OpenRouterKeyLimitResponse {
  readonly status: number;
  readonly dateHeader: string | undefined;
  readonly data: OpenRouterKeyLimitFields | undefined;
}

function rawField(value: RawValue | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (isRawNumber(value)) return value.raw;
  if (typeof value === "string") return value;
  return undefined;
}

/**
 * Reads OpenRouter key limits through the model consumer under a pinned single-use
 * `key-limit-read` capability (`GET https://openrouter.ai/api/v1/key`, no body,
 * `<= 16 KiB`, `redirect: "error"`). Returns ONLY
 * `{ limit, limit_reset, limit_remaining, usage, usage_daily }` plus the response
 * `Date` header and HTTP status.
 */
export async function readOpenRouterKeyLimit(parts: {
  readonly route: ModelRoute;
  readonly capability: KeyReadCapability;
  readonly headers?: HeadersInit;
  readonly signal?: AbortSignal;
  readonly transport?: typeof fetch;
}): Promise<OpenRouterKeyLimitResponse> {
  if (!(parts.capability instanceof KeyReadCapability) || parts.capability.purpose !== "key-limit-read") {
    throw new Error("key-read-capability-required");
  }
  if (hasAuthFamilyHeader(parts.route.headers)) throw new Error("model-credential-ambiguous");
  const headers = new Headers(parts.headers);
  if (hasAuthFamilyHeader(headers)) throw new Error("model-credential-ambiguous");
  const url = parts.capability.url;
  const signal = parts.signal ?? AbortSignal.timeout(3000);
  signal.throwIfAborted();
  // The capability's single-use commit refuses any other method, a body, another destination or reuse.
  parts.capability.commit({ purpose: "key-limit-read", method: "GET", url, hasBody: false });
  for (const [name, value] of keyHeaders(currentKey(keyOf(parts.route)), url)) headers.set(name, value);
  const response = await (parts.transport ?? fetch)(url, { method: "GET", headers, redirect: "error", signal });
  const dateHeader = response.headers.get("date") ?? undefined;
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, dateHeader, data: undefined };
  }
  const text = await readText(response, "key limit", KEY_LIMIT_MAX_BYTES);
  let parsed: RawValue;
  try {
    parsed = parseRawJson(text);
  } catch {
    return { status: response.status, dateHeader, data: undefined };
  }
  const root = isRawObject(parsed) ? parsed : undefined;
  const rawData = root !== undefined && isRawObject(root["data"]) ? root["data"] : undefined;
  if (rawData === undefined) {
    return { status: response.status, dateHeader, data: undefined };
  }
  return {
    status: response.status,
    dateHeader,
    data: {
      limit: rawField(rawData["limit"]),
      limit_reset: rawField(rawData["limit_reset"]),
      limit_remaining: rawField(rawData["limit_remaining"]),
      usage: rawField(rawData["usage"]),
      usage_daily: rawField(rawData["usage_daily"]),
    },
  };
}

export function routerModel(route: ModelRoute) {
  const credential = keyOf(route);
  const marker = markers.get(credential) ?? "engine-managed-" + randomUUID();
  markers.set(credential, marker);
  const model = new ModelRouterLanguageModel({ id: route.id, url: route.url, api: route.api, apiKey: marker, headers: route.headers && { ...route.headers } });
  return new Proxy(model, {
    get(target, property) {
      if (property === "doGenerate" || property === "doStream") {
        return async (...args: Parameters<typeof target.doStream>) => {
          // The route's own URL, else a known provider's own address, never one its <PROVIDER>_BASE_URL or Mastra's
          // gateway sets (model-destinations.ts): config.ts refuses any other provider without a URL, and a route
          // with no fixed address sends nothing.
          const base = route.url ?? nativeProviderBase(route.id.slice(0, route.id.indexOf("/")), process.env);
          if (base === undefined) throw new Error("model-destination-refused");
          install();
          return sending.run({ credential, base, marker }, () => target[property](...args));
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) as unknown : value;
    },
  });
}

export function configuredModel(model: MastraModelConfig): MastraModelConfig {
  const candidate: unknown = model;
  if (candidate && typeof candidate === "object" && "id" in candidate && "apiKey" in candidate && typeof candidate.apiKey === "string")
    return routerModel(candidate as ModelRoute);
  return model;
}
