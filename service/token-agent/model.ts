import type { SkillPinRef } from "../skill-package.ts";
import { SettingRefusal } from "../setting-error.ts";
import { z } from "zod";
import { agentIdPattern } from "../agent-id.ts";
import { modelAddressHoldsCredential, noAddressCredential } from "../model-address.ts";
import { MAX_MEMORY_RETENTION_DAYS } from "../seats/record.ts";
import { nanoDown } from "../spend/decimal.ts";
import { type Computer, type CredentialGroup, credentialGroups, type ToolName } from "../tools/catalogue.ts";
import { canonicalEntry, internetModes, maxAgentHosts } from "../workspace/egress-policy.ts";
import { HARD_MAX_PLACES } from "./places.ts";
import { legacyOnlyListedRooms, MAX_ROOM_IDS } from "./room-scope.ts";

// One token agent: a Rocket.Chat bot user that holds a personal access token,
// in the shape of the core team's Agents registry (owner, Draft, Active,
// Disabled, "where it works", "who can use it"). The engine owns everything
// the registry does not: model, instructions, tools, skills, connectors,
// memory and spend come from the agent's team (teams/<team>/), and the edit
// pacing below. The token itself is never part of this record; it is read
// from a sealed file and registered with the log scanner (secret.ts).

const chatId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ids = (max: number, min = 0) => z.array(chatId).min(min).max(max).refine((list) => new Set(list).size === list.length, "ids repeat");
/** One allow-list entry, kept in its canonical ASCII form so the policy digest of one list is always the same. */
const hostEntry = z.string().max(1024).transform((value, context) => {
  const entry = canonicalEntry(value);
  if (entry !== undefined) return entry;
  context.addIssue({ code: "custom", message: "host" });
  return z.NEVER;
});

const connectorWorkspaceApproval = z.enum(["once", "conversation"]).optional();

const internetChoice = {
  internet: z.enum(internetModes).optional(),
  allowList: z.array(hostEntry).max(maxAgentHosts).refine((list) => new Set(list).size === list.length, "hosts repeat").optional(),
};

export const roomCeilingSchema = ids(MAX_ROOM_IDS, 1);
const roomSetting = "TOKEN_AGENT_ROOM_CEILING";

/** Startup logs carry only these fixed instructions, never the value the operator supplied. */
export class RoomSettingError extends SettingRefusal {
  readonly advice: string;
  constructor(setting = roomSetting, advice = "Leave it unset for no limit, or list at least one room.") {
    super("setting-invalid", [setting], `${setting}. ${advice}`);
    this.advice = advice;
  }
}

export function roomCeilingEnv(env: NodeJS.ProcessEnv): string[] | undefined {
  if (env["TOKEN_AGENT_CLAIMED_ROOMS"] !== undefined) {
    throw new RoomSettingError("TOKEN_AGENT_CLAIMED_ROOMS", "Rename TOKEN_AGENT_CLAIMED_ROOMS to TOKEN_AGENT_ROOM_CEILING; it now applies to every agent.");
  }
  const raw = env[roomSetting];
  if (raw === undefined) return undefined;
  const rooms = roomCeilingSchema.safeParse(raw.split(",").map((room) => room.trim()));
  if (!rooms.success) throw new RoomSettingError();
  return rooms.data;
}

const roomScopeSchema = z.object({
  mode: z.enum(["dm_only", "channels_and_dm", "channels_only"]),
  roomIds: ids(MAX_ROOM_IDS),
  onlyListedRooms: z.boolean().optional(),
}).strict();

