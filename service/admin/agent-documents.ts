import type { ConnectorBlock } from "../workspace/browser-health.ts";
import { z } from "zod";
import { addedPin } from "./skill-documents.ts";
import { isConnectorToolId } from "../connectors/tool-id.ts";
import { randomUUID } from "node:crypto";
import type { RunnerDoctor } from "../sandbox-runner/protocol.ts";
import { internetRefusal, type InternetMode, type InternetPolicy } from "../workspace/egress-policy.ts";
import { grantRefusal, internetState, runnerInternetMode, sameInternetChoice } from "../workspace/internet-state.ts";
import type { Secret } from "../secrets/types.ts";
import { workspaceBrowserTool, workspaceCommandsTool, workspaceCommandsUnaskedTool } from "../tools/catalogue.ts";
import type { AgentIds } from "../token-agent/agent-ids.ts";
import { agentDayBudget, DEFAULT_TURN_RESERVE_NANO_USD, defaultRegistryTools, type HostEntry, parseRegistry, type Registry } from "../token-agent/model.ts";
import { legacyOnlyListedRooms, type RoomMembershipPermissions } from "../token-agent/room-scope.ts";
import type { ModelRouteSet } from "../token-agent/model-routes.ts";
import type { PageStatus } from "../token-agent/page-source.ts";
import type { agentOffer } from "../token-agent/page-report.ts";
import { agentRefusal } from "../token-agent/policy.ts";
import type { AdmittedEntries } from "../token-agent/admitted-entries.ts";
import type { PlaceStore } from "../token-agent/place-store.ts";
import { type PlaceAdmission, reservedIds } from "../token-agent/places.ts";
import type { Retirement } from "../token-agent/retire.ts";
import { browserHealth, type BrowserHealth, type BrowserState } from "../workspace/browser-state.ts";
import { browserCleanupHeld, entryNeeds, entrySkills, SKILL_REFUSED, type SpecSettings, specRefusal, withPackages } from "../token-agent/spec.ts";
import { typedNames } from "../token-agent/ingress.ts";
import { identifier, type Queryable } from "../token-agent/state.ts";
import { type AgentTokens, type TokenDisplay, type TokenInput, TokenRefused, type TokenSlot } from "./agent-token.ts";
import { type ChangeCaller, ChangeRefused, type ChangeRequest, type Class2Condition, type ChangeResult, type Coordinator, type DocumentSpec, type PublishOutcome } from "./coordinator.ts";
import { reservedAgentIds } from "./http.ts";
import { agentRestrictions, classify, NOTHING } from "./narrowing.ts";
import { type AdminReservation, adminHolds, createRefusal, type FileHoldReason, nameRefusal, type OtherOwners } from "./owners.ts";
import { type AdminStore, insertAudit, readEntry } from "./store.ts";

// Agents as admin documents (ADR 0079 amendment, sections 1 to 3). Each admin agent is the document `agent:<id>`, the
// row ('agent', <id>): one registry entry as TOKEN_AGENT_REGISTRY holds it, with its token in an `agent_token` slot
// (agent-token.ts) in place of `tokenFile`, and `state: "retired"` once it is removed. Every write goes through the
// change coordinator, so it has its audit row, its hold and its last good version; its Prepare is the file's own
// parser (`parseRegistry` on a one-entry registry) and `specRefusal`, so a field the file refuses is refused here with
// the same code. Published documents join the registry the host runs (registry-source.ts joinAdminAgents) through the
// one owner resolver (owners.ts): a refused publish holds that one agent and the others run on.
//
// Who may write what (section 2): `write:workspace` (Class 1) and the relay app (Class 2) create and edit agents the offer
// bounds, a Class 2 result past the offer is `403 over-offer` with the capability names, and `credentialGroups`, a
// `host-ref` token or a turn reserve other than the default need an `operator:admin` bearer (`403 operator-token-required`),
// as do commands or the browser past the operator's ceilings from a `write:workspace` bearer. Once an agent holds anything past
// the offer, only an `operator:admin` bearer may widen it; anyone else may only narrow it. A file agent is read-only
// here (`409 agent-owned-by-file`) and a page agent's fields stay on the page (`409 agent-owned-by-page`).

export const agentDocument = (agentId: string): string => `agent:${agentId}`;
/** The `tokenFile` an admin agent's entry carries: a name, never a path; main.ts reads its token from the slot. */
export const ADMIN_TOKEN_FILE_PREFIX = "admin-agent:";

/** An admin agent document: a registry entry without `tokenFile`, its token slot, and whether it was retired. */
export type AgentPayload = Record<string, unknown> & { readonly agent: { readonly agentId: string; readonly userId: string }; readonly token: TokenSlot; readonly state?: "retired" };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Writes `onlyListedRooms` explicitly once on load/publish for legacy documents so upgrades keep the exact old gate. */
function withExplicitRoomScope(payload: AgentPayload): AgentPayload {
  const agent: Record<string, unknown> = payload.agent;
  const scope = agent["roomScope"];
  if (!isRecord(scope) || typeof scope["onlyListedRooms"] === "boolean") return payload;
  const roomIds = Array.isArray(scope["roomIds"]) ? scope["roomIds"] : [];
  return {
    ...payload,
    agent: { ...payload.agent, roomScope: { ...scope, onlyListedRooms: legacyOnlyListedRooms({ mode: scope["mode"], roomIds }) } } as AgentPayload["agent"],
  };
}

/** The seats the page recorded could not be read in a change's turn: the change answers 503 and writes nothing. */
class IdsUnavailable extends Error { override name = "IdsUnavailable"; }

/** A `PATCH` body over the document: an object field merges key by key into the one it replaces; anything else replaces. */
function mergeFields(before: Record<string, unknown>, body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries([...Object.entries(before), ...Object.entries(body).map(([key, value]) => {
    const old = before[key];
    return [key, isRecord(old) && isRecord(value) ? { ...old, ...value } : value] as const;
  })]);
}

/** The host entry an agent document runs as, or why it cannot: the file's code and field paths. */
export function agentEntry(payload: unknown): HostEntry | { code: string; fields?: readonly string[] } {
  if (!isRecord(payload) || !isRecord(payload["token"]) || !isRecord(payload["agent"])) return { code: "invalid-body", fields: ["agent", "token"] };
  const { token, state, addedSkills, ...raw } = payload;
  const pins = z.array(addedPin).max(32).optional().safeParse(addedSkills);
  if (!pins.success || (pins.data && new Set(pins.data.map((pin) => pin.name)).size !== pins.data.length)) {
    return { code: "invalid-body", fields: ["addedSkills"] };
  }
  const { custody, generation } = token;
  if ((custody !== "host-ref" && custody !== "sealed-db") || !Number.isSafeInteger(generation) || (generation as number) < 1 || (state !== undefined && state !== "retired")) {
    return { code: "invalid-body", fields: ["token", "state"] };
  }
  try {
    const agentId = String((raw["agent"] as Record<string, unknown>)["agentId"]);
    const [entry] = parseRegistry({ agents: [{ ...raw, tokenFile: `${ADMIN_TOKEN_FILE_PREFIX}${agentId}` }] }).agents;
    if (entry === undefined) return { code: "invalid-body", fields: ["agent"] };
    return pins.data ? { ...entry, addedSkills: pins.data } : entry;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const fields = message.startsWith("token-agent-registry-invalid: ") ? message.slice(30).split(", ").map((path) => path.replace(/^agents\.0\./, "")) : [];
    return { code: "token-agent-registry-invalid", fields };
  }
}

