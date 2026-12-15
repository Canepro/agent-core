import { createHmac, timingSafeEqual } from "node:crypto";

// Requests between the Rocket.Chat app and the service, in both directions,
// carry an HMAC-SHA256 of "<unix seconds>.<exact body>" keyed by the shared
// secret (ADR 0028).

export const timestampHeader = "x-agent-core-timestamp";
export const signatureHeader = "x-agent-core-signature";
export const maxSkewSeconds = 300;

export function sign(secret: string, timestampSeconds: number, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${String(timestampSeconds)}.${body}`).digest("hex")}`;
}

export function signedHeaders(secret: string, body: string, nowMs = Date.now()): Record<string, string> {
  const timestamp = Math.floor(nowMs / 1000);
  return { "content-type": "application/json", [timestampHeader]: String(timestamp), [signatureHeader]: sign(secret, timestamp, body) };
}

export function verify(secret: string, signature: string | undefined, timestamp: string | undefined, body: string, nowMs = Date.now()): boolean {
  if (secret === "" || signature === undefined || timestamp === undefined || !/^\d{1,12}$/.test(timestamp)) return false;
  const seconds = Number(timestamp);
  if (Math.abs(Math.floor(nowMs / 1000) - seconds) > maxSkewSeconds) return false;
  const expected = Buffer.from(sign(secret, seconds, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
