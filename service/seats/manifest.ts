// Strict Step 3 seat manifest, closed-seat rules, and demonstration bounds (Step 3 §1, §3, §4, §5, §12).
// Seats stay CLOSED by default until S19 passes and the 2a grant join is wired in.

import { z } from "zod";
import { agentIdPattern } from "../agent-id.ts";
import { chatId } from "../contract/chat.ts";
import { credentialGroups, type CredentialGroup, defaultGitHubMode, type GitHubMode, groupTools, isCredentialGroup, isToolName, type ToolName, type ToolPolicy, toolGroup, toolReaches } from "../tools/catalogue.ts";
import { isConnectorToolId } from "../connectors/tool-id.ts";
import { type ConnectorRecordRefusal, SEAT_TOOL_ZONE_CHANGED, SEAT_TOOL_CONNECTOR_UNAPPROVED, SEAT_TOOL_FENCE_ORDER, SEAT_TOOL_FENCES, SEAT_TOOL_UNKNOWN, type SeatToolRefusal } from "./tool-refusals.ts";

export const DEFAULT_MAX_SEATS_TOTAL = 3;
// Bounds the per-installation roster report and admin page list; raising it needs a measured reason.
export const SEATS_MAX_TOTAL_LIMIT = 32;
export function resolveSeatsMaxTotal(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_SEATS_TOTAL;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > SEATS_MAX_TOTAL_LIMIT) {
    throw new SeatManifestError("manifest-invalid", "seats.maxTotal");
  }
  return value;
}
export const seatsMaxTotalSchema = z.unknown().optional().transform((value, ctx) => {
  try { return resolveSeatsMaxTotal(value); }
  catch { ctx.addIssue({ code: "custom", message: "seats.maxTotal" }); return z.NEVER; }
});
export const MAX_SEAT_KEY_LIFETIME_DAYS = 30;
export const MAX_SEAT_KEY_LIFETIME_MS = MAX_SEAT_KEY_LIFETIME_DAYS * 24 * 60 * 60 * 1000;
export const SEAT_TEMPLATE_TEAM = "default-seat";

/** Default allowed tools for page-created (seat) agents when the manifest does not set `seats.allowedTools`. */
export const DEFAULT_SEAT_ALLOWED_TOOLS: readonly ToolName[] = Object.freeze([]);

/**
 * Why a seat agent may not be given this tool, from what the catalogue says it reaches: the first missing fence, or
 * `seat-tool-unknown`. Undefined when it may: the tool changes nothing, reads a room or posted file only through the
 * seat room fence (a Rocket.Chat tool in no credential group), and either needs no other credential or its credential
 * group is one of `groups`. The one rule every reader takes seat tools from: the
 * install's checks, the catalogue the engine reports to the app, the record and grant checks, and each call
 * (`seatCallRefusal`). `groups` are the groups the operator opens (`seats.credentialGroups`) that the seat's own
 * credential file configures, read once at start; none by default (decision 441). A connector tool is open when the
 * operator's connector registry approves it now (`connectors`, read live; decisions 446, 455), and is refused with
 * `seat-tool-connector-unapproved` when it does not; without a registry, as at install, it is an unknown tool.
 */
export function seatToolRefusal(
  toolId: string,
  groups: readonly CredentialGroup[] = [],
  connectors?: ApprovedConnectors,
  policy?: ToolPolicy,
): SeatToolRefusal | typeof SEAT_TOOL_CONNECTOR_UNAPPROVED | undefined {
  if (isConnectorToolId(toolId)) {
    if (connectors === undefined) return SEAT_TOOL_UNKNOWN;
    return connectors.approved(toolId) ? undefined : SEAT_TOOL_CONNECTOR_UNAPPROVED;
  }
  const reaches = toolReaches(toolId, policy);
  if (reaches === undefined) return SEAT_TOOL_UNKNOWN;
  const group = toolGroup(toolId, policy);
  const opened = group !== undefined && groups.includes(group) && !(group === "github" && policy?.githubMode === "public");
  // The seat room fence (decision 535): a Rocket.Chat tool in no credential group reads only through the seat's own
  // signed callbacks, under its live record and the app's claim, so it meets its room, room-file and pairing-key facts.
  // A file outside Rocket.Chat (a Zoho Desk attachment) and any write keep their own fences.
  const roomFenced = reaches.room && group === undefined;
  const fact = SEAT_TOOL_FENCE_ORDER.find((name) => reaches[name] && !(name === "credential" && opened) && !(roomFenced && name !== "writes"));
  return fact === undefined ? undefined : SEAT_TOOL_FENCES[fact];
}

