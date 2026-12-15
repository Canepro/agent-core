import type { ConnectorBlock } from "../workspace/browser-health.ts";
import type { MastraCompositeStore } from "@mastra/core/storage";
import type { Agent, ToolsInput } from "@mastra/core/agent";
import { Workspace } from "@mastra/core/workspace";
import { type AgentParts, createAgent } from "../agent.ts";
import type { EffectiveSet } from "../capabilities.ts";
import { defaultFirstContentSeconds, type LessonsSettings, promptTokens } from "../config.ts";
import { classifyError } from "../failures.ts";
import { rocketChatToken } from "../consumers/rocketchat-token.ts";
import type { Ledger } from "../ledger.ts";
import type { LessonsStore } from "../lessons.ts";
import type { QuestionLimits, QuestionLog } from "../limits.ts";
import type { Turns } from "../memory.ts";
import { fill, statusEmoji } from "../persona.ts";
import type { Secret } from "../secrets/types.ts";
import type { Team } from "../team.ts";
import type { Fetch } from "../tools/http.ts";
import type { ScopedAppRead } from "../tools/rocketchat.ts";
import { aboutFacts, type SelfInput, selfTools, tokenHowToAsk } from "../tools/self.ts";
import { isRoomListRestricted } from "./policy.ts";
import { generationSkills, type SkillOptions } from "../skills.ts";
import { type UsageCall, type UsageRecorder, type UsageStore, usageRecorder } from "../usage.ts";
import type { VoteLog } from "../votes.ts";
import type { WorkspaceSettings } from "../workspace/config.ts";
import { cancelCommandApprovals, commandsSelf, endCommandApprovals, internetPending, internetSelf, revokeRemoved, withdrawZoneAccess } from "../workspace/command-off.ts";
import { folderInUse } from "../workspace/locks.ts";
import { roomRootDir, threadDir } from "../workspace/paths.ts";
import type { ActionRow, WorkspaceActionStore } from "../workspace/store.ts";
import { closeSessions } from "../workspace/browser-session.ts";
import { browserHealth, type BrowserHealth, browserState, type BrowserState } from "../workspace/browser-state.ts";
import { browserSelf } from "../workspace/browser.ts";
import { workspaceBridgeTools } from "../workspace/tools.ts";
import { agentFiles, type BrowserRunner, type CommandParts, type FilesReach, type WorkspaceParts } from "../workspace/workspace.ts";
import { workspaceFilesTool } from "../tools/catalogue.ts";
import { callEstimate, chargingUsage, paidRoute, type RouteCap, sentCost, type SpendBook, withEstimate } from "./accounting.ts";
import { agentAdmission, type Hold, type Slots } from "./admission.ts";
import { type ApprovalEvent, type ApprovalOutcome, approvalDesk } from "./approval.ts";
import { connectorFields, connectorGate, type ConnectorGate, reconcileConnectorRules, staleRules, type StaleRules } from "./connector-gate.ts";
import { createDataGuard, type OutboundDataGuard, type TaintStore } from "./data-guard.ts";
import type { PersonalShares, ShareClick } from "./personal-share.ts";
import { personalConnections } from "./personal-connections.ts";
import type { PersonalSignInFlow } from "../connectors/personal-signin.ts";
import { connectorThreadKeys } from "../workspace/connector-thread.ts";
import { connectorSubjectKey, type SubjectParts } from "../workspace/connector-subject.ts";
import { zoneTools } from "../connectors/zones.ts";
import type { RegistrationState } from "../connectors/runtime.ts";
import type { WithdrawnStanding } from "../workspace/standing.ts";
import { isConnectorToolId } from "../connectors/tool-id.ts";
import { askedLine, closedCard, openingMessage } from "./blocks.ts";
import { RESTORED_LOG_REASON, WITHHELD_LOG_REASON } from "../seats/tool-refusals.ts";
import type { AdmittedEntries } from "./admitted-entries.ts";
import { agentConnectors, type TokenConnectors, type WithheldTool, withheldTools } from "./connectors.ts";
import { openLive, type SocketFactory } from "./ddp.ts";
import { type VoteEvent, type VoteOutcome, voteRecorder } from "./feedback.ts";
import { slashNameFor } from "./ingress.ts";
import { defaultRegistryTools, effectiveLessonsEnabled, effectiveMemoryRetentionDays, effectiveRunLimits, type HostEntry, parseRegistry, type Registry } from "./model.ts";
import { agentRefusal, type Refusal } from "./policy.ts";
import { createPresence, type Presence, type Turn } from "./presence.ts";
import { relayNotifier } from "./relay-notify.ts";
import type { AskerRoles, RoleHealth } from "./relay-roles.ts";
import { relayUpdater } from "./relay-update.ts";
import type { RouteStatus } from "./route-health.ts";
import { endToken, type Retiring, retirements, type Settled, type TokenEnd } from "./retire.ts";
import type { QualityRecorder } from "./quality-store.ts";
import { engineAnswer, type EngineParts } from "./runner.ts";
import { tokenScopedRead } from "./scoped-read.ts";
import { agentImages, type AgentSpec, agentName, entrySkills, type ModelChoice, profileChanged } from "./spec.ts";
import { type PresenceStore, tokenStateFence } from "./state.ts";
import { type Block, readAccountStatus, restTransport } from "./transport.ts";
import type { AccountStatus } from "../connectors/personal-tokens.ts";
import type { RequestContext } from "@mastra/core/request-context";

// Many token agents in one process (main.ts). The host holds the schema's ownership lock (ADR 0050) and shared slots;
// each agent has its own token, REST/live connection, scoped reads, connector tools, access ledger, usage rows,
// question log, spend hold and presence. Revoking or stopping one agent stops only that agent, never the host lock.
// Reloads (tokenHost().reload via SIGHUP or signed POST /reload) validate the whole file before applying anything:
// version cannot regress, identity and token file stay fixed, removed/disabled agents drain alone, new/re-enabled
// ones start, changed scope/limits/budgets apply on the next check, and spec changes rebuild that Mastra agent alone.
// A connector tool withdrawn from a running agent is withheld from its answers while the agent keeps answering: the
// host's admitted entries (admitted-entries.ts) let an entry it admitted pass again, and each agent logs every change
// of its withheld tools once, which /healthz counts. An agent has files only while its entry ticks the Files switch
// (filesTicked): unticking it ends its room-save standing approvals and its open file cards for good, at start-up and
// at each reload, so ticking it again revives neither. Commands (ADR 0071) end the same way when its policy turns
// them off or its room list narrows (workspace/command-off.ts).

export interface HostParts {
  /** The operator's current page ceilings, independent of the runner's last answer. */
  browserEnabled?: (() => boolean) | undefined;
  commandsAllowed?: (() => boolean) | undefined;
  team: Team;
  /** What an entry runs as (spec.ts); `refusal` first, or it may throw. */
  spec(entry: HostEntry): AgentSpec;
  /** Why an entry cannot run on this host, as a fixed code (spec.ts specRefusal); a registry with one is refused whole. */
  refusal(entry: HostEntry): string | undefined;
  /**
   * Why an entry's model route cannot serve it now (model-routes.ts refusal), which changes as routes are reloaded,
   * turned off or lose their key: such an agent stays in the registry, stopped, and starts once its route is back
   * (reapply). Absent, every entry `refusal` passes runs.
   */
  routeRefusal?: ((entry: HostEntry) => string | undefined) | undefined;
  /** True while a settings document every agent here runs on is stopped: new questions are refused `settings-held` (presence-types.ts). */
  settingsHeld?: (() => boolean) | undefined;
  /** An admin agent's retirement checks (admin/agent-documents.ts): its shared-token wait and its proof of a dead token. */
  retiring?: ((agentId: string, revokeCheck: (signal?: AbortSignal) => Promise<boolean>) => Pick<Retiring, "shared" | "provenDead">) | undefined;
  storage: MastraCompositeStore;
  /** The host's pinned skills: the shared workspace, and its options for an agent's own workspace with files (skills.ts). */
  workspace?: Workspace | undefined;
  skillOptions?: SkillOptions | undefined;
  /** The agent workspace volume and its action table (ADR 0070), and the command runner (ADR 0071); unset, no agent has files. */
  files?: { settings: WorkspaceSettings; actions: WorkspaceActionStore; commands?: CommandParts | undefined; browser?: BrowserRunner | undefined } | undefined;
  /**
   * Connector approval cards (ADR 0072 P3), set only with TOKEN_AGENT_CONNECTOR_ACTIONS on: the action table, the card
   * expiry and the card byte cap. They need no workspace root: an agent's connector cards run with Files off too.
   */
  approvals?: { expiryHours: number; cardMaxBytes: number; actions: WorkspaceActionStore; withdrawRetryMs?: number | undefined } | undefined;
  /**
   * Set by the token host for its agents (ADR 0072 P3): whether a connector standing-rule withdrawal for a registration
   * or an agent is pending or failed (its rules then count for nothing), the held withdrawal of the connector tools an
   * edit took off an agent, and a check of one agent's connector rules after an edit.
   */
  connectorRules?: { held: (registrationId: string, agentId?: string) => boolean; withdrawRemoved: (agentId: string, toolIds: readonly string[]) => void; reconcile: (agentId: string) => void } | undefined;
  /** Set by the token host for its agents: whether a room-save/computer standing withdrawal for this agent is held pending retry. */
  standingHeld?: ((agentId: string) => boolean) | undefined;
  store: PresenceStore;
  /** Settles when the host loses its lock: every agent stops then. */
  lost: Promise<unknown>;
  engine: Slots;
  host: Registry["host"];
  limits: QuestionLimits;
  rcUrl: string;
  fetch: Fetch;
  socket: SocketFactory;
  relayAppId: string | undefined;
  /** The relay app's POST /update and the relay secret's signer: answers then update live in place (relay-update.ts). */
  relayUpdate?: { url: string; sign(body: string): Record<string, string> } | undefined;
  /** The relay app's signed POST /notify for private room hints and live mention notices (relay-notify.ts). */
  relayNotify?: { url: string; sign(body: string): Record<string, string> } | undefined;
  personKey: (userId: string) => string;
  /** The host's step limit and run deadline: every agent's default and the most its own run limits may ask for. */
  maxSteps: number;
  deadlineMs: number;
  names?: Readonly<Record<string, string>> | undefined;
  retryDelaysMs?: number[] | undefined;
  modelRetryWaitsMs?: readonly number[] | undefined;
  /** Each agent's own records in the host's schema, keyed by its id. */
  partition(agentId: string): Promise<{ ledger: Ledger; usage: UsageStore; questions?: QuestionLog | undefined; votes?: VoteLog | undefined }>;
  spend?: SpendBook | undefined;
  /** The host's model route and its own cap (routes.ts routeCap), passed with every hold and charge; absent for the legacy route. */
  route?: RouteCap | undefined;
  /**
   * The cap of the route an agent's model choice runs on now (model-routes.ts); set, it replaces `route` for holds. It is
   * read with `model`, in the same step, so an agent's model and the cap its turns hold under are one generation.
   */
  routeOf?: ((choice: ModelChoice | undefined) => RouteCap | undefined) | undefined;
  /** The cap of the route a recorded call ran on, by the model it is counted as; set, it replaces `route` for charges. */
  routeOfCall?: ((call: UsageCall) => RouteCap | undefined) | undefined;
  /** A model call's cost in nano-USD, or undefined when it has no price: it then costs the turn's whole hold. */
  cost(call: UsageCall): number | undefined;
  /** The model an agent answers with (the page's choice, or the host's when undefined), counting its calls in the agent's usage. */
  model(usage: UsageRecorder, choice: ModelChoice | undefined): Pick<AgentParts, "model" | "providerOptions" | "promptCaching" | "routeId" | "firstContentMs" | "promptTokens" | "maxOutputTokens">;
  /** The agent's catalogue tools, for the model it answers with (`<provider>/<model id>`), which decides whether its file tools read images (spec.ts agentImages). */
  tools(set: EffectiveSet, access: { ledger: Ledger; log(line: Record<string, unknown>): void; scopedRead: ScopedAppRead; checkGrant?: (() => void) | undefined; dataGuard?: OutboundDataGuard | undefined }, agentId: string, model: string): ToolsInput;
  /**
   * The running release's facts every agent's about_me starts from (main.ts, service/tools/self.ts): its versions and
   * changelog, and the host's settings it describes. Each agent adds its own id, name, room scope, model and limits.
   */
  about: Pick<SelfInput, "versions" | "changelog" | "config">;
  /** The operator's connectors (connectors.ts), or none; and the workspace's web host, which room permalinks name. */
  connectors?: TokenConnectors | undefined; webHost?: string | undefined; verifiedVersions?: readonly string[] | undefined;
  /** What the engine admitted of each entry, shared with `refusal`, `spec` and the page source (admitted-entries.ts). */
  admissions?: (AdmittedEntries & { admit(entry: HostEntry): void }) | undefined;
  log: (line: Record<string, unknown>) => void;
  /** Each memory thread's turns, shared with the memory sweep (main.ts, service/memory.ts). */ turns?: Turns | undefined;
  /** Fires once when an agent first completes a real answer, so the page report refreshes now (main.ts). */ onAdmittedQuestion?: ((agentId: string) => void) | undefined;
  roomCeiling?: (() => readonly string[] | undefined) | undefined;
  /** Every agent user id in the registry now, which tokenHost sets: none of them may ask (authority.ts). */ agentUsers?: (() => ReadonlySet<string>) | undefined;
  /** Every entry in the registry now, which tokenHost sets: about_me names a slash name only when it means this agent alone (ingress.ts slashNameFor). */ entries?: (() => readonly HostEntry[]) | undefined;
  /** The host's one role ladder, shared by every agent: users.info, else the relay's POST /asker-roles, else the policy (relay-roles.ts). */ roles: AskerRoles;
  /** Roles a bot account may hold (places.ts). Absent, only `bot`. */
  allowedBotRoles?: readonly string[] | undefined;
  /** Shorter fact lifetimes and drain for tests (presence.ts). */
  roomTtlMs?: number | undefined; userTtlMs?: number | undefined; drainMs?: number | undefined;
  /** Host-scoped non-blocking daily quality and capability rollup recorder (ADR 0078). */
  quality?: QualityRecorder | undefined;
  /** Optional per-agent behavioural lessons store and limits (ADR 0084). */
  lessons?: {
    readonly store: LessonsStore;
    readonly settings: LessonsSettings;
  } | undefined;
  /** Personal sign-in (connectors/personal-signin.ts): after a delivered answer, the Connect cards for its asker. */
  signIn?: PersonalSignInFlow | undefined;
  shares?: PersonalShares | undefined;
  shareMinutes?: number | undefined;
  /** Durable per-answer and cross-turn taint store (ADR 0083); required for every hostAgent (no production fallback). */
  taint?: TaintStore | undefined;
}