export const tokenAgentSchema = z.object({
  /** At most 41 characters: the agent column of the engine's tables takes no longer id (service/agent-id.ts). */
  agentId: z.string().regex(agentIdPattern),
  userId: chatId,
  username: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  ownerUserId: chatId,
  /**
   * `refused` is set by the Agents page source (page-source.ts) for a page agent whose whole record its host's check
   * refused (a setup reason such as connector-zone-mixed): it runs no model and lists no tool, but listens, and answers
   * each person who may ask it once per room with one fixed line saying it is switched off (presence.ts).
   */
  status: z.enum(["draft", "active", "disabled", "refused"]),
  /**
   * For a `refused` agent, who fixes what refused it (page-report.ts refusalFixedBy): `server` when the server's model
   * setup caused it, so its off line points people at whoever runs the server (for a model with no price, an
   * administrator may instead pick another model on the Agents page). Absent, the Agents page.
   */
  offFixedBy: z.enum(["page", "server"]).optional(),
  tokenState: z.enum(["present", "needs-token"]),
  /**
   * Where it works. Membership is always checked: the agent never acts in a room it is not a member of (spike row 9).
   * By default (`onlyListedRooms: false`), any joined channel or private group (plus DMs when mode allows) works.
   * Set `onlyListedRooms: true` to lock the agent to `roomIds`; legacy records omitting `onlyListedRooms` get an
   * explicit flag on load (`mode !== "dm_only" || roomIds.length > 0`) and an absent flag fails closed as restricted.
   */
  roomScope: roomScopeSchema.transform((scope): z.infer<typeof roomScopeSchema> => ({
    ...scope,
    onlyListedRooms: scope.onlyListedRooms ?? legacyOnlyListedRooms(scope),
  })),
  /** Who can use it, by user id. Guests, federated users, bots and apps never can. */
  askerScope: z.object({ mode: z.enum(["all_users", "selected_users", "all_except_selected"]), userIds: ids(5000) }).strict(),
  behaviour: z.object({
    /** The team whose model, instructions, tools, skills, memory and spend this agent runs with. */
    team: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    /**
     * The shortest gap between two progress edits of one answer. The bot role has no rate limit (spike row 14); with
     * the 2.5 s heartbeat an answer changes at least every 3 s, about two edits a second across a host of four answers.
     */
    flushMs: z.int().min(250).max(60_000).default(2000),
    /** The most progress edits one answer makes; the final edit is always sent. 150 covers a five-minute answer. */
    maxEditsPerTurn: z.int().min(0).max(200).default(150),
  }).strict(),
  /**
   * Who may decide an approval card (ADR 0070): the person who asked, or only the named people (an empty list approves
   * no one). Without connectors, roomSaves "allow" can waive a card for new shared files and folders.
   * Edits and deletes always ask. computer (ADR 0071) runs commands in a box: "off" (the default) lists no
   * command tool, "ask" shows a card unless a standing approval covers it, and "allow" runs them with no card (never for
   * an agent that carries a connector). computerRoomIds, when set, names the only rooms commands run in ([] none).
   * internet (Stage (c)) is what those commands may reach: "none" when absent, the hosts in allowList, or "full"; never
   * above the host's ceiling (spec.ts). fullInternetCommandApproval ("once" when absent) and networkedCommandFiles
   * ("staged" when absent) set how an online command asks and which files it starts with. An Agents page agent's computer
   * comes from its record's ticks instead (ADR 0082, page-source.ts); its internet stays the binding's. browser (ADR 0071
   * sections 5 and 6) defaults to "off". "ask" requires approval for browser actions, "allow" waives it.
   * Both list the read-only file screenshot without a card. A declared connector zone must allow interactive
   * sessions. With connectors, ADR 0088 limits thread approval to offline actions and new shared files. A folder page never has a network; a website opens through internet's proxy, and on "full" a person
   * approves each site first (ADR 0071 amendment). A page agent's browser comes from its record's tick (ADR 0082).
   */
  approvalPolicy: z.object({
    mode: z.enum(["asker", "named_approvers"]), approverUserIds: ids(500), roomSaves: z.enum(["ask", "allow"]).default("ask"),
    computer: z.enum(["off", "ask", "allow"]).default("off"), computerRoomIds: ids(500).optional(),
    ...internetChoice,
    connectorWorkspaceApproval,
    fullInternetCommandApproval: z.enum(["once", "conversation"]).optional(),
    networkedCommandFiles: z.enum(["staged", "conversation"]).optional(),
    browser: z.enum(["off", "ask", "allow"]).default("off"),
  }).strict().default({ mode: "asker", approverUserIds: [], roomSaves: "ask", computer: "off", browser: "off" }),
}).strict();

export type TokenAgent = z.infer<typeof tokenAgentSchema>;
export type TokenState = TokenAgent["tokenState"];

