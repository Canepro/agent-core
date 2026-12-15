import { zoneTools } from "../connectors/zones.ts";
import type { PublishedSkill, SkillDocuments } from "../admin/skill-documents.ts";
import { modelSupportsAttachments } from "@mastra/core/llm";
import { type EffectiveSet, effectiveSet } from "../capabilities.ts";
import type { Config } from "../config.ts";
import { isConnectorToolId } from "../connectors/tool-id.ts";
import { SeatRecordError, validateRecordInstructions, validateRecordName } from "../seats/record.ts";
import { seatToolRefusal } from "../seats/manifest.ts";
import { SEAT_TOOL_CONNECTOR_UNAPPROVED, SEAT_TOOL_UNKNOWN, WORKSPACE_FILES_DISABLED } from "../seats/tool-refusals.ts";
import { type AdmittedEntryState, entryKey } from "./admitted-entries.ts";
import { type SkillPin, skillUnion, type Team } from "../team.ts";
import { answerLinkHosts, isSwitchTool, isToolName, type ToolName, workspaceFilesTool } from "../tools/catalogue.ts";
import type { ImageReach } from "../tools/files.ts";
import type { Fetch } from "../tools/http.ts";
import { type sourceCaches, teamTools } from "../tools/index.ts";
import type { ConnectorBlock } from "../workspace/browser-health.ts";
import { browserState, type BrowserState, type BrowserStatus } from "../workspace/browser-state.ts";
import type { InternetCeiling } from "../workspace/config.ts";
import { browserOnlineReady, hostInternetMode, internetState } from "../workspace/internet-state.ts";
import { connectorZoneRefusal, type TokenConnectors, withheldTools } from "./connectors.ts";
import type { HostParts } from "./host.ts";
import { type AgentProfile, defaultRegistryTools, effectiveMemoryRetentionDays, type HostEntry } from "./model.ts";
import { sanitizeAgentName } from "./relay-notify.ts";
import { type Reach, type ReachConnector, refusedNeeds, skillVerdicts } from "../skill-state.ts";

// One token agent as it runs: its own team (name, instructions, tools,
// skills), the effective set its answers run with, the hosts its answers may
// link to and the model it answers with. An entry with no explicit tool list
// (whether profile is omitted or profile.tools is omitted) gets only
// defaultRegistryTools intersected with the host team's tools; anything wider
// must be explicitly listed on the entry. Other omitted profile fields fall
// back to the host team. Everything is decided here from the entry and the
// host's settings, and refused by a fixed code that names no text: a refused
// entry never starts (host.ts), and the Agents page source refuses only that
// entry (page-source.ts). A connector tool is refused unless the host has a
// connector runtime (connectors.ts) whose operator file approves it, or the
// entry was admitted with it before (admitted-entries.ts): a tool withdrawn
// from a running entry is withheld from its answers, never a reason to stop
// it. Together with the connectors it was admitted with, the entry's tools
// must fit one data zone; a zone the operator tightens still refuses it.
// Each agent is known by its own name alone (agentName): the host team's
// agent name, description and display name never reach its prompt or its
// about_me, so an Agents page agent never says it is the host template.

export interface ModelChoice { provider: string; id: string; address?: string | undefined }

export interface AgentSpec {
  team: Team;
  capabilities: EffectiveSet;
  /** Only the hosts this agent's own tools link to: a Jira link is live only for an agent with Jira (ADR 0037). */
  linkHosts: ReadonlySet<string>;
  /** The page's model, or undefined for the host's configured one. */
  model: ModelChoice | undefined;
  /** Whether the agent reads skills: only then is the host's pinned skill workspace bound to it. */
  skills: boolean;
  added?: { root: string; pins: PublishedSkill[] };
}