/** Whether an entry ticks the Files switch (catalogue.ts workspaceFilesTool): only then does the agent keep files. */
export const filesTicked = (entry: Pick<HostEntry, "profile">): boolean => entry.profile?.tools?.includes(workspaceFilesTool) === true;

/** One agent's connector tool health now: the tools it lists that are withheld, each with its fixed reason. */
export interface AgentToolHealth { readonly withheld: readonly WithheldTool[]; readonly skillsUnavailable?: number }

/**
 * An agent's Mastra agent, the route cap its model was built on and the turn hold it was built with: a turn holds that
 * amount under that cap of the one it runs on, and its calls of unknown cost are charged that amount.
 */
interface Generation { readonly agent: Agent; readonly cap: RouteCap | undefined; readonly reserve: number }

export interface LessonUndoEvent { agentId: string; lessonId: string; roomId: string; replyId: string; userId: string }
export type LessonUndoOutcome =
  | { outcome: "accepted" }
  | { outcome: "refused"; reason: "unknown-answer" | "lesson-not-found" | Refusal };

export interface HostAgent {
  presence: Presence;
  /** One person's account read with this agent's token, for the personal-token leaver sweep (readAccountStatus). */
  accountStatus(userId: string, signal?: AbortSignal): Promise<AccountStatus>;
  /** Its withheld connector tools now; each change since the last look is logged once. */
  toolHealth(): AgentToolHealth;
  usage: ReturnType<typeof usageRecorder>;
  /** A new registry entry for this agent: its record, scope, limits and budgets apply from the next check on. */
  update(entry: HostEntry): void;
  /** Its Mastra agent built again for its next turn, as its model route changed (main.ts). */
  rebuild(): void;
  /** A thumbs click on one of its answers, forwarded by the relay (feedback.ts). */
  vote(event: VoteEvent): Promise<VoteOutcome>;
  /** An Undo click on "Noted for this channel.", deleting that non-admin room lesson (ADR 0084). */
  lessonUndo(event: LessonUndoEvent): Promise<LessonUndoOutcome>;
  /** An approval card's click on one of its answers, forwarded by the relay (approval.ts). */
  approve(event: ApprovalEvent): Promise<ApprovalOutcome>;
  /** Replaces one of its own cards' text and blocks through the relay app; `final` takes no later change. */
  updateCard(card: { messageId: string; roomId: string; msg: string; blocks: Block[]; final: boolean }): Promise<void>;
  /** Ends its token's session on the workspace (retire.ts endToken): how it ended, once confirmed, or undefined. */
  revoke(signal?: AbortSignal): Promise<TokenEnd | undefined>;
  /** Whether the workspace refuses its token now: GET /api/v1/me answers 401 (retire.ts provenDead). */
  revokeCheck: (signal?: AbortSignal) => Promise<boolean>;
  /** Edits a card the start-up sweep closed as interrupted to say so (approval.ts); a relay failure is dropped. */
  closeInterrupted(row: ActionRow): Promise<void>;
  /** Edits a card cancelled because Files was unticked to say so (approval.ts); a relay failure is dropped. */
  closeFilesOff(row: ActionRow, reason?: "internet-changed"): Promise<void>;
  /** How far its files reach now, for /healthz: none while the host keeps no files or its Files switch is off. */
  filesReach(): FilesReach;
  browserState(): BrowserState;
  /** Whether the agent holds or names a connector now (connectors.ts guarded). */
  hasConnectors(): boolean;
  connectorSandbox(): boolean;
  connectorBlock(): ConnectorBlock | undefined;
  zoneChanged(): boolean;
  /** The tools it lists now: none while it is not active (a connector rule for a tool it does not list ends). */
  listedTools(): readonly string[];
  /** Count of active built-in plus non-withheld connector tools for status checks (ADR 0076). */
  activeTools(withheld: readonly WithheldTool[]): number;
  /** Effective command policy for status checks (command-off.ts commandsSelf). */
  commandsPolicy(): ReturnType<typeof commandsSelf>;
  /** True only while this agent holds an active acting connector tool. */
  connectorActions(): boolean;
}

