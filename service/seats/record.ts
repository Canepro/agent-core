// Strict 1.1.0 agent record decoder & §6 text/secret-shape boundary (Step 3 §3, §6, C01).
// Completely separate from the unchanged 1.0.0 decoder in service/contract/builder.ts.

import { createHash } from "node:crypto";
import { z } from "zod";
import { agentIdPattern } from "../agent-id.ts";
import { chatId } from "../contract/chat.ts";
import { type CredentialGroup, type GitHubMode, isSwitchTool } from "../tools/catalogue.ts";
import { isConnectorToolId } from "../connectors/tool-id.ts";
import { containsSecretShape } from "../tools/secret-shapes.ts";
import { noAddressCredential } from "../model-address.ts";
import { type ApprovedConnectors, DEFAULT_SEAT_ALLOWED_TOOLS, isSeatAllowedTool } from "./manifest.ts";

export { containsSecretShape };

export const SEAT_RECORD_CONTRACT_VERSION = "1.1.0" as const;
export const MAX_RECORD_BYTES = 64 * 1024;
export const MAX_NAME_CHARS = 64;
export const MAX_NAME_BYTES = 256;
export const MAX_INSTRUCTIONS_BYTES = 16 * 1024;
export const MAX_TOOLS = 32;
export const MAX_SKILLS = 32;
export const MAX_CHAT_ROOMS = 20;
export const MAX_MEMORY_RETENTION_DAYS = 3650;

const agentIdSchema = z.string().regex(agentIdPattern);
const revisionSchema = z.int().positive();
const toolIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const skillIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const commitSchema = z.string().regex(/^[0-9a-f]{40}$/);
const labelSchema = z.string().min(1);

const modelSchema = z.strictObject({
  provider: labelSchema,
  id: labelSchema,
  // model-address.ts refuses user info, a query or a fragment with its fixed code before the shape check runs.
  address: z.url({ protocol: /^https?$/ }).refine(...noAddressCredential).regex(/^https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/).optional(),
});

export const seatChatBlockSchema = z.strictObject({
  claim: z.uuid(),
  rooms: z.array(chatId).min(1).max(MAX_CHAT_ROOMS),
});
export type SeatChatBlock = z.infer<typeof seatChatBlockSchema>;

export const agentRecord110Schema = z.strictObject({
  contractVersion: z.literal(SEAT_RECORD_CONTRACT_VERSION),
  id: agentIdSchema,
  version: revisionSchema,
  updatedAt: z.iso.datetime(),
  name: z.string().min(1),
  instructions: z.string().min(1),
  model: modelSchema,
  tools: z.array(toolIdSchema).max(MAX_TOOLS),
  skills: z.strictObject({ commit: commitSchema, ids: z.array(skillIdSchema).max(MAX_SKILLS) }),
  memory: z.strictObject({ retentionDays: z.int().min(0).max(MAX_MEMORY_RETENTION_DAYS) }),
  /** Optional per-agent lessons switch (ADR 0084); omitted defaults to enabled. */
  lessons: z.strictObject({ enabled: z.boolean() }).optional(),
  limits: z.strictObject({
    perPersonHour: z.int().nonnegative(),
    perPersonDay: z.int().nonnegative(),
    dailySpendUsd: z.number().nonnegative(),
    fallbackModel: modelSchema.optional(),
  }),
  status: z.enum(["draft", "published", "disabled", "removing"]),
  chat: seatChatBlockSchema.optional(),
  // The workspace's removal tombstone (ADR 0065 decision 4): present exactly when `status` is `removing`.
  removal: z.strictObject({
    operationId: z.uuid(),
    expectedHeadVersion: revisionSchema,
    requestedAt: z.iso.datetime(),
  }).optional(),
});
export type AgentRecord110 = z.infer<typeof agentRecord110Schema>;

export class SeatRecordError extends Error {
  readonly code: string;
  constructor(code: string) {
    // Never echo user text or secret-shaped values in error messages (Step 3 §6).
    super(code);
    this.name = "SeatRecordError";
    this.code = code;
  }
}