/** The record from its JSON, or a fixed error naming only the field paths that are wrong. */
export function parseTokenAgent(value: unknown): TokenAgent {
  const parsed = tokenAgentSchema.safeParse(value);
  if (!parsed.success) throw new Error(`token-agent-invalid: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
  return parsed.data;
}

// The agents one host process runs (main.ts): each a registry record with its
// token's sealed file, the alias the relay's /agent command names it by, each
// person's question limits, and the day's spend budget; and the host's own
// day budget and how many answers run and wait at once. Ids, user ids and
// aliases are unique, refused before anything connects.

const nano = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Dollars as whole nano-USD, rounded down: a budget may only shrink. */
const usd = z.union([z.string(), z.number()]).transform((value, context) => {
  const parsed = nanoDown(String(value));
  if (parsed !== undefined && parsed <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(parsed);
  context.addIssue({ code: "custom", message: "dollars" });
  return z.NEVER;
});
const budget = { dailyBudgetNanoUsd: nano.optional(), dailyBudgetUsd: usd.optional() };
const oneBudget = (value: { dailyBudgetNanoUsd?: number | undefined; dailyBudgetUsd?: number | undefined }): boolean => value.dailyBudgetNanoUsd === undefined || value.dailyBudgetUsd === undefined;
/** The host's ceiling on every agent's day budget, in nano-USD or in dollars: one or neither. */
const agentCeiling = { maxAgentDailyBudgetNanoUsd: nano.optional(), maxAgentDailyBudgetUsd: usd.optional() };
const oneCeiling = (value: { maxAgentDailyBudgetNanoUsd?: number | undefined; maxAgentDailyBudgetUsd?: number | undefined }): boolean => value.maxAgentDailyBudgetNanoUsd === undefined || value.maxAgentDailyBudgetUsd === undefined;

/** Default tools for a registry entry that names no explicit tool list: none; an operator or admin must list tools explicitly. */
export const defaultRegistryTools: readonly ToolName[] = Object.freeze([]);

// What the agent is, when it is not its team as it stands (spec.ts): the Agents page's name, instructions, model,
// tools (catalogue and connector ids) and skills. An omitted tool list defaults to defaultRegistryTools; other parts are the team's own.
const profileSchema = z.object({
  name: z.string().min(1).max(256).optional(),
  instructions: z.string().min(1).max(16_384).optional(),
  model: z.object({ provider: z.string().min(1).max(64), id: z.string().min(1).max(200), address: z.url({ protocol: /^https?$/ }).refine(...noAddressCredential).optional() }).strict().optional(),
  tools: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(32).refine((list) => new Set(list).size === list.length, "tools repeat").optional(),
  skills: z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/), ids: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)).max(32) }).strict().optional(),
}).strict();
export type AgentProfile = z.infer<typeof profileSchema>;

/** What one answer holds when the operator sets nothing: only an operator may set another (admin/agent-documents.ts). */
export const DEFAULT_TURN_RESERVE_NANO_USD = 50_000_000;

const entrySchema = z.object({
  agent: tokenAgentSchema,
  profile: profileSchema.optional(),
  /** The credential groups this agent's tools may use (manifest.ts seatToolRefusal); none unless the operator grants them. */
  credentialGroups: z.array(z.enum(credentialGroups)).max(credentialGroups.length).default([]),
  tokenFile: z.string().min(1).max(4096),
  slashAlias: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).optional(),
  limits: z.object({ running: z.int().min(1).max(50), perHour: z.int().min(0).max(100_000), perDay: z.int().min(0).max(1_000_000) }).strict().optional(),
  /** Optional per-agent memory retention in days (0 turns conversation memory off); capped at the host ceiling. */
  memoryRetentionDays: z.int().min(0).max(MAX_MEMORY_RETENTION_DAYS).optional(),
  /** Whether this agent learns and applies per-agent lessons (ADR 0084); on by default unless false. */
  lessonsEnabled: z.boolean().optional(),
  /** How long one question may run and how many model steps it may take, each clamped to the host's (runLimits). */
  runLimits: z.object({
    deadlineSeconds: z.int().min(1).max(86_400).optional(),
    maxSteps: z.int().min(1).max(10_000).optional(),
    /** On a deadline or step stop after real work, one short wrap-up call posts what the run found; on unless false. */
    partialOnTimeout: z.boolean().optional(),
  }).strict().optional(),
  ...budget,
  /** What one answer holds against the day's budgets from before its first model call until it ends: its worst case. */
  turnReserveNanoUsd: nano.min(1).default(DEFAULT_TURN_RESERVE_NANO_USD),
}).strict().refine(oneBudget, "one budget");

const freeSeatSchema = z.object({
  connectorWorkspaceApproval,
  ...internetChoice,
  seatId: z.string().regex(agentIdPattern),
  botUserId: chatId,
  credentialGroups: z.array(z.enum(credentialGroups)).max(credentialGroups.length).default([]),
}).strict().refine(seat => seat.internet !== "allow-list" || !!seat.allowList?.length, "sites required")
  .refine(seat => seat.allowList === undefined || (seat.internet !== undefined && seat.internet !== "none"), "sites without internet");
type FreeSeat = z.infer<typeof freeSeatSchema>;

const registrySchema = z.object({
  /** Grows with every edit: a reload that carries an older version is refused (host.ts). */
  version: z.int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
  /**
   * Empty only as a page source composes it, before any agent is bound; the operator's file names at least one
   * (registry-source.ts). The array cap is the structural ceiling. A lower operator or admin limit refuses new
   * entries in the file source and the claim gate, and never this parse, so an already-bound place still loads.
   */
  agents: z.array(entrySchema).max(HARD_MAX_PLACES),
  /** Optional unclaimed seats advertised to the Agents page before a token claim binds them (page-report.ts). */
  freeSeats: z.array(freeSeatSchema).max(HARD_MAX_PLACES).default([]),
  /** Applies to all agents. The registry takes precedence over the environment. */
  roomCeiling: roomCeilingSchema.optional(),
  /** The most an Agents page admin may turn commands on to (ADR 0082): off unless the operator says, and only with a runner. */
  pageComputer: z.enum(["off", "ask", "allow"]).default("off"),
  /** Whether an Agents page admin may turn the offline browser on (ADR 0082): off unless the operator says. */
  pageBrowser: z.enum(["off", "allow"]).default("off"),
  /**
   * The credential groups an agent made on the Agents page gets (decision 441): none unless the operator names them,
   * since each hands the host's credential to agents an administrator creates. A declared free seat keeps its own.
   */
  pageCredentialGroups: z.array(z.enum(credentialGroups)).max(credentialGroups.length).refine((list) => new Set(list).size === list.length, "groups repeat").default([]),
  host: z.object({
    ...budget,
    ...agentCeiling,
    maxInFlight: z.int().min(1).max(64).default(4),
    maxInFlightPerAgent: z.int().min(1).max(64).default(2),
    maxQueuedPerAgent: z.int().min(0).max(256).default(4),
  }).strict().refine(oneBudget, "one budget").refine(oneCeiling, "one ceiling").prefault({}),
}).strict();

export interface HostEntry {
  /** Only parsed by the admin document owner. */
  addedSkills?: readonly SkillPinRef[];
  agent: TokenAgent;
  profile?: AgentProfile | undefined;
  credentialGroups: readonly CredentialGroup[];
  tokenFile: string;
  slashAlias: string;
  limits?: { running: number; perHour: number; perDay: number } | undefined;
  /** Optional per-agent memory retention in days (0 turns conversation memory off); effective value caps at host ceiling. */
  memoryRetentionDays?: number | undefined;
  /** Whether this agent learns and applies per-agent lessons (ADR 0084); on by default unless false. */
  lessonsEnabled?: boolean | undefined;
  runLimits?: { deadlineSeconds?: number | undefined; maxSteps?: number | undefined; partialOnTimeout?: boolean | undefined } | undefined;
  /** The agent's day budget in nano-USD, capped at the host's ceiling (defaulting to the host's day budget when set); undefined only when neither is set. */
  dailyBudgetNanoUsd?: number | undefined;
  turnReserveNanoUsd: number;
}
/**
 * `retiring`: agents whose removal began before the start, held only to settle it and never routed (page-source.ts initial).
 * `held`: agents whose retirement could not be recorded, kept running in shape and not started, until the write lands.
 */
/**
 * An agent's day budget under the host's per-agent ceiling (defaulting to the host's day budget when unset): never above
 * it, and the ceiling itself for an agent with no budget of its own. Every agent's source applies it, file or admin.
 */
export const agentDayBudget = (own: number | undefined, ceiling: number | undefined): number | undefined =>
  own === undefined ? ceiling : ceiling === undefined ? own : Math.min(own, ceiling);

export interface Registry { version: number; agents: HostEntry[]; freeSeats?: readonly FreeSeat[] | undefined; roomCeiling?: readonly string[] | undefined; pageComputer?: Computer | undefined; pageBrowser?: "allow" | undefined; pageCredentialGroups?: readonly CredentialGroup[] | undefined; retiring?: readonly HostEntry[] | undefined; held?: readonly string[] | undefined; host: { dailyBudgetNanoUsd?: number | undefined; maxAgentDailyBudgetNanoUsd?: number | undefined; maxInFlight: number; maxInFlightPerAgent: number; maxQueuedPerAgent: number } }

/**
 * The host's agents from TOKEN_AGENT_REGISTRY's JSON, or a fixed error naming only the field paths, or the field that
 * repeats. A model address holding a credential adds its fixed code after the path, never the value.
 */
export function parseRegistry(value: unknown, envRooms?: readonly string[]): Registry {
  if (typeof value === "object" && value !== null) {
    if ("claimedRooms" in value) throw new RoomSettingError("TOKEN_AGENT_REGISTRY", "Rename claimedRooms to roomCeiling; it now applies to every agent.");
    if ("freeSeats" in value && Array.isArray(value.freeSeats) && value.freeSeats.some((seat: unknown) => typeof seat === "object" && seat !== null && "allowedRooms" in seat)) {
      throw new RoomSettingError("TOKEN_AGENT_REGISTRY", "freeSeats[].allowedRooms: Remove it; use the room limit or the agent's Only these rooms list.");
    }
  }
  const parsed = registrySchema.safeParse(value);
  if (!parsed.success && parsed.error.issues.some((issue) => issue.path[0] === "roomCeiling")) {
    throw new RoomSettingError("TOKEN_AGENT_REGISTRY", "roomCeiling: Leave it unset for no limit, or list at least one room.");
  }
  const code = (message: string): string => (message === modelAddressHoldsCredential ? ` (${message})` : "");
  if (!parsed.success) throw new Error(`token-agent-registry-invalid: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}${code(issue.message)}`).join(", ")}`);
  const { dailyBudgetUsd, dailyBudgetNanoUsd, maxAgentDailyBudgetUsd, maxAgentDailyBudgetNanoUsd, ...host } = parsed.data.host;
  const hostBudget = dailyBudgetNanoUsd ?? dailyBudgetUsd;
  const ceiling = maxAgentDailyBudgetNanoUsd ?? maxAgentDailyBudgetUsd ?? hostBudget;
  const bounded = (own: number | undefined): number | undefined => agentDayBudget(own, ceiling);
  const agents = parsed.data.agents.map(({ dailyBudgetUsd: agentUsd, dailyBudgetNanoUsd: agentNano, slashAlias, ...entry }) => ({ ...entry, slashAlias: slashAlias ?? entry.agent.agentId, dailyBudgetNanoUsd: bounded(agentNano ?? agentUsd) }));
  for (const [field, of] of [["agentId", (entry: HostEntry) => entry.agent.agentId], ["userId", (entry: HostEntry) => entry.agent.userId], ["slashAlias", (entry: HostEntry) => entry.slashAlias]] as const) {
    if (new Set(agents.map(of)).size !== agents.length) throw new Error(`token-agent-registry-duplicate: ${field}`);
  }
  const freeSeats = parsed.data.freeSeats;
  for (const [field, of] of [["seatId", (seat: FreeSeat) => seat.seatId], ["botUserId", (seat: FreeSeat) => seat.botUserId]] as const) {
    if (new Set(freeSeats.map(of)).size !== freeSeats.length) throw new Error(`token-agent-registry-duplicate: ${field}`);
  }
  const roomCeiling = parsed.data.roomCeiling ?? envRooms;
  const pageComputer = parsed.data.pageComputer === "off" ? {} : { pageComputer: parsed.data.pageComputer };
  const pageBrowser = parsed.data.pageBrowser === "off" ? {} : { pageBrowser: parsed.data.pageBrowser };
  const pageCredentialGroups = parsed.data.pageCredentialGroups.length === 0 ? {} : { pageCredentialGroups: parsed.data.pageCredentialGroups };
  return { version: parsed.data.version, agents, freeSeats, ...(roomCeiling === undefined ? {} : { roomCeiling }), ...pageComputer, ...pageBrowser, ...pageCredentialGroups, host: { ...host, dailyBudgetNanoUsd: hostBudget, maxAgentDailyBudgetNanoUsd: ceiling } };
}