/** One agent of the host, ready to start: its presence, its usage recorder to flush at the end, and its live entry. */
export async function hostAgent(parts: HostParts, entry: HostEntry, token: Secret): Promise<HostAgent> {
  const { agent: record } = entry;
  const { agentId } = record;
  // Read at every use, never captured: a reload replaces it.
  let current = entry;
  const { log, spend } = parts;
  const credential = rocketChatToken({ url: parts.rcUrl, userId: record.userId, token, fetch: parts.fetch });
  const transport = restTransport({ baseUrl: parts.rcUrl, fetch: credential.fetch });
  const own = await parts.partition(agentId);
  // A call is priced as it was sent (accounting.ts CallCharge), so a reload while it runs never re-prices it. One whose
  // cost is unknown, with no price or a paid call with no usage report, is charged as an estimate the turn hold its
  // generation was built with, which its model put on the call. Every model is a generation's: `current` is a fallback.
  const estimate = (call: UsageCall): number => callEstimate(call) ?? current.turnReserveNanoUsd;
  const cost = (call: UsageCall, cap: RouteCap | undefined): number => (call.unreported === true && paidRoute(cap) ? undefined : sentCost(call, (one) => parts.cost(one))) ?? estimate(call);
  const charging = spend === undefined ? undefined : chargingUsage(own.usage, spend, agentId, cost, parts.routeOfCall ?? parts.route);
  const usage = usageRecorder(charging ?? own.usage, log);
  // The presence is built after the agent, whose tools read through it; these forward to it once it exists.
  const late: { presence?: Presence } = {};
  const onTokenRefused = (): void => { late.presence?.tokenRefused(); };
  const scopedRead = tokenScopedRead({ transport, roomCeiling: parts.roomCeiling, botId: record.userId, allowed: (roomId) => late.presence?.readAllowed(roomId) ?? Promise.resolve("needs-token"), agent: () => late.presence?.current() ?? current.agent, webHost: parts.webHost, verifiedVersions: parts.verifiedVersions, onTokenRefused });
  // Its own connector tools, from its own list now (connectors.ts); the host's runtime alone says which are approved,
  // and the connectors its entry was admitted with stay in every zone check.
  const listed = (): readonly string[] => current.agent.status !== "active" ? [] : current.profile?.tools ?? defaultRegistryTools;
  const admitted = () => parts.admissions?.for(current);
  // The connector approval gate (ADR 0072 P3) and per-answer data guard (ADR 0083), set once the relay is known below.
  const gated: { gate?: ConnectorGate } = {};
  if (parts.taint === undefined) throw new Error("taint-store-missing");
  const taintStore = parts.taint;
  const hostConnectors = parts.connectors;
  const relay = parts.relayUpdate === undefined ? undefined : relayUpdater({ ...parts.relayUpdate, agentId, botUserId: record.userId, fetch: parts.fetch });
  const guardActions = parts.approvals?.actions ?? parts.files?.actions;
  const guardHours = parts.approvals?.expiryHours ?? parts.files?.settings.expiryHours;
  const guardCardMaxBytes = parts.approvals?.cardMaxBytes ?? 3072;
  const dataGuard = createDataGuard({
    agentId,
    store: taintStore,
    actions: guardActions,
    cardMaxBytes: guardCardMaxBytes,
    cardsAvailable: () => guardActions !== undefined && guardHours !== undefined && relay !== undefined && parts.relayAppId !== undefined,
    listed: (toolName) => listed().includes(toolName),
    labelOf: (toolName) => (hostConnectors?.runtime.labelOf(toolName) ?? parts.names?.[toolName]) ?? toolName,
    log,
  });
  const connectors = hostConnectors && agentConnectors(
    hostConnectors, agentId, () => zoneTools(listed(), parts.team.offlineHeld), log,
    () => admitted()?.provenanceConnectors ?? [],
    () => gated.gate?.gate,
    () => effectiveMemoryRetentionDays(current, hostConnectors.retentionDays),
    { transport, botUserId: record.userId, channelsOnly: () => current.agent.roomScope.mode === "channels_only", signIn: parts.signIn },
    () => dataGuard.outbound,
  );
  // Each withheld tool by id with its reason, as last looked at: a change is logged once (connector-tool-withheld, -restored).
  let withheld = new Map<string, WithheldTool>();
  const toolHealth = (): AgentToolHealth => {
    // Offline-held built-in tools (team.ts offlineHeld) are reported here too and carry no connector, so only connector
    // tools log a change (connectors.ts WithheldTool).
    const now = withheldTools(parts.connectors, listed(), admitted()?.admittedConnectorTools, parts.team.offlineHeld);
    const next = new Map(now.map((one) => [one.tool, one]));
    for (const one of now) {
      if (withheld.get(one.tool)?.reason === one.reason || one.connector === undefined) continue;
      log({ event: "connector-tool-withheld", agentId, connector: one.connector, tool: one.tool, reason: WITHHELD_LOG_REASON[one.reason] });
    }
    for (const [tool, was] of withheld) {
      // Back only when the agent still lists it: a tool taken off the agent is not restored.
      if (next.has(tool) || !listed().includes(tool) || was.connector === undefined) continue;
      log({ event: "connector-tool-restored", agentId, connector: was.connector, tool, reason: RESTORED_LOG_REASON[was.reason] });
    }
    withheld = next;
    const skillsUnavailable = running(spec, undefined, now).skillStates?.filter((one) => one.state === "greyed").length;
    return { withheld: now, ...(skillsUnavailable && { skillsUnavailable }) };
  };
  // Its thread and room files (ADR 0070), only with the workspace volume and the relay app, whose buttons decide its
  // cards; how far they reach follows its connector zone now (connectors.ts files).
  const standingHeld = parts.standingHeld;
  const files: WorkspaceParts | undefined = parts.files === undefined || relay === undefined || parts.relayAppId === undefined ? undefined
    : { ...parts.files, agentId, operatorOffline: parts.team.offlineHeld !== undefined, browserEpoch: () => policyEpoch + filesEpoch, approvalPolicy: () => (late.presence?.current() ?? current.agent).approvalPolicy,
      // Only while its entry ticks Files now, then as far as its connector zone allows.
      reach: () => !filesTicked(current) ? "none" : connectors?.files() ?? "room", pulls: () => filesTicked(current) && (connectors?.pulls() ?? true),
      // Connector workspace cards stay once-only unless the operator enables ADR 0088.
      hasConnectors: () => connectors?.guarded() === true,
      connectorSandbox: () => connectors?.sandbox() === true,
      connectorBlock: () => connectors?.sandboxBlock(),
      taint: {
        recordFileWrite: dataGuard.recordFileWrite,
        onFileRead: dataGuard.onFileRead,
        markFromRecord: dataGuard.markFromRecord,
        onRocketChatRead: dataGuard.onRocketChatRead,
        recordDelivery: dataGuard.recordDelivery,
      },
      ...(standingHeld === undefined ? {} : { standingHeld: () => standingHeld(agentId) }), log };
  // With actions off, only personal free reads use this gate. The registry withholds every acting tool.
  if (parts.connectors && (parts.connectors.runtime.actions || parts.signIn) && guardActions !== undefined && guardHours !== undefined && relay !== undefined && parts.relayAppId !== undefined) {
    const rules = parts.connectorRules;
    gated.gate = connectorGate({
      agentId, runtime: parts.connectors.runtime, signIn: parts.signIn, actions: guardActions, hours: guardHours, cardMaxBytes: guardCardMaxBytes,
      listed: (toolId) => listed().includes(toolId),
      eligible: async (roomId, userId) => {
        const presence = late.presence;
        return presence !== undefined && await presence.check(roomId, userId).catch(() => "unavailable" as const) === undefined;
      },
      rolesOf: (userId) => late.presence?.rolesOf(userId) ?? Promise.resolve([]), log,
      held: rules === undefined ? undefined : (registrationId) => rules.held(registrationId, agentId),
      isCrossConnector: dataGuard.isCrossConnector,
    });
  }
  const bridge = files && workspaceBridgeTools(files, { scopedRead, transport, ledger: own.ledger, allowed: (roomId) => late.presence?.readAllowed(roomId) ?? Promise.resolve("needs-token") });
  const fileTools = (context: RequestContext): ToolsInput => bridge?.listed(context) ?? {};
  // One Mastra agent per spec: its instructions and tools follow each run's capabilities, and an edit builds the next.
  // While the connector file cannot be read, an agent with connectors gets none of its built-in data tools in a new
  // answer, and each built-in tool of such an agent asks the live guard before it runs or releases a result.
  // Its model and the route cap its turns hold under are read in one step, so they are always one generation.
  // The cap a spec's model runs under in the route set published now: a reload that replaced or deleted the route
  // gives another cap, or none, at once, before any rebuild reaches this agent.
  const capFor = (one: AgentSpec): RouteCap | undefined => parts.routeOf === undefined ? parts.route : parts.routeOf(one.model);
  /** The model a spec answers with: the page's choice, else the host's configured one. */
  const answerModel = (one: AgentSpec): string => one.model === undefined ? `${parts.about.config.model.provider}/${parts.about.config.model.id}` : `${one.model.provider}/${one.model.id}`;
  /** The agent's run limits now, the same for a live answer, Retry, catch-up and a resumed approval. */
  const runLimits = () => effectiveRunLimits(current, { deadlineSeconds: parts.deadlineMs / 1000, maxSteps: parts.maxSteps });
  /** The agent's name as people see it, read at each use: a name changed on the Agents page shows at once. */
  const displayName = (): string => agentName(current);
  /**
   * about_me for one run (service/tools/self.ts): the release's facts with this agent's own, read when the model calls
   * it. The run's set and the generation's model and route are this answer's; the name, room scope and limits are the
   * agent's entry now. No room id, person or credential is in it, and it needs no connector, network or credential.
   */
  const aboutTool = (one: AgentSpec, model: ReturnType<HostParts["model"]>, set: EffectiveSet): ToolsInput => selfTools(() => {
    const { config } = parts.about;
    return aboutFacts({ ...parts.about, team: { ...one.team, images: agentImages(one.team, answerModel(one)) === true }, capabilities: set, agent: {
      agentId, name: displayName(),
      howToAsk: tokenHowToAsk(current.agent.roomScope.mode, isRoomListRestricted(current.agent.roomScope), one.team.app.command, slashNameFor(current, parts.entries?.() ?? [current])),
      model: answerModel(one),
      promptTokens: model.promptTokens ?? promptTokens(), modelStartSeconds: (model.firstContentMs ?? defaultFirstContentSeconds * 1000) / 1000,
      limits: { ...parts.limits, slots: parts.host.maxInFlight, user: current.limits ?? parts.limits.user },
      memoryRetentionDays: effectiveMemoryRetentionDays(current, config.memoryRetentionDays), runLimits: runLimits(),
      ...(files === undefined ? {} : { files: files.reach(), approvals: { ...files.approvalPolicy(), connectors: files.hasConnectors() }, commands: commandsSelf(files), browser: browserSelf(files), internet: internetSelf(files) }),
      ...(connectors?.acts() === true && { connectorActions: true }),
    } });
  });
  const build = (one: AgentSpec, forEntry: HostEntry = current): Generation => {
    const cap = capFor(one);
    // Every call the model records carries this generation's turn hold, its estimate when the cost is unknown.
    const reserve = forEntry.turnReserveNanoUsd;
    const model = parts.model({ ...usage, record: (call) => { usage.record(withEstimate(call, reserve)); } }, one.model);
    // Its workspace and the processor that keeps its results, built together for this generation (workspace.ts).
    const options = one.added ? generationSkills(parts.skillOptions, one.added.root, one.added.pins) : parts.skillOptions;
    const filed = files === undefined ? undefined : agentFiles(one.skills ? options : undefined, files);
    const workspace = filed?.workspace ?? (one.added ? new Workspace({ id: "skills", name: "Pinned skills", ...options }) : one.skills ? parts.workspace : undefined);
    const agent = createAgent({
      team: one.team, log, ...model, storage: parts.storage, maxSteps: parts.maxSteps, modelRetryWaitsMs: parts.modelRetryWaitsMs,
      memoryEnabled: effectiveMemoryRetentionDays(forEntry, parts.about.config.memoryRetentionDays) > 0,
      lessons: parts.lessons !== undefined && effectiveLessonsEnabled(forEntry) ? { store: parts.lessons.store, settings: parts.lessons.settings, enabled: () => effectiveLessonsEnabled(current) } : undefined,
      workspace,
      outputProcessors: filed === undefined ? undefined : [filed.stored],
      notice: connectors === undefined ? undefined : (context) => connectors.notice(context),
      filesReach: bridge?.reach, toolWords: bridge?.words,
      connectorActions: connectors === undefined ? undefined : () => connectors.acts(),
      tools: (set, context) => {
        if (connectors === undefined) return { ...parts.tools(set, { ledger: own.ledger, log, scopedRead, dataGuard: dataGuard.outbound }, agentId, answerModel(one)), ...fileTools(context), ...aboutTool(one, model, set) };
        toolHealth();
        const unreadable = connectors.snapshot(context).kind === "registry-unreadable";
        const guard = connectors.guarded() ? { checkGrant: () => { connectors.checkGrant(); } } : {};
        const tools = parts.tools(unreadable ? { ...set, tools: [] } : set, { ledger: own.ledger, log, scopedRead, dataGuard: dataGuard.outbound, ...guard }, agentId, answerModel(one));
        // While the connector file cannot be read, about_me says the built-in data tools are unavailable for this answer.
        const told = unreadable ? { ...set, tools: [], dropped: [...set.dropped, ...set.tools] } : set;
        return connectors.tools(context, own.ledger).then((more) => ({ ...more, ...tools, ...fileTools(context), ...aboutTool(one, model, told) }));
      },
    });
    return { agent, cap, reserve };
  };
  let spec = parts.spec(entry);
  // An agent kept stopped while its model route cannot serve it (routeRefusal) builds no model until a turn needs one.
  const served = (one: HostEntry): boolean => parts.routeRefusal?.(one) === undefined;
  let generation: Generation | undefined = served(entry) ? build(spec) : undefined;
  const now = (): Generation => generation ??= build(spec);
  // Each turn's hold and the generation it was taken for: the turn runs on that one, and no other (engineFor).
  const covers = new WeakMap<Hold, Generation>();
  /**
   * A turn's hold, under the cap of the generation the agent runs now. A route that cannot serve the agent now has no
   * generation, and holds nothing, as its own refusal says. When the turn's slot comes, `renew` keeps the hold only
   * while the agent still runs that generation, its route still serves it, and the routes published now still give it
   * that cap. Otherwise the hold is given back and taken again under the generation the published routes build, or the
   * turn is refused before any model call (presence.ts). The published routes decide, not the rebuild that follows
   * them: a route a reload replaced or deleted is never sent to, even by a turn whose slot opens before main.ts
   * applies the reload to the agents.
   */
  const holdOn = async (book: SpendBook, counted: { failures(): number }): Promise<Hold | "spend-unavailable" | undefined> => {
    if (!served(current)) return "spend-unavailable";
    const taken = now();
    const failures = counted.failures();
    const held = await book.reserve(agentId, current.dailyBudgetNanoUsd, taken.reserve, taken.cap);
    if (held === undefined || held === "spend-unavailable") return held;
    const one: Hold = {
      // Settled only once the answer's calls are recorded, so their cost is on the day's row first. A write that failed
      // meanwhile keeps the whole hold as spent: the day's cap fails closed on an accounting error.
      release: async () => { await usage.flush().catch(() => undefined); await (counted.failures() > failures ? held.keep() : held.release()); },
      // Nothing of the turn has been sent under it yet, so it is given back whole.
      renew: async () => {
        if (generation === taken && served(current) && capFor(spec) === taken.cap) return one;
        if (generation === taken) generation = served(current) ? build(spec) : undefined;
        await held.release();
        return holdOn(book, counted);
      },
    };
    covers.set(one, taken);
    return one;
  };
  const admission = agentAdmission({
    agentId, engine: parts.engine, maxInFlight: parts.host.maxInFlightPerAgent, maxQueued: parts.host.maxQueuedPerAgent,
    limits: { ...parts.limits, get user() { return current.limits ?? parts.limits.user; } }, questions: own.questions, personKey: parts.personKey,
    reserve: spend === undefined || charging === undefined ? undefined : () => holdOn(spend, charging),
  });
  const lines = parts.team.persona.lines;
  let unavailable = new Set<string>();
  // Judge the skills on each answer, and separately for the whole agent when health is read.
  const running = (one: AgentSpec, roomId?: string, withheld?: readonly WithheldTool[]): EffectiveSet => {
    const skills = one.capabilities.skills;
    if (!one.team.skillCatalogue || !skills.length) { unavailable.clear(); return one.capabilities; }
    const engine = { team: { ...parts.team, skillCatalogue: one.team.skillCatalogue }, connectors: parts.connectors, filesEnabled: files !== undefined, commandsEnabled: files?.commands !== undefined,
      internet: parts.files?.commands?.settings.internet, internetPending: () => !!files && internetPending(files.actions, agentId), browserRunner: files?.browser, browserEnabled: parts.browserEnabled?.() ?? false, commandsAllowed: parts.commandsAllowed?.() };
    const verdicts = entrySkills(current, engine, skills, admitted(), withheld?.map((tool) => tool.tool), {
      files: files?.reach() ?? "none", connectors: files?.hasConnectors() ?? false, connectorSandbox: files?.connectorSandbox?.() === true, connectorBlock: files?.connectorBlock?.(), standingHeld: files?.standingHeld?.() === true, roomId,
    });
    const off = new Set(verdicts.filter((verdict) => verdict.state === "greyed").map((verdict) => verdict.skill));
    // A room restriction is not an outage. Report only changes to the agent's overall status.
    const rooms = current.agent.approvalPolicy.computerRoomIds;
    if (!roomId || !rooms || rooms.includes(roomId)) {
      for (const skill of off) if (!unavailable.has(skill)) log({ event: "skill-unavailable", agentId, skill });
      for (const skill of unavailable) if (!off.has(skill) && skills.includes(skill)) log({ event: "skill-available", agentId, skill });
      unavailable = off;
    }
    return Object.freeze({ ...one.capabilities, skills: Object.freeze(skills.filter((skill) => !off.has(skill))), skillStates: Object.freeze(verdicts) });
  };
  const engineFor = (held: Hold | undefined, roomId: string): EngineParts => {
    const bound = held === undefined ? undefined : covers.get(held);
    const own = runLimits();
    return {
      get agent() { return (bound ?? now()).agent; }, get capabilities() { return running(spec, roomId); }, get linkHosts() { return spec.linkHosts; },
      get names() { return connectors === undefined ? parts.names : { ...connectors.names(), ...parts.names }; },
      maxSteps: own.maxSteps, deadlineMs: own.deadlineSeconds * 1000, ceilingMs: parts.deadlineMs, partialOnTimeout: own.partialOnTimeout, lines, retryDelaysMs: parts.retryDelaysMs, log,
    };
  };
  const working = `${statusEmoji.thinking} ${lines.thinking}`;
  // Counts the approval policy's changes, and the Files switch's, so a turn can tell that one happened while it waited (approval.ts).
  let policyEpoch = 0;
  let filesEpoch = 0;
  // Cards for files, connector tools, and per-answer data guard (ADR 0083): the same store, expiry and click path.
  const deskActions = files?.actions ?? guardActions;
  const deskHours = files?.settings.expiryHours ?? guardHours;
  const desk = deskActions === undefined || deskHours === undefined || relay === undefined || parts.relayAppId === undefined ? undefined
    : approvalDesk({ agentId, actions: deskActions, hours: deskHours, files, connectors: gated.gate, dataGuard, appId: parts.relayAppId, relay, agent: () => presence.current(), agentName: displayName, presence: () => presence, policyEpoch: () => policyEpoch, filesEpoch: () => filesEpoch, transport, log });
  const signIn = parts.signIn;
  const shares = signIn && parts.shares;
  const minutes = parts.shareMinutes ?? 60;
  const personalRegistrations = () => {
    const registrations = new Map<string, string>();
    for (const id of listed()) {
      const tool = hostConnectors?.runtime.acting(id);
      if (tool?.credentialMode === "personal") registrations.set(tool.registrationId, tool.connector);
    }
    return registrations;
  };
  const connected = shares && ((userId: string) => shares.connected(agentId, userId, [...personalRegistrations().keys()]));
  const appId = parts.relayAppId;
  const connections = signIn && appId ? personalConnections(agentId, appId, signIn, () => {
    if (!hostConnectors?.runtime.registryReadable()) throw new Error("connector-registry-unreadable");
    return personalRegistrations();
  }) : undefined;
  const sharing = shares && relay && appId && minutes > 0;
  const claimShare = sharing ? (event: ShareClick, signal: AbortSignal) =>
    shares.claim(event, () => current.agent, transport.withSignal(signal), parts.roles, relay, signal, onTokenRefused, log, parts.roomCeiling) : undefined;
  // The model never sees the card or the link. Only the final, delivered answer can be shared.
  const afterAnswer = signIn === undefined ? undefined : async (turn: Turn, delivered: { id: string; msg: string }) => {
    const { user, roomId } = turn.question;
    turn.answeredInDm?.();
    if (turn.origin && sharing) {
      const reason = await shares.offer(transport.withSignal(turn.signal), current.agent, appId, minutes, user.id, turn.origin, roomId, delivered)
        .catch(() => "unavailable");
      if (reason) log({ event: "personal-share-skipped", agentId, reason });
    }
    await signIn.offer({ agentId, agentName: displayName(), botUserId: record.userId, tools: listed() },
      { userId: user.id, username: user.username, roomId }, transport);
  };
  const answer = (turn: Turn): Promise<void> => engineAnswer(engineFor(turn.hold, turn.question.roomId), {
    agent: () => presence.current(), transport, relayAppId: parts.relayAppId, relay, working, onTokenRefused, onAnswered: () => presence.noteAdmittedQuestion(), afterAnswer, desk, quality: parts.quality, personKey: parts.personKey,
    lessonsEnabled: () => effectiveLessonsEnabled(current),
    taint: {
      store: taintStore,
      memoryEnabled: () => effectiveMemoryRetentionDays(current, parts.about.config.memoryRetentionDays) > 0,
      onDelivered: dataGuard.recordDelivery,
    },
  })(turn);
  const notify = parts.relayNotify === undefined ? undefined : relayNotifier({ ...parts.relayNotify, agentId, botUserId: record.userId, fetch: parts.fetch, log });
  let closeSeq = Date.now() + 10_000;
  const closeReply = relay === undefined ? undefined : async ({ replyId, roomId, threadId, text }: { replyId: string; roomId: string; threadId: string | undefined; text: string }): Promise<void> => {
    closeSeq = Math.max(closeSeq + 1, Date.now() + 10_000);
    await relay({ messageId: replyId, roomId, ...(threadId === undefined ? {} : { threadId }), seq: closeSeq, final: true, msg: text, blocks: closedCard(text, spec.linkHosts) }, AbortSignal.timeout(15_000));
  };
  const onRoomLeft = deskActions === undefined ? undefined : async (roomId: string, leftAt: Date): Promise<void> => {
    const expired = await deskActions.expirePendingInRoom(agentId, roomId, leftAt);
    for (const row of expired) {
      log({ event: "workspace-approval-expired", agentId, roomId: row.roomId, threadId: row.threadId, replyId: row.replyId, actionId: row.actionId, reason: "room-left" });
      if (desk !== undefined) await desk.closeRoomLeft(row, spec.linkHosts);
    }
  };
  const presence = createPresence({
    agent: record, transport, store: parts.store, log, admission, spendLimitLine: `${statusEmoji.refusal} ${lines.spendLimit}`, spendUnavailableLine: `${statusEmoji.refusal} ${lines.spendUnavailable}`,
    // Read at each hint: a name changed on the Agents page shows in the next one.
    displayName, notify, onRoomLeft, closeReply, connected, connections, claimShare, settingsHeld: parts.settingsHeld === undefined ? undefined : { held: parts.settingsHeld, line: `${statusEmoji.refusal} ${lines.settingsHeld}` },
    // Its page name, read at each use, posted to the room: never a mention or a room link, its advice or its tools.
    // Where the fix is, by the refusal's side (page-report.ts refusalFixedBy): never the Agents page for the server's own.
    offLine: () => `${statusEmoji.refusal} ${fill(current.agent.offFixedBy === "server" ? lines.setupOffServer : lines.setupOff, { agent: displayName().replace(/[@#]/g, "").trim() || record.username })}`,
    turns: parts.turns, roomTtlMs: parts.roomTtlMs, userTtlMs: parts.userTtlMs, drainMs: parts.drainMs, agentUsers: parts.agentUsers, roomCeiling: parts.roomCeiling, roles: parts.roles, allowedBotRoles: parts.allowedBotRoles, onAdmittedQuestion: parts.onAdmittedQuestion === undefined ? undefined : () => { parts.onAdmittedQuestion?.(agentId); },
    // The host's lock, which this agent watches but never releases: the host releases it once, at its end.
    lock: { acquire: () => Promise.resolve({ lost: parts.lost, release: () => Promise.resolve() }) },
    live: (handlers) => openLive({ url: parts.rcUrl, login: credential.login, socket: parts.socket, log: (line) => { log({ ...line, agentId }); } }, handlers),
    placeholder: (asked) => openingMessage(working, asked.via === "slash" ? askedLine(asked.username, asked.text, spec.linkHosts) : undefined, relay !== undefined, spec.linkHosts),
    // With files, the thread's folder is in use from the turn's start to its end: the retention sweep leaves it alone.
    answer: files === undefined ? answer : (turn) => {
      const { root } = files.settings, { roomId, threadId } = turn.question;
      return folderInUse(roomRootDir(root, agentId, roomId), threadDir(root, agentId, roomId, threadId), () => answer(turn));
    },
  });
  late.presence = presence;
  const votes = own.votes;
  const vote = votes === undefined ? () => Promise.resolve<VoteOutcome>({ outcome: "refused", reason: "unknown-answer" }) : voteRecorder({ store: parts.store, votes, personKey: parts.personKey, log, check: presence.check });
  const lessonUndo = async (event: LessonUndoEvent): Promise<LessonUndoOutcome> => {
    const replyRecord = await parts.store.replyOf(event.agentId, event.replyId);
    if (replyRecord?.roomId !== event.roomId) return { outcome: "refused", reason: "unknown-answer" };
    const refused = await presence.check(event.roomId, event.userId);
    if (refused !== undefined) return { outcome: "refused", reason: refused };
    if (parts.lessons === undefined) return { outcome: "refused", reason: "lesson-not-found" };
    const removed = await parts.lessons.store.removeRoomLesson(event.agentId, event.roomId, event.lessonId);
    if (!removed) return { outcome: "refused", reason: "lesson-not-found" };
    log({ event: "lessons-undone", agentId: event.agentId, roomId: event.roomId });
    return { outcome: "accepted" };
  };
  // Once confirmed, a token stays ended: a later settlement never logs it out again.
  let ended: TokenEnd | undefined;
  const revoke = async (signal?: AbortSignal): Promise<TokenEnd | undefined> => (ended ??= await endToken(credential.fetch, parts.rcUrl, agentId, log, signal));
  const revokeCheck = async (signal?: AbortSignal): Promise<boolean> => {
    try {
      const me = await credential.fetch(`${parts.rcUrl}/api/v1/me`, { signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal === undefined ? [] : [signal])]) });
      await me.body?.cancel().catch(() => undefined);
      return me.status === 401;
    } catch { return false; }
  };
  const approve = (event: ApprovalEvent): Promise<ApprovalOutcome> => desk?.decide(event, spec.linkHosts) ?? Promise.resolve({ outcome: "refused", reason: "unknown-approval" });
  const updateCard = async (card: { messageId: string; roomId: string; msg: string; blocks: Block[]; final: boolean }): Promise<void> => {
    if (relay === undefined) throw new Error("token-agent-relay-update-unset");
    await relay({ seq: Date.now(), final: card.final, messageId: card.messageId, roomId: card.roomId, msg: card.msg, blocks: card.blocks }, AbortSignal.timeout(10_000));
  };
  return {
    presence, usage, vote, lessonUndo, approve, revoke, revokeCheck, toolHealth, updateCard,
    accountStatus: (userId, signal) => readAccountStatus({ baseUrl: parts.rcUrl, fetch: credential.fetch, signal }, userId),
    closeInterrupted: (row) => desk?.closeInterrupted(row, spec.linkHosts) ?? Promise.resolve(),
    closeFilesOff: (row, reason) => desk?.closeFilesOff(row, spec.linkHosts, reason) ?? Promise.resolve(),
    filesReach: () => files?.reach() ?? "none",
    browserState: () => browserState(files ?? { agentId, approvalPolicy: () => current.agent.approvalPolicy, reach: () => "none", hasConnectors: () => false }),
    hasConnectors: () => connectors?.guarded() === true,
    connectorSandbox: () => connectors?.sandbox() === true,
    connectorBlock: () => connectors?.sandboxBlock(),
    zoneChanged() {
      if (!connectors?.sandboxChanged()) return false;
      policyEpoch += 1;
      return true;
    },
    listedTools: listed,
    activeTools: (withheld: readonly WithheldTool[]): number => spec.capabilities.tools.length + Math.max(0, listed().filter(isConnectorToolId).length - withheld.filter((one) => one.reason !== "not-available-offline").length),
    commandsPolicy: (): ReturnType<typeof commandsSelf> => files === undefined ? undefined : commandsSelf(files),
    connectorActions: (): boolean => connectors?.acts() === true,
    update(next) {
      if (JSON.stringify(current.agent.approvalPolicy) !== JSON.stringify(next.agent.approvalPolicy)) policyEpoch += 1;
      // A connector tool taken off the agent ends its standing rules here for good (ADR 0072 P3): ticking it again asks.
      // The withdrawal is held and retried until Postgres has it (tokenHost withdrawRemoved), and the agent's whole check
      // below also ends rules that lookup cannot reach.
      const kept = new Set(next.agent.status === "active" ? next.profile?.tools ?? defaultRegistryTools : []);
      const removed = listed().filter((id) => isConnectorToolId(id) && !kept.has(id));
      parts.connectorRules?.withdrawRemoved(agentId, removed);
      if (filesTicked(current) !== filesTicked(next)) filesEpoch += 1;
      // A stopping agent is never built again: it starts as a new one if it comes back (tokenHost's reload).
      if (next.agent.status === "active" && profileChanged(current, next)) { spec = parts.spec(next); generation = served(next) ? build(spec, next) : undefined; }
      // A new turn hold builds a new generation too: a running turn keeps the hold, and the estimate, it started with.
      else if (next.agent.status === "active" && generation !== undefined && next.turnReserveNanoUsd !== current.turnReserveNanoUsd) generation = served(next) ? build(spec, next) : undefined;
      current = next;
      presence.update(next.agent);
      // Every connector rule of this agent checked against its new list and the operator's file (connector-gate.ts).
      parts.connectorRules?.reconcile(agentId);
    },
    rebuild() { generation = served(current) ? build(spec) : undefined; },
  };
}

