import { createHmac, createPrivateKey, type KeyObject, randomBytes, timingSafeEqual } from "node:crypto";
import { limitsUserKey } from "../limits.ts";
import { registerDerived } from "../secrets/registered.ts";
import { reveal } from "../secrets/reveal.ts";
import { type Secret, seal } from "../secrets/types.ts";
import { signedHeaders, verify } from "../signing.ts";
import type { Fetch } from "../tools/http.ts";
import { readSealedFile, SealedFileError } from "./sealed-file.ts";

// The token agent's credentials, revealed only here: the bot user's personal
// access token, attached to REST calls to its own workspace and to the live
// connection's login, and the relay app's HMAC secret, used only to check and
// make a signature and to derive the key that names a person in the question
// log.
// Both are read by the engine's one secret-file reader (sealed-file.ts): from
// a file only its owner may read, or that kubelet delivered into a pod with an
// fsGroup (root:<engine group> 0440, reached through a Secret volume's links
// inside its own folder), registered with the log scanner before first use,
// and kept sealed.

/**
 * A secret file's value, read as sealed-file.ts reads it and registered so no log line can carry it. Refuses with
 * token-agent-secret-file-missing when nothing is there, -short when the value is under 16 characters, and -open for
 * any other refusal (a bad name, a link out of its folder, not a regular file, a mode others may read, too large).
 * The refusal's code is the same words in capitals, so the startup log names it; the reader's reason is its cause.
 */
function ownerOnly(path: string, owner: string): string {
  let value: string;
  try { value = readSealedFile(path, (text) => text.length >= 16).value; }
  catch (error) {
    const reason = error instanceof SealedFileError ? error.reason : undefined;
    const refusal = reason === "missing" ? "token-agent-secret-file-missing" : reason === "unusable" ? "token-agent-secret-file-short" : "token-agent-secret-file-open";
    throw Object.assign(new Error(refusal, { cause: error }), { code: refusal.replaceAll("-", "_").toUpperCase() });
  }
  registerDerived(owner, value);
  return value;
}

/** A secret from a sealed file (ownerOnly), registered so no log line can carry it, and sealed. */
export function sealedFile(path: string, owner: string): Secret {
  return seal(ownerOnly(path, owner));
}

/**
 * The engine's RSA private key for the page's sealed token handover (token-agent/token-claim.ts), from a PKCS#8 PEM
 * file read and registered as sealedFile reads it, and held only as a key object. 3072 bits or more: RSA-OAEP with
 * SHA-256 carries at most 318 bytes under 3072 bits, enough for the largest payload a seat can have, and 190 under 2048.
 */
export function sealedPrivateKey(path: string, owner: string): KeyObject {
  const key = createPrivateKey({ key: ownerOnly(path, owner), format: "pem" });
  if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 3072) throw new Error("token-agent-claim-key-invalid");
  return key;
}

/** REST to the bot's own workspace with its id and token, refusing any other origin, and the live login's parameters. */
export function rocketChatToken(options: { url: string; userId: string; token: Secret; fetch: Fetch }) {
  const origin = new URL(options.url).origin;
  const credentialed: Fetch = async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input instanceof URL ? input.href : input);
    if (target.origin !== origin) throw new Error("token-agent-foreign-origin");
    const headers = new Headers(init?.headers);
    headers.set("X-User-Id", options.userId);
    headers.set("X-Auth-Token", reveal(options.token));
    return options.fetch(target, { ...init, headers, redirect: "error" });
  };
  return { fetch: credentialed, login: (): unknown[] => [{ resume: reveal(options.token) }] };
}

/** Whether the relay signed this body, in the engine's signing scheme (service/signing.ts). */
export function relayVerifier(secret: Secret): (signature: string | undefined, timestamp: string | undefined, body: string) => boolean {
  return (signature, timestamp, body) => verify(reveal(secret), signature, timestamp, body);
}

/** The relay's signed headers for a body the engine sends it (POST /update on the relay app). */
export function relaySigner(secret: Secret): (body: string) => Record<string, string> {
  return (body) => signedHeaders(reveal(secret), body);
}

/** A person's key in the question log: an HMAC of their id under a key derived from the relay secret (service/limits.ts). */
export function relayPersonKey(secret: Secret): (userId: string) => string {
  const bytes = createHmac("sha256", reveal(secret)).update("agent-core token-agent question limits user key").digest();
  return (userId) => limitsUserKey(bytes, userId);
}

// Whether two entries hold the same bot token (ADR 0079 amendment, section 3): an HMAC-SHA256 over the label
// `agent-token-equality/v1` and the token bytes only, so the same token in an admin slot, a file `host-ref` and a page
// claim file compares equal whatever its agent, source or custody. The key is made at process start and never stored,
// so it works in every mode, `file-only` included, where no fingerprint key may exist. Values are recomputed from each
// token as the host reads it, compared with timingSafeEqual, and never stored or logged; the stored slot fingerprint
// is a different value and is never used here.
const equalityKey = randomBytes(32);

/** The token's equality value for this process. */
export const tokenEquality = (token: Secret): Buffer => createHmac("sha256", equalityKey).update("agent-token-equality/v1\u0000").update(reveal(token), "utf8").digest();

/** Whether two equality values are the same credential. */
export const sameToken = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);
