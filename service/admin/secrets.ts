import { lstatSync } from "node:fs";
import { readSealedFile } from "../consumers/sealed-file.ts";
import { fingerprintKeyFor, readFingerprintKey } from "../connectors/registry.ts";
import { keyCheckValue, type Keyring, readKeyring, subkey } from "../secrets/envelope.ts";

// Which admin mode the engine runs in, and the keys its admin state needs (ADR 0079), read before the ownership lock.
// The credential fingerprint key is never the admin bearer token: rotating TOKEN_AGENT_ADMIN_TOKEN_FILE must never
// change a stored fingerprint, close a connector or withdraw an approval. In order, the key is:
//   1. the active KEK's `credential-fingerprint/v1` subkey, when TOKEN_AGENT_ADMIN_KEK_FILE is set;
//   2. TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE (64 lowercase hex characters, owner-only or kubelet's 0440), else
//   3. the connector registry's own `<registry>.key` (connectors/registry.ts), which the engine only reads.
// With none of them, an admin mode refuses to start. `file-only` (the default) reads none of these files.

export type AdminMode = "file-only" | "hybrid" | "postgres-primary";

export interface FingerprintKey {
  readonly kind: "kek" | "file" | "registry";
  /** The KEK key id it came from, or the kind's name for a file key. */
  readonly keyId: string;
  readonly key: Buffer;
  /** keyCheckValue(key): names the key in the stored record without revealing it. */
  readonly digest: string;
}

export interface AdminKeys {
  readonly mode: Exclude<AdminMode, "file-only">;
  readonly keyring: Keyring | undefined;
  readonly fingerprint: FingerprintKey;
  /** `<registry>.key` when readable, kept as a candidate earlier key for a one-time adoption. */
  readonly registryKey: FingerprintKey | undefined;
  /** TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE when set, kept as a candidate earlier key once a KEK is mounted beside it. */
  readonly dedicatedKey?: FingerprintKey | undefined;
  /** `<registry>.key` exists but cannot be read (mode, owner, link or content), so it cannot vouch for anything. */
  readonly registryKeyUnreadable?: boolean;
}

export function adminMode(env: NodeJS.ProcessEnv): AdminMode {
  const value = env["TOKEN_AGENT_ADMIN_MODE"] ?? "";
  if (value === "" || value === "file-only") return "file-only";
  if (value === "hybrid" || value === "postgres-primary") return value;
  throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_MODE");
}

const hexKey = /^[0-9a-f]{64}$/;
// A hex key file's 64 characters are the HMAC key as written, as connectors/registry.ts uses `<registry>.key`.
const fileKey = (kind: "file" | "registry", text: string): FingerprintKey => {
  const key = Buffer.from(text, "utf8");
  return { kind, keyId: kind, key, digest: keyCheckValue(key) };
};

/** The fingerprint subkey of one KEK key id. */
export function kekFingerprintKey(ring: Keyring, keyId: string): FingerprintKey {
  const key = subkey(ring, keyId, "credential-fingerprint/v1");
  return { kind: "kek", keyId, key, digest: keyCheckValue(key) };
}

const set = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
};

/** The registry's fingerprint key. Only a missing `<registry>.key` (ENOENT) means none; one that exists and fails to read is `unreadable`. */
function registryFingerprintKey(registryFile: string | undefined): { readonly key?: FingerprintKey; readonly unreadable: boolean } {
  if (registryFile === undefined || registryFile === "") return { unreadable: false };
  try { return { key: fileKey("registry", readFingerprintKey(registryFile, false)), unreadable: false }; } catch { /* absent or unreadable */ }
  try { lstatSync(fingerprintKeyFor(registryFile)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { unreadable: false };
  }
  return { unreadable: true };
}

/**
 * The admin keys for the configured mode, or undefined in `file-only`. Refuses with `setting-invalid` for an
 * unreadable KEK or fingerprint key file, and `setting-missing: TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE` when no
 * fingerprint key exists at all.
 */
export function adminKeys(env: NodeJS.ProcessEnv, registryFile: string | undefined): AdminKeys | undefined {
  const mode = adminMode(env);
  if (mode === "file-only") return undefined;
  const kekFile = set(env, "TOKEN_AGENT_ADMIN_KEK_FILE");
  let keyring: Keyring | undefined;
  if (kekFile !== undefined) {
    try { keyring = readKeyring(kekFile); } catch { throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_KEK_FILE"); }
  }
  const registry = registryFingerprintKey(registryFile);
  const registryKey = registry.key;
  const dedicatedFile = set(env, "TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE");
  // Read whenever set, even beside a KEK: a malformed file refuses at once, and a good one can vouch for the
  // fingerprints it made when a KEK is later mounted next to it.
  let dedicatedKey: FingerprintKey | undefined;
  if (dedicatedFile !== undefined) {
    try { dedicatedKey = fileKey("file", readSealedFile(dedicatedFile, (value) => hexKey.test(value)).value); }
    catch { throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE"); }
  }
  const fingerprint = keyring !== undefined ? kekFingerprintKey(keyring, keyring.activeKeyId) : dedicatedKey ?? registryKey;
  if (fingerprint === undefined) throw new Error("setting-missing: TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE");
  return { mode, keyring, fingerprint, registryKey, dedicatedKey, registryKeyUnreadable: registry.unreadable };
}