/**
 * Prepare for one agent document: the file's parser and `specRefusal`, the same codes; a refused skill names its
 * content defect. A retired document is only parsed: it must commit whatever the settings say now.
 */
export function prepareAgent(agentId: string, payload: unknown, settings: SpecSettings): { ok: true; entry: HostEntry } | { ok: false; code: string; fields?: readonly string[] } {
  return prepareChange(agentId, payload, settings);
}

function prepareChange(agentId: string, payload: unknown, settings: SpecSettings, before?: AgentPayload): ReturnType<typeof prepareAgent> {
  const entry = agentEntry(payload);
  if (!("agent" in entry)) return { ok: false, ...entry };
  if (entry.agent.agentId !== agentId) return { ok: false, code: "invalid-body", fields: ["agent.agentId"] };
  if ((payload as AgentPayload).state === "retired") return { ok: true, entry };
  for (const pin of entry.addedSkills ?? []) {
    const doc = settings.packages?.resolve(pin);
    if (!doc) return { ok: false, code: "skill-not-pinned", fields: ["addedSkills"] };
    if (settings.packages?.requireStatedNeeds && !doc.stated) return { ok: false, code: SKILL_REFUSED, fields: ["a list of what it uses"] };
  }
  const prior = before && agentEntry(before);
  const refused = grantRefusal(entry.agent.approvalPolicy, settings.internet, prior && "agent" in prior ? prior.agent.approvalPolicy : undefined)
    ?? specRefusal(entry, settings);
  if (refused === undefined) return { ok: true, entry };
  return { ok: false, code: refused, ...(refused === SKILL_REFUSED ? { fields: entryNeeds(entry, settings) } : {}) };
}

/**
 * What a Class 2 caller may give an agent (section 2): the page report's own offer (page-report.ts agentOffer), the one
 * definition `GET /agents/offer` also shows, as the operator's ceilings bound it.
 */
export type Offer = Pick<ReturnType<typeof agentOffer>, "toolsFor" | "internet">;

/** What only an operator may set: an operator's grant, a token on the host, the turn hold, and relaxed online command sub-settings. */
const OPERATOR_HELD: readonly string[] = ["credentialGroups", "token", "turnReserveNanoUsd", "fullInternetCommandApproval", "networkedCommandFiles"];

/**
 * The capabilities an agent holds past the offer, by name: `credentialGroups`, a `host-ref` token, a non-default turn
 * reserve and non-default online command sub-settings always are; a tool the offer does not list for its groups is;
 * commands or the browser (ask or allow) are, by the switch tools the offer lists; and Internet is, by `offer.internet`.
 */
export function pastOffer(entry: HostEntry, token: TokenSlot, offer: Offer): string[] {
  const offered = new Set(offer.toolsFor(entry.credentialGroups));
  const tools = entry.profile?.tools ?? [...defaultRegistryTools];
  const policy = entry.agent.approvalPolicy;
  const computer = policy.computer === "allow" ? workspaceCommandsUnaskedTool : policy.computer === "ask" ? workspaceCommandsTool : undefined;
  const internet = internetRefusal(policy, offer.internet);
  return [
    ...tools.filter((tool) => !offered.has(tool)),
    ...entry.credentialGroups.length > 0 ? ["credentialGroups"] : [],
    ...token.custody === "host-ref" ? ["token"] : [],
    ...entry.turnReserveNanoUsd !== DEFAULT_TURN_RESERVE_NANO_USD ? ["turnReserveNanoUsd"] : [],
    ...policy.fullInternetCommandApproval === "conversation" ? ["fullInternetCommandApproval"] : [],
    ...policy.networkedCommandFiles === "conversation" ? ["networkedCommandFiles"] : [],
    ...computer !== undefined && !offered.has(computer) ? ["computer"] : [],
    ...policy.browser !== "off" && !offered.has(workspaceBrowserTool) ? ["browser"] : [],
    ...internet !== undefined && internet !== "internet-allow-list-empty" ? ["internet"] : [],
  ];
}

export type InternetReason = "internet-off" | "host-internet-off" | "host-internet-limited" | "runner-egress-unavailable" | "internet-revoke-pending" | "agent-stopped" | ConnectorBlock;

/** Effective Internet state on `AgentView` (workspace/internet-state.ts): `sites` is a count, never host names. */
export interface InternetView { readonly setting: InternetMode; readonly effective: InternetMode; readonly reason?: InternetReason | undefined; readonly sites: number }

function internetOf(entry: HostEntry, agentId: string, ceiling: SpecSettings["internet"], runtime: AgentRuntime | undefined): InternetView | undefined {
  const policy: InternetPolicy = entry.agent.approvalPolicy;
  const setting = policy.internet ?? "none";
  const pending = runtime?.internetPending?.(agentId) === true;
  if (setting === "none" && (ceiling?.mode ?? "none") === "none" && !pending) return undefined;
  const access = runtime?.connectorAccess?.(agentId);
  if (!pending && setting !== "none" && (access?.connectors ?? entry.profile?.tools?.some(isConnectorToolId)) && !access?.connectorSandbox) {
    const reason = !runtime?.presences.get(agentId)?.state.listening ? "agent-stopped" : access?.connectorBlock ?? "connector-unavailable";
    return { setting, effective: "none", sites: 0, reason };
  }
  const doctor = runtime?.internetDoctor?.();
  const state = internetState(policy, ceiling, doctor, pending);
  const doctorMax = runnerInternetMode(doctor);
  const reason: InternetReason | undefined =
    state.reason ?? (setting === "none" ? "internet-off" : (ceiling?.mode ?? "none") === "none" ? "host-internet-off"
      : !doctorMax ? "runner-egress-unavailable" : doctorMax === "none" ? "host-internet-off"
        : state.effective !== setting || (setting === "allow-list" && state.sites.length < (policy.allowList?.length ?? 0)) ? "host-internet-limited" : undefined);
  return { setting, effective: state.effective, ...(reason === undefined ? {} : { reason }), sites: state.sites.length };
}

/**
 * A write's caller as the route signed it in: what http.ts hands the coordinator (the caller and the relay app
 * allowlist's condition, never one chosen here), and whether it holds `operator:admin` (or is the root token).
 */
