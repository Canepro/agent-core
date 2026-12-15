import type { StoredDefinitionAck } from "./setup.ts";

// What the workspace answers on the engine routes (transport.ts), parsed
// before anything trusts it: a bounded Retry-After, and a report's offered
// versions, stored connector definitions and head hints.

export const MAX_RETRY_AFTER_SECONDS = 600;

/**
 * A `Retry-After` header as whole seconds from `nowMs`, at most 600 (RFC 9110: a number of seconds, or an HTTP date).
 * Anything else, a date in the past included, gives undefined: the backoff's own step applies.
 */
export function parseRetryAfter(raw: string | null | undefined, nowMs: number): number | undefined {
  const value = raw?.trim();
  if (value === undefined || value === "") return undefined;
  if (/^[0-9]+$/.test(value)) return Math.min(Number(value), MAX_RETRY_AFTER_SECONDS);
  if (!/[A-Za-z]/.test(value)) return undefined;
  const at = Date.parse(value);
  if (Number.isNaN(at) || at <= nowMs) return undefined;
  return Math.min(Math.ceil((at - nowMs) / 1000), MAX_RETRY_AFTER_SECONDS);
}

export function boundedRetryAfterSeconds(seconds: number | undefined): number | undefined {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(Math.ceil(seconds), MAX_RETRY_AFTER_SECONDS);
}

/**
 * The field in which the workspace names the report contract versions it accepts, in its reply to a report and in the
 * body of a refused one: an array of "major.minor.patch" strings.
 */
export const ACCEPTED_REPORT_VERSIONS_FIELD = "acceptedReportVersions";
const MAX_OFFERED_VERSIONS = 16;
const MAX_STORED_DEFINITIONS = 20;
export const REPORT_VERSION_PATTERN = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
export const REFUSAL_REASON_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CONNECTION_ID_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/**
 * The versions a workspace answer offers, or `undefined` when it names none or names them in any other shape: an
 * answer from a workspace that does not advertise, which the engine treats as no offer.
 */
export function offeredVersions(body: Record<string, unknown>): readonly string[] | undefined {
  const raw = body[ACCEPTED_REPORT_VERSIONS_FIELD];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OFFERED_VERSIONS) return undefined;
  if (!raw.every((v): v is string => typeof v === "string" && REPORT_VERSION_PATTERN.test(v))) return undefined;
  return Object.freeze([...new Set(raw)]);
}

/**
 * Committed active definition tuples acknowledged by the workspace on a report reply, or `undefined` when absent or
 * malformed.
 */
export function parseStoredDefinitions(body: Record<string, unknown>): readonly StoredDefinitionAck[] | undefined {
  const raw = body["storedDefinitions"];
  if (!Array.isArray(raw) || raw.length > MAX_STORED_DEFINITIONS) return undefined;
  const out: StoredDefinitionAck[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const rec = entry as Record<string, unknown>;
    if (
      typeof rec["connectorName"] !== "string" || !CONNECTION_ID_PATTERN.test(rec["connectorName"]) ||
      typeof rec["registrationId"] !== "string" || !UUID_PATTERN.test(rec["registrationId"]) ||
      typeof rec["listingDigest"] !== "string" || !SHA256_HEX_PATTERN.test(rec["listingDigest"])
    ) {
      return undefined;
    }
    out.push(Object.freeze({
      connectorName: rec["connectorName"],
      registrationId: rec["registrationId"],
      listingDigest: rec["listingDigest"],
    }));
  }
  return Object.freeze(out);
}

/** A JSON object, or undefined for anything else: empty, malformed, null, an array or a primitive. */
export function parseJsonObject(raw: string | Buffer): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** One seat in a report answer's `heads`: its id, and the head version and registry state the workspace holds now. */
export interface HeadState { readonly seatId: string; readonly headVersion?: number; readonly seatState?: string }

/**
 * A report answer's `heads`, which name every seat the workspace holds, as seat ids (`headHints`) and, where an entry
 * is an object, with its `headVersion` and `seatState` when those are well formed (`headStates`). Neither is a record
 * or a version floor: only a reason to read a seat's head again.
 */
export function reportHeads(heads: unknown): { headHints: readonly string[]; headStates?: readonly HeadState[] } {
  const headHints: string[] = [];
  const seen = new Set<string>();
  const headStates: HeadState[] = [];
  for (const entry of Array.isArray(heads) ? heads as unknown[] : []) {
    const one = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? entry as Record<string, unknown> : undefined;
    const seatId = typeof entry === "string" ? entry : one?.["seatId"];
    if (typeof seatId !== "string" || seatId.length === 0 || seen.has(seatId)) continue;
    seen.add(seatId);
    headHints.push(seatId);
    if (one === undefined) continue;
    const version = one["headVersion"];
    const state = one["seatState"];
    headStates.push(Object.freeze({
      seatId,
      ...(Number.isSafeInteger(version) && (version as number) >= 0 && { headVersion: version as number }),
      ...(typeof state === "string" && REFUSAL_REASON_PATTERN.test(state) && { seatState: state }),
    }));
  }
  return Object.freeze({ headHints: Object.freeze(headHints), ...(headStates.length > 0 && { headStates: Object.freeze(headStates) }) });
}
