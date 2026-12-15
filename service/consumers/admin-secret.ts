import { createHmac } from "node:crypto";
import { join, resolve } from "node:path";
import { ConnectorRefusal } from "../connectors/refusal.ts";
import { type Keyring, openBytes, sealBytes, type SealedBytes, type SlotAddress } from "../secrets/envelope.ts";
import { reveal, type Secret, seal } from "../secrets/reveal.ts";
import { readSecret, type SecretSource } from "./connector.ts";
import { readSealedFile, SealedFileError } from "./sealed-file.ts";

// The admin credential slots' plain values (ADR 0079), kept inside service/consumers/ like every other credential:
// a host reference read now, a sealed value opened under the admin keyring, and the keyed fingerprint of either.
// Callers get only sealed `Secret` values and hex digests, never the plain value.

/** The environment entries an admin host reference may name besides the connector ones (schema.sql secret_ref). */
export const ADMIN_SECRET_ENV_PREFIX = "AGENT_CORE_ADMIN_SECRET_";

/** A slot's address without its key or generation, as its fingerprint covers it. */
export type SlotName = Pick<SlotAddress, "slotKind" | "slotId" | "registrationId">;

const usableValue = (value: string): boolean => value !== "" && /^[\x21-\x7e]+$/.test(value);

/**
 * Reads a host reference (`file:<name>` in the secret folder, `env:AGENT_CORE_CONNECTOR_SECRET_*` or
 * `env:AGENT_CORE_ADMIN_SECRET_*`) now, sealed; refuses with the connector reader's fixed codes. A file goes through
 * the engine's sealed-file reader, so a Kubernetes Secret volume (kubelet's root:<egid> 0440 and `..data/` links)
 * works, the size stays within what the secret scanner takes, and the read buffer is zeroed.
 */
export function readAdminReference(reference: string, source: SecretSource): Secret {
  if (reference.startsWith("file:")) {
    const file = reference.slice(5);
    if (source.dir === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(file)) throw new ConnectorRefusal("connector-secret-missing", reference);
    try { return seal(readSealedFile(join(resolve(source.dir), file), usableValue).value); }
    catch (error) {
      const reason = error instanceof SealedFileError && error.reason !== "path" ? error.reason : "missing";
      throw new ConnectorRefusal(`connector-secret-${reason}`, reference);
    }
  }
  const name = reference.startsWith("env:") ? reference.slice(4) : undefined;
  if (!name?.startsWith(ADMIN_SECRET_ENV_PREFIX)) return readSecret(reference, source);
  const value = /^[A-Z][A-Z0-9_]{0,127}$/.test(name) ? (source.env ?? process.env)[name]?.trim() : undefined;
  if (value === undefined || value === "") throw new ConnectorRefusal("connector-secret-missing", reference);
  if (!/^[\x21-\x7e]+$/.test(value)) throw new ConnectorRefusal("connector-secret-unusable", reference);
  return seal(value);
}

/** Seals a value for its slot under the ring's active key. */
export function sealAdminSecret(ring: Keyring, at: SlotAddress, value: Secret): SealedBytes {
  const plain = Buffer.from(reveal(value), "utf8");
  try { return sealBytes(ring, at, plain); } finally { plain.fill(0); }
}

/** Opens a sealed value for its slot; refuses with an EnvelopeError when the key, address or bytes do not match. */
export function openAdminSecret(ring: Keyring, at: SlotAddress, sealed: SealedBytes): Secret {
  const plain = openBytes(ring, at, sealed);
  try { return seal(plain.toString("utf8")); } finally { plain.fill(0); }
}

/**
 * The keyed fingerprint stored in admin_secrets.fingerprint_hmac: an HMAC under the installation's fingerprint key
 * over the slot and its value. It lets a later read see a value swapped behind an unchanged reference.
 */
export function slotFingerprint(key: Buffer, slot: SlotName, value: Secret): string {
  const body = JSON.stringify(["admin-secret/v1", slot.slotKind, slot.slotId, slot.registrationId, reveal(value)]);
  return createHmac("sha256", key).update(body).digest("hex");
}