/** The fixed code a seat's call is refused with when the tool is not in the record revision the run answers with. */
export const SEAT_TOOL_NOT_PUBLISHED = "seat-tool-not-published";

/** The connector tools the operator approves, read live from the connector registry (service/connectors/runtime.ts). */
export interface ApprovedConnectors {
  approved(toolId: string): boolean;
  /** Why these tools and this memory setting break the operator's data zones, if they do (decision 471). */
  zoneRefusal?(tools: readonly string[], retentionDays: number): ConnectorRecordRefusal | undefined;
}

/** What one seat's run calls tools with: the seat, its record revision and its published tools, its open groups and connectors. */
export interface SeatCall {
  readonly agentId: string;
  readonly revision: number;
  readonly published: readonly string[];
  readonly groups: readonly CredentialGroup[];
  readonly githubMode?: GitHubMode | undefined;
  readonly connectors?: ApprovedConnectors | undefined;
  /** For a run that uses a connector: the data-zone check again, now, so a zone change reaches admitted runs too. */
  readonly zone?: (() => string | undefined) | undefined;
}

/**
 * Why a seat's run may not call this tool now: `seatToolRefusal` with the seat's groups, or the tool missing from the
 * record revision the run answers with. The admission and record checks decide the same; this is the check at the
 * call itself, so no path that builds a tool can skip them.
 */
export function seatCallRefusal(toolId: string, call: SeatCall): ReturnType<typeof seatToolRefusal> | typeof SEAT_TOOL_NOT_PUBLISHED | typeof SEAT_TOOL_ZONE_CHANGED {
  return seatToolRefusal(toolId, call.groups, call.connectors, call.githubMode === undefined ? undefined : { githubMode: call.githubMode }) ?? (call.published.includes(toolId) ? undefined : SEAT_TOOL_NOT_PUBLISHED) ??
    (call.zone?.() === undefined ? undefined : SEAT_TOOL_ZONE_CHANGED);
}

const seatAgentId = z.string().regex(agentIdPattern);
const toolIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

export const seatKeySlotSchema = z.strictObject({
  id: chatId,
  role: z.enum(["app", "client"]),
  staged: z.boolean().optional(),
  expiresAtMs: z.int().positive(),
});
export type SeatKeySlot = z.infer<typeof seatKeySlotSchema>;

export const seatCredentialFileSchema = z.strictObject({
  modelRoutes: z.array(z.string().min(1).max(128)).min(1).max(32),
  toolSettings: z.record(z.string(), z.unknown()).optional(),
});
export type SeatCredentialFile = z.infer<typeof seatCredentialFileSchema>;

export const seatAssignmentSchema = z.strictObject({
  id: seatAgentId,
  seat: z.literal(true),
  team: z.literal(SEAT_TEMPLATE_TEAM),
  appInstallationId: chatId,
  botId: chatId,
  answerMode: z.literal("thread"),
  otherThread: z.literal(false),
  allowedRooms: z.array(chatId).min(1).max(20),
  allowedTools: z.array(toolIdSchema).max(32),
  /** The open credential groups this seat's credential file configures; none when omitted. */
  credentialGroups: z.array(z.enum(credentialGroups)).max(credentialGroups.length).optional(),
  keySlots: z.array(seatKeySlotSchema).min(1).max(8),
  credentialFile: seatCredentialFileSchema,
});
export type SeatAssignment = z.infer<typeof seatAssignmentSchema>;

export const principalAssignmentSummarySchema = z.strictObject({
  id: seatAgentId,
  seat: z.literal(false).optional(),
  botId: chatId,
});
export type PrincipalAssignmentSummary = z.infer<typeof principalAssignmentSummarySchema>;

export const seatManifestSchema = z.strictObject({
  demo: z.boolean(),
  workspaceId: chatId,
  engineId: chatId,
  seatsMaxTotal: seatsMaxTotalSchema,
  allowedTools: z.array(z.string()).max(32).optional(),
  credentialGroups: z.array(z.enum(credentialGroups)).max(credentialGroups.length).optional(),
  principals: z.array(principalAssignmentSummarySchema).default([]),
  seats: z.array(seatAssignmentSchema),
});
export type SeatManifestInput = z.input<typeof seatManifestSchema>;

