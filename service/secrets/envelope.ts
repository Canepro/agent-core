import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { readSealedFile } from "../consumers/sealed-file.ts";

// The admin keyring (ADR 0079): TOKEN_AGENT_ADMIN_KEK_FILE holds
// `{ "activeKeyId": "<id>", "keys": { "<id>": "<base64 of 32 bytes>" } }`, read through readSealedFile so a
// kubelet `root:<egid> 0440` mount works. Each key id yields three independent HKDF-SHA256 subkeys, one per use, so a
// sealed credential, a connector OAuth token and a credential fingerprint never share a key. Retired key ids stay in
// the ring until every backup that might hold their ciphertext has aged out. Sealing is AES-256-GCM with a fresh
// 96-bit nonce and an associated data tuple naming the use, the caller's address (for an admin slot: the schema,
// slot, registration and generation) and the key, so a ciphertext moved to another address, use or key id fails to
// open. This module works on bytes only: consumers/admin-secret.ts and connectors/personal-tokens.ts turn them into
// and out of sealed `Secret` values.

export type Subkey = "admin-secrets/v1" | "connector-oauth/v1" | "credential-fingerprint/v1";

export const keyIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_KEYS = 16;

export interface Keyring { readonly activeKeyId: string; readonly keys: ReadonlyMap<string, Buffer> }

/** Where a sealed value belongs; every field is bound into the associated data. */
export interface SlotAddress {
  readonly schema: string;
  readonly slotKind: string;
  readonly slotId: string;
  readonly registrationId: string | null;
  readonly generation: number;
}

export interface SealedBytes { readonly keyId: string; readonly nonceHex: string; readonly ciphertextB64: string; readonly tagHex: string }

export type EnvelopeRefusal = "keyring-invalid" | "key-unknown" | "open-failed";

export class EnvelopeError extends Error {
  override name = "EnvelopeError";
  readonly reason: EnvelopeRefusal;
  constructor(reason: EnvelopeRefusal) { super(reason); this.reason = reason; }
}

const canonicalKey = (b64: unknown): Buffer | undefined => {
  if (typeof b64 !== "string") return undefined;
  const bytes = Buffer.from(b64, "base64");
  return bytes.length === 32 && bytes.toString("base64") === b64 ? bytes : undefined;
};

/** Parses a keyring document; refuses anything but 1 to 16 well-named 32-byte keys with the active one among them. */
export function parseKeyring(text: string): Keyring {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new EnvelopeError("keyring-invalid"); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new EnvelopeError("keyring-invalid");
  const { activeKeyId, keys, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof activeKeyId !== "string" || typeof keys !== "object" || keys === null || Array.isArray(keys)) throw new EnvelopeError("keyring-invalid");
  const entries = Object.entries(keys as Record<string, unknown>);
  if (entries.length < 1 || entries.length > MAX_KEYS) throw new EnvelopeError("keyring-invalid");
  const ring = new Map<string, Buffer>();
  for (const [id, b64] of entries) {
    const key = canonicalKey(b64);
    if (!keyIdPattern.test(id) || key === undefined) throw new EnvelopeError("keyring-invalid");
    ring.set(id, key);
  }
  if (!ring.has(activeKeyId)) throw new EnvelopeError("keyring-invalid");
  return { activeKeyId, keys: ring };
}

/** Reads the keyring file (owner-only, or kubelet's root:<egid> 0440); refuses with a SealedFileError or EnvelopeError. */
export function readKeyring(path: string): Keyring {
  const usable = (value: string): boolean => { try { parseKeyring(value); return true; } catch { return false; } };
  return parseKeyring(readSealedFile(path, usable).value);
}

/** One use's 32-byte key under a key id of the ring. */
export function subkey(ring: Keyring, keyId: string, info: Subkey): Buffer {
  const master = ring.keys.get(keyId);
  if (master === undefined) throw new EnvelopeError("key-unknown");
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), info, 32));
}

/** The admin slot's associated data fields, in the order every sealed admin secret was written with. */
const slotFields = (at: SlotAddress): readonly (string | number | null)[] => [at.schema, at.slotKind, at.slotId, at.registrationId, at.generation];

/** The associated data: the use, the caller's address fields and the key id, so a sealed value opens only where it was sealed. */
const associated = (use: Subkey, fields: readonly (string | number | null)[], keyId: string): Buffer =>
  Buffer.from(JSON.stringify([use, ...fields, keyId]), "utf8");

/** Seals bytes under the ring's active key and `use`'s subkey, bound to `fields`. */
export function sealFor(ring: Keyring, use: Subkey, fields: readonly (string | number | null)[], plain: Buffer): SealedBytes {
  const keyId = ring.activeKeyId;
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", subkey(ring, keyId, use), nonce, { authTagLength: 16 });
  cipher.setAAD(associated(use, fields, keyId));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { keyId, nonceHex: nonce.toString("hex"), ciphertextB64: body.toString("base64"), tagHex: cipher.getAuthTag().toString("hex") };
}

/** Opens a value sealed by `sealFor` with the same use and fields; any other field, use, key or a changed byte refuses. */
export function openFor(ring: Keyring, use: Subkey, fields: readonly (string | number | null)[], sealed: SealedBytes): Buffer {
  if (!ring.keys.has(sealed.keyId)) throw new EnvelopeError("key-unknown");
  if (!/^[0-9a-f]{24}$/.test(sealed.nonceHex) || !/^[0-9a-f]{32}$/.test(sealed.tagHex)) throw new EnvelopeError("open-failed");
  try {
    const decipher = createDecipheriv("aes-256-gcm", subkey(ring, sealed.keyId, use), Buffer.from(sealed.nonceHex, "hex"), { authTagLength: 16 });
    decipher.setAAD(associated(use, fields, sealed.keyId));
    decipher.setAuthTag(Buffer.from(sealed.tagHex, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertextB64, "base64")), decipher.final()]);
  } catch { throw new EnvelopeError("open-failed"); }
}

/** Seals bytes under the ring's active key for one admin slot address. */
export const sealBytes = (ring: Keyring, at: SlotAddress, plain: Buffer): SealedBytes => sealFor(ring, "admin-secrets/v1", slotFields(at), plain);

/** Opens a sealed admin value for the slot address it was sealed for; any other address, key or a changed byte refuses. */
export const openBytes = (ring: Keyring, at: SlotAddress, sealed: SealedBytes): Buffer => openFor(ring, "admin-secrets/v1", slotFields(at), sealed);

/**
 * A fingerprint key's check value: an HMAC of a fixed label under the key. It names which key made a fingerprint
 * without revealing the key, so a later start can tell a changed key from a changed credential.
 */
export const keyCheckValue = (key: Buffer): string => createHmac("sha256", key).update("agent-core:fingerprint-key-check/v1").digest("hex");