/**
 * One agent as `GET /agents` and `GET /agents/:id` show it (ADR 0079 amendment, section 2): its id and owner, the
 * fixed reason it is held for, and for an admin agent its revision, its token's state and custody, and its fields.
 */
export interface AgentView {
  readonly id: string;
  readonly source: "admin" | "file" | "page";
  readonly name?: string;
  readonly botUsername?: string;
  readonly lastRefusal?: PageStatus["lastRefusal"];
  readonly summary?: {
    rooms: number; onlyListedRooms: boolean | undefined; roomMode: string; askerMode: string;
    model: string | undefined; toolCount: number;
  };
  /** Omitted when no listener observation belongs to this owner. */
  readonly listening?: boolean | undefined;
  readonly routeState?: ReturnType<ModelRouteSet["routeStateOf"]> | "unknown";
  /** A running agent's browser preview and sessions: availability and reason codes only (browser-state.ts). */
  readonly browser?: BrowserHealth | undefined;
  /** Effective Internet access (workspace/internet-state.ts): setting, effective mode, reason, and site count. */
  readonly internet?: InternetView | undefined;
  readonly held?: string | undefined;
  readonly revision?: number;
  readonly token?: TokenDisplay;
  readonly custody?: TokenSlot["custody"];
  readonly agent?: Record<string, unknown>;
}

interface AgentRuntime extends Pick<ModelRouteSet, "routeStateOf"> {
  readonly entries: () => readonly HostEntry[];
  readonly fromFile: (entry: HostEntry) => boolean;
  readonly presences: ReadonlyMap<string, { state: { listening: boolean; tokenState?: HostEntry["agent"]["tokenState"] } }>;
  readonly pageStatus?: ((id: string) => PageStatus | undefined) | undefined;
  readonly connectorAccess?: (id: string) => { connectors: boolean; connectorSandbox: boolean; connectorBlock?: ConnectorBlock | undefined } | undefined;
  readonly browserState?: ((id: string) => BrowserState | undefined) | undefined;
  readonly internetDoctor?: (() => RunnerDoctor | undefined) | undefined;
  readonly internetPending?: ((id: string) => boolean) | undefined;
}

function identity(entry: HostEntry | undefined) {
  if (!entry) return;
  const name = entry.profile?.name?.trim();
  return { name: name === "" ? entry.agent.username : name ?? entry.agent.username, botUsername: entry.agent.username };
}

/** Match the running owner too: a held file entry or a free seat can share another owner's id. */
function observe(runtime: AgentRuntime | undefined, ceiling: SpecSettings["internet"]) {
  const entries = new Map(runtime?.entries().map((entry) => [entry.agent.agentId, entry] as const));
  return (view: AgentView): AgentView => {
    const entry = entries.get(view.id);
    if (runtime === undefined || entry === undefined || view.held !== undefined) return view;
    const source = entry.tokenFile.startsWith(ADMIN_TOKEN_FILE_PREFIX) ? "admin" : runtime.fromFile(entry) ? "file" : "page";
    if (source !== view.source) return view;
    const page = source !== "admin" ? runtime.pageStatus?.(view.id) : undefined;
    const saved = page?.entry ?? entry;
    const { roomScope, askerScope } = saved.agent;
    const model = saved.profile?.model;
    if (source !== "admin") view = { ...view, ...identity(saved), lastRefusal: page?.lastRefusal,
      ...(source === "page" && (!page || page.entry) && {
        summary: {
          rooms: roomScope.roomIds.length, onlyListedRooms: roomScope.onlyListedRooms, roomMode: roomScope.mode,
          askerMode: askerScope.mode, model: model && `${model.provider}/${model.id}`, toolCount: saved.profile?.tools?.length ?? 0,
        },
      }),
    };
    if (page?.refused) return { ...view, listening: false, routeState: page.entry ? runtime.routeStateOf(page.entry.profile?.model) : "unknown" };
    if (agentRefusal(entry.agent) !== undefined) return view;
    const state = runtime.presences.get(view.id)?.state;
    if (state?.tokenState === "needs-token") return { ...view, token: "unreadable" };
    const browser = runtime.browserState?.(view.id);
    const internet = internetOf(entry, view.id, ceiling, runtime);
    return { ...view, listening: state?.listening, routeState: runtime.routeStateOf(entry.profile?.model), ...(browser && { browser: browserHealth(browser) }), ...(internet && { internet }) };
  };
}

export interface AgentCaller { readonly handoff: { readonly caller: ChangeCaller; readonly condition: Class2Condition | undefined }; readonly operator: boolean }

export interface AdminAgentsDeps {
  readonly db: Queryable;
  readonly store: AdminStore;
  readonly settings: SpecSettings;
  readonly admissions?: AdmittedEntries;
  readonly browserEnabled?: () => boolean;
  readonly commandsAllowed?: () => boolean;
  readonly tokens: AgentTokens;
  readonly ids: Pick<AgentIds, "check" | "admit" | "recorded">;
  readonly places: Pick<PlaceStore, "retire" | "markReleased">;
  /** The file's and the page's ids, bots and names now (owners.ts otherOwners). */
  readonly owners: () => OtherOwners;
  /** The operator's agent ceiling (TOKEN_AGENT_MAX_AGENTS, else the host's hard maximum), shared with the page's claims. */
  readonly admission: PlaceAdmission;
  readonly roomCeiling?: () => readonly string[] | undefined;
  /** The free seats the operator's file declares now: places the ceiling counts until a claim makes them running entries. */
  readonly freeSeats: () => readonly { readonly seatId: string }[];
  /** The host's offer now (main.ts, the same one `GET /agents/offer` shows); undefined until the host knows its agents. */
  readonly offer: () => Offer | undefined;
  /** Whether another live or held entry holds the same token bytes (consumers/rocketchat-token.ts tokenEquality), so a logout would end it too. */
  readonly sharesToken: (agentId: string) => boolean;
  readonly log: (line: Record<string, unknown>) => void;
}

type AgentChange = (ChangeResult & { skills?: ReturnType<typeof entrySkills> }) | Refusal;
interface Refusal { readonly ok: false; readonly status: 400 | 403 | 404 | 409 | 428 | 503; readonly code: string; readonly fields?: readonly string[] | undefined; readonly revision?: number | undefined }