export interface LoadedSeatManifest {
  readonly demo: true;
  readonly workspaceId: string;
  readonly engineId: string;
  readonly seatsMaxTotal: number;
  readonly allowedTools: readonly ToolName[];
  /** The credential groups the operator opens to seats (`seats.credentialGroups`); none by default. */
  readonly credentialGroups: readonly CredentialGroup[];
  /** Operator GitHub tool mode (`tools.github.mode`); `token` by default. */
  readonly githubMode: GitHubMode;
  readonly seatsOpen: false;
  readonly seats: readonly SeatAssignment[];
  /**
   * Seats whose credential file holds a key slot that expires more than 30 days from this load. That is the seat's
   * own fault: the engine refuses that seat alone with this code, and every other agent starts.
   */
  readonly keyFaults?: Readonly<Record<string, typeof SEAT_KEY_LIFETIME_EXCEEDED>>;
}

/** A seat key slot that expires more than 30 days from the load that reads it. */
export const SEAT_KEY_LIFETIME_EXCEEDED = "seat-key-lifetime-exceeded";

export class SeatManifestError extends Error {
  readonly code: string;
  constructor(code: string, detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = "SeatManifestError";
    this.code = code;
  }
}

/**
 * Resolves the operator-configured seat allowed tool list, the ceiling for every seat, with every tool of each open
 * credential group added. Defaults to `DEFAULT_SEAT_ALLOWED_TOOLS` (empty) when omitted.
 * Refuses a tool a seat may not be given with the code `seatToolRefusal` names for the open groups.
 */
export function resolveSeatAllowedTools(configured: unknown, open: readonly CredentialGroup[] = [], policy?: ToolPolicy): readonly ToolName[] {
  const listed = listedSeatTools(configured, open, policy);
  const opened = open.flatMap((group) => groupTools(group, policy).filter((tool) => seatToolRefusal(tool, open, undefined, policy) === undefined && !listed.includes(tool)));
  return opened.length === 0 ? listed : Object.freeze([...listed, ...opened]);
}

function listedSeatTools(configured: unknown, open: readonly CredentialGroup[], policy?: ToolPolicy): readonly ToolName[] {
  if (configured === undefined) return DEFAULT_SEAT_ALLOWED_TOOLS;
  if (!Array.isArray(configured) || configured.length > 32) {
    throw new SeatManifestError("manifest-invalid", "seats.allowedTools");
  }
  const seen = new Set<string>();
  const resolved: ToolName[] = [];
  for (const item of configured) {
    if (typeof item !== "string") {
      throw new SeatManifestError("manifest-invalid", "seats.allowedTools");
    }
    const refusal = seatToolRefusal(item, open, undefined, policy);
    // An eligible tool is always one the catalogue has; the second test only narrows the type.
    if (refusal !== undefined || !isToolName(item)) {
      throw new SeatManifestError(refusal ?? SEAT_TOOL_UNKNOWN);
    }
    if (seen.has(item)) {
      throw new SeatManifestError("duplicate-tool", item);
    }
    seen.add(item);
    resolved.push(item);
  }
  return Object.freeze(resolved);
}

/** A connector tool needs no ceiling entry: the operator's approval in the registry is its ceiling. */
export function isSeatAllowedTool(toolId: string, ceiling: readonly string[] = DEFAULT_SEAT_ALLOWED_TOOLS, groups: readonly CredentialGroup[] = [], connectors?: ApprovedConnectors, policy?: ToolPolicy): boolean {
  return seatToolRefusal(toolId, groups, connectors, policy) === undefined && (isConnectorToolId(toolId) || ceiling.includes(toolId));
}

/**
 * Intersects a record's requested tool list with the operator-owned seat template ceiling.
 * Refuses any tool a seat may not be given (never a thread, file, credentialed or writing tool).
 */
export function intersectSeatTools(
  requestedTools: readonly string[],
  seatAllowedTools: readonly string[],
  templateCeiling: readonly string[] = DEFAULT_SEAT_ALLOWED_TOOLS,
  groups: readonly CredentialGroup[] = [],
  policy?: ToolPolicy,
): readonly string[] {
  const effectiveCeiling = new Set(seatAllowedTools.filter((t) => isSeatAllowedTool(t, templateCeiling, groups, undefined, policy)));
  const seen = new Set<string>();
  const granted: string[] = [];
  for (const tool of requestedTools) {
    if (seen.has(tool)) throw new SeatManifestError("duplicate-tool", tool);
    if (!effectiveCeiling.has(tool)) throw new SeatManifestError("tool-not-allowed", tool);
    seen.add(tool);
    granted.push(tool);
  }
  return Object.freeze(granted);
}

