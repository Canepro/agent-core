import { openAdminSecret, readAdminReference, slotFingerprint, type SlotName } from "../consumers/admin-secret.ts";
import { sameFingerprint, type SecretSource } from "../consumers/connector.ts";
import { AGENT_TOKEN_SLOT } from "./agent-token.ts";
import type { Secret } from "../secrets/types.ts";
import { identifier, type Queryable } from "../token-agent/state.ts";
import { postgresStandingApprovals } from "../workspace/standing.ts";
import { type AdminKeys, type FingerprintKey, kekFingerprintKey } from "./secrets.ts";
import { type AdminStore, putEntry, readEntry } from "./store.ts";

// Stage 2 of an admin-mode start (ADR 0079), after the ownership fence: the engine records which fingerprint key
// made the stored credential fingerprints, as ('host', '_fingerprint_key') with the key's kind, id and check value,
// never the key. When the configured key differs from the recorded one (a KEK newly mounted over `<registry>.key`, a
// dedicated key file added, or the KEK's active id moved), it adopts the new key once, inside the fenced transaction:
//   - a host reference whose value still has the recorded fingerprint under the earlier key, and a sealed value that
//     opens (its ciphertext is bound to the slot and generation), get a new fingerprint and keep their generation,
//     so no standing approval is withdrawn for a key change alone;
//   - a host reference whose value does not match, or whose earlier key is gone, is a changed credential: it keeps
//     its old fingerprint, so its connector stays closed until the operator sets it again, its generation goes up
//     and its connector's standing approvals are withdrawn (`credential-changed`); adoption never vouches for it;
//   - a slot whose value cannot be read keeps its old fingerprint, which no longer matches, so its connector stays
//     closed until the operator sets it again, and its standing approvals are withdrawn.
// An adoption that would need `<registry>.key` to vouch refuses to start, changing nothing, while that file exists
// but cannot be read: only a missing file means there is no earlier registry key.
// After that, the record matches and later starts change nothing; only an explicit rekey moves the key again.

export const FINGERPRINT_KEY_ENTRY = "_fingerprint_key";

export interface FingerprintRecord { readonly kind: FingerprintKey["kind"]; readonly keyId: string; readonly keyDigest: string }

export interface AdoptionCounts {
  readonly outcome: "unchanged" | "recorded" | "adopted";
  readonly remac: number;
  readonly changed: number;
  readonly unreadable: number;
  readonly withdrawn: number;
}

export interface SecretRow extends SlotName {
  readonly custodyMode: "host-ref" | "sealed-db";
  readonly secretRef: string | null;
  readonly keyId: string | null;
  readonly nonceHex: string | null;
  readonly ciphertextB64: string | null;
  readonly tagHex: string | null;
  readonly fingerprint: string;
  readonly generation: number;
}

const str = (value: unknown): string | null => typeof value === "string" ? value : null;

export function recordOf(payload: unknown): FingerprintRecord | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const { kind, keyId, keyDigest } = payload as Record<string, unknown>;
  if ((kind !== "kek" && kind !== "file" && kind !== "registry") || typeof keyId !== "string" || typeof keyDigest !== "string" || !/^[0-9a-f]{64}$/.test(keyDigest)) return undefined;
  return { kind, keyId, keyDigest };
}

const secretColumns = "slot_kind, slot_id, registration_id::text as registration_id, custody_mode, secret_ref, key_id, nonce_hex, ciphertext_b64, tag_hex, fingerprint_hmac, generation";
const secretRow = (row: Record<string, unknown>): SecretRow => ({
  slotKind: String(row["slot_kind"]), slotId: String(row["slot_id"]), registrationId: str(row["registration_id"]),
  custodyMode: row["custody_mode"] === "sealed-db" ? "sealed-db" : "host-ref", secretRef: str(row["secret_ref"]),
  keyId: str(row["key_id"]), nonceHex: str(row["nonce_hex"]), ciphertextB64: str(row["ciphertext_b64"]), tagHex: str(row["tag_hex"]),
  fingerprint: String(row["fingerprint_hmac"]), generation: Number(row["generation"]),
});

/**
 * A slot's value now: a host reference read, or a sealed value opened under the keyring; undefined when neither works.
 * An agent's bot token (`agent_token`) reads from TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR only, never the connector folder.
 */
export function liveValue(row: SecretRow, keys: Pick<AdminKeys, "keyring">, schema: string, source: SecretSource, agentTokens?: string): Secret | undefined {
  try {
    const from = row.slotKind === AGENT_TOKEN_SLOT ? { dir: agentTokens } : source;
    if (row.custodyMode === "host-ref") return row.secretRef === null ? undefined : readAdminReference(row.secretRef, from);
    if (keys.keyring === undefined || row.keyId === null || row.nonceHex === null || row.ciphertextB64 === null || row.tagHex === null) return undefined;
    return openAdminSecret(keys.keyring, { schema, slotKind: row.slotKind, slotId: row.slotId, registrationId: row.registrationId, generation: row.generation },
      { keyId: row.keyId, nonceHex: row.nonceHex, ciphertextB64: row.ciphertextB64, tagHex: row.tagHex });
  } catch { return undefined; }
}

