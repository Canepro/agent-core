import { blockedZoneTools, zoneCheck, zoneTools } from "../connectors/zones.ts";
import { browserState, type BrowserStatus } from "../workspace/browser-state.ts";
import type { ConnectorRuntimeSetup } from "../connectors/runtime.ts";
import { connectorDefinitionsUploader } from "../seats/definitions-upload.ts";
import { seatToolRefusal } from "../seats/manifest.ts";
import { type AgentRecord110, MAX_TOOLS } from "../seats/record.ts";
import { CONNECTOR_RECORD_ADVICE, connectorZoneAdvice, type ConnectorRecordRefusal, previousVersionNotice, WITHHELD_TOOL_ADVICE, WORKSPACE_BROWSER_DISABLED, WORKSPACE_COMMANDS_DISABLED, WORKSPACE_COMMANDS_OVER_CEILING, WORKSPACE_FILES_DISABLED } from "../seats/tool-refusals.ts";
import type { AdmittedEntryState } from "./admitted-entries.ts";
import { negotiateReportVersion, REFUSED_CLAIM_REASONS, reportsAtLeast as atLeast, SEAT_REPORT_VERSIONS_NEEDING_SETUP, type SeatReportContractVersion, toolEntry } from "./page-report-contract.ts";
import { type HeadState, type SeatRecordClient, SeatReportRefusedError, SeatTransportError } from "../seats/transport.ts";
import { skillUnion, type Team } from "../team.ts";
import { type Computer, computerOf, credentialGroups, type GitHubMode, workspaceBrowserTool, workspaceCommandsTool, workspaceCommandsUnaskedTool, workspaceFilesTool } from "../tools/catalogue.ts";
import { type TokenConnectors, type WithheldTool, withheldTools } from "./connectors.ts";
import type { HostEntry, Registry } from "./model.ts";
import { engineSkills, entryDefects, entrySkills, type ReachSettings, SKILL_REFUSED, skillsGone } from "./spec.ts";
import type { InternetCeiling } from "../workspace/config.ts";
import { hostInternetMode } from "../workspace/internet-state.ts";
import { capRouteIds, DEFAULT_MAX_MODEL_ROUTES, DEFAULT_MAX_PLACES, fitReport, HARD_MAX_PLACES, LEGACY_REPORT_BYTES, LEGACY_REPORT_SEATS, type RefusedClaim } from "./places.ts";
import { type HostWarning, pageUpdate, setupWarnings } from "./room-warnings.ts";
import type { HostSnapshot } from "./registry-source.ts";
import type { RouteDownReason, RouteStatus } from "./route-health.ts";
import type { SetupModelRoute } from "./routes.ts";

// What the Agents page source (page-source.ts) tells the page: the engine's
// report (page-report-contract.ts), built from each agent's
// last read and the host's state at the moment it is sent, and the one
// sender that posts it. Reports never overlap: a report asked for while one
// is on its way goes once that one has answered. Every acknowledgement, and
// every refusal that carries a version list, updates the offer. When it changes the version to
// send, one more report follows at once. Every report, that follow-up too,
// charges REPORT_MIN_INTERVAL_MS from the later of its start and the previous
// charge's end, so a negotiation pair holds the next report
// 2 * REPORT_MIN_INTERVAL_MS and the page sees at most ten a minute even when
// the offer keeps changing (Rocket.Chat refuses a thirteenth inside 60
// seconds); one asked for in that time goes once it has passed. A longer
// Retry-After from the transport holds every report until it has passed. With connectors (connectors.ts),
// the catalogue carries the tools the operator approves now, with their scope
// notes, and `setup` the connectors and zones as the runtime reads them; while
// the connector file cannot be read, a 1.6.0 report says its setup is
// unavailable, and an older one goes at 1.3.0, without `setup`, as the page
// has always received them, rather than claim there are none. From 1.6.0 a
// running seat also says which of its connector tools are withheld now and
// why, and the catalogue keeps a withheld tool the operator still approves, so
// the page keeps an admin's choice of it. From 1.7.0 `setup` also says
// `connectorActions`, whether this host's connector actions are on, including
// when there is no connectors file; a 1.5.0 or 1.6.0 report omits that field.
// From 1.8.0 the report also carries capacity, and seatsTruncated when a
// degraded send had to leave claimed seats out. Older offers never see those.
// After a report with `setup`, each advertised connector listing the page has
// not stored goes up in chunks (service/seats/definitions-upload.ts), so its
// tool picker shows every approved definition.

/** A newer published save that failed validation while the agent kept running on its last good revision (ADR 0083). */
export interface RejectedSave {
  readonly version: number;
  readonly reason: string;
  readonly entry?: HostEntry | undefined;
  readonly record?: AgentRecord110 | undefined;
}

/** One agent as the page source last read it. */
export type Seen =
  | { kind: "live"; entry: HostEntry; version: number; record?: AgentRecord110 | undefined; admitted?: AdmittedEntryState | undefined; held?: "retired-store-unavailable" | undefined; rejectedSave?: RejectedSave | undefined }
  /**
   * `entry` when the record read whole and only the host's check refused it, so a change of routes can judge it again;
   * `admitted` when that version ran before, so it runs as it was admitted once its route is back. `offLine` when that
   * check refused it: the agent then listens only to tell each asker it is off (presence.ts offAnswer).
   */
  | { kind: "refused"; reason: string; version: number; entry?: HostEntry | undefined; admitted?: AdmittedEntryState | undefined; offLine?: true | undefined }
  | { kind: "absent" }
  | { kind: "retired"; version: number; operationId?: string | undefined; releasedAt?: string | undefined };