export function adminAgents(deps: AdminAgentsDeps) {
  const schema = deps.store.schema;
  const s = identifier(schema);
  /** Each document as last published, in the order its id was first recorded: the earlier one keeps a bot (owners.ts). */
  const published = new Map<string, AgentPayload>();
  const released = new Set<string>();
  const secrets = new Map<string, Secret>();
  const unreadable = new Set<string>();
  const pending = new Map<string, string>();
  /** Admin agents the last join left out because the operator's ceiling was full, or another agent answers to a name of theirs. */
  let overLimit = new Set<string>();
  let nameHeld = new Set<string>();
  /** The registry the host's source last gave the join, without admin agents: the places a create counts. */
  let base: Registry | undefined;
  /** A slot as it was before a token change replaced it, kept until that change publishes or is refused. */
  const replaced = new Map<string, Record<string, unknown>>();
  let coordinator: Coordinator | undefined;
  let runtime: AgentRuntime | undefined;
  const viewCeiling = () => deps.settings.team.offlineHeld === undefined ? deps.settings.internet : undefined;
  /** The registry source's re-apply (joinAdminAgents), set once the host watches; until then a publish has nothing to apply. */
  let rejoin: ((restart?: string) => Promise<{ outcome: "applied" } | { outcome: "refused"; reason: string } | undefined>) | undefined;

  const reservations = (): AdminReservation[] => [...published.values()].map((one) => ({ agentId: one.agent.agentId, botUserId: one.agent.userId, released: released.has(one.agent.agentId) }));
  const browserHeld = (agentId: string): boolean => {
    const live = runtime;
    if (!live?.entries().some((one) => one.agent.agentId === agentId && one.tokenFile.startsWith(ADMIN_TOKEN_FILE_PREFIX))) return false;
    return browserCleanupHeld(live.browserState?.(agentId));
  };
  const withSkills = (result: ChangeResult, entry: HostEntry | undefined): AgentChange => {
    const skills = [...new Set([...(entry?.profile?.skills?.ids ?? deps.settings.team.skills?.skills ?? []), ...(entry?.addedSkills?.map((one) => one.name) ?? [])])];
    if (!result.ok || !entry || !skills.length) return result;
    const reach = { ...deps.settings, team: withPackages(deps.settings.team, deps.settings.packages, entry).team, internetPending: runtime?.internetPending, browserEnabled: deps.browserEnabled?.() ?? false, commandsAllowed: deps.commandsAllowed?.() ?? false };
    const live = { ...runtime?.connectorAccess?.(entry.agent.agentId), standingHeld: browserHeld(entry.agent.agentId) };
    const states = entrySkills(entry, reach, skills, deps.admissions?.for(entry), undefined, live).map(({ skill, state, reason, uses }) =>
      ({ skill, state, ...(reason === undefined ? {} : { reason }), uses }));
    return { ...result, skills: states };
  };
  const entryOf = (payload: AgentPayload): HostEntry | undefined => { const entry = agentEntry(payload); return "agent" in entry ? entry : undefined; };

  const spec = (agentId: string): DocumentSpec => ({
    name: agentDocument(agentId), kind: "agent", namespace: "agent", key: agentId,
    prepare: (payload) => {
      const prepared = prepareChange(agentId, payload, deps.settings, coordinator?.current(agentDocument(agentId)) as AgentPayload | undefined);
      return prepared.ok ? { ok: true, payload } : prepared;
    },
    publish: async (snapshot): Promise<PublishOutcome> => {
      const next = withExplicitRoomScope(snapshot.payload as AgentPayload);
      const before = published.get(agentId);
      // A retirement is recorded before the agent stops, so a restart finds it; a failed write holds the document.
      if (next.state === "retired" && before?.state !== "retired" && !await deps.places.retire(agentId, next.agent.userId, undefined, "admin")) {
        return { outcome: "refused", code: "retired-store-unavailable" };
      }
      published.set(agentId, next);
      const restart = before !== undefined && before.token.generation !== next.token.generation ? agentId : undefined;
      const outcome = await rejoin?.(restart).catch(() => ({ outcome: "refused" as const, reason: "publish-threw" }));
      const prior = replaced.get(agentId);
      replaced.delete(agentId);
      if (outcome?.outcome !== "refused") return { outcome: "applied" };
      if (before === undefined) published.delete(agentId); else published.set(agentId, before);
      // A refused token change leaves the token it would have replaced, so a restart runs the agent as it was.
      if (prior !== undefined) { await deps.store.withFence((tx) => deps.tokens.restore(tx, agentId, prior)); await refresh(); }
      return { outcome: "refused", code: outcome.reason };
    },
  });

  /** One audit row outside a document change: a file entry's hold and its end, or an admin agent's name hold and its end. */
  const auditHold = (agentId: string, reason: FileHoldReason | "name-taken" | undefined, kind: "file-agent" | "agent" = "file-agent"): void => {
    void deps.store.withFence((tx) => insertAudit(tx, schema, {
      auditId: randomUUID(), actor: { kind: "bootstrap", id: "engine" }, surface: "bootstrap", action: `${kind}-${reason === undefined ? "released" : "held"}`,
      target: "agent", key: agentId, outcome: reason === undefined ? "applied" : "refused", reason,
    })).catch(() => { deps.log({ event: "admin-publish-failed", document: agentDocument(agentId), reason: "hold-record-failed" }); });
  };

  /** A security refusal before the coordinator (the offer, an operator field, an owner, the token): one `refused` row. */
  const refusedRow = async (agentId: string, caller: AgentCaller, action: string, refusal: Refusal): Promise<Refusal> => {
    if (refusal.status !== 403 && refusal.status !== 409) return refusal;
    await deps.store.withFence((tx) => insertAudit(tx, schema, {
      auditId: randomUUID(), actor: caller.handoff.caller.by, surface: caller.handoff.caller.surface, action, target: "agent", key: agentId, outcome: "refused", reason: refusal.code,
    }));
    deps.log({ event: "admin-mutation", document: agentDocument(agentId), outcome: "refused", code: refusal.code, ...caller.handoff.caller.log });
    return refusal;
  };

  /** Why an admin agent does not run now, or undefined: an earlier agent's bot, or a token that cannot be read. */
  const heldFor = (agentId: string, taken: ReadonlySet<string>): string | undefined =>
    taken.has(agentId) ? "identity-taken" : unreadable.has(agentId) ? "token-unreadable" : nameHeld.has(agentId) ? "name-taken" : overLimit.has(agentId) ? "agent-limit-reached" : undefined;

  /** An admin agent as a read shows it: its revision, the token's state and its fields, never the token or where it is. */
  const adminView = async (agentId: string, taken: ReadonlySet<string>): Promise<AgentView | undefined> => {
    const payload = published.get(agentId);
    if (payload === undefined) return undefined;
    const stored = await readEntry(deps.db, schema, "agent", agentId);
    const { token, ...agent } = payload;
    const held = payload.state !== "retired" ? heldFor(agentId, taken) : released.has(agentId) ? "retired" : pending.get(agentId) ?? "retiring";
    const entry = entryOf(payload);
    const internet = held !== undefined || entry === undefined ? undefined : internetOf(entry, agentId, viewCeiling(), runtime);
    return { id: agentId, source: "admin", ...identity(entry), revision: stored?.revision ?? 0, token: await deps.tokens.display(deps.db, agentId), custody: token.custody, ...(held === undefined ? {} : { held }), ...(internet === undefined ? {} : { internet }), agent };
  };

  /** Which owner holds `agentId` outside the admin API: a write aimed at it is a refusal, audited as the others are. */
  const ownedElsewhere = (agentId: string): Refusal => {
    const others = deps.owners();
    if (others.file.has(agentId)) return { ok: false, status: 409, code: "agent-owned-by-file" };
    if (others.page.has(agentId)) return { ok: false, status: 409, code: "agent-owned-by-page" };
    return { ok: false, status: 404, code: "agent-not-found" };
  };

  /**
   * Every owner a write meets: the file's and the page's now, and each seat the page recorded, with its bot and its id
   * as the name it answers to when it runs again.
   */
  const ownersNow = async (): Promise<OtherOwners> => {
    const others = deps.owners();
    const recorded = await deps.ids.recorded("page");
    return { ...others, page: new Map([...recorded, ...others.page]), names: new Map([...[...recorded.keys()].map((id) => [id, [id]] as const), ...others.names ?? []]) };
  };
  /** The names every agent but `agentId` answers to: the other owners' and the other live admin agents'. */
  const namesBut = (agentId: string, others: OtherOwners): Map<string, readonly string[]> => new Map<string, readonly string[]>([...others.names ?? [],
    ...[...published].flatMap(([id, payload]) => { const entry = id === agentId || released.has(id) ? undefined : entryOf(payload); return entry === undefined ? [] : [[id, typedNames(entry)] as const]; })]);
  const addsOutsideRoom = (entry: HostEntry | undefined, before?: HostEntry): boolean => {
    const rooms = deps.roomCeiling?.();
    return rooms !== undefined && entry?.agent.roomScope.roomIds.some((id) => !rooms.includes(id) && !before?.agent.roomScope.roomIds.includes(id)) === true;
  };
  // The places a create counts: the ones the join counts, and every unreleased admin agent, held ones included.
  deps.admission.count(() => reservedIds({ entries: [...base?.agents ?? [], ...base?.retiring ?? []], freeSeats: deps.freeSeats(),
    admin: reservations().filter((one) => !one.released).map((one) => one.agentId) }));

  /**
   * The checks a write passes before the coordinator: schema and team first, then the offer, operator-only fields and
   * narrowing for non-operators (so Class 2 over-offer Internet gets `403 over-offer` before `grantRefusal`), then
   * Prepare's own host-ceiling and spec refusals, then the live offer's Internet cap (signed runner health, runner
   * ceiling, and operator offline mode) for new or changed Internet grants that are not whole-change narrowings.
   */
  const admit = (agentId: string, before: AgentPayload | undefined, after: AgentPayload, caller: AgentCaller): Refusal | undefined => {
    const entry = agentEntry(after);
    if (!("agent" in entry)) return { ok: false, status: 400, code: entry.code, fields: entry.fields };
    if (entry.agent.agentId !== agentId) return { ok: false, status: 400, code: "invalid-body", fields: ["agent.agentId"] };
    // The host runs only its own team's agents (host.ts): another team would publish and then be refused as a whole.
    if (entry.agent.behaviour.team !== deps.settings.team.name) return { ok: false, status: 409, code: "team-mismatch", fields: ["agent.behaviour.team"] };
    const beforeEntry = before === undefined ? undefined : entryOf(before);
    if (addsOutsideRoom(entry, beforeEntry)) return { ok: false, status: 409, code: "room-not-allowed" };
    const change = before === undefined ? undefined : classify("agent", before, after);
    // Losing a runner report must not prevent removing a site. Use the whole change, since lowering the mode
    // can also relax command approvals. prepareChange still checks changed choices against the engine limit.
    const keepsOrNarrows = beforeEntry !== undefined &&
      (change === "narrows" || sameInternetChoice(beforeEntry.agent.approvalPolicy, entry.agent.approvalPolicy));
    const offer = caller.operator ? undefined : deps.offer();
    if (!caller.operator) {
      if (offer === undefined) return { ok: false, status: 503, code: "offer-unavailable" };
      const past = pastOffer(entry, after.token, offer).filter((field) => field !== "internet" || !keepsOrNarrows);
      // A saved Internet choice clamped by a lowered ceiling stays editable without an operator (ADR 0081), unlike
      // operator-held grants or relaxed online command sub-settings.
      const held = before !== undefined && beforeEntry !== undefined && pastOffer(beforeEntry, before.token, offer).some((field) => field !== "internet");
      if (held && change !== "narrows" && change !== "same") return { ok: false, status: 403, code: "operator-token-required" };
      if (!held) {
        // A Class 1 write keeps to the operator's command and browser ceilings (ADR 0079 section 2), the switches the offer lists.
        const ceilings = caller.handoff.caller.class === 2 ? OPERATOR_HELD : [...OPERATOR_HELD, "computer", "browser"];
        if (past.some((field) => ceilings.includes(field))) return { ok: false, status: 403, code: "operator-token-required" };
        if (caller.handoff.caller.class === 2 && past.length > 0) return { ok: false, status: 403, code: "over-offer", fields: past };
      }
    }
    const prepared = before ? prepareChange(agentId, after, deps.settings, before) : prepareAgent(agentId, after, deps.settings);
    if (!prepared.ok) return { ok: false, status: prepared.code === "token-agent-registry-invalid" || prepared.code === "invalid-body" ? 400 : 409, code: prepared.code, fields: prepared.fields };
    if (!keepsOrNarrows && (entry.agent.approvalPolicy.internet ?? "none") !== "none") {
      const liveOffer = offer ?? deps.offer();
      if (liveOffer === undefined) return { ok: false, status: 503, code: "offer-unavailable" };
      const liveInternet = internetRefusal(entry.agent.approvalPolicy, liveOffer.internet);
      if (liveInternet !== undefined) return { ok: false, status: 409, code: liveInternet };
    }
    return undefined;
  };

  /**
   * Erases the slots of released retirements inside the fence. A failure leaves them, and the next refresh erases them:
   * a released retirement whose slot is still there is the cleanup still owed.
   */
  const eraseSlots = async (agentIds: readonly string[]): Promise<void> => {
    await deps.store.withFence(async (tx) => { for (const agentId of agentIds) await deps.tokens.erase(tx, agentId); })
      .catch(() => { for (const agentId of agentIds) deps.log({ event: "admin-publish-failed", document: agentDocument(agentId), reason: "slot-erase-failed" }); });
  };

  /**
   * Reads every agent's token and released retirement again, before each registry is joined, at start included; and
   * erases any slot a released retirement left, its erase having failed or the engine having stopped before it ran.
   */
  const refresh = async (): Promise<void> => {
    const { rows } = await deps.db.query(`select agent_id from ${s}.token_agent_retired where source = 'admin' and released_at is not null`);
    for (const row of rows) released.add(String(row["agent_id"]));
    await eraseSlots(await deps.tokens.present(deps.db, [...released]));
    for (const [agentId, payload] of published) {
      if (released.has(agentId)) { secrets.delete(agentId); continue; }
      const read = await deps.tokens.read(deps.db, agentId).catch(() => "unreadable" as const);
      if (typeof read === "string") { secrets.delete(agentId); if (payload.state !== "retired" || read === "unreadable") unreadable.add(agentId); }
      else { secrets.set(agentId, read); unreadable.delete(agentId); }
    }
  };

  return {
    /** Wires the coordinator and the registry source's re-apply, once both exist (main.ts). */
    connect(parts: { coordinator: Coordinator; rejoin: NonNullable<typeof rejoin>; runtime?: AgentRuntime }): void { ({ coordinator, rejoin, runtime } = parts); },
    /** Every agent document's spec, for the coordinator's start. */
    specs: (): DocumentSpec[] => [...published.keys()].map(spec),
    /**
     * Reads each agent's last good document and its released retirement, at start, before the host is built: the
     * coordinator publishes the same documents again when it starts, and the host applies them unchanged.
     */
    async load(): Promise<void> {
      const { rows } = await deps.db.query(`select e.entry_key, e.payload_json from ${s}.admin_config_entries e
        left join ${s}.token_agent_ids i on i.agent_id = split_part(e.entry_key, '@', 1)
        where e.namespace = 'agent' and e.entry_key like '%@good' order by i.first_started_at nulls last, e.entry_key`);
      for (const row of rows) {
        const good = row["payload_json"] as { payload?: AgentPayload } | null;
        if (good?.payload !== undefined) published.set(String(row["entry_key"]).slice(0, -"@good".length), withExplicitRoomScope(good.payload));
      }
      await refresh();
    },
    refresh,
    reservations,
    /** The names the live admin agents answer to, which the page's claim gate keeps seats off. */
    names: (): string[] => [...namesBut("", { file: new Map(), page: new Map() }).values()].flat(),
    /**
     * An admin agent's token, as the host reads it when the agent starts (main.ts): only for that agent's own entry, its
     * id, its slot's name and its bot; undefined for any other entry, a file entry naming the slot included.
     */
    token: (tokenFile: string, agentId: string, botUserId: string): Secret | undefined =>
      tokenFile === `${ADMIN_TOKEN_FILE_PREFIX}${agentId}` && published.get(agentId)?.agent.userId === botUserId ? secrets.get(agentId) : undefined,
    /**
     * The source's registry with the admin agents joined: those not held (an earlier agent's bot, `identity-taken`; a
     * token that cannot be read; a name another agent answers to, `name-taken`) and not retired run; a retired one whose
     * retirement is not released is retired again, so a pending retirement is tried at every apply. `restart` names an agent whose token changed: it runs stopped first.
     */
    join(registry: Registry, restart?: string): { registry: Registry; retire: ReadonlySet<string> } {
      base = registry;
      const held = adminHolds(reservations());
      const live: HostEntry[] = [];
      const retiring: HostEntry[] = [];
      const retire = new Set<string>();
      // Bounded as the file's own agents are: by the host's per-agent ceiling, or at it with no budget of its own.
      const ceiling = registry.host.maxAgentDailyBudgetNanoUsd ?? registry.host.dailyBudgetNanoUsd;
      for (const [agentId, payload] of published) {
        const parsed = entryOf(payload);
        const entry = parsed === undefined ? undefined : { ...parsed, dailyBudgetNanoUsd: agentDayBudget(parsed.dailyBudgetNanoUsd, ceiling) };
        if (entry === undefined || released.has(agentId)) continue;
        if (payload.state === "retired") {
          if (secrets.has(agentId)) { retire.add(agentId); retiring.push(entry); }
        } else if (!held.has(agentId) && !unreadable.has(agentId)) live.push(restart === agentId ? { ...entry, agent: { ...entry.agent, status: "disabled" } } : entry);
      }
      // An admin agent waits, held, when the joined registry would refuse it (parseRegistry: a source entry's id, bot or
      // alias), a free seat holds its id, or an earlier admin agent answers to one of its names (owners.ts nameRefusal).
      // A page name or username it shares with a source entry is one ambiguous typed name, and both run. Never rewritten.
      const joinKeys = (entry: HostEntry): string[] => [`id:${entry.agent.agentId}`, `user:${entry.agent.userId}`, `alias:${entry.slashAlias}`];
      const sourceKeys = new Set([...(registry.freeSeats ?? []).flatMap((seat) => [`id:${seat.seatId}`, `alias:${seat.seatId}`]), ...[...registry.agents, ...registry.retiring ?? []].flatMap(joinKeys)]);
      const names = new Map(retiring.map((entry): readonly [string, readonly string[]] => [entry.agent.agentId, typedNames(entry)]));
      const wasHeld = nameHeld;
      nameHeld = new Set(live.flatMap((entry) => {
        if (!joinKeys(entry).some((key) => sourceKeys.has(key)) && nameRefusal(entry, names) === undefined) { names.set(entry.agent.agentId, typedNames(entry)); return []; }
        return [entry.agent.agentId];
      }));
      for (const agentId of nameHeld) if (!wasHeld.has(agentId)) auditHold(agentId, "name-taken", "agent");
      for (const agentId of wasHeld) if (!nameHeld.has(agentId)) auditHold(agentId, undefined, "agent");
      live.splice(0, live.length, ...live.filter((entry) => !nameHeld.has(entry.agent.agentId)));
      // The operator's ceiling counts every place, retiring ones included; the admin agents past it wait, held.
      const room = Math.max(0, deps.admission.max - reservedIds({ entries: [...registry.agents, ...registry.retiring ?? [], ...retiring], freeSeats: deps.freeSeats(), admin: [] }).size);
      overLimit = new Set(live.slice(room).map((entry) => entry.agent.agentId));
      live.splice(room);
      return { registry: { ...registry, agents: [...registry.agents, ...live], retiring: [...registry.retiring ?? [], ...retiring] }, retire };
    },
    /**
     * How an admin retirement settled: a release frees the bot and erases the slot, or leaves the erase to the next
     * refresh when it fails; anything else stays pending.
     */
    async settled(outcome: Retirement): Promise<void> {
      if (outcome.outcome !== "released") { pending.set(outcome.agentId, outcome.reason); return; }
      pending.delete(outcome.agentId);
      if (!await deps.places.markReleased(outcome.agentId)) { pending.set(outcome.agentId, "revoke-unconfirmed"); return; }
      released.add(outcome.agentId);
      secrets.delete(outcome.agentId);
      await eraseSlots([outcome.agentId]);
    },
    /** Whether `agentId` is an admin agent the host is retiring and another entry holds its token: no logout yet. */
    shared: (agentId: string): boolean => published.get(agentId)?.state === "retired" && deps.sharesToken(agentId),
    /** For /healthz: held admin agents and pending retirements, by id and fixed reason. */
    health(): { held: { agentId: string; reason: string }[]; retiring: { agentId: string; reason: string }[] } {
      const taken = adminHolds(reservations());
      return {
        held: [...published.keys()].flatMap((agentId) => { const reason = heldFor(agentId, taken); return reason === undefined ? [] : [{ agentId, reason }]; }),
        retiring: [...pending].map(([agentId, reason]) => ({ agentId, reason })),
      };
    },
    auditHold,

    // ---- The routes (http.ts): each answers a fixed code, never a value. ----

    /** Every agent this host knows, whoever owns it: the file's and the page's by id and owner, the admin ones in full. */
    async list(): Promise<AgentView[]> {
      const taken = adminHolds(reservations());
      const admin = await Promise.all([...published.keys()].map((agentId) => adminView(agentId, taken)));
      const others = deps.owners();
      const elsewhere = (source: "file" | "page", named: ReadonlyMap<string, string>): AgentView[] =>
        [...named.keys()]
          .filter((id) => source !== "file" || others.claimedSeats?.has(id) !== true)
          .map((id) => ({ id, source, ...(source === "file" && identity(others.fileEntries?.get(id))), ...(source === "file" && others.held?.has(id) === true ? { held: others.held.get(id) } : {}) }));
      return [...admin.filter((view) => view !== undefined), ...elsewhere("file", others.file), ...elsewhere("page", others.page)].map(observe(runtime, viewCeiling()));
    },

    async show(agentId: string): Promise<Refusal | { ok: true; view: AgentView }> {
      const view = await adminView(agentId, adminHolds(reservations()));
      const observed = observe(runtime, viewCeiling());
      if (view !== undefined) return { ok: true, view: observed(view) };
      const others = deps.owners();
      if (others.file.has(agentId) && others.claimedSeats?.has(agentId) !== true) return { ok: true, view: observed({ id: agentId, source: "file", ...identity(others.fileEntries?.get(agentId)), held: others.held?.get(agentId) }) };
      if (others.page.has(agentId)) return { ok: true, view: observed({ id: agentId, source: "page" }) };
      return { ok: false, status: 404, code: "agent-not-found" };
    },

    async roomPermissions(agentId: string): Promise<Refusal | { ok: true; permissions: RoomMembershipPermissions }> {
      const payload = published.get(agentId);
      const botUserId = payload !== undefined && isRecord(payload.agent) && typeof payload.agent.userId === "string" ? payload.agent.userId : undefined;
      if (botUserId === undefined) return { ok: false, status: 404, code: "agent-not-found" };
      const permissions = await deps.tokens.roomPermissionsFor(deps.db, agentId, botUserId);
      return permissions === undefined ? { ok: false, status: 503, code: "permissions-unavailable" } : { ok: true, permissions };
    },

    /**
     * Creates an agent: the owners (file, page, admin), the operator's ceiling and the id's single use, then the token
     * read and confirmed on the workspace, which gives the agent its bot's username, then the names it would answer to,
     * then one coordinator change that commits the document and its token slot together. The owner, ceiling and name
     * checks run again inside the coordinator's queue, where every admin write waits its turn.
     */
    async create(body: Record<string, unknown>, input: TokenInput, caller: AgentCaller, dryRun: boolean): Promise<AgentChange> {
      const agent = body["agent"];
      if (!isRecord(agent) || typeof agent["agentId"] !== "string" || typeof agent["userId"] !== "string") return { ok: false, status: 400, code: "invalid-body", fields: ["agent"] };
      const agentId = agent["agentId"];
      const botUserId = agent["userId"];
      // Refused before any write or audit row: the router would answer its fixed route for this id.
      if (reservedAgentIds.has(agentId)) return { ok: false, status: 409, code: "agent-id-reserved" };
      if (published.has(agentId)) return { ok: false, status: 409, code: published.get(agentId)?.state === "retired" ? "agent-id-retired" : "already-exists" };
      // What a client cannot know comes from the engine, as for a claimed seat: the host's team, the bot as its own owner,
      // every asker the rooms allow, active, and a username Rocket.Chat names below when it confirms the token.
      const behaviour = isRecord(agent["behaviour"]) ? { team: deps.settings.team.name, ...agent["behaviour"] } : agent["behaviour"] ?? { team: deps.settings.team.name };
      const payload = { ...body, agent: { tokenState: "present", ownerUserId: botUserId, status: "active", askerScope: { mode: "all_users", userIds: [] }, username: agentId,
        ...agent, behaviour, agentId, userId: botUserId }, token: { custody: input.custody, generation: 1 } } as AgentPayload;
      const refuse = (refusal: Refusal): Promise<Refusal> => refusedRow(agentId, caller, "agent-create", refusal);
      const refused = admit(agentId, undefined, payload, caller);
      if (refused !== undefined) return refuse(refused);
      const others = await ownersNow().catch(() => undefined);
      if (others === undefined) return { ok: false, status: 503, code: "agent-ids-unavailable" };
      const owner = createRefusal(agentId, botUserId, others, reservations()) ?? (deps.admission.fits(agentId) ? undefined : "agent-limit-reached");
      if (owner !== undefined) return refuse({ ok: false, status: 409, code: owner });
      const used = await deps.ids.check(agentId, "admin", botUserId);
      if (used === "unavailable") return { ok: false, status: 503, code: "agent-ids-unavailable" };
      if (used !== "ok") return refuse({ ok: false, status: 409, code: "agent-id-retired" });
      let token: Secret;
      let named: AgentPayload;
      try {
        token = deps.tokens.value(agentId, input);
        const { username } = await deps.tokens.confirm(token, botUserId);
        const fields = { ...payload.agent, username };
        named = { ...payload, agent: fields };
      } catch (error) {
        if (error instanceof TokenRefused) return refuse({ ok: false, status: 409, code: error.code });
        throw error;
      }
      const entry = entryOf(named);
      const taken = entry === undefined ? undefined : nameRefusal(entry, namesBut(agentId, others));
      if (taken !== undefined) return refuse({ ok: false, status: 409, code: taken });
      if (dryRun) return withSkills({ ok: true, applied: false, dryRun: true, revision: 0, change: "widens" }, entry);
      const live = coordinator;
      if (live === undefined) return { ok: false, status: 503, code: "coordinator-unavailable" };
      live.register(spec(agentId));
      // The place is held from this check until the agent is published or the change ends refused (places.ts).
      let hold: (() => void) | undefined;
      try { return withSkills(await live.change({
        ...caller.handoff, document: agentDocument(agentId), action: "agent-create",
        next: (current) => {
          if (addsOutsideRoom(entry)) throw new ChangeRefused("room-not-allowed", 409, { audited: true });
          const fresh = deps.owners();
          const now = { ...fresh, page: new Map([...others.page, ...fresh.page]), names: new Map([...others.names ?? [], ...fresh.names ?? []]) };
          const raced = current !== undefined ? "already-exists" : createRefusal(agentId, botUserId, now, reservations())
            ?? (entry === undefined ? undefined : nameRefusal(entry, namesBut(agentId, now)));
          if (raced !== undefined) throw new ChangeRefused(raced, 409, { audited: true });
          hold ??= deps.admission.admit(agentId);
          if (hold === undefined) throw new ChangeRefused("agent-limit-reached", 409, { audited: true });
          return named;
        },
        // The ledger row first: an id used once, recorded before the agent ever listens.
        alongside: async (tx) => {
          const recorded = await deps.ids.admit(agentId, "admin", botUserId);
          if (recorded !== "ok") throw new TokenRefused("identity-unconfirmed");
          await deps.tokens.write(tx, agentId, input, token, 1);
        },
      }), entry); } finally { hold?.(); }
    },

    /** Edits an agent: the body's fields merge into the document's, objects one level deep; a new token restarts it. */
    async patch(agentId: string, body: Record<string, unknown>, input: TokenInput | undefined, caller: AgentCaller, ifRevision: number | undefined, dryRun: boolean): Promise<AgentChange> {
      const before = published.get(agentId);
      if (before === undefined) return refusedRow(agentId, caller, "agent-set", ownedElsewhere(agentId));
      if (before.state === "retired") return { ok: false, status: 409, code: "agent-id-retired" };
      if (ifRevision === undefined) return { ok: false, status: 428, code: "if-match-required" };
      const agent = isRecord(body["agent"]) ? body["agent"] : {};
      if ((agent["agentId"] ?? agentId) !== agentId || (agent["userId"] ?? before.agent.userId) !== before.agent.userId) return { ok: false, status: 400, code: "invalid-body", fields: ["agent.agentId", "agent.userId"] };
      const token = input === undefined ? before.token : { custody: input.custody, generation: before.token.generation + 1 };
      const after = { ...mergeFields(before, body), token } as AgentPayload;
      const refused = admit(agentId, before, after, caller);
      if (refused !== undefined) return refusedRow(agentId, caller, "agent-set", refused);
      let secret: Secret | undefined;
      // The username is the bot account's: kept, or what Rocket.Chat answers for a new token; a body naming another is refused.
      let username = entryOf(before)?.agent.username ?? "";
      if (input !== undefined) {
        try { secret = deps.tokens.value(agentId, input); ({ username } = await deps.tokens.confirm(secret, before.agent.userId)); } catch (error) {
          if (error instanceof TokenRefused) return refusedRow(agentId, caller, "agent-set", { ok: false, status: 409, code: error.code });
          throw error;
        }
      }
      if ((agent["username"] ?? username) !== username) return refusedRow(agentId, caller, "agent-set", { ok: false, status: 409, code: "identity-mismatch" });
      const final = { ...after, agent: { ...after.agent, username } };
      const [was, now] = [entryOf(before), entryOf(final)];
      // Only a change to a name it answers to is judged: one an older agent shares already does not block other edits. It
      // is judged against the owners now, then again in its turn in the queue, with the seats the page recorded read there.
      const renamed = was !== undefined && now !== undefined && typedNames(was).join("\n") !== typedNames(now).join("\n");
      const taken = renamed ? nameRefusal(now, namesBut(agentId, deps.owners())) : undefined;
      if (taken !== undefined) return refusedRow(agentId, caller, "agent-set", { ok: false, status: 409, code: taken });
      const live = coordinator;
      if (live === undefined) return { ok: false, status: 503, code: "coordinator-unavailable" };
      const request: ChangeRequest = {
        ...caller.handoff, document: agentDocument(agentId), action: "agent-set", ifRevision, dryRun,
        next: async () => {
          if (addsOutsideRoom(now, was)) throw new ChangeRefused("room-not-allowed", 409, { audited: true });
          if (!renamed) return final;
          const others = await ownersNow().catch(() => { throw new IdsUnavailable(); });
          const raced = nameRefusal(now, namesBut(agentId, others));
          if (raced !== undefined) throw new ChangeRefused(raced, 409, { audited: true });
          return final;
        },
        ...(input === undefined || secret === undefined ? {} : {
          alongside: async (tx: Queryable) => {
            const prior = await deps.tokens.stored(tx, agentId);
            if (prior !== undefined) replaced.set(agentId, prior);
            await deps.tokens.write(tx, agentId, input, secret, token.generation);
          },
        }),
      };
      try {
        if (classify("agent", before, final) !== "mixed") return withSkills(await live.change(request), now);
        const first = agentRestrictions(before, final);
        if (first === NOTHING) return await refusedRow(agentId, caller, "agent-set", { ok: false, status: 409, code: "mixed-change" });
        const restriction = first as AgentPayload;
        const denied = admit(agentId, before, restriction, caller) ?? admit(agentId, restriction, final, caller);
        if (denied) return await refusedRow(agentId, caller, "agent-set", denied);
        // Only the final step can rename the agent or replace its token. Prepare both
        // before publishing either, under one reservation and the original If-Match.
        const [narrowed, widened] = await live.changeSequence([
          { ...caller.handoff, document: request.document, action: request.action, ifRevision, dryRun, next: () => restriction },
          request,
        ]);
        if (!narrowed?.ok) return narrowed ?? { ok: false, status: 503, code: "coordinator-unavailable" };
        if (!widened?.ok) return { ok: false, status: widened?.status ?? 503, code: "agent-partly-applied", revision: narrowed.revision };
        return withSkills({ ...widened, change: "mixed" }, now);
      } catch (error) {
        if (error instanceof IdsUnavailable) return { ok: false, status: 503, code: "agent-ids-unavailable" };
        throw error;
      }
    },

    /** Retires an agent: it stops at once; its token is logged out and its slot erased once the token is proven dead. */
    async remove(agentId: string, caller: AgentCaller, ifRevision: number | undefined, dryRun: boolean): Promise<ChangeResult | Refusal> {
      const before = published.get(agentId);
      if (before === undefined) return refusedRow(agentId, caller, "agent-remove", ownedElsewhere(agentId));
      if (before.state === "retired") return { ok: false, status: 409, code: "agent-id-retired" };
      if (ifRevision === undefined) return { ok: false, status: 428, code: "if-match-required" };
      const live = coordinator;
      if (live === undefined) return { ok: false, status: 503, code: "coordinator-unavailable" };
      return live.change({
        ...caller.handoff, document: agentDocument(agentId), action: "agent-remove", ifRevision, dryRun,
        next: (current) => ({ ...(current as AgentPayload), state: "retired" }),
      });
    },
  };
}

export type AdminAgents = ReturnType<typeof adminAgents>;
