// Approved secret consumer for operator-registered read-only connectors (decisions 448, 471, 476). The only place a
// connector's credential becomes a request header: `Authorization: Bearer <value>`, or the value alone in one header
// the operator names; and the only place a whole-address secret becomes the URL a connector dials (ADR 0072 P2). This
// file reads each value from its reference and seals it, registers it with the matcher, writes it, fingerprints it,
// and owns the list of headers a credential may never be sent in; service/connectors/secret.ts decides which request
// may carry the sealed value.
import { createHmac, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ConnectorRefusal } from "../connectors/refusal.ts";
import { registerDerived } from "../secrets/registered.ts";
import { reveal, type Secret, seal } from "../secrets/reveal.ts";

/** How the credential goes on the wire: `Authorization: Bearer <value>`, the value alone in one named header, or `none` for a public server. */
export const authMode = z.string().regex(/^(?:none|bearer|header:[A-Za-z][A-Za-z0-9-]{0,63})$/)
  .refine((mode) => mode === "none" || mode === "bearer" || !reservedHeader(mode.slice("header:".length)));

/**
 * Headers a credential may never be sent in (decision 476): those the wire or the HTTP layer owns, those that route or
 * forward a request, and `Authorization` itself, which only bearer mode writes.
 */
function reservedHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return ["authorization", "host", "cookie", "set-cookie", "content-type", "content-length", "content-encoding", "accept", "accept-encoding",
    "transfer-encoding", "connection", "keep-alive", "upgrade", "te", "trailer", "expect", "origin", "referer", "forwarded",
    "mcp-session-id", "mcp-protocol-version", "last-event-id"].includes(lower) ||
    ["proxy-", "x-forwarded-", "sec-", "mcp-"].some((prefix) => lower.startsWith(prefix));
}

/** Writes the connector credential on one request's headers in the connector's auth mode (decision 471). */
export function setConnectorCredential(headers: Pick<Headers, "set">, auth: string, secret: Secret): void {
  if (auth === "none" || !authMode.safeParse(auth).success) throw new ConnectorRefusal("connector-auth-invalid");
  const value = reveal(secret);
  if (auth.startsWith("header:")) headers.set(auth.slice("header:".length), value);
  else headers.set("authorization", `Bearer ${value}`);
}

/** Where references resolve: `file:<name>` in the operator's mounted secret folder, `env:<name>` in the environment. */
export interface SecretSource { readonly dir?: string | undefined; readonly env?: NodeJS.ProcessEnv }

/** The largest secret file read: a credential, not a document (decision 476). */
export const SECRET_FILE_BYTES = 64 * 1024;
/** The only environment entries a reference may name; never the engine's own settings (decision 476). */
export const SECRET_ENV_PREFIX = "AGENT_CORE_CONNECTOR_SECRET_";

/**
 * A `file:` reference's value: the name must resolve, after every link, to a regular file inside the secret folder
 * that only its owner may read (0600 or tighter), at most `SECRET_FILE_BYTES`. The file is opened without blocking and checked on the open descriptor, so a FIFO, a
 * device or a link out of the folder refuses with a fixed code naming the reference.
 */
function readSecretFile(reference: string, dir: string, name: string): string {
  const root = realpathSync(dir);
  let path: string;
  try { path = realpathSync(join(root, name)); }
  catch { throw new ConnectorRefusal("connector-secret-missing", reference); }
  if (dirname(path) !== root) throw new ConnectorRefusal("connector-secret-outside", reference);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new ConnectorRefusal("connector-secret-not-file", reference);
    // Only its owner may read it; unlike the engine's other secret files (consumers/sealed-file.ts), not yet kubelet's 0440.
    if ((stat.mode & 0o077) !== 0) throw new ConnectorRefusal("connector-secret-open", reference);
    if (stat.size > SECRET_FILE_BYTES) throw new ConnectorRefusal("connector-secret-too-large", reference);
    const bytes = Buffer.alloc(stat.size);
    const read = stat.size === 0 ? 0 : readSync(fd, bytes, 0, stat.size, 0);
    return bytes.subarray(0, read).toString("utf8").trim();
  } finally { closeSync(fd); }
}

/**
 * Reads the reference's value now, sealed: no module outside service/consumers/ sees the plain value. Refuses with a
 * fixed code and the reference's name, never with a value.
 */
export function readSecret(reference: string, source: SecretSource): Secret {
  const colon = reference.indexOf(":");
  const kind = reference.slice(0, colon), name = reference.slice(colon + 1);
  let value: string | undefined;
  try {
    if (kind === "file" && source.dir !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) value = readSecretFile(reference, source.dir, name);
    else if (kind === "env" && name.startsWith(SECRET_ENV_PREFIX) && /^[A-Z][A-Z0-9_]{0,127}$/.test(name)) value = (source.env ?? process.env)[name]?.trim();
  } catch (error) {
    if (error instanceof ConnectorRefusal) throw error;
    value = undefined;
  }
  if (value === undefined || value === "") throw new ConnectorRefusal("connector-secret-missing", reference);
  if (!/^[\x21-\x7e]+$/.test(value)) throw new ConnectorRefusal("connector-secret-unusable", reference);
  return seal(value);
}