export interface PageReportOptions {
  bindings: Registry;
  engineId: string;
  workspaceId: string;
  team: Team;
  githubMode: GitHubMode;
  /** The configured routes, or how to read them now (model-routes.ts); the catalogue names only those available now. */
  modelRoutes: readonly string[] | (() => readonly string[]);
  /**
   * Each route's state now (route-health.ts routeStatus), read at each report: a route whose key is refused or whose
   * key ceiling pauses every answer leaves the catalogue, keeps its Engine Setup row, and leaves no seat ready.
   */
  modelRouteStatus?: (() => readonly RouteStatus[]) | undefined;
  /** Each configured route's Engine Setup row (routes.ts setupModelRoute), read at each report; 1.4.0 and later carry it as `setup.modelRoutes`. */
  modelRouteSetup?: (() => readonly SetupModelRoute[]) | undefined;
  /**
   * The route a seat's agent runs on (model-routes.ts routeIdOf). Set, a seat is unavailable only while its own route is
   * down; unset, every seat is while every configured route is.
   */
  seatRoute?: ((entry: HostEntry) => string | undefined) | undefined;
  connectors?: TokenConnectors | undefined;
  /**
   * Whether connector actions are on for this host (`TOKEN_AGENT_CONNECTOR_ACTIONS`). The host passes it even when
   * there is no connectors file, so a 1.7.0 report still says so. When it is absent, the report says they are off.
   */
  connectorActions?: boolean | undefined;
  /**
   * Whether the host keeps agent files (main.ts, as spec.ts SpecSettings): only then does the catalogue and every seat
   * offer the Files switch (`workspace_files`), so the page never shows a tick box the host cannot honour.
   */
  filesEnabled?: boolean | undefined;
  /**
   * Whether the host runs commands (main.ts: a sandbox runner as well as agent files). Only then, and up to the
   * operator's `pageComputer`, does the page offer the command switches (ADR 0082).
   */
  commandsEnabled?: boolean | undefined;
  /** The most internet any agent's commands may have here (workspace/config.ts), for who turns a skill's need on. */
  internet?: InternetCeiling | undefined;
  /**
   * Whether the runner's signed doctor last answered that its browser renders pages (main.ts, workspace/browser.ts):
   * absent with no runner. Only while it says so, and the operator's `pageBrowser` is `allow`, does the page offer
   * the browser switch (ADR 0082).
   */
  browserRunner?: BrowserStatus | undefined;
  browserAvailable?: (() => boolean) | undefined;
  /**
   * The negotiated byte and row caps, and which degrade rotation to use. Absent, the legacy caps apply. A contract
   * below 1.8.0 still clamps bytes to 256 KiB and seats to 256, even when a saved peer is larger.
   */
  reportCaps?: (() => { maxBytes: number; maxSeats: number; rotation: number }) | undefined;
  /** The fitted report, so the caller can remember which release-complete rows this post carried. */
  onBuilt?: ((report: { seats: readonly { seatId?: string | undefined; removal?: { state?: string | undefined } | undefined }[] }) => void) | undefined;
  /** The live limit, including an administrator's changes between file reloads. */
  hostRooms?: () => { rooms: readonly string[] | undefined; locked: boolean };
  warnings?: () => readonly HostWarning[];
  /** Place totals for a 1.8.0 report. Absent fields use the defaults. */
  capacity?: (() => ReportCapacity) | undefined;
  /** Claims refused before binding, included on a 1.8.0 report and then cleared by the caller. */
  refusedClaims?: (() => readonly RefusedClaim[]) | undefined;
  /** Route ids bound to live seats, named first when the report has to drop routes to the peer's cap. */
  boundRoutes?: (() => readonly string[]) | undefined;
  /** The peer's route cap. Above it, the report names only this many routes and the caller hears `onRoutesCapped` once. */
  peerRouteCap?: (() => number | undefined) | undefined;
  onDegraded?: ((detail: { tier: number; bytes: number; rows: number }) => void) | undefined;
  onRoutesCapped?: ((configured: number, cap: number) => void) | undefined;
}

/** What a 1.8.0 report says about how many places this engine can run. */
export interface ReportCapacity {
  activePlaces: number;
  maxPlaces: number;
  dynamicPlaces: boolean;
  activeModelRoutes: number;
  maxModelRoutes: number;
  operatorMaxPlaces?: number | undefined;
  operatorMaxModelRoutes?: number | undefined;
  reportBytesLimit: number;
  reportSeatsLimit: number;
}

/** What a seat refused for listing Files on a host that keeps no agent files says; 1.3.0 and later only. */
export const workspaceFilesDisabledAdvice = "Files are turned off on this engine, so this agent cannot start with Files ticked; untick Files or ask the operator to turn agent files on.";

/** What a seat refused for its command ticks says (ADR 0082); 1.3.0 and later only. */
export const commandsAdvice: ReadonlyMap<string, string> = new Map([
  [WORKSPACE_COMMANDS_DISABLED, "Commands are turned off on this engine, so this agent cannot start with Commands ticked; untick Commands or ask the operator to turn commands on."],
  [WORKSPACE_COMMANDS_OVER_CEILING, "This engine allows commands only with a person's approval; untick Commands without asking or ask the operator to allow it."],
]);

/** The most a page agent's commands may be on this host now (ADR 0082): the operator's `pageComputer`, and off with no runner. */
export const commandCeiling = (options: Pick<PageReportOptions, "bindings" | "commandsEnabled">): Computer =>
  options.commandsEnabled === true ? options.bindings.pageComputer ?? "off" : "off";

/** Why a page agent's command ticks cannot run under `ceiling`, as a fixed seat reason, or undefined when they can. */
export function commandsRefusal(tools: readonly string[], ceiling: Computer): string | undefined {
  const asked = computerOf(tools);
  if (asked === "off") return undefined;
  if (ceiling === "off") return WORKSPACE_COMMANDS_DISABLED;
  return asked === "allow" && ceiling === "ask" ? WORKSPACE_COMMANDS_OVER_CEILING : undefined;
}

/** The browser's advice for a seat refused for its tick (ADR 0082); 1.3.0 and later only. */
export const browserAdvice = "The browser is turned off or not available on this engine, so this agent cannot start with Browser ticked; untick Browser or ask the operator to turn the browser on.";

/** A saved tick requires permission and a configured runner. A missing image affects only the live offer. */
export const browserCeiling = (options: Pick<PageReportOptions, "bindings" | "commandsEnabled">): "off" | "allow" =>
  options.commandsEnabled === true ? options.bindings.pageBrowser ?? "off" : "off";

/** Why a page agent's browser tick cannot run under `ceiling`, as a fixed seat reason, or undefined when it can. */
export const browserRefusal = (tools: readonly string[], ceiling: "off" | "allow"): string | undefined =>
  tools.includes(workspaceBrowserTool) && ceiling === "off" ? WORKSPACE_BROWSER_DISABLED : undefined;

