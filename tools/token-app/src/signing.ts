import { createHmac, timingSafeEqual } from "node:crypto";

// The signing half and the checking half of service/signing.ts (ADR 0028),
// copied because the app sandbox cannot import from the service;
// token-app.test.ts checks that each side verifies what the other signs.

export const timestampHeader = "x-agent-core-timestamp";
export const signatureHeader = "x-agent-core-signature";
export const maxSkewSeconds = 300;

const sign = (secret: string, seconds: number, body: string): string => `v1=${createHmac("sha256", secret).update(`${String(seconds)}.${body}`).digest("hex")}`;

export function signedHeaders(secret: string, body: string, nowMs = Date.now()): Record<string, string> {
  const timestamp = Math.floor(nowMs / 1000);
  return { "content-type": "application/json", [timestampHeader]: String(timestamp), [signatureHeader]: sign(secret, timestamp, body) };
}

/** True only for a v1 signature of `<timestamp>.<body>` under the secret, with the timestamp within maxSkewSeconds of now. */
export function verify(secret: string, signature: string | undefined, timestamp: string | undefined, body: string, nowMs = Date.now()): boolean {
  if (secret === "" || signature === undefined || timestamp === undefined || !/^\d{1,12}$/.test(timestamp)) return false;
  const seconds = Number(timestamp);
  if (Math.abs(Math.floor(nowMs / 1000) - seconds) > maxSkewSeconds) return false;
  const expected = Buffer.from(sign(secret, seconds, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
