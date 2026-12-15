import { HttpStatusCode, type IHttp, type ILogger, type IModify, type IRead } from "@rocket.chat/apps-engine/definition/accessors";
import type { IApiEndpoint, IApiResponse } from "@rocket.chat/apps-engine/definition/api";
import { settingIds } from "./relay.ts";
import { maxSkewSeconds, signatureHeader, timestampHeader, verify } from "./signing.ts";

const noncePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const maxNonces = 10_000;
export const ttlMs = 2 * maxSkewSeconds * 1000;
export const answer = (status: HttpStatusCode, content: Record<string, unknown>): IApiResponse => ({ status, headers: { "content-type": "application/json" }, content });
type Refuse = (status: HttpStatusCode, reason: string) => IApiResponse;

/** Each path has its own closed body shape and replay cache. Only authenticated requests can fill it. */
export function signedEndpoint<T>(path: string, logger: () => ILogger, maxBytes: number,
  shape: (body: Record<string, unknown>) => T | undefined,
  handle: (event: T, read: IRead, refuse: Refuse, modify: IModify, http: IHttp) => Promise<IApiResponse>,
  busy?: (event: T, now: number) => boolean): IApiEndpoint {
  const seen = new Map<string, number>();
  const logPath = path === "entry-check" ? "/entry-check" : path;
  return {
    path,
    async post(request, _endpoint, read, modify, http) {
      const refused: Refuse = (status, reason) => {
        logger().warn(`token-relay: ${logPath} refused (${reason})`);
        return answer(status, { error: reason });
      };
      // Apps-Engine may hand over a parsed body. The sender signs JSON.stringify of a plain object.
      const content: unknown = request.content;
      const raw = typeof content === "string" ? content : JSON.stringify(content ?? null);
      if (Buffer.byteLength(raw, "utf8") > maxBytes) return refused(HttpStatusCode.REQUEST_ENTITY_TOO_LARGE, "size");
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(request.headers)) headers[key.toLowerCase()] = value;
      const secret: unknown = await read.getEnvironmentReader().getSettings().getValueById(settingIds.relaySecret);
      if (typeof secret !== "string" || !verify(secret, headers[signatureHeader], headers[timestampHeader], raw)) return refused(HttpStatusCode.UNAUTHORIZED, "signature");
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return refused(HttpStatusCode.BAD_REQUEST, "shape"); }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return refused(HttpStatusCode.BAD_REQUEST, "shape");
      const body = parsed as Record<string, unknown>;
      const nonce = body["nonce"];
      if (typeof nonce !== "string" || !noncePattern.test(nonce)) return refused(HttpStatusCode.BAD_REQUEST, "shape");
      const event = shape(body);
      if (event === undefined) return refused(HttpStatusCode.BAD_REQUEST, "shape");
      const now = Date.now();
      for (const [id, at] of seen) if (now - at > ttlMs) seen.delete(id);
      if (seen.has(nonce)) return refused(HttpStatusCode.CONFLICT, "replay");
      if (seen.size >= maxNonces || busy?.(event, now)) return refused(HttpStatusCode.TOO_MANY_REQUESTS, "busy");
      seen.set(nonce, now);
      return handle(event, read, refused, modify, http);
    },
  };
}
