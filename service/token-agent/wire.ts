import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

// What the engine and the relay app (tools/token-app) both use on the wire, in one place. It imports node:crypto
// alone, which the app sandbox allows: the relay app's packager bundles this file into the app beside its own sources
// (tools/token-app/package.ts), so each side signs, checks and admits by the same definition.

export const relayBodyBytes = 16 * 1024;
export const adminBodyEncodingHeader = "x-agent-core-body-encoding";
export const adminSealedBodyVersion = "aes-256-gcm-v1";

const adminBodySalt = Buffer.from("agent-core:admin-body-salt/v1", "utf8");
const adminBodyDomain = "agent-core:admin-body/v1";
const adminBodyInfo = Buffer.from(adminBodyDomain, "utf8");

export interface AdminBodyAad {
  readonly method: string;
  readonly pathname: string;
  readonly query: string;
  readonly ifMatch: string;
  readonly surface: "api" | "rc-slash" | "rc-modal";
  readonly timestamp: string;
  readonly nonce: string;
  readonly actor: string;
}

/** Purpose-bound 32-byte AES-256-GCM key derived from the admin app secret via HKDF-SHA256. */
export function deriveAdminBodyKey(secret: string | Uint8Array): Buffer {
  if (typeof secret === "string") {
    const ikm = Buffer.from(secret, "utf8");
    try { return Buffer.from(hkdfSync("sha256", ikm, adminBodySalt, adminBodyInfo, 32)); }
    finally { ikm.fill(0); }
  }
  return Buffer.from(hkdfSync("sha256", secret, adminBodySalt, adminBodyInfo, 32));
}

const canonicalBodyAad = (aad: AdminBodyAad): Buffer =>
  Buffer.from(JSON.stringify([adminBodyDomain, aad.method.toUpperCase(), aad.pathname, aad.query, aad.ifMatch, aad.surface, aad.timestamp, aad.nonce, aad.actor]), "utf8");

/** Seals a UTF-8 JSON body for an admin write under the purpose-bound body key and request AAD. */
export function sealAdminBody(secret: string | Uint8Array, aad: AdminBodyAad, plain: Uint8Array): string {
  const key = deriveAdminBodyKey(secret);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    cipher.setAAD(canonicalBodyAad(aad));
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({ v: 1, alg: "aes-256-gcm", iv: iv.toString("hex"), ct: ct.toString("base64"), tag: tag.toString("hex") });
  } finally {
    key.fill(0);
  }
}

/** Verifies and opens an `aes-256-gcm-v1` wire envelope with a derived 32-byte key and bound request AAD. */
export function openAdminBodyWithKey(key: Uint8Array, aad: AdminBodyAad, wire: Uint8Array, maxPlainBytes: number): { readonly ok: true; readonly plain: Buffer } | { readonly ok: false; readonly reason: "invalid" | "too-large" } {
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(wire)); }
  catch { return { ok: false, reason: "invalid" }; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, reason: "invalid" };
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 5 || !keys.every((k) => k === "v" || k === "alg" || k === "iv" || k === "ct" || k === "tag")) return { ok: false, reason: "invalid" };
  const { v, alg, iv, ct, tag } = record;
  if (v !== 1 || alg !== "aes-256-gcm" || typeof iv !== "string" || !/^[0-9a-f]{24}$/.test(iv)
    || typeof tag !== "string" || !/^[0-9a-f]{32}$/.test(tag) || typeof ct !== "string" || ct.length === 0) {
    return { ok: false, reason: "invalid" };
  }
  const ciphertext = Buffer.from(ct, "base64");
  if (ciphertext.length === 0 || ciphertext.toString("base64") !== ct) return { ok: false, reason: "invalid" };
  if (ciphertext.length > maxPlainBytes) return { ok: false, reason: "too-large" };
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "hex"), { authTagLength: 16 });
    decipher.setAAD(canonicalBodyAad(aad));
    decipher.setAuthTag(Buffer.from(tag, "hex"));
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (plain.length === 0) return { ok: false, reason: "invalid" };
    if (plain.length > maxPlainBytes) { plain.fill(0); return { ok: false, reason: "too-large" }; }
    return { ok: true, plain };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

export interface RoomHint { agentName: string; roomIds: string[]; dmAllowed: boolean; notJoined?: boolean }
/** One room refusal the relay may turn into a private hint for the person who asked. */
export interface RoomRefusalNotice { roomId: string; userId: string; hint: RoomHint }
export type LiveNoticeReason = "queued" | "busy" | "user_busy" | "hourly_limit" | "daily_limit" | "questions-disabled" | "answered-in-dm" | "ask-in-dm";
/** Each redirected question needs its own private notice. The question limit already bounds these. */
export const perQuestionNotice = (reason?: LiveNoticeReason): boolean => reason === "answered-in-dm" || reason === "ask-in-dm";
export type RelayNotice =
  | RoomRefusalNotice
  | { roomId: string; userId: string; reason: LiveNoticeReason; threadId?: string }
  | { roomId: string; userId: string; reason: "room-removed"; agentName: string; threadId?: string };

/** Personal account buttons shared with the relay. */
export const personalAllowActionId = "token-agent-personal-allow";
export const personalDisconnectActionId = "token-agent-personal-disconnect";
export const personalShareActionId = "token-agent-personal-share";
export const signInLinkActionId = "token-agent-signin";

/** Channel lesson Undo button shared with the relay (ADR 0084). */
export const lessonUndoActionId = "token-agent-lesson-undo";
export const lessonUndoBlockId = "token-agent-lesson-note";

const rfc3986 = (text: string): string => encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
/** The query as an admin signature covers it: every pair percent-encoded (RFC 3986) and sorted by key, then value. */
export function canonicalQuery(search: string): string {
  return [...new URLSearchParams(search)].map(([key, value]) => [rfc3986(key), rfc3986(value)] as const)
    .sort(([ak, av], [bk, bv]) => ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`).join("&");
}

/** The `v1-admin` string the relay app signs (ADR 0079): every field LF-joined, ending with the SHA-256 of the raw body. */
export function canonicalAdminString(fields: { surface?: "rc-slash" | "rc-modal"; bodyEncoding?: string; timestamp: string; nonce: string; actor: string; method: string; pathname: string; query: string; ifMatch: string; body: Uint8Array }): string {
  const bodyHash = createHash("sha256").update(fields.body).digest("hex");
  return ["v1-admin", fields.timestamp, fields.nonce, fields.actor, fields.method.toUpperCase(), fields.pathname, fields.query, fields.ifMatch,
    ...(fields.surface === undefined ? [] : [fields.surface]),
    ...(fields.bodyEncoding === undefined ? [] : [`body-encoding:${fields.bodyEncoding}`]),
    bodyHash].join("\n");
}

/** Roles that never administer through the relay app, whatever else the account holds. */
const notAdministratorRoles: readonly string[] = ["bot", "guest", "anonymous", "app"];

/**
 * Whether a Rocket.Chat account may administer through the relay app: active, a person (`user`), known to be local
 * (`federated` exactly false), holding `admin` and no role that never administers. The engine checks a relay app write
 * by it (service/admin/http.ts); the app checks the person who runs its admin command by it before any request.
 */
export function relayAdministrator(account: { roles: readonly string[]; type: string; active: boolean; federated?: boolean | undefined }): boolean {
  return account.active && account.type === "user" && account.federated === false && account.roles.includes("admin")
    && !account.roles.some((role) => notAdministratorRoles.includes(role));
}