/** The key the stored fingerprints were made with, when the engine still has it; with no record, `<registry>.key`. */
export function earlierKey(record: FingerprintRecord | undefined, keys: AdminKeys): FingerprintKey | undefined {
  if (record === undefined) return keys.registryKey;
  const fromRing = keys.keyring?.keys.has(record.keyId) === true ? kekFingerprintKey(keys.keyring, record.keyId) : undefined;
  return [keys.dedicatedKey, keys.registryKey, fromRing].find((key) => key?.digest === record.keyDigest);
}

/** Records the fingerprint key and adopts a changed one once, inside the fenced admin transaction. */
export async function bootstrapAdminState(store: AdminStore, keys: AdminKeys, source: SecretSource, agentTokens?: string): Promise<AdoptionCounts> {
  const schema = store.schema;
  const secrets = `${identifier(schema)}.admin_secrets`;
  return store.withFence(async (tx): Promise<AdoptionCounts> => {
    const stored = await readEntry(tx, schema, "host", FINGERPRINT_KEY_ENTRY);
    const record = stored === undefined ? undefined : recordOf(stored.payload);
    const active = keys.fingerprint;
    const counts = { remac: 0, changed: 0, unreadable: 0, withdrawn: 0 };
    if (record?.keyDigest === active.digest) return { outcome: "unchanged", ...counts };
    if ((record === undefined || record.kind === "registry") && keys.registryKeyUnreadable === true) throw new Error("setting-invalid: TOKEN_AGENT_CONNECTORS_FILE");
    const earlier = earlierKey(record, keys);
    const standing = postgresStandingApprovals(tx, schema);
    const { rows } = await tx.query(`select ${secretColumns} from ${secrets} order by slot_kind, slot_id for update`);
    for (const row of rows.map(secretRow)) {
      const value = liveValue(row, keys, schema, source, agentTokens);
      const where = [row.slotKind, row.slotId];
      const same = value !== undefined && (row.custodyMode === "sealed-db"
        || (earlier !== undefined && sameFingerprint(slotFingerprint(earlier.key, row, value), row.fingerprint)));
      if (value !== undefined && same) {
        await tx.query(`update ${secrets} set fingerprint_hmac = $3, updated_at = now() where slot_kind = $1 and slot_id = $2`, [...where, slotFingerprint(active.key, row, value)]);
        counts.remac += 1;
        continue;
      }
      if (value === undefined) counts.unreadable += 1;
      else {
        // Unverified: the stored fingerprint stays, so nothing here vouches for the value now in place.
        await tx.query(`update ${secrets} set generation = generation + 1, updated_at = now() where slot_kind = $1 and slot_id = $2`, where);
        counts.changed += 1;
      }
      if (row.registrationId !== null) counts.withdrawn += (await standing.withdrawConnectorStanding({ registrationId: row.registrationId }, "credential-changed")).length;
    }
    const next: FingerprintRecord = { kind: active.kind, keyId: active.keyId, keyDigest: active.digest };
    await putEntry(tx, schema, "host", FINGERPRINT_KEY_ENTRY, next, "bootstrap-mutable", { kind: "bootstrap", id: "engine" });
    return { outcome: rows.length === 0 ? "recorded" : "adopted", ...counts };
  });
}

export interface EffectiveAdminState {
  /** False while the admin tables do not exist yet (created on the new engine's first start). */
  readonly present: boolean;
  readonly entries: number;
  readonly record: FingerprintRecord | undefined;
  readonly secrets: readonly SecretRow[];
}

/**
 * The stored admin state, read without a lock or a write for the release self-check: a missing table (42P01) reads
 * as not present rather than as a failure, since the engine creates the admin tables on its first start.
 */
export async function readEffectiveAdminState(db: Queryable, schema: string): Promise<EffectiveAdminState> {
  const s = identifier(schema);
  try {
    const entries = await db.query(`select namespace, entry_key, payload_json from ${s}.admin_config_entries`);
    const secrets = await db.query(`select ${secretColumns} from ${s}.admin_secrets order by slot_kind, slot_id`);
    const recordRow = entries.rows.find((row) => row["namespace"] === "host" && row["entry_key"] === FINGERPRINT_KEY_ENTRY);
    return { present: true, entries: entries.rows.length, record: recordRow === undefined ? undefined : recordOf(recordRow["payload_json"]), secrets: secrets.rows.map(secretRow) };
  } catch (error) {
    if ((error as { code?: unknown }).code === "42P01") return { present: false, entries: 0, record: undefined, secrets: [] };
    throw error;
  }
}