/**
 * The operator's file as a start reads it, the start and its self-check alike. A file listing no agent is refused,
 * but not with admin agents on, where the joined registry decides and may run none until an admin creates the first
 * (registry-source.ts joinAdminAgents). There a stock install may have no file yet: the file `path` names, missing,
 * reads as listing none, and `missing` holds the read's error for the start to throw if a file agent ever ran here
 * (agent-ids.ts fileless). Any other read or parse failure is refused as before.
 */
export function startFile(read: () => unknown, adminOn: boolean, path: string | undefined, envRooms?: readonly string[]): { registry: Registry; missing?: Error } {
  try {
    const registry = parseRegistry(read(), envRooms);
    if (registry.agents.length === 0 && !adminOn) throw new Error("token-agent-registry-invalid: agents");
    return { registry };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (!adminOn || path === undefined || failure.code !== "ENOENT" || failure.path !== path) throw error;
    return { registry: parseRegistry({ agents: [] }, envRooms), missing: failure };
  }
}

/** Effective memory retention in days for one agent: its own setting capped at the host ceiling, or the host ceiling when unset. */
export function effectiveMemoryRetentionDays(entry: Pick<HostEntry, "memoryRetentionDays">, hostRetentionDays: number): number {
  return entry.memoryRetentionDays === undefined ? hostRetentionDays : Math.min(entry.memoryRetentionDays, hostRetentionDays);
}