export interface SpecSettings {
  packages?: SkillDocuments;
  /** The host team: its tools are the ceiling every agent's tools stay within, its skill pin the only one served. */
  team: Team;
  config: Pick<Config, "jira" | "rocketChatWebHost" | "github" | "model">;
  /** Whether the day's budgets can count this model's calls; absent when nothing is budgeted. */
  priced?: ((model: ModelChoice) => boolean) | undefined;
  /** The operator's connectors, when the host reads them (main.ts); absent, every connector tool is refused. */
  connectors?: TokenConnectors | undefined;
  /**
   * The host's model routes now (model-routes.ts): why a model choice cannot run on any of them. Absent, a choice must
   * match the configured single route (`config.model`).
   */
  routes?: { refusal(choice: ModelChoice | undefined): string | undefined } | undefined;
  /**
   * Whether the host keeps agent files (main.ts: the workspace volume and the relay app, as host.ts needs them). Only
   * then may an entry list `workspace_files`; otherwise it is refused as `workspace-files-disabled`.
   */
  filesEnabled?: boolean | undefined;
  /** The host's internet ceiling for commands (workspace/config.ts); absent, as with no runner, it is `none`. */
  internet?: InternetCeiling | undefined;
  /** Whether the host has a command runner (main.ts): only then can an agent's commands run, whatever its policy says. */
  commandsEnabled?: boolean | undefined;
  browserRunner?: BrowserStatus | undefined;
}

/** The engine settings an agent's reach is judged against (entrySkills): the same for the save, the report and the run. */
export type ReachSettings = Pick<SpecSettings, "team" | "filesEnabled" | "connectors" | "internet" | "commandsEnabled" | "browserRunner"> & { internetPending?: ((id: string) => boolean) | undefined; browserEnabled?: boolean | undefined; commandsAllowed?: boolean | undefined };

/**
 * Why this entry cannot run on this host, as a fixed code, or undefined when it can: its own parts, then its model route.
 * `admitted`, the engine's own state for this exact entry (admitted-entries.ts), lets its connector tools pass that the
 * operator no longer approves; every other check runs whatever it holds.
 */
export function specRefusal(entry: HostEntry, settings: SpecSettings, admitted?: AdmittedEntryState): string | undefined {
  return fixedRefusal(entry, settings, admitted) ?? routeRefusal(entry, settings);
}

/**
 * Why the entry's model route cannot serve it now (model-routes.ts): a route missing or turned off
 * (model-route-unavailable), or whose key file cannot be read (model-route-key-unavailable). It changes as the routes
 * are reloaded, so a host with a routes document keeps such an agent stopped rather than refusing its registry
 * (host.ts routeRefusal). With routes, an agent with no model of its own names no route: no route is ever chosen for it.
 */
export function routeRefusal(entry: HostEntry, settings: SpecSettings): string | undefined {
  const model = entry.profile?.model;
  if (settings.routes !== undefined) return settings.routes.refusal(model);
  if (model === undefined) return undefined;
  const configured = settings.config.model;
  if (model.provider !== configured.provider || (model.address !== undefined && model.address !== configured.url)) return "model-route-unavailable";
  // A route with a declared class (config.ts) serves its one model: its cap and prices name that model alone.
  if (configured.routeClass !== undefined && model.id !== configured.id) return "model-route-unavailable";
  return undefined;
}

/**
 * Why this entry cannot run on this host whatever its model route's state, as a fixed code (specRefusal). `admitted`
 * is as for specRefusal.
 */
export function fixedRefusal(entry: HostEntry, settings: SpecSettings, admitted?: AdmittedEntryState): string | undefined {
  const profile = entry.profile;
  if (profile === undefined) return undefined;
  try {
    if (profile.name !== undefined) validateRecordName(profile.name);
    if (profile.instructions !== undefined) validateRecordInstructions(profile.instructions);
  } catch (error) {
    return error instanceof SeatRecordError ? error.code : "text-invalid";
  }
  const tools = profiledTools(entry, profile, settings, admitted);
  if (typeof tools === "string") return tools;
  // Saved on this skills version, every skill it names must be in it; saved on another, it is carried forward (skillsGone).
  const pin = settings.team.skills;
  const skills = profile.skills;
  if (skills !== undefined && pin?.commit === skills.commit && skills.ids.some((id) => !skillUnion(pin).includes(id))) return "skill-not-pinned";
  const model = profile.model;
  // Only a route its routes can serve is priced or not; an unserved one is refused by routeRefusal.
  if (model !== undefined && routeRefusal(entry, settings) === undefined && settings.priced !== undefined && !settings.priced(model)) return "model-unpriced";
  return entryDefects(entry, settings).length > 0 ? SKILL_REFUSED : undefined;
}

export const SKILL_REFUSED = "skill-refused";