export type ReloadOutcome =
  | { outcome: "applied"; version: number; started: number; stopped: number; updated: number; retiring?: number }
  | { outcome: "refused"; version?: number; reason: "invalid" | "version-regressed" | "host-settings-changed" | "team-mismatch" | "identity-changed" | "spec-refused" | "token-unreadable" | "stopping" };

/** The host's agents from a registry, kept to it by reload; `token` reads an agent's sealed token file. */
export function tokenHost(parts: HostParts, registry: Registry, token: (entry: HostEntry) => Secret) {
  const { retiring: leaving = [], version, agents: initialAgents, freeSeats = [], host: initialHost, held: initiallyHeld = [] } = registry;
  const pausedIds = new Set(initiallyHeld);
  let current: Registry = { version, agents: initialAgents, freeSeats, host: initialHost, ...(registry.pageComputer === undefined ? {} : { pageComputer: registry.pageComputer }), ...(registry.pageBrowser === undefined ? {} : { pageBrowser: registry.pageBrowser }) };
  const agents = new Map<string, HostAgent>();
  const presences = new Map<string, Presence>();
  const built: HostAgent[] = [];
  // Retired agents that left the registry, kept until their retirement settles (retire.ts).
  const left = new Map<string, HostAgent>();
  const retiring = retirements(parts.log);
  const stateFence = tokenStateFence(parts.store);
  let reloading: Promise<unknown> = Promise.resolve();
  // Set by stop(), for good: no reload, from any source, starts or updates an agent after the host began to stop.
  let closed = false;
  // Read through a call: stop() can land during any await, which narrowing cannot see.
  const isClosed = (): boolean => closed;
  const agentUsers = (): ReadonlySet<string> => new Set(current.agents.map((entry) => entry.agent.userId));
  const entries = (): readonly HostEntry[] => current.agents;
  // An entry whose model route cannot serve it now runs as a stopped one; the registry keeps it as it is. A refused one
  // (model.ts) calls no model, so no route stops it saying it is off.
  const effective = (entry: HostEntry): HostEntry => entry.agent.status === "refused" || parts.routeRefusal?.(entry) === undefined ? entry : { ...entry, agent: { ...entry.agent, status: "disabled" } };
  // A policy that no longer names a standing rule's approver ends that rule for good, at start-up (which also catches an
  // edit made while the host was down) and at each reload that changes it, so naming them again brings none back.
  // activeStanding still checks the live policy at every call, so a failure here logs its class and nothing else.
  const pruneStanding = async (entry: HostEntry): Promise<void> => {
    const { agentId, approvalPolicy } = entry.agent;
    try {
      for (const one of await parts.files?.actions.withdrawDisallowedStanding(agentId, approvalPolicy) ?? []) {
        parts.log({ event: "workspace-standing-withdrawn", agentId, roomId: one.roomId, ...(one.threadId === undefined ? {} : { threadId: one.threadId }), standingApprovalId: one.standingId, scope: one.scope, ...(one.kind === "room-save" ? {} : { kind: one.kind }), reason: "approver-dropped" });
      }
    } catch (error) {
      parts.log({ event: "workspace-standing-withdraw-failed", agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" });
    }
  };
  /**
   * An agent whose entry does not tick Files keeps no files: every room-save standing approval it has ends for good
   * (`tool-changed`), and every file card it has open is cancelled and closed, so ticking Files again revives neither.
   * Run at start-up (which also catches an untick made while the host was down) and at each reload, after the entry is
   * in place, so a turn that checks again sees the switch off. A failure logs its class; reach() stays "none" anyway.
   */
  const endFileApprovals = async (agentId: string, one: HostAgent | undefined): Promise<boolean> => {
    if (parts.files === undefined) return true;
    try {
      for (const rule of await parts.files.actions.withdrawAgentStanding(agentId, "tool-changed")) {
        parts.log({ event: "workspace-standing-withdrawn", agentId, roomId: rule.roomId, ...(rule.threadId === undefined ? {} : { threadId: rule.threadId }), standingApprovalId: rule.standingId, scope: rule.scope, reason: "tool-changed" });
      }
      const cards = await parts.files.actions.cancelPendingFiles(agentId);
      await Promise.all(cards.map((row) => {
        parts.log({ event: "workspace-approval-cancelled", agentId, roomId: row.roomId, threadId: row.threadId, replyId: row.replyId, actionId: row.actionId, reason: "files-disabled" });
        return one?.closeFilesOff(row) ?? Promise.resolve();
      }));
      return true;
    } catch (error) {
      parts.log({ event: "workspace-files-off-failed", agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" });
      return false;
    }
  };
  const endRemovedApprovals = async (agentId: string, one: HostAgent | undefined): Promise<boolean> => {
    if (parts.files === undefined) return true;
    const filesOk = await endFileApprovals(agentId, one);
    const { actions } = parts.files;
    const cancel = (kind: "computer" | "browser") => cancelCommandApprovals({ actions, log: parts.log }, agentId, "tool-changed", [], (row) => one?.closeFilesOff(row) ?? Promise.resolve(), kind);
    const commandsOk = await cancel("computer");
    const closed = await closeSessions(parts.files.browser, agentId);
    const browserOk = await cancel("browser");
    return await revokeRemoved({ actions, log: parts.log }, agentId, parts.files.commands) && closed && filesOk && commandsOk && browserOk;
  };
  /**
   * Commands off or narrowed (ADR 0071): run for every entry, a paused one too. A held retirement keeps its files and
   * connector approvals, but never a command card or rule its policy no longer allows (ADR 0082).
   */
  const commandsOff = async (entry: HostEntry, one: HostAgent | undefined): Promise<void> => {
    const { files, log } = parts;
    if (!files) return;
    const close = (row: ActionRow, reason?: "internet-changed") => one?.closeFilesOff(row, reason) ?? Promise.resolve();
    const { agentId } = entry.agent;
    let retry = false;
    await retryWorkspace(agentId, async () => {
      try {
        if (retry && !await cancelCommandApprovals({ actions: files.actions, log }, agentId, "policy-changed", [], close, "browser")) return false;
        const latest = retry ? current.agents.find(item => item.agent.agentId === agentId) : entry;
        retry = true;
        if (!latest) return true;
        const hasConnectors = () => latest.profile?.tools?.some(isConnectorToolId) === true || one?.hasConnectors() === true;
        return await endCommandApprovals({ actions: files.actions, log, operatorOffline: parts.team.offlineHeld !== undefined, hasConnectors,
          connectorSandbox: () => one?.connectorSandbox() === true },
          latest.agent, files.commands, filesTicked(latest), files.browser, close);
      } catch (error) {
        log({ event: "workspace-commands-off-failed", agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" });
        return false;
      }
    });
  };
  const filesOff = async (entry: HostEntry, one: HostAgent | undefined): Promise<void> => {
    if (parts.files === undefined) return;
    if (!filesTicked(entry)) await endFileApprovals(entry.agent.agentId, one);
    await commandsOff(entry, one);
  };
  /**
   * Always retire ordinary grants when a connector attaches. Only explicit ADR 0088 thread keys survive
   * startup or an unchanged reload with the option still enabled. Failed withdrawals hold waivers until retry.
   */
  const withdrawConnectorFence = async (agentId: string, keep: readonly string[]): Promise<boolean> => {
    if (parts.files === undefined) return true;
    try {
      for (const kind of ["room-save", "computer", "browser"] as const) {
        for (const rule of await parts.files.actions.withdrawAgentStanding(agentId, "policy-changed", kind, [], kind === "computer" ? [] : keep)) {
          parts.log({ event: "workspace-standing-withdrawn", agentId, roomId: rule.roomId, ...(rule.threadId === undefined ? {} : { threadId: rule.threadId }), standingApprovalId: rule.standingId, scope: rule.scope, ...(kind === "room-save" ? {} : { kind }), reason: "policy-changed" });
        }
      }
      return true;
    } catch (error) {
      parts.log({ event: "workspace-standing-withdraw-failed", agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" });
      return false;
    }
  };
  /**
   * Connector standing rules (ADR 0072 P3) end for good, host-wide, when what they were given under changes: in the
   * operator's file (a removed connector or tool, a new definition, class, policy or credential), or when a call finds
   * the credential changed behind its reference. A rule never matches a changed definition or credential generation
   * anyway (its subject key), and the live class and approver policy are checked at every call; this makes the end
   * permanent, so changing a setting back revives none. Each withdrawal holds its registration from the moment the change
   * is seen until Postgres has it: no rule of that connector counts meanwhile (connector-gate.ts waived), a failure logs
   * its class only and is tried again every `withdrawRetryMs` (30 seconds), and the hold stays until one succeeds.
   * Changes made while the engine was down, or while a tool was withheld, are caught by a check of every active rule
   * against the operator's file and each agent's tool list: at start-up, after each load of the file and after an edit.
   */
  const connectorStore = parts.approvals?.actions;
  const withdrawRetryMs = parts.approvals?.withdrawRetryMs ?? 30_000;
  // Holds per registration, per agent, and host-wide (a full check of every rule): while any covering one is set, no
  // standing rule it covers counts (connector-gate.ts waived).
  const holds = new Map<string, number>();
  const agentHolds = new Map<string, number>();
  const workspaceHolds = new Map<string, number>();
  let allHolds = 0;
  const held = (registrationId: string, agentId?: string): boolean =>
    allHolds > 0 || (holds.get(registrationId) ?? 0) > 0 || (agentId !== undefined && (agentHolds.get(agentId) ?? 0) > 0);
  const standingHeld = (agentId: string): boolean => (workspaceHolds.get(agentId) ?? 0) > 0;
  const holdKey = (counts: Map<string, number>, key: string): () => void => {
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return () => { const remaining = (counts.get(key) ?? 1) - 1; if (remaining <= 0) counts.delete(key); else counts.set(key, remaining); };
  };
  /** Awaits the first attempt under a workspace standing hold; on false, keeps the hold and retries until it lands. */
  const retryWorkspace = (agentId: string, work: () => Promise<boolean>): Promise<void> => {
    const release = holdKey(workspaceHolds, agentId);
    const attempt = async (): Promise<void> => {
      if (await work()) { release(); return; }
      if (!isClosed()) setTimeout(() => { if (!isClosed()) void attempt(); }, withdrawRetryMs).unref();
    };
    return attempt();
  };
  if (parts.files && parts.connectors) {
    const { files, log } = parts;
    parts.connectors.runtime.onSandboxChange(() => {
      if (isClosed()) return;
      for (const [agentId, one] of agents) {
        if (!one.zoneChanged()) continue;
        // Take the hold synchronously before a dispatch or an approval can observe the new zone.
        void retryWorkspace(agentId, async () => {
          const closed = await closeSessions(files.browser, agentId, log);
          const cancelled = await cancelCommandApprovals({ actions: files.actions, log }, agentId, "policy-changed", [],
            (row, reason) => one.closeFilesOff(row, reason), "browser");
          return await withdrawZoneAccess({ actions: files.actions, log }, agentId) && cancelled && closed;
        });
      }
    });
  }
  const connectorFence = (entry: HostEntry, one: HostAgent, changed?: boolean, hadConnectors = false): Promise<void> =>
    parts.files === undefined || (!hadConnectors && !one.hasConnectors()) ? Promise.resolve() : retryWorkspace(entry.agent.agentId, async () => {
      const policy = entry.agent.approvalPolicy;
      const keep = !changed && policy.mode === "asker" && policy.connectorWorkspaceApproval === "conversation";
      const closed = changed === false || await closeSessions(parts.files?.browser, entry.agent.agentId);
      return await withdrawConnectorFence(entry.agent.agentId, keep ? connectorThreadKeys : []) && closed;
    });
  /** The hold is already set when this returns; it is released when `work` succeeds, which is retried until it does. */
  const retryHold = (release: () => void, work: () => Promise<void>): void => {
    const run = (): void => {
      void work().then(release, (error: unknown) => {
        parts.log({ event: "workspace-standing-withdraw-failed", errorClass: classifyError(error).log["errorClass"] ?? "Error" });
        if (!isClosed()) setTimeout(run, withdrawRetryMs).unref();
      });
    };
    run();
  };
  const holdWhile = (registrationId: string, work: () => Promise<void>): void => { retryHold(holdKey(holds, registrationId), work); };
  const holdAgent = (agentId: string, work: () => Promise<void>): void => { retryHold(holdKey(agentHolds, agentId), work); };
  const holdAll = (work: () => Promise<void>): void => {
    allHolds += 1;
    retryHold(() => { allHolds -= 1; }, work);
  };
  const withdrawn = (one: WithdrawnStanding, reason: StaleRules["reason"], connector: string, toolId?: string): void => {
    parts.log({ event: "workspace-standing-withdrawn", agentId: one.agentId, roomId: one.roomId, ...(one.threadId === undefined ? {} : { threadId: one.threadId }), standingApprovalId: one.standingId, scope: one.scope, reason,
      subject_kind: "connector-tool", connector, ...(toolId === undefined ? {} : { tool: toolId }) });
  };
  const reconcileNow = (agentId?: string): Promise<number> => connectorStore === undefined || parts.connectors === undefined ? Promise.resolve(0)
    : reconcileConnectorRules({ store: connectorStore, signIn: parts.signIn, runtime: parts.connectors.runtime, listedOf: (id) => agents.get(id)?.listedTools() ?? [], agentId, log: parts.log });
  // A personal tool has one subject per binding. Compare each rule to the old tool with
  // its requester's current binding so a class change cannot revive the rule later.
  const withdrawPersonal = async (tool: SubjectParts, reason: StaleRules["reason"], agentId?: string) => {
    const ended: WithdrawnStanding[] = [];
    if (!connectorStore) return ended;
    for (const rule of await connectorStore.activeConnectorRules(agentId)) {
      if (rule.registrationId !== tool.registrationId) continue;
      const tokenId = await parts.signIn?.held({ registrationId: tool.registrationId, userId: rule.requesterUserId, agentId: rule.agentId });
      if (tokenId && rule.subjectKey !== connectorSubjectKey(tool, tokenId)) continue;
      const removed = await connectorStore.withdrawStandingById(rule.standingId, tokenId ? reason : "credential-changed");
      if (removed) ended.push(removed);
    }
    return ended;
  };
  const reconcile = (agentId?: string): void => {
    if (connectorStore === undefined || parts.connectors === undefined) return;
    if (agentId === undefined) holdAll(async () => { await reconcileNow(); });
    else holdAgent(agentId, async () => { await reconcileNow(agentId); });
  };
  /**
   * Connector tools taken off an agent (an edit, a stop, or leaving the registry): each one's rules for that agent end
   * for good, held and retried until Postgres has it. The agent and subject key are taken now, so a tool ticked again
   * before the write lands still loses its old rule. A tool the operator's file no longer names ends every connector
   * rule of the agent while the file cannot be read, or the agent's full check when it can.
   */
  const withdrawRemoved = (agentId: string, toolIds: readonly string[]): void => {
    if (connectorStore === undefined || toolIds.length === 0) return;
    let unmapped = false;
    for (const toolId of toolIds) {
      const tool = parts.connectors?.runtime.toolSubject(toolId);
      if (tool === undefined) { unmapped = true; continue; }
      holdWhile(tool.registrationId, async () => {
        const ended = tool.credentialMode === "personal" ? await withdrawPersonal(tool, "tool-changed", agentId)
          : await connectorStore.withdrawStandingBySubject({ agentId, kind: "connector-tool", subjectKey: connectorSubjectKey(tool) }, "tool-changed");
        for (const one of ended) parts.log({ event: "workspace-standing-withdrawn", agentId, roomId: one.roomId, ...(one.threadId === undefined ? {} : { threadId: one.threadId }), standingApprovalId: one.standingId, scope: one.scope, reason: "tool-changed", ...connectorFields(tool) });
      });
    }
    if (!unmapped) return;
    const readable = parts.connectors?.runtime.registryReadable() === true;
    holdAgent(agentId, async () => {
      if (readable) { await reconcileNow(agentId); return; }
      const ended = await connectorStore.withdrawAgentStanding(agentId, "tool-changed", "connector-tool");
      for (const one of ended) parts.log({ event: "workspace-standing-withdrawn", agentId, roomId: one.roomId, ...(one.threadId === undefined ? {} : { threadId: one.threadId }), standingApprovalId: one.standingId, scope: one.scope, reason: "tool-changed", subject_kind: "connector-tool" });
    });
  };
  const connectorRules = connectorStore === undefined ? undefined : { held, withdrawRemoved, reconcile: (agentId: string) => { reconcile(agentId); } };
  if (connectorStore !== undefined && parts.connectors !== undefined) {
    const runtime = parts.connectors.runtime;
    runtime.onRegistry((before: ReadonlyMap<string, RegistrationState>, after: ReadonlyMap<string, RegistrationState>) => {
      let stale: StaleRules[];
      try { stale = staleRules(before, after); }
      catch (error) {
        // Unreadable as a diff: every rule is held until a full check of the rules lands.
        parts.log({ event: "workspace-standing-withdraw-failed", errorClass: classifyError(error).log["errorClass"] ?? "Error" });
        holdAll(async () => { await reconcileNow(); });
        return;
      }
      for (const one of stale) {
        holdWhile(one.registrationId, async () => {
          const ended = one.personal ? await withdrawPersonal(one.personal, one.reason)
            : one.subjectKey === undefined ? await connectorStore.withdrawConnectorStanding({ registrationId: one.registrationId }, one.reason)
            : await connectorStore.withdrawStandingBySubject({ kind: "connector-tool", subjectKey: one.subjectKey }, one.reason);
          for (const rule of ended) withdrawn(rule, one.reason, one.connector, one.toolId);
        });
      }
      reconcile();
    });
    // A seeded credential that changed behind its reference: its shared rules end now (ADR 0072), held until they do.
    runtime.onCredentialChanged((registrationId, connector) => {
      holdWhile(registrationId, async () => {
        for (const rule of await connectorStore.withdrawConnectorStanding({ registrationId }, "credential-changed")) withdrawn(rule, "credential-changed", connector);
      });
    });
  }
  const add = async (entry: HostEntry, secret: Secret, paused = false): Promise<HostAgent> => {
    if (!paused) await pruneStanding(entry);
    const one = await hostAgent({ ...parts, store: stateFence.forPresence(entry.agent.agentId), agentUsers, entries, connectorRules, standingHeld }, entry, secret);
    agents.set(entry.agent.agentId, one); presences.set(entry.agent.agentId, one.presence); built.push(one);
    if (!paused) {
      await filesOff(entry, one);
      await connectorFence(entry, one);
    } else await commandsOff(entry, one);
    return one;
  };
  // At a reload, an agent that cannot start stops alone; at start-up the failure ends the host (main.ts).
  const restart = (one: HostAgent): Promise<void> => one.presence.start().catch((error: unknown) => {
    parts.log({ event: "token-agent-start-failed", agentId: one.presence.current().agentId, error: error instanceof Error ? error.name : "unknown" });
    one.presence.stop("start-failed");
  });

  const apply = async (raw: unknown, retire: ReadonlySet<string>, settled: Settled, pause?: ReadonlySet<string>): Promise<ReloadOutcome> => {
    let next: Registry;
    try { next = parseRegistry(raw); } catch { return { outcome: "refused", reason: "invalid" }; }
    const refused = (reason: Extract<ReloadOutcome, { outcome: "refused" }>["reason"]): ReloadOutcome => ({ outcome: "refused", version: next.version, reason });
    if (isClosed()) return refused("stopping");
    if (next.version < current.version) return refused("version-regressed");
    if (JSON.stringify(next.host) !== JSON.stringify(current.host)) return refused("host-settings-changed");
    if (next.agents.some((entry) => entry.agent.behaviour.team !== parts.team.name)) return refused("team-mismatch");
    const was = new Map(current.agents.map((entry) => [entry.agent.agentId, entry]));
    for (const entry of next.agents) {
      const old = was.get(entry.agent.agentId);
      if (old !== undefined && (old.agent.userId !== entry.agent.userId || old.agent.username !== entry.agent.username || old.agent.behaviour.team !== entry.agent.behaviour.team || old.tokenFile !== entry.tokenFile)) return refused("identity-changed");
    }
    // An entry the engine admitted before is checked with that admission (admitted-entries.ts), so a connector tool
    // withdrawn since then withholds that tool and never refuses the whole registry.
    if (next.agents.some((entry) => parts.refusal(entry) !== undefined)) return refused("spec-refused");
    // A retirement that could not be recorded stops the presence and keeps the entry, including its files and approvals.
    const effectivePause = pause ?? pausedIds;
    for (const agentId of effectivePause) {
      pausedIds.add(agentId);
      const one = agents.get(agentId);
      if (one !== undefined && !one.presence.state.stopped) one.presence.stop("retired-store-unavailable");
    }
    // The same registry again: a pause only stops the presence, and a retirement is only tried again. Neither walks
    // the update path, so a pause does not withdraw files or connector approvals.
    if (JSON.stringify(next) === JSON.stringify(current) && (retire.size > 0 || effectivePause.size > 0)) {
      if (pause !== undefined) { pausedIds.clear(); for (const id of pause) pausedIds.add(id); }
      return { outcome: "applied", version: next.version, started: 0, stopped: 0, updated: 0, ...(retire.size > 0 ? settle(retire, settled) : {}) };
    }
    // Every token a starting agent needs is read before anything changes.
    const running = next.agents.map(effective);
    const starting = running.filter((entry) => agentRefusal(entry.agent) === undefined && !effectivePause.has(entry.agent.agentId) && agents.get(entry.agent.agentId)?.presence.state.stopped !== false);
    const secrets = new Map<string, Secret>();
    try { for (const entry of starting) secrets.set(entry.agent.agentId, token(entry)); } catch { return refused("token-unreadable"); }
    current = next;
    if (pause !== undefined) { pausedIds.clear(); for (const id of pause) pausedIds.add(id); }
    const ids = new Set(next.agents.map((entry) => entry.agent.agentId));
    // Every entry that runs now is admitted as it is: an unchanged one keeps its admission, a changed one has a new one.
    parts.admissions?.keep(ids);
    for (const entry of next.agents) parts.admissions?.admit(entry);
    // A retiring agent closes now; its drain is waited for by its settlement, never by this reload.
    const draining: Promise<void>[] = [];
    let [stopped, updated] = [0, 0];
    const wait = (agentId: string, one: HostAgent): void => { if (!retire.has(agentId)) draining.push(one.presence.finished); };
    const drain = (agentId: string, one: HostAgent): void => { stopped += 1; wait(agentId, one); };
    const removedAgents: [string, HostAgent][] = [];
    for (const [agentId, one] of agents) {
      if (ids.has(agentId)) continue;
      withdrawRemoved(agentId, one.listedTools().filter(isConnectorToolId));
      agents.delete(agentId); presences.delete(agentId);
      if (retire.has(agentId)) left.set(agentId, one);
      else removedAgents.push([agentId, one]);
      if (one.presence.state.stopped) { wait(agentId, one); continue; }
      one.presence.stop("removed");
      drain(agentId, one);
    }
    for (const entry of running) {
      const one = agents.get(entry.agent.agentId);
      if (one === undefined) continue;
      const previous = was.get(entry.agent.agentId);
      const policyChanged = JSON.stringify(previous?.agent.approvalPolicy) !== JSON.stringify(entry.agent.approvalPolicy);
      if (one.presence.state.stopped) {
        if (effectivePause.has(entry.agent.agentId)) { await commandsOff(entry, one); wait(entry.agent.agentId, one); continue; }
        const kept = new Set(entry.agent.status === "active" ? entry.profile?.tools ?? defaultRegistryTools : []);
        withdrawRemoved(entry.agent.agentId, one.listedTools().filter((id) => isConnectorToolId(id) && !kept.has(id)));
        if (policyChanged) await pruneStanding(entry);
        await filesOff(entry, one);
        await connectorFence(entry, one, true);
        wait(entry.agent.agentId, one);
        continue;
      }
      const hadConnectors = one.hasConnectors();
      one.update(entry);
      one.toolHealth();
      // Unticked: the entry is in place first, so a turn that checks again sees Files off (approval.ts).
      await filesOff(entry, one);
      await connectorFence(entry, one, JSON.stringify(previous) !== JSON.stringify(entry), hadConnectors);
      // The new policy is in place before the prune starts: a standing rule committed before the prune is ended by it,
      // and a turn that writes one later sees the new policy, or the changed epoch, when it checks again (approval.ts).
      if (policyChanged) await pruneStanding(entry);
      // Read again: the update may have stopped it.
      const now = one.presence.state;
      if (now.stopped) drain(entry.agent.agentId, one);
      else updated += 1;
    }
    await Promise.all(draining);
    for (const [agentId, one] of removedAgents) await retryWorkspace(agentId, () => agents.has(agentId) ? Promise.resolve(true) : endRemovedApprovals(agentId, one));
    // Checked again before each start: a stop that came while this reload drained ends it here.
    let started = 0;
    for (const entry of starting) {
      if (isClosed()) break;
      // Past the commit, an agent that cannot be built (its partition's tables on a database blip) stays out alone, as
      // one that cannot start does: the reload still applies, so a thrown apply always means nothing changed. `add`
      // registers it only once built, and nothing after that throws; the next reload, which still lists it, tries again.
      let one: HostAgent;
      try { one = await add(entry, secrets.get(entry.agent.agentId) ?? token(entry)); } catch (error) {
        parts.log({ event: "token-agent-start-failed", agentId: entry.agent.agentId, error: error instanceof Error ? error.name : "unknown" });
        continue;
      }
      // Built while the host began to stop: stopped at once, never started, so the host's end does not wait for it.
      if (isClosed()) { one.presence.stop("signal"); break; }
      await restart(one);
      one.toolHealth();
      started += 1;
    }
    return { outcome: "applied", version: next.version, started, stopped, updated, ...settle(retire, settled) };
  };
  // A retired agent's token ends once nothing it counted is in flight, whether it left the registry or stays stopped
  // in it: each settles in the background (retire.ts), so the next reload never waits for one, and `settled` hears it.
  const settle = (retire: ReadonlySet<string>, settled: Settled): { retiring?: number } => {
    if (retire.size === 0) return {};
    for (const agentId of retire) {
      const one = agents.get(agentId) ?? left.get(agentId);
      withdrawRemoved(agentId, one?.listedTools().filter(isConnectorToolId) ?? []);
      retiring.settle(agentId, one === undefined ? undefined : {
        presence: one.presence,
        revoke: (signal) => one.revoke(signal),
        withdrawApprovals: () => endRemovedApprovals(agentId, one),
        ...parts.retiring?.(agentId, one.revokeCheck),
      }, (outcome) => { if (outcome.outcome === "released" && left.get(agentId) === one) left.delete(agentId); settled?.(outcome); });
    }
    return { retiring: retire.size };
  };

  const reloadWith = (raw: unknown, via: "signal" | "request" | "source" | "routes", retire: ReadonlySet<string> = new Set(), settled?: Settled, pause?: ReadonlySet<string>): Promise<ReloadOutcome> => {
    const run = reloading.then(() => apply(raw, retire, settled, pause)).then((outcome) => {
      parts.log({ event: "token-agent-reload", via, ...outcome });
      return outcome;
    });
    reloading = run.catch(() => undefined);
    return run;
  };

  return {
    presences, entries, agentUsers, tokenState: { setTokenState: stateFence.setTokenState },
    /** The registry the host runs now: what a reload asked for once it began to stop is judged against (ingress.ts registryRequest). */
    registry: (): Registry => current,
    /** Up and running a registry that lists no agent, drafts and disabled ones included: what /healthz's noAgentYet reads (main.ts). */
    empty: (): boolean => !closed && current.agents.length === 0,
    /** Builds every agent of the starting registry, one at a time: each one's tables gain their agent column in turn. */
    async build(): Promise<void> {
      if ([...registry.agents, ...leaving].some((entry) => entry.agent.behaviour.team !== parts.team.name)) throw new Error("token-agent-team-mismatch");
      if (registry.agents.some((entry) => parts.refusal(entry) !== undefined)) throw new Error("token-agent-spec-refused");
      for (const entry of registry.agents) parts.admissions?.admit(entry);
      for (const entry of registry.agents) await add(effective(entry), token(entry), pausedIds.has(entry.agent.agentId));
      // Retired before the start: built only so their retirement settles, never listening or routed.
      for (const entry of leaving) { const one = await hostAgent({ ...parts, store: stateFence.forPresence(entry.agent.agentId), agentUsers, entries, connectorRules, standingHeld }, entry, token(entry)); left.set(entry.agent.agentId, one); built.push(one); }
    },
    /**
     * After build and the ownership fence, before the relay route serves or any agent listens (main.ts), on the shared
     * card table whether files, connector cards or both are on: every approved card whose call had not finished when the
     * service stopped is closed as interrupted, logged with ids only (and a connector card's subject, connector and
     * tool), and its card says so. Nothing runs; the person asks again for a new card. When workspace files are on, any
     * room-save or computer standing rule and any open file or command card belonging to an agent absent from the live
     * registry (removed while down) is also withdrawn or cancelled for good. A connector call that needed no
     * card and was still `executing` is marked `unknown` (ADR 0072 P3). Then every active connector standing rule is
     * checked against the operator's file and each agent's tool list, so a change made while the engine was down ends
     * the rules it should; a database failure here stops the start.
     */
    async recoverInterrupted(): Promise<void> {
      const store = parts.files?.actions ?? connectorStore;
      if (store === undefined) return;
      const rows = await store.sweepInterrupted();
      await Promise.all(rows.map((row) => {
        const tool = row.subjectKind === "connector-tool" ? parts.connectors?.runtime.toolSubject(row.toolName) : undefined;
        parts.log({ event: "workspace-approval-interrupted", agentId: row.agentId, roomId: row.roomId, threadId: row.threadId, replyId: row.replyId, actionId: row.actionId,
          ...(row.subjectKind === "connector-tool" ? { subject_kind: "connector-tool", ...(tool === undefined ? {} : { connector: tool.connector, tool: row.toolName }) } : {}) });
        return (agents.get(row.agentId) ?? left.get(row.agentId))?.closeInterrupted(row) ?? Promise.resolve();
      }));
      if (parts.files !== undefined) {
        const { actions, commands } = parts.files;
        for (const id of await actions.removedInternetAgents([...agents.keys()])) {
          await retryWorkspace(id, () => agents.has(id) ? Promise.resolve(true) : revokeRemoved({ actions, log: parts.log }, id, commands));
        }
        const keepIds = [...agents.keys(), ...left.keys()];
        for (const rule of await parts.files.actions.withdrawRemovedAgentsStanding(keepIds)) {
          parts.log({ event: "workspace-standing-withdrawn", agentId: rule.agentId, roomId: rule.roomId, ...(rule.threadId === undefined ? {} : { threadId: rule.threadId }), standingApprovalId: rule.standingId, scope: rule.scope, ...(rule.kind === "room-save" ? {} : { kind: rule.kind }), reason: "tool-changed" });
        }
        for (const row of await parts.files.actions.cancelPendingRemoved(keepIds)) {
          parts.log({ event: "workspace-approval-cancelled", agentId: row.agentId, roomId: row.roomId, threadId: row.threadId, replyId: row.replyId, actionId: row.actionId, reason: row.subjectKind === "browser" ? "browser-disabled" : row.subjectKind === "command" ? "commands-disabled" : "files-disabled" });
        }
      }
      if (connectorStore === undefined) return;
      for (const row of await connectorStore.sweepUncardedExecuting()) {
        const tool = parts.connectors?.runtime.toolSubject(row.toolName);
        parts.log({ event: "workspace-action-unknown", agentId: row.agentId, roomId: row.roomId, threadId: row.threadId, actionId: row.actionId, subject_kind: "connector-tool",
          ...(tool === undefined ? {} : { connector: tool.connector, tool: row.toolName }) });
      }
      await reconcileNow();
    },
    // Each agent's withheld connector tools are logged once at start-up, before any answer asks (connector-tool-withheld).
    start: async (): Promise<void> => {
      await Promise.all([...agents.values()].map(async (one) => {
        if (pausedIds.has(one.presence.current().agentId)) one.presence.stop("retired-store-unavailable");
        else await one.presence.start();
      }));
      for (const one of agents.values()) one.toolHealth();
    },
    /** Applies a new registry whole, or refuses it whole, one reload at a time; logs a fixed-code line either way. */
    reload: reloadWith,
    /**
     * The model routes changed (main.ts): agents on the routes `affected` names build their Mastra agent again for their
     * next turn, and the registry now is applied again, so an agent whose route went away stops alone and one whose
     * route came back starts. The file registry's own source; the Agents page's source judges its entries itself.
     */
    reapply(affected: (entry: HostEntry) => boolean): Promise<ReloadOutcome> {
      for (const entry of current.agents) if (affected(entry)) agents.get(entry.agent.agentId)?.rebuild();
      return reloadWith(current, "routes");
    },
    /** Agents on changed model routes build their Mastra agent again for their next turn, with no other change. */
    rebuild(affected: (entry: HostEntry) => boolean): void {
      for (const entry of current.agents) if (affected(entry)) agents.get(entry.agent.agentId)?.rebuild();
    },
    /** Stops every agent, and aborts the token calls of each settlement in flight: those stay pending for the next start. */
    stop(reason: string): void { closed = true; for (const one of agents.values()) one.presence.stop(reason); retiring.stop(); },
    /** A thumbs click for one of the agents this host runs now. */
    vote: (event: VoteEvent): Promise<VoteOutcome> => agents.get(event.agentId)?.vote(event) ?? Promise.resolve({ outcome: "refused", reason: "unknown-answer" }),
    /** An Undo click on a channel lesson note for one of the agents this host runs now (ADR 0084). */
    lessonUndo: (event: LessonUndoEvent): Promise<LessonUndoOutcome> => agents.get(event.agentId)?.lessonUndo(event) ?? Promise.resolve({ outcome: "refused", reason: "unknown-answer" }),
    /** An approval card's click for one of the agents this host runs now (approval.ts). */
    approve: (event: ApprovalEvent): Promise<ApprovalOutcome> => agents.get(event.agentId)?.approve(event) ?? Promise.resolve({ outcome: "refused", reason: "unknown-approval" }),
    /** Replaces a card of one of the agents this host runs now; refused for any other (personal-signin.ts). */
    updateCard: (agentId: string, card: { messageId: string; roomId: string; msg: string; blocks: Block[]; final: boolean }): Promise<void> =>
      agents.get(agentId)?.updateCard(card) ?? Promise.reject(new Error("unknown-agent")),
    /** Settles once no agent runs and no retirement settles; an agent a reload starts meanwhile keeps the host up. */
    async finished(): Promise<void> {
      for (;;) {
        const now = [...agents.values()];
        await Promise.all(now.map((one) => one.presence.finished));
        await reloading;
        if ([...agents.values()].every((one) => now.includes(one))) return retiring.idle();
      }
    },
    /** Every agent ever built, to flush their usage at the end. */
    built: (): readonly HostAgent[] => built,
    /** One running agent's connector tool health now (logged on change), or undefined for an agent this host does not run. */
    toolHealth: (agentId: string): AgentToolHealth | undefined => agents.get(agentId)?.toolHealth(),
    /** How far one running agent's files reach now, or undefined for an agent this host does not run. */
    browserState: (agentId: string) => {
      const one = agents.get(agentId);
      return one?.presence.state.stopped ? undefined : one?.browserState();
    },
    connectorAccess: (agentId: string) => {
      const one = agents.get(agentId);
      if (!one || one.presence.state.stopped) return undefined;
      const connectors = one.hasConnectors(), connectorSandbox = one.connectorSandbox();
      return { connectors, connectorSandbox, ...(connectors && !connectorSandbox && { connectorBlock: one.connectorBlock() }) };
    },
    filesReach: (agentId: string): FilesReach | undefined => agents.get(agentId)?.filesReach(),
    /** Effective tool, file, command, and acting-connector summary for one entry's status check (ADR 0076). */
    statusAgent: (entry: HostEntry): { toolsActive: number; withheld: readonly WithheldTool[]; files: FilesReach; commandsPolicy: ReturnType<typeof commandsSelf>; connectorActions: boolean } => {
      if (entry.agent.status !== "active") return { toolsActive: 0, withheld: [], files: "none", commandsPolicy: undefined, connectorActions: false };
      const one = agents.get(entry.agent.agentId);
      if (one?.presence.state.listening === true) {
        const withheld = one.toolHealth().withheld;
        return { toolsActive: one.activeTools(withheld), withheld, files: one.filesReach(), commandsPolicy: one.commandsPolicy(), connectorActions: one.connectorActions() };
      }
      const tools = entry.profile?.tools ?? defaultRegistryTools;
      const withheld = withheldTools(parts.connectors, tools, parts.admissions?.for(entry)?.admittedConnectorTools, parts.team.offlineHeld);
      let builtIn = 0;
      try { builtIn = parts.spec(entry).capabilities.tools.length; } catch { /* unbuilt entry falls back to 0 */ }
      const toolsActive = builtIn + Math.max(0, tools.filter(isConnectorToolId).length - withheld.filter((one) => one.reason !== "not-available-offline").length);
      return { toolsActive, withheld, files: "none", commandsPolicy: undefined, connectorActions: false };
    },
  };
}

/**
 * One agent on /healthz: while it listens, the bot user id the engine holds its token for; no tool id and no connector
 * name, only counts and fixed reason codes, and how far its files reach.
 */
export interface AgentHealth { agentId: string; botUserId?: string; listening: boolean; tokenState: string; tools: "ok" | "degraded"; withheld: number; skillsUnavailable?: number; reasons: string[]; files?: FilesReach; browser?: BrowserHealth }

/** What /healthz reads of one presence: its bot, whether that agent listens, and its token state. A refused one (`off`) does not answer. */
interface HealthPresence { state: { listening: boolean; off?: boolean; tokenState: string }; current(): { userId: string } }

/**
 * /healthz: up while any agent listens, with each agent's id, the bot user id it holds that agent's token for, shown only
 * while that agent listens: its token confirmed that id on /api/v1/me before it listened (presence.ts; a claimed agent's
 * at claim too, token-claim.ts), while a stopped agent's record may name one its token never proved. Then whether it
 * listens and its token state, and where askers' roles come from (relay-roles.ts). A failing relay lookup shows here
 * but keeps 200: the engine stays up meanwhile. With the host's model routes (route-health.ts), each route's state
 * too, and `ok`: a route whose key the provider
 * refuses shows `unavailable` and keeps 200 while another route is up; with every route unavailable it is 503. An
 * agent answering without a withheld connector tool is `degraded`, with how many and the fixed reasons, and the engine
 * `status` says whether any is; that keeps 200 too, since a restart cannot bring a withheld tool back. With `filesReach`,
 * each agent also says how far its files reach now: `none`, `thread` or `room` (ADR 0070). `connectorActions` is this
 * host's TOKEN_AGENT_CONNECTOR_ACTIONS setting, required from the caller, with no tool id and no connector name. It is
 * separate from an agent's about_me `connectorActions`, which is true only when `connectors.acts()` says a tool open
 * on that agent may change something. With `noAgentYet` (main.ts: admin agents on, and no agent, held one or retirement
 * yet), the host is up and waiting for its first agent, not down: `noAgentYet: true`, and 200 as a listening one would be.
 */
export function hostHealth<P extends HealthPresence>(presences: ReadonlyMap<string, P>, roles: { health(): RoleHealth }, routes: readonly RouteStatus[], toolHealth: (agentId: string) => AgentToolHealth | undefined, filesReach: ((agentId: string) => FilesReach | undefined) | undefined, connectorActions: boolean, browserOf?: (agentId: string) => BrowserState | undefined, noAgentYet = false): { status: number; body: { listening: boolean; status: "ok" | "degraded"; agents: AgentHealth[]; connectorActions: boolean; noAgentYet?: true; ok?: boolean; routes?: RouteStatus[] } & RoleHealth } {
  const agents = [...presences].map(([agentId, presence]): AgentHealth => {
    const { withheld = [], skillsUnavailable } = toolHealth(agentId) ?? {};
    const files = filesReach?.(agentId), browser = browserOf?.(agentId);
    const answers = presence.state.listening && presence.state.off !== true;
    return { agentId, ...(answers ? { botUserId: presence.current().userId } : {}), listening: answers, tokenState: presence.state.tokenState, tools: withheld.length === 0 && !skillsUnavailable ? "ok" : "degraded", withheld: withheld.length, ...(skillsUnavailable && { skillsUnavailable }), reasons: [...new Set(withheld.map((one) => one.reason))].sort(), ...(files === undefined ? {} : { files }), ...(browser && { browser: browserHealth(browser) }) };
  });
  const listening = agents.some((agent) => agent.listening);
  const up = listening || (noAgentYet && agents.length === 0);
  const status = agents.some((agent) => agent.tools === "degraded") ? "degraded" as const : "ok" as const;
  const waiting = up && !listening ? { noAgentYet: true as const } : {};
  if (routes.length === 0) return { status: up ? 200 : 503, body: { listening, status, connectorActions, ...waiting, agents, ...roles.health() } };
  const ok = up && routes.some((route) => route.state === "available");
  return { status: ok ? 200 : 503, body: { listening, status, connectorActions, ...waiting, ok, agents, routes: routes.map((route) => ({ ...route })), ...roles.health() } };
}