/** Whether per-agent lessons are enabled for one agent (ADR 0084): on by default unless explicitly set to false. */
export function effectiveLessonsEnabled(entry: Pick<HostEntry, "lessonsEnabled">): boolean {
  return entry.lessonsEnabled !== false;
}

/** What one run of an agent may use: its own limits, each clamped to the host's, which are also the defaults. */
export interface RunLimits {
  deadlineSeconds: number;
  maxSteps: number;
  partialOnTimeout: boolean;
  /** The limits the record asks for above the host's, which run at the host's instead; never a reason to refuse it. */
  clamped: { deadlineSeconds?: number; maxSteps?: number };
}

/**
 * The one reading of an agent's run limits, for every run (live, Retry, catch-up, a resumed approval) and about_me. A
 * value above the host's is clamped and kept in `clamped`, so raising the host's ceiling later lets the record's value run.
 */
export function effectiveRunLimits(entry: Pick<HostEntry, "runLimits">, host: { deadlineSeconds: number; maxSteps: number }): RunLimits {
  const own = entry.runLimits;
  const clamped: RunLimits["clamped"] = {};
  const limit = (key: "deadlineSeconds" | "maxSteps"): number => {
    const asked = own?.[key];
    if (asked === undefined) return host[key];
    if (asked > host[key]) clamped[key] = asked;
    return Math.min(asked, host[key]);
  };
  return { deadlineSeconds: limit("deadlineSeconds"), maxSteps: limit("maxSteps"), partialOnTimeout: own?.partialOnTimeout ?? true, clamped };
}

/**
 * Effective memory retention for a token memory thread (`token-<agentId>-rc-...`), matching against the host's live
 * entries by longest `token-<agentId>-rc-` prefix (so an agent id containing `-rc-` matches itself) and falling back
 * to `hostRetentionDays` for unknown or retired agents.
 */
export function tokenMemoryRetention(
  threadId: string,
  entries: readonly Pick<HostEntry, "agent" | "memoryRetentionDays">[],
  hostRetentionDays: number,
): number {
  if (!threadId.startsWith("token-")) return hostRetentionDays;
  let matched: Pick<HostEntry, "agent" | "memoryRetentionDays"> | undefined;
  let matchedLen = -1;
  for (const entry of entries) {
    const prefix = `token-${entry.agent.agentId}-rc-`;
    if (threadId.startsWith(prefix) && prefix.length > matchedLen) {
      matched = entry;
      matchedLen = prefix.length;
    }
  }
  return matched === undefined ? hostRetentionDays : effectiveMemoryRetentionDays(matched, hostRetentionDays);
}