/**
 * S18: Every seat permission object MUST be built with maxAgeSeconds = 0 so every new
 * question performs one current read and Disable takes effect on the next question.
 */
export function assertSeatPermissionMaxAge(isSeat: boolean, maxAgeSeconds: number): void {
  if (isSeat && maxAgeSeconds !== 0) {
    throw new SeatManifestError("seat-cache-age-nonzero");
  }
}

/**
 * Section 11 clearance proving every authority required to open one seat has been
 * verified together on a live read with `maxAgeSeconds === 0` and S19 checkpoint verification.
 */
export interface SeatOpenClearance {
  readonly seatId: string;
  readonly controlOn: boolean;
  readonly seatCheckpointVerified: boolean;
  readonly pairingConfirmed: boolean;
  readonly spendReady: boolean;
  readonly maxAgeSeconds: number;
  readonly recordPublished: boolean;
  readonly acceptedVersion: number;
}

/**
 * Seats stay closed by default until a verified Section 11 clearance (control journal `on`,
 * S19 seat checkpoint verified, pairing confirmed, spend/grant ready, `maxAgeSeconds === 0`,
 * and accepted published head record) is supplied for that exact seat.
 */
export function isSeatOpen(
  manifest: LoadedSeatManifest,
  seatId: string,
  clearance?: SeatOpenClearance,
): boolean {
  if (!manifest.seats.some((s) => s.id === seatId)) return false;
  if (clearance === undefined) return manifest.seatsOpen;
  return (
    clearance.seatId === seatId
    && clearance.controlOn
    && clearance.seatCheckpointVerified
    && clearance.pairingConfirmed
    && clearance.spendReady
    && clearance.maxAgeSeconds === 0
    && clearance.recordPublished
    && Number.isSafeInteger(clearance.acceptedVersion)
    && clearance.acceptedVersion >= 1
  );
}

/** Validates key slot lifetime bounds (<= 30 days, including staged keys, not expired). */
export function validateSeatKeySlot(slot: SeatKeySlot, nowMs: number): void {
  validateSeatKeySlotLifetime(slot, nowMs);
  if (slot.expiresAtMs <= nowMs) throw new SeatManifestError("seat-key-expired", slot.id);
}

/**
 * The lifetime bound alone (<= 30 days from now). Time passing only shortens a slot's remaining lifetime, so a
 * slot that passes this when the manifest is written keeps passing it; only a slot written too long can fail.
 */
function validateSeatKeySlotLifetime(slot: SeatKeySlot, nowMs: number): void {
  if (!Number.isFinite(nowMs) || nowMs <= 0) throw new SeatManifestError("invalid-clock");
  if (slot.expiresAtMs - nowMs > MAX_SEAT_KEY_LIFETIME_MS) {
    throw new SeatManifestError(SEAT_KEY_LIFETIME_EXCEEDED, slot.id);
  }
}

/**
 * Strict Step 3 seat manifest parser & validator.
 * Refuses non-demo installations, workspace mismatches, > seatsMaxTotal seats, duplicate seat or bot ids,
 * > 30-day key lifetimes (including staged keys), duplicate rooms, non-public tools, or any tool credential settings.
 */
