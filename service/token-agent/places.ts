import { agentIdPattern } from "../agent-id.ts";
import { type RefusedClaimReason } from "./page-report-contract.ts";

// Dynamic agent places (ADR 0075): the limits the engine enforces, apart from
// the registry's structural parse. Admin limits and the page's wire ceilings
// live here, never inside Registry.host, so a lowered limit cannot refuse a
// whole reload. The compiled place ceiling matches the 1.8.0 wire ceiling of
// 500 so a later load proof can raise the operating point without a new
// report contract. The default stays 50. 500 places has not been load-proved.

export const DEFAULT_MAX_PLACES = 50;
/** Structural and wire ceiling for places. Not a load-proved operating point. */
export const HARD_MAX_PLACES = 500;
export const DEFAULT_MAX_MODEL_ROUTES = 32;
export const HARD_MAX_MODEL_ROUTES = 256;
/** Rows kept free so a removal can be reported without crossing the seat ceiling. */
export const RETIRE_HEADROOM = 5;
export const CLAIMS_PER_CYCLE = 5;
export const LEGACY_REPORT_BYTES = 256 * 1024;
export const HARD_REPORT_CAP_BYTES = 1024 * 1024;
export const LEGACY_REPORT_SEATS = 256;
export const WIRE_MAX_REPORT_SEATS = 500;
/** Bytes added to a seat for tool health, advice, withheld tools and a removal block. */
export const SEAT_DETAIL_BYTES = 1536;
export const REPORT_OVERHEAD_BYTES = 8192;

export type PlaceLimitSource = "page" | "operator";
export type ClaimRefusal = RefusedClaimReason;