/** Registers the value with the matcher (held already: nothing changes). Refuses a value the matcher cannot hold. */
export function protectSecret(connector: string, reference: string, value: Secret): void {
  try { registerDerived(`connector:${connector}`, value); }
  catch { throw new ConnectorRefusal("connector-secret-unusable", reference); }
}

/** The matcher's floor (service/secrets/registered.ts): a part shorter than this is left to the whole value. */
const MATCHED_BYTES = 12;

/**
 * A whole-address secret (ADR 0072 P2): the reference's value is the connector's complete endpoint URL, its path or
 * query carrying a key. Only its public origin and a display path leave here, and only from the one value the caller
 * read. A path segment shows only while it is shorter than the matcher's floor and a plain word (letters, `_`, `-`)
 * or a short version (`v1`); every other segment shows as `redacted`, and the query never shows. So nothing the
 * display path keeps is long enough to be a key, and every part long enough is registered (`protectConnectorUrl`).
 * Plain `http:` only with `plaintext`; never userinfo or a fragment.
 */
export function wholeAddress(secret: Secret, reference: string, plaintext = false): { origin: string; path: string; personalPath?: string } {
  const url = URL.parse(reveal(secret));
  if (url?.username !== "" || url.password !== "" || url.hash !== "" || !(url.protocol === "https:" || (plaintext && url.protocol === "http:")))
    throw new ConnectorRefusal("connector-url-invalid", reference);
  // OAuth needs the exact public resource, including a final slash. Keep shared display paths stable.
  return { origin: url.origin, path: displayPath(url), ...(publicPath(url) && { personalPath: url.pathname }) };
}

/** A path segment a whole-address display path may show: a plain word or a short version, below the matcher's floor. */
const publicSegment = (segment: string) => segment.length < MATCHED_BYTES && (/^[A-Za-z][A-Za-z_-]*$/.test(segment) || /^v[0-9]{1,2}$/.test(segment));
const publicPath = (url: URL) => url.pathname.split("/").every((segment) => segment === "" || publicSegment(segment));
const displayPath = (url: URL) => "/" + url.pathname.split("/").filter((segment) => segment !== "").map((segment) => publicSegment(segment) ? segment : "redacted").join("/");

/**
 * The whole-address URL a run or listing dials, in its normalized spelling, only while its origin and display path
 * are still the registered `endpoint` (origin and path): a value whose public path moved never reaches the wire.
 */
export function connectorUrl(secret: Secret, endpoint: string, personal = false): string {
  const url = URL.parse(reveal(secret));
  if (url?.username !== "" || url.password !== "" || url.hash !== "" ||
      (personal ? !publicPath(url) || url.origin + url.pathname !== endpoint : url.origin + displayPath(url) !== endpoint)) throw new Error("connection-not-in-fence");
  return url.href;
}

/**
 * Registers a whole-address URL with the matcher: the whole value, and each part that could carry its key on its own
 * (the query, each query value, each path segment), whether or not the display path shows it. The matcher holds
 * values of `MATCHED_BYTES` or more; a shorter part is left to the whole value.
 */
export function protectConnectorUrl(connector: string, reference: string, value: Secret): void {
  const url = URL.parse(reveal(value));
  if (url === null) throw new ConnectorRefusal("connector-url-invalid", reference);
  protectSecret(connector, reference, value);
  const parts = [url.search.slice(1), ...url.searchParams.values(), ...url.pathname.split("/")];
  for (const part of parts) if (Buffer.byteLength(part) >= MATCHED_BYTES) protectSecret(connector, reference, seal(part));
}

/**
 * The keyed fingerprint of a connector's resolved credential (ADR 0072 P2): an HMAC under the installation's
 * fingerprint key over the registration and the token and whole-address URL bytes. Stored in the registry only on an
 * operator save or migration, it lets the engine see a value swapped behind an unchanged reference.
 */
export function credentialFingerprint(key: string | Buffer, registrationId: string, credential: { readonly token?: Secret | undefined; readonly url?: Secret | undefined }): string {
  const body = JSON.stringify(["connector-credential/v1", registrationId, credential.token === undefined ? null : reveal(credential.token),
    credential.url === undefined ? null : reveal(credential.url)]);
  return createHmac("sha256", key).update(body).digest("hex");
}

/** Whether a fingerprint just computed is the stored one, compared in constant time. */
export function sameFingerprint(seen: string, stored: string | undefined): boolean {
  if (stored === undefined || !/^[0-9a-f]{64}$/.test(stored)) return false;
  // Both are 64 lowercase hex characters: equal-length bytes as written, no decode needed.
  return /^[0-9a-f]{64}$/.test(seen) && timingSafeEqual(Buffer.from(seen), Buffer.from(stored));
}