export function parseSeatManifest(
  raw: unknown,
  options: { readonly boundWorkspaceId: string; readonly nowMs: number; readonly templateCeiling?: readonly string[]; readonly githubMode?: GitHubMode | undefined },
): LoadedSeatManifest {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SeatManifestError("manifest-invalid");
  }
  const candidate = raw as Record<string, unknown>;
  const githubMode: GitHubMode = options.githubMode ?? defaultGitHubMode;
  const toolPolicy: ToolPolicy = { githubMode };
  const rawGroups = candidate["credentialGroups"];
  const open = Array.isArray(rawGroups) ? [...new Set(rawGroups.filter(isCredentialGroup))] : [];
  // Check operator-configured allowedTools first so a tool a seat may not be given fails with its fence code.
  const ceiling = resolveSeatAllowedTools(
    candidate["allowedTools"] !== undefined ? candidate["allowedTools"] : options.templateCeiling,
    open,
    toolPolicy,
  );
  // Check raw seat mode/otherThread specifically so callers get exact contract codes.
  if (Array.isArray(candidate["seats"])) {
    for (const entry of candidate["seats"]) {
      if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        if (rec["answerMode"] !== undefined && rec["answerMode"] !== "thread") {
          throw new SeatManifestError("answer-mode-unsupported");
        }
        if (rec["otherThread"] !== undefined && rec["otherThread"] !== false) {
          throw new SeatManifestError("seat-other-thread-disallowed");
        }
      }
    }
  }

  const parsed = seatManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issuePath = parsed.error.issues[0]?.path.join(".");
    throw new SeatManifestError("manifest-invalid", issuePath !== undefined && issuePath !== "" ? issuePath : "schema");
  }
  const data = parsed.data;
  const maxTotal = resolveSeatsMaxTotal(data.seatsMaxTotal);

  if (!data.demo) {
    throw new SeatManifestError("seat-demo-required");
  }
  if (data.workspaceId !== options.boundWorkspaceId) {
    throw new SeatManifestError("seat-workspace-mismatch");
  }
  if (data.seats.length > maxTotal) {
    throw new SeatManifestError("seat-cap-exceeded");
  }

  const seenAgentIds = new Set<string>();
  const seenBotIds = new Set<string>();
  for (const principal of data.principals) {
    if (seenAgentIds.has(principal.id)) throw new SeatManifestError("seat-duplicate-id", principal.id);
    if (seenBotIds.has(principal.botId)) throw new SeatManifestError("seat-duplicate-bot", principal.botId);
    seenAgentIds.add(principal.id);
    seenBotIds.add(principal.botId);
  }

  const keyFaults: Record<string, typeof SEAT_KEY_LIFETIME_EXCEEDED> = {};
  for (const seat of data.seats) {
    if (seenAgentIds.has(seat.id)) throw new SeatManifestError("seat-duplicate-id", seat.id);
    if (seenBotIds.has(seat.botId)) throw new SeatManifestError("seat-duplicate-bot", seat.botId);
    seenAgentIds.add(seat.id);
    seenBotIds.add(seat.botId);

    // No duplicate allowed rooms.
    if (new Set(seat.allowedRooms).size !== seat.allowedRooms.length) {
      throw new SeatManifestError("seat-duplicate-room", seat.id);
    }

    // Credential file must carry model route settings only (any tool setting — required or optional — refused).
    if (seat.credentialFile.toolSettings !== undefined && Object.keys(seat.credentialFile.toolSettings).length > 0) {
      throw new SeatManifestError("seat-tool-credentials-disallowed", seat.id);
    }

    // A seat's groups are open ones only; every allowed tool must be within the operator-owned ceiling.
    const seatGroups = seat.credentialGroups ?? [];
    if (seatGroups.some((group) => !open.includes(group))) throw new SeatManifestError("seat-group-not-open", seat.id);
    const seenTools = new Set<string>();
    for (const tool of seat.allowedTools) {
      if (seenTools.has(tool)) throw new SeatManifestError("duplicate-tool", tool);
      if (!isSeatAllowedTool(tool, ceiling, seatGroups, undefined, toolPolicy)) {
        throw new SeatManifestError("tool-not-allowed", tool);
      }
      seenTools.add(tool);
    }

    // Key slot lifetime <= 30 days (including staged keys) and unique slot ids per seat. Neither a slot that has
    // expired since the installation was written nor one that expires too far ahead is a fault of the installation:
    // the engine refuses that seat alone (`writer-expired`, `seat-key-lifetime-exceeded`) and the others start.
    const seenSlots = new Set<string>();
    for (const slot of seat.keySlots) {
      if (seenSlots.has(slot.id)) throw new SeatManifestError("seat-duplicate-key-slot", slot.id);
      seenSlots.add(slot.id);
      try { validateSeatKeySlotLifetime(slot, options.nowMs); }
      catch (error) {
        if (!(error instanceof SeatManifestError) || error.code !== SEAT_KEY_LIFETIME_EXCEEDED) throw error;
        keyFaults[seat.id] = SEAT_KEY_LIFETIME_EXCEEDED;
      }
    }
  }

  return Object.freeze({
    ...(Object.keys(keyFaults).length > 0 && { keyFaults: Object.freeze(keyFaults) }),
    demo: true as const,
    workspaceId: data.workspaceId,
    engineId: data.engineId,
    seatsMaxTotal: maxTotal,
    allowedTools: ceiling,
    credentialGroups: Object.freeze(open),
    githubMode,
    seatsOpen: false as const,
    seats: Object.freeze(data.seats.map((s) => Object.freeze({ ...s }))),
  });
}