/** A whole decimal setting. Unset or empty uses `whenUnset`. Anything else stops startup, and the value is never logged. */
export function strictWhole(raw: string | undefined, name: string, min: number, max: number, whenUnset: number): number {
  if (raw === undefined || raw.trim() === "") return whenUnset;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`setting-invalid: ${name}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`setting-invalid: ${name}`);
  return value;
}

/** A whole decimal setting that may be left unset. Invalid stops startup. */
export function optionalWhole(raw: string | undefined, name: string, min: number, max: number): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  return strictWhole(raw, name, min, max, min);
}

/**
 * TOKEN_AGENT_MAX_AGENTS. On a page-managed host, unset means no operator ceiling below HARD_MAX_PLACES.
 * On a static file host, unset means the default of 50.
 */
export function operatorMaxAgents(raw: string | undefined, pageManaged: boolean): number | undefined {
  const set = optionalWhole(raw, "TOKEN_AGENT_MAX_AGENTS", 1, HARD_MAX_PLACES);
  if (set !== undefined) return set;
  return pageManaged ? undefined : DEFAULT_MAX_PLACES;
}

/**
 * The places an agent ceiling counts, each id once: running and retiring entries, declared free seats, of which a
 * claimed one is its running entry, and unreleased admin agents.
 */
export function reservedIds(parts: { readonly entries: readonly { readonly agent: { readonly agentId: string } }[]; readonly freeSeats: readonly { readonly seatId: string }[]; readonly admin: Iterable<string> }): Set<string> {
  return new Set([...parts.entries.map((entry) => entry.agent.agentId), ...parts.freeSeats.map((seat) => seat.seatId), ...parts.admin]);
}

/**
 * The one owner of admission under the operator's agent ceiling (TOKEN_AGENT_MAX_AGENTS). An admin create and a page
 * claim each check and hold their place in one synchronous step, so neither can admit between the other's check and
 * its publication; a hold counts until its path publishes the place or gives it up. Each owner adds the ids it holds.
 */
export interface PlaceAdmission {
  readonly max: number;
  count(source: () => Iterable<string>): void;
  /** Whether `id` fits now: already counted, or a place is free. */
  fits(id: string): boolean;
  /** Checks and holds `id` at once: the hold's release, or undefined when the ceiling is full. */
  admit(id: string): (() => void) | undefined;
}

export function placeAdmission(max: number): PlaceAdmission {
  const sources: (() => Iterable<string>)[] = [];
  const holds = new Set<{ readonly id: string }>();
  const fits = (id: string): boolean => {
    const ids = new Set([...holds].map((hold) => hold.id));
    for (const source of sources) for (const one of source()) ids.add(one);
    return ids.has(id) || ids.size < max;
  };
  return {
    max,
    count(source) { sources.push(source); },
    fits,
    admit(id) {
      if (!fits(id)) return undefined;
      const hold = { id };
      holds.add(hold);
      return () => { holds.delete(hold); };
    },
  };
}

/** TOKEN_AGENT_MAX_FREE_SEATS: 0 rejects every hand-listed free seat. Default 50. */
export function operatorMaxFreeSeats(raw: string | undefined): number {
  return strictWhole(raw, "TOKEN_AGENT_MAX_FREE_SEATS", 0, HARD_MAX_PLACES, DEFAULT_MAX_PLACES);
}

/** TOKEN_AGENT_MAX_MODEL_ROUTES: how many routes the operator's file may list. Default 32, at most 256. */
export function operatorMaxModelRoutes(raw: string | undefined): number {
  return strictWhole(raw, "TOKEN_AGENT_MAX_MODEL_ROUTES", 1, HARD_MAX_MODEL_ROUTES, DEFAULT_MAX_MODEL_ROUTES);
}

/** Roles a claimed bot may hold. `bot` is always required; `admin` is never allowed, even when named. */
export function allowedBotRoles(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === "") return ["bot"];
  const named = raw.split(",").map((role) => role.trim()).filter((role) => role !== "" && role !== "admin");
  if (named.some((role) => !/^[a-z0-9_-]{1,32}$/.test(role))) throw new Error("setting-invalid: TOKEN_AGENT_ALLOWED_BOT_ROLES");
  return [...new Set(["bot", ...named])];
}

/** Why this account may not bind a place, or undefined when it may. Missing roles fail closed. */
export function botAccountRefusal(user: { active?: boolean; roles?: readonly string[] | undefined } | undefined, allowed: readonly string[]): "agent-not-bot" | undefined {
  if (user?.active !== true) return "agent-not-bot";
  const roles = user.roles;
  if (roles === undefined) return "agent-not-bot";
  if (!roles.includes("bot") || roles.includes("admin") || roles.some((role) => !allowed.includes(role))) return "agent-not-bot";
  return undefined;
}

/** Dynamic claims need the host's day budget; an unset per-agent ceiling defaults to it, so no place can spend without a cap. */
export function assertDynamicBudgets(host: { dailyBudgetNanoUsd?: number | undefined; maxAgentDailyBudgetNanoUsd?: number | undefined }): number {
  if (host.dailyBudgetNanoUsd === undefined) throw new Error("token-agent-registry-invalid: host.dailyBudget");
  return host.maxAgentDailyBudgetNanoUsd ?? host.dailyBudgetNanoUsd;
}

export interface PeerSnapshot {
  versions: readonly string[];
  maxReportBodyBytes: number;
  maxReportSeats: number;
  maxModelRoutes: number;
  adminMaxPlaces: number;
  adminMaxModelRoutes: number;
}

/** What an engine uses before any 1.8.0 reply, and after a version rollback. */
export function legacyPeer(versions: readonly string[] = ["1.2.0"]): PeerSnapshot {
  return {
    versions: [...versions],
    maxReportBodyBytes: LEGACY_REPORT_BYTES,
    maxReportSeats: LEGACY_REPORT_SEATS,
    maxModelRoutes: DEFAULT_MAX_MODEL_ROUTES,
    adminMaxPlaces: DEFAULT_MAX_PLACES,
    adminMaxModelRoutes: DEFAULT_MAX_MODEL_ROUTES,
  };
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const inRange = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;

/**
 * Applies a 200 report reply's `limits` and `peerLimits`. An absent object keeps the previous value, so the first
 * 1.2.0 acknowledgement of a 1.8.0 page cannot wipe a restored ceiling. A missing field inside a present object
 * uses the legacy default. A present field outside its range keeps the previous value and is named in `invalid`.
 */
export function applyPeerReply(body: Record<string, unknown> | undefined, previous: PeerSnapshot, knownVersions: readonly string[]): { next: PeerSnapshot; invalid: readonly string[] } {
  const invalid: string[] = [];
  const limits = asRecord(body?.["limits"]);
  const peer = asRecord(body?.["peerLimits"]);
  const field = (bag: Record<string, unknown> | undefined, name: string, min: number, max: number, prior: number, legacy: number): number => {
    if (bag === undefined || !(name in bag)) return bag === undefined ? prior : legacy;
    const value = inRange(bag[name], min, max);
    if (value === undefined) { invalid.push(name); return prior; }
    return value;
  };
  const offered = body?.["acceptedReportVersions"];
  const versions = Array.isArray(offered)
    ? [...new Set(offered.filter((version): version is string => typeof version === "string" && knownVersions.includes(version)))]
    : [...previous.versions];
  return {
    invalid,
    next: {
      versions: versions.length > 0 ? versions : [...previous.versions],
      maxReportBodyBytes: field(peer, "maxReportBodyBytes", LEGACY_REPORT_BYTES, HARD_REPORT_CAP_BYTES, previous.maxReportBodyBytes, LEGACY_REPORT_BYTES),
      maxReportSeats: field(peer, "maxReportSeats", LEGACY_REPORT_SEATS, WIRE_MAX_REPORT_SEATS, previous.maxReportSeats, LEGACY_REPORT_SEATS),
      maxModelRoutes: field(peer, "maxModelRoutes", DEFAULT_MAX_MODEL_ROUTES, HARD_MAX_MODEL_ROUTES, previous.maxModelRoutes, DEFAULT_MAX_MODEL_ROUTES),
      adminMaxPlaces: field(limits, "maxPlaces", 1, HARD_MAX_PLACES, previous.adminMaxPlaces, DEFAULT_MAX_PLACES),
      adminMaxModelRoutes: field(limits, "maxModelRoutes", 1, HARD_MAX_MODEL_ROUTES, previous.adminMaxModelRoutes, DEFAULT_MAX_MODEL_ROUTES),
    },
  };
}

/**
 * A persisted peer row, or a value shaped like one. Undefined when any ceiling is outside the range `applyPeerReply`
 * accepts, or when `versions` keeps none of `knownVersions`.
 */
export function validatePeerSnapshot(raw: unknown, knownVersions: readonly string[]): PeerSnapshot | undefined {
  const row = asRecord(raw);
  if (row === undefined) return undefined;
  const maxReportBodyBytes = inRange(row["maxReportBodyBytes"], LEGACY_REPORT_BYTES, HARD_REPORT_CAP_BYTES);
  const maxReportSeats = inRange(row["maxReportSeats"], LEGACY_REPORT_SEATS, WIRE_MAX_REPORT_SEATS);
  const maxModelRoutes = inRange(row["maxModelRoutes"], DEFAULT_MAX_MODEL_ROUTES, HARD_MAX_MODEL_ROUTES);
  const adminMaxPlaces = inRange(row["adminMaxPlaces"], 1, HARD_MAX_PLACES);
  const adminMaxModelRoutes = inRange(row["adminMaxModelRoutes"], 1, HARD_MAX_MODEL_ROUTES);
  const offered = row["versions"];
  if (maxReportBodyBytes === undefined || maxReportSeats === undefined || maxModelRoutes === undefined || adminMaxPlaces === undefined || adminMaxModelRoutes === undefined || !Array.isArray(offered)) return undefined;
  const versions = [...new Set(offered.filter((version): version is string => typeof version === "string" && knownVersions.includes(version)))];
  if (versions.length === 0) return undefined;
  return { versions, maxReportBodyBytes, maxReportSeats, maxModelRoutes, adminMaxPlaces, adminMaxModelRoutes };
}

export function samePeer(left: PeerSnapshot, right: PeerSnapshot): boolean {
  const versions = (list: readonly string[]) => [...list].sort().join(",");
  return versions(left.versions) === versions(right.versions)
    && left.maxReportBodyBytes === right.maxReportBodyBytes
    && left.maxReportSeats === right.maxReportSeats
    && left.maxModelRoutes === right.maxModelRoutes
    && left.adminMaxPlaces === right.adminMaxPlaces
    && left.adminMaxModelRoutes === right.adminMaxModelRoutes;
}

/**
 * A peer-state reset. HTTP 413 always resets. HTTP 400 resets only when the error names accepted versions and the
 * version we sent is not among them. A 400 that does not say that is a field error, and the cached ceilings stay.
 */
export function shouldResetPeerState(status: number, sentVersion: string, accepted: readonly string[] | undefined): boolean {
  if (status === 413) return true;
  return status === 400 && accepted !== undefined && !accepted.includes(sentVersion);
}

export interface EffectiveLimits {
  effectiveReportBytes: number;
  effectiveReportSeats: number;
  effectiveMaxPlaces: number;
  worstCaseSeats: number;
  reportRouteCap: number;
}

/** How many seats of `perSeatBytes` fit in the byte cap, after a fixed overhead, and never above `maxSeats`. */
export function worstCaseSeatCapacity(perSeatBytes: number, overheadBytes: number, maxBytes: number, maxSeats: number): number {
  if (perSeatBytes <= 0) return maxSeats;
  const room = Math.max(0, maxBytes - overheadBytes);
  return Math.max(0, Math.min(maxSeats, Math.floor(room / perSeatBytes)));
}

export function effectiveLimits(peer: PeerSnapshot, operatorMaxPlaces: number | undefined, operatorMaxRoutes: number | undefined, perSeatBytes = SEAT_DETAIL_BYTES): EffectiveLimits {
  const effectiveReportBytes = Math.min(peer.maxReportBodyBytes, HARD_REPORT_CAP_BYTES);
  const effectiveReportSeats = Math.min(peer.maxReportSeats, HARD_MAX_PLACES);
  const worstCaseSeats = worstCaseSeatCapacity(perSeatBytes, REPORT_OVERHEAD_BYTES, effectiveReportBytes, effectiveReportSeats);
  const headroom = Math.max(0, effectiveReportSeats - RETIRE_HEADROOM);
  const operator = operatorMaxPlaces ?? HARD_MAX_PLACES;
  return {
    effectiveReportBytes,
    effectiveReportSeats,
    worstCaseSeats,
    effectiveMaxPlaces: Math.min(peer.adminMaxPlaces, operator, headroom, worstCaseSeats, HARD_MAX_PLACES),
    reportRouteCap: Math.min(peer.maxModelRoutes, operatorMaxRoutes ?? HARD_MAX_MODEL_ROUTES, HARD_MAX_MODEL_ROUTES),
  };
}

/** File entries already bound stay, even over the cap. New entries fill only the room left under the cap, in file order. */
export function selectFileEntries<T extends { agent: { agentId: string } }>(entries: readonly T[], cap: number, bound: ReadonlySet<string>): { kept: T[]; refused: T[] } {
  const boundCount = entries.filter((entry) => bound.has(entry.agent.agentId)).length;
  let room = Math.max(0, cap - boundCount);
  const kept: T[] = [];
  const refused: T[] = [];
  for (const entry of entries) {
    if (bound.has(entry.agent.agentId)) kept.push(entry);
    else if (room > 0) { kept.push(entry); room -= 1; }
    else refused.push(entry);
  }
  return { kept, refused };
}

export function selectFreeSeats<T>(seats: readonly T[], cap: number): { kept: T[]; refused: number } {
  return { kept: seats.slice(0, Math.max(0, cap)), refused: Math.max(0, seats.length - Math.max(0, cap)) };
}

/** Routes the report may name: ones bound to a live seat first, then the rest in id order, cut to the peer's cap. */
export function capRouteIds(configured: readonly string[], cap: number, boundFirst: readonly string[]): string[] {
  if (configured.length <= cap) return [...configured];
  const have = new Set(configured);
  const bound = boundFirst.filter((id, index) => have.has(id) && boundFirst.indexOf(id) === index);
  const rest = configured.filter((id) => !bound.includes(id)).sort();
  return [...bound, ...rest].slice(0, Math.max(0, cap));
}

export interface ClaimView {
  activeBound: number;
  retiringKept: number;
  unclaimedFree: number;
  maxPlaces: number;
  /** seatId to bot user id, for seats already bound and free seats declared on this host. */
  bots: ReadonlyMap<string, string>;
  /** Seats that already occupy a row. A renewal of one skips the capacity check. */
  bound: ReadonlySet<string>;
  /** Declared free seats. Claiming one replaces its unclaimed row, so it adds no seat. */
  declaredFree: ReadonlySet<string>;
  /** Whether the peer accepts 1.8.0 `refusedClaims`. Defaults to true until a lower contract is negotiated. */
  queueRefusals?: boolean | undefined;
  /** The names admin agents answer to: a seat whose id is one would give the joined registry two agents on one name. */
  names?: ReadonlySet<string> | undefined;
}

/**
 * Whether one new claim may bind. Capacity counts every report row, including ones still retiring and unclaimed
 * free seats, plus new-row claims already taken this cycle, and leaves RETIRE_HEADROOM inside maxPlaces. A renewal
 * of a seat already in `bound` keeps the id and collision checks and skips capacity. Claiming a declared free seat
 * replaces that unclaimed row. The operator's ceiling is the gate's PlaceAdmission, held at decide.
 */
export function classifyClaim(seat: { seatId: string; botUserId: string }, addedThisCycle: number, view: ClaimView): ClaimRefusal | undefined {
  if (!agentIdPattern.test(seat.seatId)) return "seat-id-invalid";
  const owner = view.bots.get(seat.seatId);
  if (owner !== undefined && owner !== seat.botUserId) return "seat-collision";
  for (const [id, bot] of view.bots) if (id !== seat.seatId && bot === seat.botUserId) return "seat-collision";
  if (view.names?.has(seat.seatId) === true) return "seat-collision";
  if (view.bound.has(seat.seatId)) return undefined;
  const replacingFree = view.declaredFree.has(seat.seatId) ? 1 : 0;
  const rows = view.activeBound + view.retiringKept + view.unclaimedFree - replacingFree + addedThisCycle + 1;
  if (rows > view.maxPlaces) return "capacity-full";
  return undefined;
}

export interface RefusedClaim { seatId: string; claimId?: string | undefined; reason: ClaimRefusal }

export interface ClaimGate {
  prepare(view: ClaimView): void;
  /** Whether binding `seatId` adds a new report row (neither already bound nor replacing a declared free seat). */
  addsRow(seatId: string): boolean;
  /** A wire refusal, or `retired-store-unavailable` when the tombstone or id table cannot be read. That one is not listed. */
  decide(seat: { seatId: string; botUserId: string; claimId?: string | undefined }, addedThisCycle: number): Promise<ClaimRefusal | "retired-store-unavailable" | undefined>;
  /** A copy of the refusals waiting to be reported. Building a report does not drop them. */
  peekRefusals(): readonly RefusedClaim[];
  /** Drops only the refusals a 2xx report carried. Ones added since the build stay for the next report. */
  acknowledgeRefusals(sent: readonly RefusedClaim[]): void;
  /** Drops queued pre-claim refusals whose claimId is no longer in the current claims listing. */
  pruneRefusals(liveClaimIds: ReadonlySet<string>): void;
  /** Records a refusal found after a claim was taken (`agent-not-bot`) or in its cycle, so the page hears it. */
  refuse(seatId: string, reason: ClaimRefusal, claimId?: string): void;
  /** Gives up the hold a passed claim took when that claim bound nothing, before the next claim is judged. */
  release(seatId: string): void;
  /** Holds a place for a seat recovery binds from its kept token, as a claim's hold: false when the ceiling is full. */
  hold(seatId: string): boolean;
  /** Gives up the cycle's admission holds, once the page source has published what its claims bound. */
  settle(): void;
}

const MAX_QUEUED_REFUSALS = 64;
const refusalKey = (one: RefusedClaim): string => `${one.seatId}\u0000${one.claimId ?? ""}\u0000${one.reason}`;

/**
 * The one gate the claim loop and the page source share. The caller logs each refusal. With `ids` (agent-ids.ts), a
 * claim for an id used before is `seat-retired`, and one naming another bot than the seat's recorded one is
 * `seat-collision`, after main's own checks. With `admission`, a claim that passes holds its place under the operator's
 * ceiling, after the last await: until the claim fails, or until the page source settles the cycle it bound in.
 */
export function createClaimGate(
  places: { isRetired(agentId: string): Promise<boolean | "unavailable"> },
  ids?: { check(agentId: string, source: "page", botUserId: string): Promise<"ok" | "seat-collision" | "agent-id-retired" | "unavailable"> },
  admission?: PlaceAdmission,
): ClaimGate {
  const holds: { readonly seatId: string; readonly release: () => void }[] = [];
  let view: ClaimView = { activeBound: 0, retiringKept: 0, unclaimedFree: 0, maxPlaces: 0, bots: new Map(), bound: new Set(), declaredFree: new Set() };
  const refused: RefusedClaim[] = [];
  const enqueue = (entry: RefusedClaim): void => {
    if (view.queueRefusals === false) return;
    const key = refusalKey(entry);
    if (refused.some((one) => refusalKey(one) === key)) return;
    refused.push(entry);
    if (refused.length > MAX_QUEUED_REFUSALS) refused.splice(0, refused.length - MAX_QUEUED_REFUSALS);
  };
  return {
    prepare(next) {
      view = next;
      if (next.queueRefusals === false) refused.length = 0;
    },
    addsRow(seatId) { return !view.bound.has(seatId) && !view.declaredFree.has(seatId); },
    async decide(seat, addedThisCycle) {
      const row = (reason: ClaimRefusal): ClaimRefusal => {
        enqueue({ seatId: seat.seatId, ...(seat.claimId === undefined ? {} : { claimId: seat.claimId }), reason });
        return reason;
      };
      const retired = await places.isRetired(seat.seatId);
      // A blip is retried. Listing it would tell the page to deactivate the bot for good.
      if (retired === "unavailable") return "retired-store-unavailable";
      if (retired) return row("seat-retired");
      const reason = classifyClaim(seat, addedThisCycle, view);
      if (reason !== undefined) return row(reason);
      const used = await ids?.check(seat.seatId, "page", seat.botUserId);
      if (used === "unavailable") return "retired-store-unavailable";
      if (used === "seat-collision") return row("seat-collision");
      if (used === "agent-id-retired") return row("seat-retired");
      if (admission === undefined) return undefined;
      const hold = admission.admit(seat.seatId);
      if (hold === undefined) return row("capacity-full");
      holds.push({ seatId: seat.seatId, release: hold });
      return undefined;
    },
    hold(seatId) {
      const hold = admission?.admit(seatId);
      if (hold !== undefined) holds.push({ seatId, release: hold });
      return admission === undefined || hold !== undefined;
    },
    release(seatId) {
      const at = holds.findLastIndex((one) => one.seatId === seatId);
      if (at >= 0) holds.splice(at, 1)[0]?.release();
    },
    settle() { for (const one of holds.splice(0)) one.release(); },
    peekRefusals() { return refused.slice(0, 32); },
    acknowledgeRefusals(sent) {
      const pending = new Map<string, number>();
      for (const one of sent) pending.set(refusalKey(one), (pending.get(refusalKey(one)) ?? 0) + 1);
      const kept: RefusedClaim[] = [];
      for (const one of refused) {
        const key = refusalKey(one);
        const left = pending.get(key) ?? 0;
        if (left > 0) pending.set(key, left - 1);
        else kept.push(one);
      }
      refused.length = 0;
      refused.push(...kept);
    },
    pruneRefusals(liveClaimIds) {
      const kept = refused.filter((one) => one.claimId === undefined || one.reason === "agent-not-bot" || liveClaimIds.has(one.claimId));
      refused.length = 0;
      refused.push(...kept);
    },
    refuse(seatId, reason, claimId) {
      enqueue({ seatId, ...(claimId === undefined ? {} : { claimId }), reason });
    },
  };
}

interface FitSeat {
  seatId?: string;
  botId?: string;
  state?: string;
  availability?: string;
  reason?: string;
  advice?: unknown;
  retainedSelections?: unknown;
  withheld?: unknown[];
  toolHealth?: unknown;
  allowedRooms?: unknown;
  allowedTools?: unknown;
  removal?: { state?: string };
  acceptedVersion?: number;
  poisonFloor?: number;
  identity120Seen?: boolean;
  admittedQuestionSeen?: boolean;
}

const retiringSeat = (seat: FitSeat): boolean =>
  seat.state === "removing" || seat.removal?.state === "removing" || seat.removal?.state === "release-complete";

const bytesOf = (report: object): number => Buffer.byteLength(JSON.stringify(report), "utf8");

export interface FitResult<T extends { seats: FitSeat[] }> {
  report: T & { seatsTruncated?: boolean };
  tier: 0 | 1 | 2 | 3 | 4;
  bytes: number;
  rows: number;
  truncated: boolean;
  /** True when the returned report is still over a cap after tier 4. */
  degraded: boolean;
}

/**
 * Shrinks a report until it fits the byte and row caps. Removals stay ahead of claimed seats. Optional detail is
 * stripped first. When removal rows alone still exceed a cap, they are capped too: `removing` before
 * `release-complete`, each group rotated by seat id. A 1.8.0 report sets `seatsTruncated` when any seat, including
 * a removal, is left out. When even an empty seat list exceeds the byte cap, the report comes back over the cap
 * with tier 4 and `degraded` true so the caller logs `page-report-degraded`; bodies past the 1 MiB transport cap
 * are refused locally, and smaller oversize bodies are answered 413 by the page.
 */
export function fitReport<T extends { seats: FitSeat[]; seatsTruncated?: boolean }>(report: T, caps: { maxBytes: number; maxSeats: number; rotation: number; truncatedFlag: boolean }): FitResult<T> {
  const marked = (value: T, rows: readonly FitSeat[], truncated: boolean): T => {
    const body = { ...value, seats: [...rows] } as T & { seatsTruncated?: boolean };
    if (truncated && caps.truncatedFlag) body.seatsTruncated = true;
    else delete body.seatsTruncated;
    return body;
  };
  const within = (value: T, rows: readonly FitSeat[], truncated: boolean): boolean =>
    rows.length <= caps.maxSeats && bytesOf(marked(value, rows, truncated)) <= caps.maxBytes;
  const fits = (value: T): boolean => within(value, value.seats, false);
  const clone = (): T => JSON.parse(JSON.stringify(report)) as T;
  const sized = (value: T, tier: FitResult<T>["tier"], truncated: boolean, degraded = false): FitResult<T> => {
    const next = marked(value, value.seats, truncated);
    const bytes = bytesOf(next);
    const over = bytes > caps.maxBytes || next.seats.length > caps.maxSeats;
    return { report: next, tier, bytes, rows: next.seats.length, truncated, degraded: degraded || over };
  };
  if (fits(report)) return sized(report, 0, false);
  const strip = clone();
  for (const seat of strip.seats) { delete seat.advice; delete seat.retainedSelections; }
  if (fits(strip)) return sized(strip, 1, false);
  const withheld = clone();
  for (const seat of withheld.seats) {
    delete seat.advice;
    delete seat.retainedSelections;
    if (!retiringSeat(seat) && seat.withheld !== undefined) seat.withheld = [];
  }
  if (fits(withheld)) return sized(withheld, 2, false);
  const noFree = clone();
  for (const seat of noFree.seats) {
    delete seat.advice;
    delete seat.retainedSelections;
    if (!retiringSeat(seat) && seat.withheld !== undefined) seat.withheld = [];
  }
  noFree.seats = noFree.seats.filter((seat) => seat.state !== "provisioned");
  if (fits(noFree)) return sized(noFree, 3, false);
  const floor = clone();
  for (const seat of floor.seats) {
    delete seat.advice;
    delete seat.retainedSelections;
    if (!retiringSeat(seat) && seat.withheld !== undefined) seat.withheld = [];
  }
  const byId = (left: FitSeat, right: FitSeat): number => (left.seatId ?? "").localeCompare(right.seatId ?? "");
  const releaseComplete = (seat: FitSeat): boolean => seat.removal?.state === "release-complete";
  let required = floor.seats.filter((seat) => retiringSeat(seat));
  const claimed = floor.seats.filter((seat) => !retiringSeat(seat) && seat.state !== "provisioned").sort(byId);
  const originalRequired = required.length;
  let droppedRequired = false;
  if (!within(floor, required, true)) {
    for (const seat of required) {
      delete seat.advice;
      delete seat.retainedSelections;
      delete seat.toolHealth;
      seat.withheld = [];
      if (seat.allowedRooms !== undefined) seat.allowedRooms = [];
      seat.allowedTools = [];
    }
    if (!within(floor, required, true)) {
      droppedRequired = true;
      const turn = (rows: readonly FitSeat[]): FitSeat[] => {
        if (rows.length === 0) return [];
        const start = caps.rotation % rows.length;
        return [...rows.slice(start), ...rows.slice(0, start)];
      };
      const ordered = [...turn(required.filter((seat) => !releaseComplete(seat)).sort(byId)), ...turn(required.filter((seat) => releaseComplete(seat)).sort(byId))];
      const keptRequired: FitSeat[] = [];
      for (const seat of ordered) if (within(floor, [...keptRequired, seat], true)) keptRequired.push(seat);
      required = keptRequired;
    }
  }
  const start = claimed.length === 0 ? 0 : caps.rotation % claimed.length;
  const rotated = [...claimed.slice(start), ...claimed.slice(0, start)];
  const kept = [...required];
  for (const seat of rotated) if (within(floor, [...kept, seat], true)) kept.push(seat);
  const floorFails = !within(floor, [], true);
  floor.seats = kept;
  return sized(floor, 4, droppedRequired || kept.length < originalRequired + claimed.length, floorFails);
}