/** Keep the existing pin boundary. A version move does not invalidate an earlier save. */
export function entryDefects(entry: HostEntry, settings: ReachSettings) {
  const saved = entry.profile?.skills;
  if (saved === undefined || saved.commit !== settings.team.skills?.commit) return [];
  return refusedNeeds(saved.ids, settings.team.skillCatalogue);
}

export function entryNeeds(entry: HostEntry, settings: ReachSettings): readonly string[] {
  return [...new Set(entryDefects(entry, settings).map((one) => one.defect))];
}

/** Each named connector once, with the kinds the operator's file says it `satisfies`. */
const reachConnectors = (connectors: TokenConnectors | undefined, names: readonly (string | undefined)[]): ReachConnector[] =>
  [...new Set(names.filter((name) => name !== undefined))].map((name) => ({ name, satisfies: connectors?.runtime.satisfiesOf(name) ?? [] }));

/** Whether an existing host browser observation shows interactive sessions withheld for standing cleanup. */
export const browserCleanupHeld = (state: Pick<BrowserState, "sessions"> | undefined): boolean =>
  state?.sessions.reason === "consent-cleanup";

/** Live runner reachability matching browser-state.ts: absent runner is unreachable; omitted probe is reachable. */
const runnerReachable = (runner: BrowserStatus | undefined): boolean => runner !== undefined && runner.reachable?.() !== false;

/** Configured ceilings separate from live readiness: what "who turns it on" advice compares against. */
function enginePermissions(settings: ReachSettings, reach: Reach): Reach {
  const runner = reach.runner === true;
  const commandsAllowed = runner && settings.commandsAllowed === true;
  const browserAllowed = runner && settings.browserEnabled === true;
  const previewReady = reach.browser?.preview === true;
  const sessionsReady = reach.browser?.sessions === true;
  return {
    ...reach,
    commands: commandsAllowed,
    browser: {
      preview: browserAllowed,
      // On a preview-only host, keep sessions false so advice names the operator rather than an admin toggle.
      sessions: browserAllowed && (!previewReady || sessionsReady),
    },
    internet: reach.commands && reach.internet,
  };
}

/** The most this engine actually reaches now: configured ceilings narrowed by live runner capability facts. */
export function engineReach(settings: ReachSettings): Reach {
  const runtime = settings.connectors?.runtime;
  const names = (runtime?.entries() ?? []).map((one) => runtime?.connectorOf(one.id));
  const files = settings.filesEnabled === true;
  const runner = files && settings.commandsEnabled === true;
  const commandsAllowed = runner && settings.commandsAllowed === true;
  const browserAllowed = runner && settings.browserEnabled === true;
  const reachable = runner && runnerReachable(settings.browserRunner);
  const report = settings.browserRunner?.doctor?.();
  const online = reachable && hostInternetMode(settings.internet, report, settings.team.offlineHeld !== undefined) !== "none";
  const browser = browserState({ agentId: "", approvalPolicy: () => ({ browser: "allow" }), browser: settings.browserRunner,
    reach: () => files ? "room" : "none", hasConnectors: () => false }, undefined, browserAllowed);
  return {
    runner,
    runnerDown: commandsAllowed && !reachable,
    commands: commandsAllowed && reachable,
    browser: {
      preview: browserAllowed && reachable && browser.preview.available,
      sessions: browserAllowed && reachable && browser.sessions.available,
      internet: browserAllowed && online && browser.sessions.available && browserOnlineReady(report),
      runnerDown: browser.preview.reason === "runner-unavailable",
      needsOperator: !reachable || browser.preview.reason === "browser-image-missing" || browser.sessions.reason === "sessions-unsupported",
    },
    tools: settings.team.tools, connectors: reachConnectors(settings.connectors, names), files,
    internet: commandsAllowed && online, connectorActions: runtime?.actions === true,
  };
}

/** Host-level skill verdicts for startup status and /agents/offer: live readiness judged against configured ceilings. */
export function engineSkills(settings: ReachSettings, skills: readonly string[]) {
  const reach = engineReach(settings);
  return skillVerdicts(skills, settings.team.skillCatalogue, reach, enginePermissions(settings, reach));
}