/** Who can fix an agent refused for its setup: an administrator, by changing its record on the Agents page, or only whoever runs the server. */
export type RefusalFixer = "page" | "server";

/**
 * Who can fix each fixed code the host's check refuses a page agent's record with (page-source.ts verdict): the one
 * table the off line an asker reads (host.ts) and the advice beside a refusal (refusalAdvice) both follow. The server's
 * operator fixes its model setup: brings back a model route or its key, or prices a model. For a model with no price,
 * an administrator may instead pick another available model on the Agents page. Every other code is the record's own,
 * so an administrator fixes it on the Agents page; a code not listed here is too (refusalFixedBy).
 */
export const REFUSAL_FIXED_BY = Object.freeze({
  "model-route-unavailable": "server",
  "model-route-key-unavailable": "server",
  "model-unpriced": "server",
  "workspace-files-disabled": "page",
  "workspace-commands-disabled": "page",
  "workspace-commands-over-ceiling": "page",
  "workspace-browser-disabled": "page",
  "seat-tool-connector-unapproved": "page",
  "seat-tool-unknown": "page",
  "seat-tool-needs-write-fence": "page",
  "seat-tool-needs-room-fence": "page",
  "seat-tool-needs-file-fence": "page",
  "seat-tool-needs-credential-fence": "page",
  "tool-not-on-host": "page",
  "connector-zone-mixed": "page",
  "connector-memory-off": "page",
  "internet-not-available": "page",
  "internet-above-ceiling": "page",
  "internet-allow-list-empty": "page",
  "internet-host-outside-ceiling": "page",
  "skill-not-pinned": "page",
  [SKILL_REFUSED]: "page",
  "text-invalid": "page",
} as const satisfies Record<string, RefusalFixer>);

/** Who can fix a refusal with this code (REFUSAL_FIXED_BY); the Agents page for any code the table does not list. */
export const refusalFixedBy = (reason: string): RefusalFixer => Object.hasOwn(REFUSAL_FIXED_BY, reason) ? REFUSAL_FIXED_BY[reason as keyof typeof REFUSAL_FIXED_BY] : "page";

/** The advice beside a refusal the server's model setup causes, which its operator fixes: no tool names. */
export const serverSetupAdvice = "The server operator needs to set up the model route or provider this agent uses.";

/** Fixed plain advice for page-fixable refusal reasons (ADR 0083); never carries record text or identifiers. */
const PAGE_REFUSAL_ADVICE: Readonly<Record<string, string>> = Object.freeze({
  "room-not-allowed": "This agent lists a room this engine is not allowed to answer in. Remove that room or ask the operator to allow it, then save again.",
  "tool-not-allowed": "This agent lists a tool this engine does not allow for page agents. Remove that tool, then save again.",
  "seat-tool-connector-unapproved": "This agent lists a connector tool the operator has not approved. Remove that tool or ask the operator to approve it, then save again.",
  "seat-tool-unknown": "This agent lists a tool name this engine does not recognize. Remove that tool, then save again.",
  "seat-tool-needs-write-fence": "This agent lists a built-in tool that is not open to page agents here. Remove that tool or ask the operator to open it, then save again.",
  "seat-tool-needs-room-fence": "This agent lists a built-in tool that is not open to page agents here. Remove that tool or ask the operator to open it, then save again.",
  "seat-tool-needs-file-fence": "This agent lists a built-in tool that is not open to page agents here. Remove that tool or ask the operator to open it, then save again.",
  "seat-tool-needs-credential-fence": "This agent lists a built-in tool that is not open to page agents here. Remove that tool or ask the operator to open it, then save again.",
  "tool-not-on-host": "This agent lists a tool whose settings are not configured on this engine. Remove that tool or ask the operator to configure it, then save again.",
  "internet-not-available": "Internet access is turned off on this engine. Turn internet off for this agent or ask the operator to enable it, then save again.",
  "internet-above-ceiling": "This agent asks for broader internet access than this engine allows. Narrow its internet setting or ask the operator to widen the ceiling, then save again.",
  "internet-allow-list-empty": "This agent's internet allow-list is empty. Add at least one allowed host or turn internet off, then save again.",
  "internet-host-outside-ceiling": "This agent lists an internet host outside the engine's allowed hosts. Remove that host or ask the operator to allow it, then save again.",
  "skill-not-pinned": "This agent selects a skill that is not installed on this engine. Untick that skill or ask the operator to install it, then save again.",
  "text-invalid": "This agent's name or instructions contain unsupported text or exceed the length limit. Edit the text, then save again.",
  "budget-invalid": "This agent's daily spend limit is outside the allowed range. Choose a valid daily spend limit, then save again.",
  "entry-invalid": "This agent's settings exceed the engine's allowed limits. Lower the settings within the engine's limits, then save again.",
});

/** Which declared data zone and configured tool ids on `entry` conflict with it, or undefined when unavailable. */
function zoneRefusalDetail(
  entry: HostEntry | undefined,
  settings: ReachSettings,
  admitted?: AdmittedEntryState,
): { readonly zone: string; readonly blockedTools: readonly string[] } | undefined {
  const connectors = settings.connectors;
  if (entry === undefined || !connectors?.runtime.registryReadable()) return undefined;
  const tools = zoneTools(entry.profile?.tools ?? [], settings.team.offlineHeld);
  const owner = (id: string) => connectors.runtime.connectorOf(id);
  const check = zoneCheck(tools, owner, admitted?.provenanceConnectors, connectors.githubMode);
  const zones = connectors.runtime.zones();
  for (const name of check.connectors) {
    const zone = zones.find(candidate => candidate.connectors.includes(name));
    if (zone !== undefined) {
      // An earlier owner can explain a conflict but cannot outrank a current tool when choosing the zone.
      const blockedTools = blockedZoneTools(zone, tools, connectors.githubMode, id => owner(id) ?? admitted?.admittedConnectorTools.get(id));
      return { zone: zone.name, blockedTools };
    }
  }
  return undefined;
}

