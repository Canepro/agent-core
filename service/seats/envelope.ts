// Strict 1.1.0 record head/version envelope decoder (Step 3 §3 & §6).
// Computes raw-bytes SHA-256 BEFORE schema validation so conflict input reaches
// the seat journal / record authority even when a newer head body is malformed.

import { z } from "zod";
import { agentIdPattern } from "../agent-id.ts";
import { chatId } from "../contract/chat.ts";
import {
  decodeRecord110,
  MAX_RECORD_BYTES,
  recordBytesDigest,
  SEAT_RECORD_CONTRACT_VERSION,
  SeatRecordError,
  type AgentRecord110,
  type DecodeRecord110Options,
} from "./record.ts";

export const MAX_ENVELOPE_BYTES = 96 * 1024;
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
const seatIdSchema = z.string().regex(agentIdPattern);

export const seatRegistryStateSchema = z.enum(["registered", "claimed", "retired"]);
export type SeatRegistryState = z.infer<typeof seatRegistryStateSchema>;

export const seatEnvelope110Schema = z.strictObject({
  contractVersion: z.literal(SEAT_RECORD_CONTRACT_VERSION),
  requestId: z.uuid(),
  engineId: chatId,
  seatId: seatIdSchema,
  seatState: seatRegistryStateSchema,
  kind: z.enum(["head", "version"]),
  headVersion: z.int().nonnegative(),
  version: z.int().nonnegative(),
  digest: sha256HexSchema.nullable(),
  bytes: z.string().optional(),
});
export type SeatEnvelope110 = z.infer<typeof seatEnvelope110Schema>;

export interface EnvelopeExpectation {
  readonly requestId: string;
  readonly engineId: string;
  readonly seatId: string;
  readonly kind: "head" | "version";
  readonly requestedVersion?: number;
}

export interface ConflictInput {
  readonly headVersion: number;
  readonly version: number;
  readonly seatState: SeatRegistryState;
  readonly rawBytes: Buffer | undefined;
  readonly rawSha256: string | undefined;
  readonly declaredDigest: string | null;
}

export type EvaluatedSeatEnvelope =
  | {
    readonly ok: true;
    readonly envelope: SeatEnvelope110;
    readonly conflictInput: ConflictInput;
    readonly record: AgentRecord110;
  }
  | {
    readonly ok: false;
    readonly reason:
      | "seat-retired"
      | "record-too-large"
      | "head-body-unavailable"
      | "record-malformed-at-head"
      | "digest-mismatch";
    readonly envelope: SeatEnvelope110;
    readonly conflictInput: ConflictInput;
    readonly decodeError?: string;
  };

/**
 * Decodes the raw 1.1.0 envelope strictly before body schema validation.
 * Enforces <= 96 KiB before JSON parse, version === "1.1.0", requestId echo,
 * engineId/seatId binding, and kind === "head" => version === headVersion.
 * An over-64-KiB record body does NOT throw once the envelope is valid; it sets
 * `bodyTooLarge: true` and keeps `conflictInput` intact so callers still raise `headVersion`.
 */
