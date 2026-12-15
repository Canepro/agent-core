import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openAdminSecret, sealAdminSecret } from "../consumers/admin-secret.ts";
import { EnvelopeError, keyCheckValue, openFor, parseKeyring, sealFor, subkey, type SlotAddress } from "./envelope.ts";
import { reveal } from "./reveal.ts";
import { seal } from "./types.ts";

// The admin keyring and sealed slots (ADR 0079), at the consumer boundary the engine uses: a sealed value opens only
// at the address and key it was sealed for, and a malformed keyring never loads.

const b64 = () => randomBytes(32).toString("base64");
const ringText = (active: string, ids: string[]) => JSON.stringify({ activeKeyId: active, keys: Object.fromEntries(ids.map((id) => [id, b64()])) });
const at: SlotAddress = { schema: "agent_memory", slotKind: "connector_token", slotId: "crm", registrationId: "6f1d2c3b-4a5e-4f60-8a71-92b3c4d5e6f7", generation: 3 };
const refusal = (run: () => unknown) => { try { run(); } catch (error) { return error instanceof EnvelopeError ? error.reason : "other"; } return "opened"; };

describe("admin envelope", () => {
  it("opens a sealed value only at the schema, slot, registration, generation and key it was sealed for", () => {
    const ring = parseKeyring(ringText("k1", ["k1"]));
    const value = "synthetic-credential-0123456789";
    const sealed = sealAdminSecret(ring, at, seal(value));
    expect(JSON.stringify(sealed)).not.toContain(value);
    expect(reveal(openAdminSecret(ring, at, sealed))).toBe(value);
    for (const moved of [{ schema: "other_schema" }, { slotId: "crm2" }, { slotKind: "connector_url" }, { registrationId: null }, { generation: 4 }]) {
      expect(refusal(() => openAdminSecret(ring, { ...at, ...moved }, sealed))).toBe("open-failed");
    }
    const flipped = Buffer.from(sealed.ciphertextB64, "base64");
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(refusal(() => openAdminSecret(ring, at, { ...sealed, ciphertextB64: flipped.toString("base64") }))).toBe("open-failed");
    expect(refusal(() => openAdminSecret(ring, at, { ...sealed, keyId: "k2" }))).toBe("key-unknown");
    // A rotated ring keeps the retired key: old values still open, new ones seal under the new active key.
    const rotated = parseKeyring(JSON.stringify({ activeKeyId: "k2", keys: { k1: Buffer.from(ring.keys.get("k1") ?? []).toString("base64"), k2: b64() } }));
    expect(reveal(openAdminSecret(rotated, at, sealed))).toBe(value);
    expect(sealAdminSecret(rotated, at, seal(value)).keyId).toBe("k2");
  });

  it("still opens an admin value sealed by release 0.11.3, and never under the connector-oauth/v1 subkey", () => {
    const ring = parseKeyring(JSON.stringify({ activeKeyId: "fixture-k1", keys: { "fixture-k1": Buffer.alloc(32, 7).toString("base64") } }));
    const sealed = { keyId: "fixture-k1", nonceHex: "7ec71ef08c3b736dd3c516d6", ciphertextB64: "EQId/os51A8IGX0BEqpPKPR1kcjNfLUVGn9scz1OtspX+M00uQ==", tagHex: "f41f6c047898b66e37e681b3188440a8" };
    expect(reveal(openAdminSecret(ring, at, sealed))).toBe("synthetic-credential-sealed-on-0.11.3");
    const fields = [at.schema, at.slotKind, at.slotId, at.registrationId, at.generation];
    expect(refusal(() => openFor(ring, "connector-oauth/v1", fields, sealed))).toBe("open-failed");
    expect(openFor(ring, "connector-oauth/v1", ["x"], sealFor(ring, "connector-oauth/v1", ["x"], Buffer.from("v"))).toString()).toBe("v");
    expect(refusal(() => openFor(ring, "admin-secrets/v1", ["x"], sealFor(ring, "connector-oauth/v1", ["x"], Buffer.from("v"))))).toBe("open-failed");
  });

  it("refuses a malformed keyring and derives separate keys per use", () => {
    for (const bad of ["not json", ringText("k9", ["k1"]), JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(16).toString("base64") } }),
      JSON.stringify({ activeKeyId: "k1", keys: { k1: b64() }, extra: true }), JSON.stringify({ activeKeyId: "bad id", keys: { "bad id": b64() } }),
      JSON.stringify({ activeKeyId: "k1", keys: {} })]) {
      expect(refusal(() => parseKeyring(bad))).toBe("keyring-invalid");
    }
    const ring = parseKeyring(ringText("k1", ["k1"]));
    const keys = (["admin-secrets/v1", "connector-oauth/v1", "credential-fingerprint/v1"] as const).map((info) => subkey(ring, "k1", info).toString("hex"));
    expect(new Set([...keys, (ring.keys.get("k1") ?? Buffer.alloc(0)).toString("hex")]).size).toBe(4);
    const fingerprintKey = subkey(ring, "k1", "credential-fingerprint/v1");
    expect(keyCheckValue(fingerprintKey)).not.toBe(fingerprintKey.toString("hex"));
  });
});