/**
 * The fixed sentence an admin reads beside a seat refused with `reason` (1.3.0 and later), or undefined for a reason
 * that has none: the one list both the report and the entry check (page-source.ts checkEntry) answer from. A refusal
 * only the server's operator can fix (refusalFixedBy) says so. A skill's content defects are named from `entry`, the record
 * as it was judged, and a data-zone refusal names the zone and bounded blocked tool ids from `entry` when available.
 */
export function refusalAdvice(reason: string, entry: HostEntry | undefined, settings: ReachSettings, admitted?: AdmittedEntryState): string | undefined {
  if (refusalFixedBy(reason) === "server") return serverSetupAdvice;
  if (reason === WORKSPACE_FILES_DISABLED) return workspaceFilesDisabledAdvice;
  if (reason === WORKSPACE_BROWSER_DISABLED) return browserAdvice;
  if (reason === SKILL_REFUSED) {
    const defects = entry && entryDefects(entry, settings);
    const advice = (subject: string, defect: string) => `${subject} cannot be used as written: it needs ${defect}. Ask its author to fix it, or untick it.`;
    return defects?.length ? defects.map(({ skill, defect }) => advice(`The skill ${skill}`, defect)).join(" ") : advice("A selected skill", "a correction");
  }
  if (Object.hasOwn(CONNECTOR_RECORD_ADVICE, reason)) {
    return connectorZoneAdvice(reason as ConnectorRecordRefusal, zoneRefusalDetail(entry, settings, admitted));
  }
  const command = commandsAdvice.get(reason);
  if (command !== undefined) return command;
  return Object.hasOwn(PAGE_REFUSAL_ADVICE, reason) ? PAGE_REFUSAL_ADVICE[reason] : undefined;
}

/** The highest version a report is built at; `reportSkips` names those it cannot be built at now. */
export const reportCeiling = (): SeatReportContractVersion => "1.10.0";

/** The versions a report cannot be built at now: 1.4.0 and 1.5.0 need a readable connector file when there is one. */
export const reportSkips = (options: Pick<PageReportOptions, "connectors">): readonly SeatReportContractVersion[] =>
  options.connectors?.runtime.setup().available === false ? SEAT_REPORT_VERSIONS_NEEDING_SETUP : [];

/**
 * The withheld tools a seat may not choose again: `tool-unapproved`, any while the connector file cannot be read, an
 * acting tool while connector actions are off, and a public tool while the engine is offline.
 */
const unselectable = new Set<WithheldTool["reason"]>(["tool-unapproved", "connector-registry-unreadable", "connector-actions-disabled", "not-available-offline"]);

/** What a seat saved on another skills version says while it runs without the skills that version removed (spec.ts skillsGone). */
const skillsGoneAdvice = (gone: readonly string[]): string =>
  `This agent runs without ${gone.length === 1 ? "the skill" : "the skills"} ${gone.join(", ")}, which this deployment's skills no longer include. Save the agent again to clear this notice.`;

/**
 * One running seat's tool health at 1.6.0: degraded with each withheld connector tool, its advice and retained choices,
 * with the skills it runs without since its skills version moved, and with those whose needs it lacks now (`skillsOff`).
 */
function toolHealth(withheld: readonly WithheldTool[], gone: readonly string[] = [], skillsOffAdvice?: string) {
  if (withheld.length === 0 && gone.length === 0 && skillsOffAdvice === undefined) return { toolHealth: "ok" as const, withheld: [] };
  const reasons = [...new Set(withheld.map((one) => one.reason))];
  const retained = withheld.filter((one) => unselectable.has(one.reason)).slice(0, MAX_TOOLS)
    .map((one) => ({ tool: one.tool, state: one.reason === "tool-unapproved" ? "unapproved" as const : "unavailable" as const, selectable: false as const }));
  return {
    toolHealth: "degraded" as const,
    withheld: withheld.map((one) => ({ tool: one.tool, reason: one.reason })),
    advice: [...reasons.map((reason) => WITHHELD_TOOL_ADVICE[reason]), ...(gone.length === 0 ? [] : [skillsGoneAdvice(gone)]), ...(skillsOffAdvice === undefined ? [] : [skillsOffAdvice])].join(" "),
    ...(retained.length > 0 && { retainedSelections: retained }),
  };
}

/**
 * A running seat's skills that its needs leave off now (skill-state.ts), one sentence each, or undefined when none is:
 * the seat is then degraded, as for a withheld connector tool, and answers without them.
 */
function skillsOff(options: PageReportOptions, entry: HostEntry, admitted: AdmittedEntryState | undefined, withheld: readonly string[]): string | undefined {
  const gone = skillsGone(entry.profile, options.team.skills);
  const skills = entry.profile?.skills === undefined ? options.team.skills?.skills ?? [] : entry.profile.skills.ids.filter((id) => !gone.includes(id));
  const off = entrySkills(entry, { ...options, browserEnabled: browserCeiling(options) === "allow", commandsAllowed: commandCeiling(options) !== "off" }, skills, admitted, withheld).filter((one) => one.state === "greyed");
  return off.length === 0 ? undefined : off.map((one) => `The skill ${one.skill} is unavailable. ${one.reason ?? ""}`.trim()).join(" ") + " The agent answers everything else.";
}

/** What a seat that would be ready says while the relay's role lookup fails (relay-roles.ts); 1.3.0 and later only. */
export const roleLookupAdvice = "The engine cannot check who is asking because the token relay role lookup is failing; check that Agent Token Relay 0.1.4 is installed and enabled.";

/** The free seats the file declares that no agent is bound to yet. */
const declaredSeats = (bindings: Registry) => {
  const boundIds = new Set(bindings.agents.map((binding) => binding.agent.agentId));
  return (bindings.freeSeats ?? []).filter((seat) => !boundIds.has(seat.seatId));
};
/** Every agent and declared seat whose credential groups widen the catalogue, and the groups the page's next agent gets. */
const holdersOf = (bindings: Registry) => [...bindings.agents, ...declaredSeats(bindings), { credentialGroups: bindings.pageCredentialGroups ?? [] }];

/** What the offer is read from: the host's bindings and settings, as the page report reads them. */
type OfferOptions = Pick<PageReportOptions, "bindings" | "team" | "githubMode" | "connectors" | "filesEnabled" | "commandsEnabled" | "browserAvailable" | "browserRunner" | "internet">;