function hasControlChar(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** Validates `name` after NFC: 1..64 chars, <= 256 UTF-8 bytes, no control chars, no secret shapes. */
export function validateRecordName(raw: string): string {
  const nfc = raw.normalize("NFC");
  if (nfc.trim().length === 0) throw new SeatRecordError("name-invalid");
  const chars = Array.from(nfc).length;
  if (chars < 1 || chars > MAX_NAME_CHARS) throw new SeatRecordError("name-too-long");
  if (Buffer.byteLength(nfc, "utf8") > MAX_NAME_BYTES) throw new SeatRecordError("name-too-long");
  if (hasControlChar(nfc)) throw new SeatRecordError("name-control-char");
  if (containsSecretShape(nfc)) throw new SeatRecordError("text-secret-shape");
  return nfc;
}

/** Validates `instructions` after NFC: 1..16 KiB UTF-8 bytes, no NUL, no secret shapes. */
export function validateRecordInstructions(raw: string): string {
  const nfc = raw.normalize("NFC");
  if (nfc.trim().length === 0) throw new SeatRecordError("instructions-invalid");
  if (nfc.includes("\u0000")) throw new SeatRecordError("instructions-nul-char");
  if (Buffer.byteLength(nfc, "utf8") > MAX_INSTRUCTIONS_BYTES) throw new SeatRecordError("instructions-too-large");
  if (containsSecretShape(nfc)) throw new SeatRecordError("text-secret-shape");
  return nfc;
}

export interface DecodeRecord110Options {
  readonly isSeat: boolean;
  /** An omitted policy refuses a seat. Only the host can explicitly declare no room limit. */
  readonly allowedRooms?: readonly string[] | "unlimited";
  readonly seatAllowedTools?: readonly string[];
  readonly templateCeiling?: readonly string[];
  /** The open credential groups the seat's credential file configures (`SeatAssignment.credentialGroups`). */
  readonly seatCredentialGroups?: readonly CredentialGroup[];
  /** Operator GitHub tool mode (`tools.github.mode`); `token` by default. */
  readonly githubMode?: GitHubMode | undefined;
  /** The operator's connector zones, when a caller checks a record's data zones as it decodes it. */
  readonly connectors?: ApprovedConnectors | undefined;
}

export interface DecodedRecord110 {
  readonly record: AgentRecord110;
  readonly rawBytes: Buffer;
  readonly sha256: string;
}

/** Computes lowercase hex SHA-256 of raw record bytes (used before schema validation for conflict input). */
export function recordBytesDigest(raw: Buffer | string): string {
  const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Decodes raw 1.1.0 record bytes strictly:
 * - Enforces <= 64 KiB BEFORE JSON parse.
 * - Requires contractVersion === "1.1.0" (refuses 1.0.0 / unknown with contract-version-unsupported).
 * - Requires `chat` for seat:true (`chat-missing`) and refuses `chat` for non-seats (`chat-not-allowed`).
 * - Enforces unique rooms in seat's allowed room set (`room-not-allowed`), unique tools/skills,
 *   seat public-docs tool ceiling (`tool-not-allowed`), and §6 NFC/byte/secret-shape rules.
 */
export function decodeRecord110(raw: Buffer | string, options: DecodeRecord110Options): DecodedRecord110 {
  const rawBytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_RECORD_BYTES) {
    throw new SeatRecordError("record-too-large");
  }
  const sha256 = recordBytesDigest(rawBytes);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBytes.toString("utf8")) as unknown;
  } catch {
    throw new SeatRecordError("record-malformed");
  }
  if (parsedJson === null || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
    throw new SeatRecordError("record-malformed");
  }
  const obj = parsedJson as Record<string, unknown>;
  if (obj["contractVersion"] !== SEAT_RECORD_CONTRACT_VERSION) {
    throw new SeatRecordError("contract-version-unsupported");
  }
  if (options.isSeat && obj["chat"] === undefined) {
    throw new SeatRecordError("chat-missing");
  }
  if (!options.isSeat && obj["chat"] !== undefined) {
    throw new SeatRecordError("chat-not-allowed");
  }

  const parsed = agentRecord110Schema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new SeatRecordError("record-invalid");
  }
  const data = parsed.data;
  if ((data.status === "removing") !== (data.removal !== undefined)) throw new SeatRecordError("removal-invalid");

  const name = validateRecordName(data.name);
  const instructions = validateRecordInstructions(data.instructions);

  if (new Set(data.tools).size !== data.tools.length) throw new SeatRecordError("duplicate-tool");
  if (new Set(data.skills.ids).size !== data.skills.ids.length) throw new SeatRecordError("duplicate-skill");

  if (options.isSeat) {
    if (data.chat === undefined) throw new SeatRecordError("chat-missing");
    if (new Set(data.chat.rooms).size !== data.chat.rooms.length) {
      throw new SeatRecordError("duplicate-room");
    }
  }
  // A removal head (ADR 0065 decision 4) carries the retiring agent's last rooms, tools and memory only as the page
  // copied them; it is never served, so the operator's live room, tool and zone policy does not judge it. A connector
  // unapproved or a zone changed since the removal was committed must not stop the removal from starting.
  if (options.isSeat && data.status !== "removing" && data.chat !== undefined) {
    if (options.allowedRooms === undefined) {
      throw new SeatRecordError("room-not-allowed");
    }
    const allowed = options.allowedRooms === "unlimited" ? undefined : new Set(options.allowedRooms);
    if (data.chat.rooms.some((room) => allowed?.has(room) === false)) throw new SeatRecordError("room-not-allowed");
    const ceiling = options.templateCeiling ?? DEFAULT_SEAT_ALLOWED_TOOLS;
    const seatTools = options.seatAllowedTools !== undefined ? new Set(options.seatAllowedTools) : undefined;
    const toolPolicy = options.githubMode === undefined ? undefined : { githubMode: options.githubMode };
    for (const toolId of data.tools) {
      // A connector tool id is checked for its shape alone (the schema's id syntax): whether the operator's connector
      // file approves it is the host's admission check (token-agent/spec.ts), which knows whether this record version
      // already runs. The live connector state never refuses a record here.
      if (isConnectorToolId(toolId)) continue;
      // The switches likewise: whether this host keeps agent files or runs commands is its admission check (spec.ts,
      // page-source.ts).
      if (isSwitchTool(toolId)) continue;
      if (!isSeatAllowedTool(toolId, ceiling, options.seatCredentialGroups, undefined, toolPolicy)) throw new SeatRecordError("tool-not-allowed");
      if (seatTools !== undefined && !seatTools.has(toolId)) throw new SeatRecordError("tool-not-allowed");
    }
    // A record that breaks the operator's data zones is refused when it is published or edited, not at a run.
    const zone = options.connectors?.zoneRefusal?.(data.tools, data.memory.retentionDays);
    if (zone !== undefined) throw new SeatRecordError(zone);
  }

  return Object.freeze({
    record: Object.freeze({ ...data, name, instructions }),
    rawBytes,
    sha256,
  });
}