/** One judgement for the save, page and answer. Only a turn knows its room and live file zone. */
export function entrySkills(entry: HostEntry, settings: ReachSettings, skills: readonly string[], admitted?: AdmittedEntryState, withheld?: readonly string[], live?: { files?: "none" | "thread" | "room" | undefined; roomId?: string | undefined; connectors?: boolean | undefined; connectorSandbox?: boolean | undefined; connectorBlock?: ConnectorBlock | undefined; standingHeld?: boolean | undefined }) {
  const selected = entry.profile?.tools ?? defaultTools(settings.team);
  const admittedState = admitted?.agentId === entry.agent.agentId && admitted.entryKey === entryKey(entry) ? admitted : undefined;
  const off = withheld ?? withheldTools(settings.connectors, selected, admittedState?.admittedConnectorTools, settings.team.offlineHeld).map((one) => one.tool);
  const listed = selected.filter((id) => !off.includes(id));
  const names = listed.filter(isConnectorToolId).map((id) => settings.connectors?.runtime.connectorOf(id) ?? admittedState?.admittedConnectorTools.get(id));
  const reach = engineReach(settings);
  const permissions = enginePermissions(settings, reach);
  const policy = entry.agent.approvalPolicy;
  const files = reach.files && listed.includes(workspaceFilesTool) && live?.files !== "none";
  const rooms = policy.computerRoomIds;
  // Page ceilings limit the offer. An operator's file can grant a tool directly.
  const runner = reach.runner === true;
  const commandsOutsideRoom = runner && policy.computer !== "off" && rooms !== undefined
    && (live?.roomId ? !rooms.includes(live.roomId) : rooms.length === 0);
  const allowed = runner && policy.computer !== "off" && !commandsOutsideRoom;
  const reachable = runner && runnerReachable(settings.browserRunner);
  const commands = allowed && reachable;
  const attached = live?.connectors ?? selected.some(isConnectorToolId);
  const browser = browserState({ agentId: entry.agent.agentId, approvalPolicy: () => policy, browser: settings.browserRunner,
    standingHeld: () => live?.standingHeld === true, reach: () => files ? "room" : "none", hasConnectors: () => attached, connectorSandbox: () => live?.connectorSandbox === true, connectorBlock: () => live?.connectorBlock }, live?.roomId);
  const report = settings.browserRunner?.doctor?.();
  const online = (!attached || live?.connectorSandbox === true) && reachable && hostInternetMode(settings.internet, report, settings.team.offlineHeld !== undefined) !== "none"
    && internetState(policy, settings.internet, report, settings.internetPending?.(entry.agent.agentId)).effective !== "none";
  return skillVerdicts(skills, settings.team.skillCatalogue, {
    commandsOutsideRoom, runnerDown: allowed && !reachable,
    browser: { preview: runner && reachable && browser.preview.available, sessions: runner && reachable && browser.sessions.available,
      internet: online && browser.sessions.available && browserOnlineReady(report),
      previewReason: browser.preview.reason, sessionsReason: browser.sessions.reason,
      runnerDown: browser.preview.reason === "runner-unavailable",
      needsOperator: !reachable || settings.browserRunner?.ready() !== true || browser.sessions.reason === "sessions-unsupported" },
    tools: listed, connectors: reachConnectors(settings.connectors, names), files, commands,
    internet: commands && online,
    connectorActions: reach.connectorActions,
  }, permissions);
}

/**
 * The skills an entry saved on another skills version names that the host's version no longer has. The agent keeps
 * running without them, never stopped by a version move, and says so: its run's set lists them as unavailable (about_me)
 * and the page report names them (page-report.ts). An entry saved on the host's own version has none: it is refused
 * instead (fixedRefusal skill-not-pinned).
 */
export function skillsGone(profile: Pick<AgentProfile, "skills"> | undefined, pin: SkillPin | undefined): string[] {
  const skills = profile?.skills;
  if (skills === undefined || pin?.commit === skills.commit) return [];
  const held = skillUnion(pin);
  return skills.ids.filter((id) => !held.includes(id));
}

/** Default tools for an entry with no explicit tool list, intersected with the host team's ceiling. */
const defaultTools = (team: Team): ToolName[] => defaultRegistryTools.filter((tool) => team.tools.includes(tool));

/** Host team narrowed to `defaultTools` for a profile-less registry entry. */
const defaultTeam = (team: Team): Team => {
  const tools = defaultTools(team);
  return { ...team, tools, toolsOff: team.toolsOff.filter((id) => tools.includes(id)) };
};