/**
 * What this host offers an agent now (ADR 0079 section 2, "The offer"): the catalogue tools a holder here has the
 * settings for, the Files, command and browser switches up to what the host honours (ADR 0082's `pageComputer` and
 * `pageBrowser`), the connector tools the operator approves now, the deployment's skills with, from 1.9.0, each one's
 * state on this engine (skill-state.ts), and the effective host internet ceiling (ADR 0081; `none` while offline,
 * unshipped, or without signed runner egress facts). The page catalogue and `GET /agents/offer` both read tools
 * and skills from here. The latest contract gives both the same set. A page using an older contract gets a subset.
 * The admin offer always reflects what the engine runs. No report contract carries `internet`
 * yet: only the admin offer does. `toolsFor` is one seat's list.
 */
export function agentOffer(options: OfferOptions, contract: SeatReportContractVersion = reportCeiling(), showBrowser = true) {
  const { bindings } = options;
  // The switches, open to every seat while the host can honour them, and absent everywhere while it cannot: Files while
  // the host keeps files, the command switches up to the operator's ceiling while it runs commands, and the browser
  // up to the configured ceiling. Only the page hides a new browser tick during an outage (ADR 0082).
  const ceiling = commandCeiling(options);
  const browserEnabled = browserCeiling(options) === "allow";
  const offerBrowser = browserEnabled && showBrowser;
  const state = browserState({ agentId: "", approvalPolicy: () => ({ browser: "allow" }), browser: options.browserRunner,
    reach: () => options.filesEnabled ? "room" : "none", hasConnectors: () => false }, undefined, offerBrowser);
  const switches: readonly string[] = [
    ...(options.filesEnabled === true ? [workspaceFilesTool] : []),
    ...(ceiling === "off" ? [] : [workspaceCommandsTool]), ...(ceiling === "allow" ? [workspaceCommandsUnaskedTool] : []),
    ...(offerBrowser ? [workspaceBrowserTool] : []),
  ];
  const eligible = (groups: HostEntry["credentialGroups"]) => [...options.team.tools.filter((tool) => seatToolRefusal(tool, groups, undefined, { githubMode: options.githubMode }) === undefined), ...switches].sort();
  // The connector tools approved now are open to every agent of the host; each agent's own list decides whether it runs one.
  // Before 1.3.0 the page takes neither connector tools nor a tool entry's `note`, and refuses the whole report for either.
  const includeV13 = atLeast(contract, "1.3.0");
  // From 1.6.0 a withheld tool the operator still approves stays, marked; before it, only the tools open now.
  const connectorEntries = includeV13 ? options.connectors?.runtime.entries(atLeast(contract, "1.6.0")) ?? [] : [];
  const approved = connectorEntries.map((entry) => entry.id);
  const tools = [...new Set([...holdersOf(bindings).flatMap((holder) => eligible(holder.credentialGroups)), ...approved])].sort();
  const skills = [...skillUnion(options.team.skills)].sort();
  const internetMode = hostInternetMode(options.internet, options.browserRunner?.doctor?.(), options.team.offlineHeld !== undefined);
  return {
    tools,
    toolEntries: tools.map((id) => connectorEntries.find((entry) => entry.id === id) ?? toolEntry(id, includeV13, state.sessions.reason, internetMode)),
    toolsFor: (groups: HostEntry["credentialGroups"]): string[] => [...new Set([...eligible(groups), ...approved])].sort(),
    skillsCommit: options.team.skills?.commit ?? "",
    skills,
    ...(atLeast(contract, "1.9.0") && { skillEntries: skillEntries(options.team, skills, { ...options, browserEnabled, commandsAllowed: ceiling !== "off" }) }),
    // The shape egress-policy.ts internetRefusal checks an agent against, bounded by hostInternetMode (no hosts at none).
    internet: { mode: internetMode, ...(internetMode === "none" || options.internet?.hosts === undefined ? {} : { hosts: [...options.internet.hosts] }) },
  };
}