export function decodeSeatEnvelope110(rawEnvelope: Buffer | string, expected: EnvelopeExpectation): {
  readonly envelope: SeatEnvelope110;
  readonly conflictInput: ConflictInput;
  readonly bodyTooLarge: boolean;
} {
  const buf = typeof rawEnvelope === "string" ? Buffer.from(rawEnvelope, "utf8") : rawEnvelope;
  if (buf.byteLength === 0 || buf.byteLength > MAX_ENVELOPE_BYTES) {
    throw new SeatRecordError("envelope-too-large");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(buf.toString("utf8")) as unknown;
  } catch {
    throw new SeatRecordError("envelope-malformed");
  }
  if (parsedJson === null || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
    throw new SeatRecordError("envelope-malformed");
  }
  const obj = parsedJson as Record<string, unknown>;
  if (obj["contractVersion"] !== SEAT_RECORD_CONTRACT_VERSION) {
    throw new SeatRecordError("contract-version-unsupported");
  }
  const parsed = seatEnvelope110Schema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new SeatRecordError("envelope-invalid");
  }
  const envelope = parsed.data;
  if (envelope.requestId !== expected.requestId) throw new SeatRecordError("envelope-request-mismatch");
  if (envelope.engineId !== expected.engineId || envelope.seatId !== expected.seatId) {
    throw new SeatRecordError("envelope-scope-mismatch");
  }
  if (envelope.kind !== expected.kind) throw new SeatRecordError("envelope-kind-mismatch");
  if (envelope.kind === "head" && envelope.version !== envelope.headVersion) {
    throw new SeatRecordError("envelope-head-version-mismatch");
  }
  if (envelope.kind === "version") {
    if (expected.requestedVersion !== undefined && envelope.version !== expected.requestedVersion) {
      throw new SeatRecordError("envelope-version-mismatch");
    }
    if (envelope.version > envelope.headVersion) {
      throw new SeatRecordError("envelope-version-above-head");
    }
  }

  let rawBytes: Buffer | undefined;
  let rawSha256: string | undefined;
  let bodyTooLarge = false;
  if (envelope.bytes !== undefined) {
    if (Buffer.byteLength(envelope.bytes, "utf8") > MAX_RECORD_BYTES) {
      bodyTooLarge = true;
    } else {
      rawBytes = Buffer.from(envelope.bytes, "utf8");
      rawSha256 = recordBytesDigest(rawBytes);
    }
  }

  const conflictInput: ConflictInput = Object.freeze({
    headVersion: envelope.headVersion,
    version: envelope.version,
    seatState: envelope.seatState,
    rawBytes,
    rawSha256,
    declaredDigest: envelope.digest,
  });
  return Object.freeze({ envelope: Object.freeze(envelope), conflictInput, bodyTooLarge });
}

/**
 * Evaluates a 1.1.0 envelope end-to-end:
 * 1. Decodes the envelope and computes raw SHA-256 BEFORE schema validation (conflict input).
 * 2. If seatState === "retired", closes the seat immediately regardless of local journal state.
 * 3. If the record body exceeds 64 KiB, returns structured `record-too-large` with conflictInput intact
 *    (headVersion, version, seatState) instead of throwing.
 * 4. If bytes are absent on a head response, returns head-body-unavailable with conflictInput intact
 *    so the caller still raises headVersion and closes the seat.
 * 5. Requires a non-null declared digest matching rawSha256 whenever bytes are present.
 * 6. Runs strict 1.1.0 record decoding; malformed body at a newer head returns record-malformed-at-head
 *    alongside conflictInput so a newer head revokes rather than preserving an older grant.
 */
export function evaluateSeatEnvelope110(
  rawEnvelope: Buffer | string,
  expected: EnvelopeExpectation,
  recordOptions: DecodeRecord110Options,
): EvaluatedSeatEnvelope {
  const { envelope, conflictInput, bodyTooLarge } = decodeSeatEnvelope110(rawEnvelope, expected);

  if (envelope.seatState === "retired") {
    return Object.freeze({ ok: false as const, reason: "seat-retired" as const, envelope, conflictInput });
  }
  if (bodyTooLarge) {
    return Object.freeze({ ok: false as const, reason: "record-too-large" as const, envelope, conflictInput });
  }
  if (conflictInput.rawBytes === undefined || conflictInput.rawSha256 === undefined) {
    return Object.freeze({ ok: false as const, reason: "head-body-unavailable" as const, envelope, conflictInput });
  }
  if (envelope.digest === null || envelope.digest !== conflictInput.rawSha256) {
    return Object.freeze({ ok: false as const, reason: "digest-mismatch" as const, envelope, conflictInput });
  }
  try {
    const decoded = decodeRecord110(conflictInput.rawBytes, recordOptions);
    if (decoded.record.id !== envelope.seatId || decoded.record.version !== envelope.version) {
      return Object.freeze({
        ok: false as const,
        reason: "record-malformed-at-head" as const,
        envelope,
        conflictInput,
        decodeError: "record-envelope-binding-mismatch",
      });
    }
    return Object.freeze({ ok: true as const, envelope, conflictInput, record: decoded.record });
  } catch (error) {
    return Object.freeze({
      ok: false as const,
      reason: "record-malformed-at-head" as const,
      envelope,
      conflictInput,
      // Only a fixed record code goes on: any other error's text could carry parser internals or record content.
      decodeError: error instanceof SeatRecordError ? error.code : "record-malformed",
    });
  }
}
