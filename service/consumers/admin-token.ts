import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { registerDerived } from "../secrets/registered.ts";
import { reveal } from "../secrets/reveal.ts";
import { type Secret, seal } from "../secrets/types.ts";
import { type AdminBodyAad, deriveAdminBodyKey, openAdminBodyWithKey } from "../token-agent/wire.ts";
import { readSealedFile } from "./sealed-file.ts";

// The admin listener's credentials (ADR 0079, service/admin/http.ts), revealed only here: the operator's root bearer
// token, kept only as its SHA-256 once read; the relay app's admin HMAC secret, used only to check a signature and to
// key the actor hash a log line carries; and a minted token, revealed once into the one response that delivers it.
// Each is registered with the log scanner before any use, so no log line can carry it.

/** The SHA-256 of a bearer token's UTF-8 bytes, the only form the engine keeps or compares. */
export const bearerDigest = (token: string): Buffer => createHash("sha256").update(token, "utf8").digest();

/**
 * The root token's digest, from TOKEN_AGENT_ADMIN_TOKEN_FILE read as every engine secret is (sealed-file.ts). The
 * value is at least 32 characters; anything else, and any file the reader refuses, stops the start with
 * `setting-invalid: TOKEN_AGENT_ADMIN_TOKEN_FILE`.
 */
export function readAdminRootToken(path: string): Buffer {
  let value: string;
  try { value = readSealedFile(path, (text) => text.length >= 32 && text.length <= 4096 && !/\s/.test(text)).value; }
  catch { throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_TOKEN_FILE"); }
  registerDerived("admin-root-token", value);
  return bearerDigest(value);
}

export interface AdminAppKey {
  /** Whether `signature` is `v1=<hex>` of the HMAC-SHA256 of `canonical` under the app secret. */
  verify(canonical: string, signature: string): boolean;
  /** A keyed hash of a Rocket.Chat user id, the only form of the actor a log line carries. */
  actorKey(userId: string): string;
  /** Whether another secret, the relay secret, has the same value, compared by SHA-256 digest in constant time. */
  sameAs(other: Secret): boolean;
  /** Verifies and opens a sealed `aes-256-gcm-v1` admin request body under the secret's derived body key. */
  openBody(aad: AdminBodyAad, wire: Uint8Array, maxPlainBytes: number): ReturnType<typeof openAdminBodyWithKey>;
}

/** The relay app's admin secret, from TOKEN_AGENT_ADMIN_APP_SECRET_FILE, distinct from the relay secret. */
export function readAdminAppSecret(path: string): AdminAppKey {
  let secret: Secret;
  try { secret = seal(readSealedFile(path, (text) => text.length >= 32 && text.length <= 4096).value); }
  catch { throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_APP_SECRET_FILE"); }
  registerDerived("admin-app-secret", secret);
  return adminAppKey(secret);
}

/** The checks one admin app secret allows; exported for tests that hold a secret of their own. */
export function adminAppKey(secret: Secret): AdminAppKey {
  const raw = reveal(secret);
  const actorBytes = createHmac("sha256", raw).update("agent-core admin actor key").digest();
  const bodyKey = deriveAdminBodyKey(raw);
  return {
    verify(canonical, signature) {
      if (!/^v1=[0-9a-f]{64}$/.test(signature)) return false;
      const expected = createHmac("sha256", reveal(secret)).update(canonical, "utf8").digest();
      return timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"));
    },
    actorKey: (userId) => createHmac("sha256", actorBytes).update(userId, "utf8").digest("hex").slice(0, 32),
    sameAs(other) { return timingSafeEqual(bearerDigest(reveal(secret)), bearerDigest(reveal(other))); },
    openBody: (aad, wire, maxPlainBytes) => openAdminBodyWithKey(bodyKey, aad, wire, maxPlainBytes),
  };
}

/**
 * The one response body that carries a minted token. The token is registered with the scanner under its own id first,
 * so a later log line, error or response that held it would be withheld; the caller sends this body once, with
 * `Cache-Control: no-store`, and a replay of the same mint gets a receipt without it.
 */
export function mintedTokenBody(tokenId: string, token: Secret, receipt: Record<string, unknown>): string {
  registerDerived(`admin-token:${tokenId}`, token);
  return JSON.stringify({ ...receipt, tokenId, token: reveal(token) });
}