/** The report at `contract`: each bound agent's state from its last read and whether the host listens for it now. */
export function pageReport(options: PageReportOptions, seen: ReadonlyMap<string, Seen>, snapshot: HostSnapshot, contract: SeatReportContractVersion, setup = options.connectors?.runtime.setup()) {
  const { bindings } = options;
  const listening = new Map(snapshot.agents.map((agent) => [agent.agentId, agent.listening]));
  const admitted = new Map(snapshot.agents.map((agent) => [agent.agentId, agent.admittedQuestionSeen === true]));
  const offer = agentOffer(options, contract, options.browserAvailable?.() === true);
  const includeV13 = atLeast(contract, "1.3.0");
  const includeV16 = atLeast(contract, "1.6.0");
  const unified = atLeast(contract, "1.10.0");
  const { rooms, locked } = options.hostRooms?.() ?? { rooms: bindings.roomCeiling, locked: bindings.roomCeiling !== undefined };
  const warnings = options.warnings?.() ?? [];
  const update = warnings.some((warning) => warning.code === pageUpdate.code);
  const declared = declaredSeats(bindings);
  const holders = holdersOf(bindings);
  // Routes down now leave the catalogue. A seat bound to a route that is down is not ready, for that route's reason; the
  // seats on other routes keep their state. Without seat routes, no seat is ready once every configured route is down.
  const down = new Map((options.modelRouteStatus?.() ?? []).filter((route) => route.state === "unavailable").map((route): [string, RouteDownReason] => [route.routeId, route.reason ?? "model-route-unavailable"]));
  const configured = typeof options.modelRoutes === "function" ? options.modelRoutes() : options.modelRoutes;
  const availableRoutes = configured.filter((id) => !down.has(id));
  const allDown = configured.length > 0 && availableRoutes.length === 0 ? down.get(configured[0] ?? "") : undefined;
  const routeReasonOf = (entry: HostEntry): RouteDownReason | undefined => {
    if (options.seatRoute === undefined) return allDown;
    const route = options.seatRoute(entry);
    return route === undefined ? undefined : down.get(route);
  };
  const boundSeats = bindings.agents.map((binding) => {
    const now = seen.get(binding.agent.agentId) ?? { kind: "absent" as const };
    const released = now.kind === "retired" && now.releasedAt !== undefined;
    const removing = now.kind === "retired" && now.operationId !== undefined && atLeast(contract, "1.5.0");
    const listens = !update && now.kind === "live" && now.entry.agent.status === "active" && listening.get(binding.agent.agentId) === true;
    // A listening seat cannot answer while no model route can (its key refused, or the key ceiling paused), nor while
    // the role lookup fails: unavailable, with the cause (no contract change).
    const routeReason = now.kind === "live" ? routeReasonOf(now.entry) : undefined;
    const routeDown = listens && routeReason !== undefined;
    const blocked = listens && !routeDown && snapshot.roleLookupFailing === true;
    const ready = listens && !routeDown && !blocked;
    const heldBack = now.kind === "live" && now.held === "retired-store-unavailable";
    const reason = heldBack ? "retired-store-unavailable" : ready ? "ready" : routeDown ? routeReason : blocked ? "asker-roles-unavailable" : now.kind === "refused" ? now.reason : now.kind === "absent" ? "seat-unprovisioned" : now.kind === "retired" ? (released ? "seat-retired" : "seat-removing") : "seat-closed";
    // A running seat's withheld connector tools, the skills it lost to a version move, and the skills whose needs it
    // lacks now: it stays available, and says what it answers without.
    const tracked = options.connectors !== undefined || options.team.offlineHeld !== undefined;
    const gone = includeV16 && listens ? skillsGone(now.entry.profile, options.team.skills) : [];
    const withheld = includeV16 && listens && tracked ? withheldTools(options.connectors, now.entry.profile?.tools ?? [], now.admitted?.admittedConnectorTools, options.team.offlineHeld) : [];
    const offSkills = includeV16 && listens ? skillsOff(options, now.entry, now.admitted, withheld.map((one) => one.tool)) : undefined;
    const health = includeV16 && listens && (tracked || gone.length > 0 || offSkills !== undefined) ? toolHealth(withheld, gone, offSkills) : undefined;
    const degradedAdvice = health?.toolHealth === "degraded" ? health.advice : undefined;
    // The page rejects the whole report for advice on an available, non-degraded seat.
    // Keep the accepted version here. The admin view and entry check carry the refusal independently.
    const available = ready && !heldBack;
    let advice: string | undefined;
    if (includeV13 && (!available || degradedAdvice !== undefined)) {
      if (update) advice = pageUpdate.advice;
      else if (blocked) advice = roleLookupAdvice;
      else if (now.kind === "refused") advice = refusalAdvice(now.reason, now.entry, options, now.admitted);
      else if (now.kind === "live") {
        advice = degradedAdvice;
        if (now.rejectedSave) {
          const rejected = now.rejectedSave;
          const detail = refusalAdvice(rejected.reason, rejected.entry, options) ?? `The latest save could not be applied (${rejected.reason}).`;
          const message = `${detail}${previousVersionNotice}`;
          advice = degradedAdvice ? `${degradedAdvice} ${message}` : message;
        }
      }
      // Limit the final text, including the previous-version notice and any tool warnings.
      const limit = includeV16 ? 2000 : 500;
      if (advice && advice.length > limit) {
        advice = now.kind === "live" && now.rejectedSave
          ? "The latest save could not be applied." + previousVersionNotice + " Check /agent-admin for details."
          : "Check this agent's tools and skills in /agent-admin.";
      }
    }
    return {
      seatId: binding.agent.agentId, botId: binding.agent.userId,
      state: now.kind === "absent" ? "unprovisioned" : now.kind === "retired" ? (removing && !released ? "removing" : "retired") : "claimed",
      availability: available ? "available" : "unavailable", reason,
      ...(!unified && { allowedRooms: [...rooms ?? []] }), allowedTools: offer.toolsFor(binding.credentialGroups),
      ...(advice !== undefined && { advice }),
      ...(health !== undefined && { toolHealth: health.toolHealth, withheld: health.withheld, ...("retainedSelections" in health && { retainedSelections: health.retainedSelections }) }),
      ...(removing && now.operationId !== undefined && { removal: released ? { state: "release-complete", operationId: now.operationId, releasedAt: now.releasedAt } : { state: "removing", operationId: now.operationId } }),
      acceptedVersion: now.kind === "absent" ? 0 : now.version, poisonFloor: 0, identity120Seen: false, admittedQuestionSeen: now.kind === "live" && admitted.get(binding.agent.agentId) === true,
    };
  });
  const freeSeats = declared.map((seat) => ({
    seatId: seat.seatId, botId: seat.botUserId,
    state: "provisioned" as const,
    availability: "unavailable" as const, reason: "seat-provisioned",
    ...(!unified && { allowedRooms: [...rooms ?? []] }), allowedTools: offer.toolsFor(seat.credentialGroups),
    ...(update && includeV13 && { advice: pageUpdate.advice }),
    acceptedVersion: 0, poisonFloor: 0, identity120Seen: false, admittedQuestionSeen: false,
  }));
  const seats = [...boundSeats, ...freeSeats];
  const routeCap = options.peerRouteCap?.();
  const namedRoutes = routeCap === undefined ? availableRoutes : capRouteIds(availableRoutes, routeCap, options.boundRoutes?.() ?? []);
  if (routeCap !== undefined && namedRoutes.length < availableRoutes.length) options.onRoutesCapped?.(availableRoutes.length, routeCap);
  const named = new Set(namedRoutes);
  const modelRoutes = atLeast(contract, "1.4.0") ? (options.modelRouteSetup?.() ?? []).filter((route) => routeCap === undefined || named.has(route.id)) : [];
  const v18 = atLeast(contract, "1.8.0");
  const requested = options.reportCaps?.() ?? { maxBytes: LEGACY_REPORT_BYTES, maxSeats: v18 ? HARD_MAX_PLACES : LEGACY_REPORT_SEATS, rotation: 0 };
  const caps = v18 ? requested : { ...requested, maxBytes: Math.min(requested.maxBytes, LEGACY_REPORT_BYTES), maxSeats: Math.min(requested.maxSeats, LEGACY_REPORT_SEATS) };
  const capacity = v18 ? options.capacity?.() ?? {
    activePlaces: bindings.agents.length, maxPlaces: DEFAULT_MAX_PLACES, dynamicPlaces: false, activeModelRoutes: namedRoutes.length, maxModelRoutes: DEFAULT_MAX_MODEL_ROUTES,
    reportBytesLimit: caps.maxBytes, reportSeatsLimit: caps.maxSeats,
  } : undefined;
  const wireRefusal = new Set<string>(REFUSED_CLAIM_REASONS);
  const refused = v18 ? (options.refusedClaims?.() ?? []).filter((one) => wireRefusal.has(one.reason)).slice(0, 32).map((one) => ({ seatId: one.seatId, ...(one.claimId === undefined ? {} : { claimId: one.claimId }), reason: one.reason })) : [];
  const built = {
    contractVersion: contract, engineId: options.engineId, workspaceId: options.workspaceId, reportedAt: new Date().toISOString(),
    catalogue: {
      tools: offer.tools, toolEntries: offer.toolEntries, skillsCommit: offer.skillsCommit, skills: offer.skills, modelRoutes: namedRoutes,
      ...(offer.skillEntries === undefined ? {} : { skillEntries: offer.skillEntries }),
    },
    seats,
    ...(atLeast(contract, "1.4.0") && { setup: {
      ...reportSetup(contract, setup, holders, modelRoutes, options.connectorActions ?? false),
      ...(unified && { warnings: setupWarnings(warnings) }),
    } }),
    ...(capacity === undefined ? {} : { capacity: {
      activePlaces: capacity.activePlaces, maxPlaces: capacity.maxPlaces, dynamicPlaces: capacity.dynamicPlaces,
      activeModelRoutes: namedRoutes.length, maxModelRoutes: capacity.maxModelRoutes,
      ...(unified ? { roomCeiling: { mode: rooms === undefined ? "none" : "rooms", rooms: rooms ?? [], locked } } : { claimedRooms: [...rooms ?? []] }),
      defaultAllowedTools: [...options.team.tools].sort(),
      ...(atLeast(contract, "1.9.1") && { newAgentAllowedTools: offer.toolsFor(bindings.pageCredentialGroups ?? []) }),
      ...(capacity.operatorMaxPlaces === undefined ? {} : { operatorMaxPlaces: capacity.operatorMaxPlaces }),
      ...(capacity.operatorMaxModelRoutes === undefined ? {} : { operatorMaxModelRoutes: capacity.operatorMaxModelRoutes }),
      reportBytesUsed: caps.maxBytes, reportBytesLimit: capacity.reportBytesLimit, reportSeatsUsed: seats.length, reportSeatsLimit: capacity.reportSeatsLimit,
    } }),
    ...(refused.length > 0 ? { refusedClaims: refused } : {}),
  };
  const fitted = fitReport(built, { maxBytes: caps.maxBytes, maxSeats: v18 ? Math.min(caps.maxSeats, HARD_MAX_PLACES) : Math.min(caps.maxSeats, LEGACY_REPORT_SEATS), rotation: caps.rotation, truncatedFlag: v18 });
  if (fitted.report.capacity !== undefined) stampReportUsage(fitted.report);
  if (fitted.tier > 0 || fitted.degraded) options.onDegraded?.({ tier: fitted.tier, bytes: Buffer.byteLength(JSON.stringify(fitted.report), "utf8"), rows: fitted.report.seats.length });
  options.onBuilt?.(fitted.report);
  return fitted.report;
}