/**
 * A profiled entry's tools as it would run them (its own list, or `defaultTools` when it names none), each through
 * the seat rule with the entry's credential groups and the host's tools as ceiling; or the first refusal's fixed code.
 * A connector tool passes when the operator's file approves it now, or when `admitted` holds it for this same entry.
 */
function profiledTools(entry: HostEntry, profile: AgentProfile, settings: SpecSettings, admitted?: AdmittedEntryState): ToolName[] | string {
  const resolved = profile.tools ?? defaultTools(settings.team);
  // Only the state minted for exactly this entry counts: an edited entry is admitted again.
  const admittedState = admitted?.agentId === entry.agent.agentId && admitted.entryKey === entryKey(entry) ? admitted : undefined;
  // The files switch is no catalogue tool: it passes only while the host keeps files, checked before any seat rule
  // whatever its place in the list.
  if (settings.filesEnabled !== true && resolved.includes(workspaceFilesTool)) return WORKSPACE_FILES_DISABLED;
  // A tool the offline profile holds back (team.ts offlineHeld) is left out and reported withheld, never refused.
  const running = zoneTools(resolved, settings.team.offlineHeld);
  for (const tool of running) {
    // The files and command switches are policy (page-source.ts), never a tool to run.
    if (isSwitchTool(tool)) continue;
    if (isConnectorToolId(tool)) {
      if (settings.connectors === undefined) return SEAT_TOOL_UNKNOWN;
      if (!settings.connectors.runtime.admissible(tool) && admittedState?.admittedConnectorTools.has(tool) !== true) return SEAT_TOOL_CONNECTOR_UNAPPROVED;
      continue;
    }
    const refusal = seatToolRefusal(tool, entry.credentialGroups, undefined, { githubMode: settings.config.github.mode ?? "token" });
    if (refusal !== undefined) return refusal;
    if (!settings.team.tools.includes(tool as ToolName)) return "tool-not-on-host";
  }
  // Every connector and data tool of the agent in one zone the operator declared, memory off unless it allows it,
  // counting the connectors it was admitted with whether or not their tools are still approved.
  const zone = settings.connectors !== undefined && running.some(isConnectorToolId)
    ? connectorZoneRefusal(settings.connectors, running, admittedState?.provenanceConnectors, effectiveMemoryRetentionDays(entry, settings.connectors.retentionDays))
    : undefined;
  if (zone !== undefined) return zone;
  // The connector tools are compiled for each answer (connectors.ts), and the file tools from the files switch
  // (host.ts filesTicked); the team carries only catalogue tools.
  return running.filter(isToolName);
}

/** The team this agent runs as: the host team with the profile's parts and its fenced tools in place of its own. */
function agentTeam(team: Team, profile: AgentProfile, tools: ToolName[]): Team {
  const gone = skillsGone(profile, team.skills);
  const kept = profile.skills?.ids.filter((id) => !gone.includes(id));
  const skills = kept === undefined ? team.skills
    : kept.length === 0 || team.skills === undefined ? undefined
      // The page's ids, from the pin's defaults and extras alike, are this agent's defaults: it runs with all of them.
      : { repository: team.skills.repository, commit: team.skills.commit, skills: kept };
  return {
    ...team,
    tools,
    toolsOff: team.toolsOff.filter((id) => tools.includes(id)),
    // Page text is plain text: no conditions are read from it.
    ...(profile.instructions === undefined ? {} : { instructions: profile.instructions, instructionParts: [{ kind: "text" as const, text: profile.instructions }] }),
    skills,
  };
}

/** The agent as it runs; call only for an entry `specRefusal` passes, with the same `admitted`. */
export function agentSpec(entry: HostEntry, settings: SpecSettings, admitted?: AdmittedEntryState): AgentSpec {
  const profile = entry.profile;
  if (profile === undefined) return built(entry, defaultTeam(settings.team), settings);
  const tools = profiledTools(entry, profile, settings, admitted);
  if (typeof tools === "string") throw new Error(`token-agent-spec-refused: ${tools}`);
  return built(entry, agentTeam(settings.team, profile, tools), settings);
}

/**
 * The agent's own name as people see it: its page name, else its bot's username, cleaned as a notice shows it
 * (relay-notify.ts). A username is never empty after cleaning, so the host team's name is never the fallback.
 */
