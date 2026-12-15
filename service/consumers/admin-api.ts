import { reveal, Secret } from "../secrets/reveal.ts";

// The operator's admin bearer on its way out (ADR 0079 PR 3): the one place the CLI's admin client reveals it, into
// the one header of a request to the admin origin the client checked, and a bot's token into the one body that sets
// its slot. The engine's side is admin-token.ts.

/** The engine's bearer grammar (service/admin/http.ts): printable ASCII without a space, at most 4,096 bytes. */
export const bearerShape = /^[\x21-\x7e]{1,4096}$/;

/** Whether a sealed bearer fits the grammar; the value never leaves. */
export const bearerFits = (token: Secret): boolean => bearerShape.test(reveal(token));

const files = new WeakMap<Secret, string>();

/** A bearer read from a file, marked with the opened file's device and inode. */
export const fromFile = (token: Secret, file: { dev: number; ino: number }): Secret => { files.set(token, `${String(file.dev)}:${String(file.ino)}`); return token; };

/**
 * Whether two bearers are one: read from the same file, or equal. The values are compared over the grammar's whole
 * length whatever they hold, so the time taken tells nothing of where they differ; the CLI's remote driver loads no
 * builtin but node:fs, so not node:crypto's timingSafeEqual.
 */
export function sameBearer(one: Secret, other: Secret): boolean {
  const file = files.get(one);
  if (file !== undefined && file === files.get(other)) return true;
  const a = reveal(one), b = reveal(other);
  let differ = a.length ^ b.length;
  for (let at = 0; at < 4096; at += 1) differ |= (a.charCodeAt(at) | 0) ^ (b.charCodeAt(at) | 0);
  return differ === 0;
}

/** One request to the admin API, with the bearer added to the caller's headers. */
export function adminFetch(url: string, token: Secret, headers: Record<string, string>, init: Omit<RequestInit, "headers">): Promise<Response> {
  return fetch(url, { ...init, headers: { ...headers, authorization: `Bearer ${reveal(token)}` } });
}

/** A JSON body with each sealed value in it revealed, at the moment it is sent to the checked admin origin and nowhere else. */
export function adminBody(body: unknown): string {
  const open = (value: unknown): unknown => value instanceof Secret ? reveal(value)
    : Array.isArray(value) ? value.map(open)
    : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, open(inner)])) : value;
  return JSON.stringify(open(body));
}