/** 1.9.0's skill entries: each served skill as it stands on this engine now, with what turns a missing need on. */
function skillEntries(team: Team, skills: readonly string[], settings: ReachSettings) {
  return engineSkills(settings, skills).map((verdict) => ({
    id: verdict.skill, name: team.persona.names[verdict.skill] ?? verdict.skill, summary: team.skillCatalogue?.entries.get(verdict.skill)?.summary ?? "",
    state: verdict.state, ...(verdict.reason === undefined ? {} : { reason: verdict.reason }), uses: [...verdict.uses],
  }));
}

/**
 * `reportBytesUsed` is the serialized size of the report that contains it, and `reportSeatsUsed` is that report's
 * seat count. The byte length changes only when the decimal width of `reportBytesUsed` changes, so each width is
 * checked once and the field is set to the length that width produces.
 */
function stampReportUsage(report: { seats: readonly unknown[]; capacity?: { reportBytesUsed: number; reportSeatsUsed: number } | undefined }): void {
  const capacity = report.capacity;
  if (capacity === undefined) return;
  capacity.reportSeatsUsed = report.seats.length;
  for (let digits = 1; digits <= 12; digits += 1) {
    const probe = digits === 1 ? 0 : 10 ** (digits - 1);
    capacity.reportBytesUsed = probe;
    const measured = Buffer.byteLength(JSON.stringify(report), "utf8");
    if (String(measured).length !== String(probe).length) continue;
    capacity.reportBytesUsed = measured;
    if (Buffer.byteLength(JSON.stringify(report), "utf8") === measured) return;
  }
}

/**
 * The report's `setup`: the operator's connectors and zones as the runtime reads them, the credential groups, and each
 * model route's Engine Setup row. At 1.6.0 a connector file that cannot be read is `availability: "unavailable"` with
 * its fixed reason and no connector or zone lists, so the page keeps the setup it last stored; the model routes do not
 * come from that file and are still carried. Below 1.6.0 such a report is never built (`reportSkips`). From 1.7.0 both
 * an available and an unavailable setup also carry `connectorActions`; 1.5.0 and 1.6.0 never do.
 */
function reportSetup(contract: SeatReportContractVersion, setup: ConnectorRuntimeSetup | undefined, holders: readonly { credentialGroups: HostEntry["credentialGroups"] }[], modelRoutes: readonly SetupModelRoute[], connectorActions: boolean) {
  const groups = credentialGroups.map((group) => ({ group, status: holders.some((holder) => holder.credentialGroups.includes(group)) ? "open" : "closed", exclusionsApplied: false }));
  const routes = modelRoutes.length > 0 ? { modelRoutes: modelRoutes.map((route) => ({ ...route })) } : {};
  const actions = atLeast(contract, "1.7.0") ? { connectorActions } : {};
  const unavailable = setup?.available === false;
  if (atLeast(contract, "1.6.0") && unavailable) return { availability: "unavailable" as const, reason: setup.unavailableReason ?? "connector-registry-unreadable", credentialGroups: groups, ...routes, ...actions };
  return {
    ...(atLeast(contract, "1.6.0") && { availability: "available" as const }),
    connectors: setup?.available === true ? setup.connectors : [], zones: setup?.available === true ? setup.zones : [], credentialGroups: groups, ...routes, ...actions,
  };
}