export function agentName(entry: Pick<HostEntry, "agent" | "profile">): string {
  return sanitizeAgentName(entry.profile?.name ?? entry.agent.username, entry.agent.username);
}

/**
 * The effective set, link hosts and model of a team already fenced: link hosts come only from its own tools. The team
 * takes the agent's own name for its agent name, description and display name (the voice section's "You appear in
 * Rocket.Chat as"), and the agent's registry id for its agent id, which createAgent gives Mastra (agent.ts): Mastra
 * keys stored workflow snapshots and listSuspendedRuns by it, so agents on one host never share them.
 */
function built(entry: HostEntry, fenced: Team, settings: SpecSettings): AgentSpec {
  const name = agentName(entry);
  const { team: selected, pins } = withPackages(fenced, settings.packages, entry);
  const team: Team = { ...selected, agent: { id: entry.agent.agentId, name, description: name }, persona: { ...fenced.persona, displayName: name } };
  const set = effectiveSet(team);
  // A skill gone since it was saved is one more capability unavailable on this service (instructions.ts, about_me).
  const gone = skillsGone(entry.profile, settings.team.skills);
  const requested = entry.addedSkills ?? [];
  const names = pins.map((pin) => pin.name);
  const missing = requested.map((pin) => pin.name).filter((id) => !names.includes(id));
  const capabilities = requested.length + gone.length === 0 ? set : Object.freeze({ ...set,
    skills: Object.freeze([...new Set([...set.skills.filter((id) => !missing.includes(id)), ...names])]),
    dropped: Object.freeze([...set.dropped, ...gone, ...missing]),
    addedSkills: names, shadowedSkills: names.filter((id) => settings.packages?.shadowed(id)),
  });
  const root = settings.packages?.root;
  return { team, capabilities, ...(root && pins.length ? { added: { root, pins } } : {}), linkHosts: answerLinkHosts(capabilities.tools, settings.config), model: entry.profile?.model, skills: capabilities.skills.length > 0 };
}

/**
 * Whether a model (`<provider>/<model id>`, as a route names it) takes images, from the models.dev data @mastra/core
 * ships (modelSupportsAttachments, read from the installed package with no network call). A model it does not list
 * takes none, so an image is never sent to a model that would refuse the call.
 */
export function modelSeesImages(model: string): boolean {
  return modelSupportsAttachments(model) === true;
}

/**
 * What an agent's file tools do with images: read them when the team's ceiling allows images and the agent's model
 * takes them; with the ceiling on and a model that cannot, refuse them saying so ("model").
 */
export function agentImages(team: Pick<Team, "images">, model: string): ImageReach {
  if (!team.images) return false;
  return modelSeesImages(model) ? true : "model";
}

/**
 * Builds each token agent's catalogue tools: preserves the bridge's current-thread fence (`otherThread: false`),
 * passes the host's trusted `agentId` for per-agent quota isolation (`web_search`), and reads images only as
 * agentImages allows for the model the agent answers with.
 */
export function tokenAgentTools(
  team: Pick<Team, "images">,
  config: Parameters<typeof teamTools>[1],
  fetchImpl: Fetch,
  caches?: ReturnType<typeof sourceCaches>,
): HostParts["tools"] {
  return (set, access, agentId, model) => teamTools(set.tools, config, fetchImpl, access, caches, { images: agentImages(team, model), otherThread: false, agentId });
}

/** Whether two entries run differently: then the agent's Mastra agent is built again for its next turn (host.ts). */
export function profileChanged(was: HostEntry, next: HostEntry): boolean {
  return JSON.stringify([was.profile, was.addedSkills, was.credentialGroups, was.memoryRetentionDays, was.lessonsEnabled !== false])
    !== JSON.stringify([next.profile, next.addedSkills, next.credentialGroups, next.memoryRetentionDays, next.lessonsEnabled !== false]);
}

export function withPackages(team: Team, packages: SkillDocuments | undefined, entry: HostEntry) {
  const pins = (entry.addedSkills ?? []).flatMap((pin) => packages?.resolve(pin) ?? []);
  if (!pins.length || !packages) return { team, pins };
  const entries = new Map(team.skillCatalogue?.entries);
  for (const pin of pins) entries.set(pin.name, { needs: pin, summary: "" });
  return { team: { ...team, skillCatalogue: { entries, requireStatedNeeds: packages.requireStatedNeeds } }, pins };
}