/** Posts the report at a version, then uploads the connector listings its `setup` advertises that the page lacks. */
export function reportPoster(options: PageReportOptions, client: Pick<SeatRecordClient, "postReport" | "postConnectorDefinitionsChunk">, log: (line: Record<string, unknown>) => void, stopped: () => boolean) {
  const upload = options.connectors === undefined ? undefined : connectorDefinitionsUploader({ engineId: options.engineId, client, log, stopped });
  return async (seen: ReadonlyMap<string, Seen>, snapshot: HostSnapshot, contract: SeatReportContractVersion) => {
    // One read of the runtime for the report and its listings, so both name the same digests.
    const setup: ConnectorRuntimeSetup | undefined = options.connectors?.runtime.setup();
    const report = pageReport(options, seen, snapshot, contract, setup);
    const answer = await client.postReport(report);
    if (upload !== undefined && report.setup !== undefined && "connectors" in report.setup && setup?.available === true && answer.storedDefinitions !== undefined) await upload(report.setup.connectors, answer.storedDefinitions, setup.listings);
    return answer;
  };
}

export interface ReportSender {
  /** The highest version a report can be built at now. Defaults to reportCeiling. */
  ceiling?: (() => SeatReportContractVersion) | undefined;
  /** Versions already agreed, so the first report after a restart can use a restored 1.8.0 ceiling. */
  initialOffered?: readonly string[] | undefined;
  /** The versions a report cannot be built at now (reportSkips); none when absent. */
  skip?: (() => readonly SeatReportContractVersion[]) | undefined;
  /** Posts the report built at this version; resolves with the workspace's answer, or rejects as the transport does. */
  post(contract: SeatReportContractVersion): Promise<{ headHints: readonly string[]; headStates?: readonly HeadState[] | undefined; acceptedReportVersions?: readonly string[] | undefined; body?: Record<string, unknown> | undefined }>;
  /** The seats the answer names, with each one's head version and state when it gives them: only a reason to read, never a record. */
  hinted(seatIds: readonly string[], states: readonly HeadState[] | undefined): void;
  /** A 200 answer, including its raw body when the transport kept one, so limits can be applied without failing the report. */
  answered?: ((answer: { acceptedReportVersions?: readonly string[] | undefined; body?: Record<string, unknown> | undefined }) => void) | undefined;
  /** A refused or failed post. A peer-limit reset runs here, before the follow-up report is built. */
  refused?: ((error: unknown) => void) | undefined;
  log(line: Record<string, unknown>): void;
}

/** The time each report charges: the next goes no sooner, and a changed offer's follow-up, sent at once, pushes the one after it a further interval. */
export const REPORT_MIN_INTERVAL_MS = 6_000;

/** One report at a time, coalesced, renegotiated on every answer, paced by REPORT_MIN_INTERVAL_MS and held by Retry-After. */
export function reportSender(sender: ReportSender) {
  let offered: readonly string[] | undefined = sender.initialOffered;
  let notBefore = 0;
  let running: Promise<void> | undefined;
  let again = false;
  let held: NodeJS.Timeout | undefined;
  let stopped = false;
  // Read through a call: stop() can land during any await, which narrowing cannot see.
  const halted = (): boolean => stopped;
  /** One post; true when its answer changed the version the next report goes at. */
  const once = async (): Promise<boolean> => {
    const highest = sender.ceiling?.() ?? reportCeiling();
    const skip = sender.skip?.() ?? [];
    const contract = negotiateReportVersion(offered, highest, skip);
    try {
      const answer = await sender.post(contract);
      offered = answer.acceptedReportVersions;
      sender.hinted(answer.headHints, answer.headStates);
      sender.answered?.(answer);
    } catch (error) {
      sender.refused?.(error);
      // Keep the last offer on a versionless refusal, including an authentication error.
      if (error instanceof SeatReportRefusedError && error.offered !== undefined) offered = error.offered;
      if (error instanceof SeatTransportError && error.retryAfterMs !== undefined && error.retryAfterMs > 0) notBefore = Math.max(notBefore, Date.now() + error.retryAfterMs);
      sender.log({ event: "page-source-report-failed", reason: error instanceof SeatReportRefusedError || error instanceof SeatTransportError ? error.code : error instanceof Error ? error.name : "unknown" });
    }
    return negotiateReportVersion(offered, highest, skip) !== contract;
  };
  // On startup the host needs the offer before it can start agents. Save the immediate follow-up
  // for its first listening snapshot, charging both posts just like any other changed offer.
  let followAtStart = false;
  const send = (): Promise<void> => {
    if (halted()) return Promise.resolve();
    if (running !== undefined) { again = true; return running; }
    running = (async () => {
      // One follow-up for a changed offer per run, so two workspaces' answers can never bounce reports forever.
      let follow = !followAtStart;
      let immediate = followAtStart;
      followAtStart = false;
      do {
        again = false;
        const wait = immediate ? 0 : notBefore - Date.now();
        immediate = false;
        if (wait > 0) {
          clearTimeout(held);
          (held = setTimeout(() => { held = undefined; void send(); }, wait)).unref();
          return;
        }
        // Every post charges its own interval; a Retry-After longer than that charge stands as it is.
        const started = Date.now();
        const nextFloor = Math.max(notBefore, started) + REPORT_MIN_INTERVAL_MS;
        const changed = await once();
        notBefore = Math.max(notBefore, nextFloor);
        if (changed && follow) { again = true; follow = false; immediate = true; }
      } while (again && !halted());
    })().finally(() => { running = undefined; });
    return running;
  };
  return {
    async negotiate(): Promise<void> {
      const nextFloor = Date.now() + REPORT_MIN_INTERVAL_MS;
      followAtStart = await once();
      notBefore = Math.max(notBefore, nextFloor);
    },
    send,
    stop(): void { stopped = true; clearTimeout(held); },
  };
}
