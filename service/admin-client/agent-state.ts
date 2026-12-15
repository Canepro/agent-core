import { isRoomListRestricted } from "../token-agent/room-scope.ts";
import { type BrowserHealth, type ConnectorBlock, browserSummary } from "../workspace/browser-health.ts";

export type InternetMode = "none" | "allow-list" | "full";
export type InternetReason = "internet-off" | "host-internet-off" | "host-internet-limited" | "runner-egress-unavailable" | "internet-revoke-pending" | "agent-stopped" | ConnectorBlock;
/** A running agent's observed Internet policy: configured vs effective mode, fixed reason, and site count only. */
export interface InternetView {
  setting: InternetMode;
  effective: InternetMode;
  reason?: InternetReason;
  sites: number;
}

/** One agent as the engine shows it, in values safe to print. */
export interface AgentView {
  id: string;
  /** Who owns it: `admin`, `file` or `page`. */
  source: string;
  name?: string;
  botUsername?: string;
  lastRefusal?: { at?: string; reason: string; advice: string };
  roomMode?: "dm_only" | "channels_only" | "channels_and_dm";
  askerMode?: "all_users" | "selected_users" | "all_except_selected";
  toolCount?: number;
  revision?: number;
  /** `set`, `missing` or `unreadable`; never a reference or fingerprint. */
  token?: string;
  custody?: string;
  /** The fixed code it is held for, when it does not run. */
  held?: string;
  bot?: string;
  model?: string;
  rooms?: number;
  onlyListedRooms?: boolean;
  tools?: string[];
  skills?: string[];
  retiring?: boolean;
  listening?: boolean;
  routeState?: "disabled" | "available" | "unavailable" | "unknown";
  /** A running agent's browser preview and sessions: availability and reason codes only. */
  browser?: BrowserHealth;
  /** A running agent's observed Internet access: configured vs effective mode, reason, and site count only. */
  internet?: InternetView;
  limits?: { running: number; perHour: number; perDay: number };
}

function agentState({ retiring, held, token, listening, routeState }: AgentView) {
  if (retiring === true || held === "retiring" || held === "retired") return "retiring";
  if (held !== undefined && held !== "token-missing" && held !== "token-unreadable") return "held";
  if (token === "missing" || held === "token-missing") return "token-missing";
  if (token === "unreadable" || held === "token-unreadable") return "token-unreadable";
  if (routeState === "disabled") return "route-off";
  if (listening === false) return "not-listening";
  if (listening === true) return "listening";
  return routeState === undefined ? "configured" : "unknown";
}

export function agentNeedsAttention(view: AgentView): boolean {
  const state = agentState(view);
  return state === "listening" || state === "unknown" ? view.routeState !== "available" : state !== "configured" && state !== "retiring";
}

// A listener observation says nothing about whether the model can answer.
function health(view: AgentView, state: ReturnType<typeof agentState>): [sentence: string, next?: string] {
  const { held, source } = view;
  const step = (admin: string, operator: string) =>
    source === "file" ? operator : source === "page" ? "Its owner can fix this on the Agents page." : admin;
  const tokenStep = (admin: string, operator: string) => step(view.custody === "sealed-db" ? admin : operator, operator);
  switch (state) {
    case "route-off":
      return ["This agent's model route is disabled.", "Ask the operator to enable the model route."];
    case "listening": case "not-listening": case "unknown": {
      const sentence = state === "listening" ? "Listening." : state === "not-listening" ? "Not listening."
        : "The engine cannot tell whether this agent is listening.";
      if (view.routeState === undefined) return [`${sentence} No model route matches this agent.`,
        step("Choose a model with a matching route in this agent's settings.", "Ask the operator to set a model route for this agent.")];
      if (view.routeState === "unknown") return [`${sentence} The model route status is unknown.`, "Check again in a moment."];
      if (view.routeState === "unavailable") return [`${sentence} The model route is unavailable.`, "Ask the operator to check the model route."];
      if (state === "unknown") return [sentence, "Check again in a moment."];
      return [sentence, state === "listening" ? "If you have access, ask the agent a question." : "Ask the operator to check the agent's connection."];
    }
    case "configured":
      return ["Configured."];
    case "retiring":
      return held === "retired"
        ? ["This agent has retired.", step("Use a new agent ID.", "Ask the operator to use a new agent ID in the registry file.")]
        : ["This agent is retiring.", "Check again after removal finishes."];
    case "token-missing":
      return ["This agent has no token.", tokenStep("Add this agent's token.", "Ask the operator to add this agent's token.")];
    case "token-unreadable":
      return ["The engine cannot read this agent's token.", tokenStep("Replace this agent's token.", "Ask the operator to replace this agent's token.")];
    case "held":
      if (held === "identity-taken" || held === "identity-held-by-admin-agent") {
        return ["Held because another agent uses this bot account.", step("Create a new agent with its own agent ID and bot account.",
          "Ask the operator to set a different bot account in the registry file.")];
      }
      if (held === "id-held-by-admin-agent" || held === "agent-id-retired") {
        return ["Held because this agent ID is reserved.", step("Create a new agent with a different agent ID.",
          "Ask the operator to give it a different agent ID in the registry file.")];
      }
      if (held === "agent-limit-reached") {
        return ["Held because the engine's agent limit is reached.", "Ask the operator to raise the agent limit or remove an agent."];
      }
      return ["This agent is on hold.", "Ask the operator to check the hold reason."];
  }
}

export function agentStatus(view: AgentView): string {
  return health(view, agentState(view))[0].replace(/\.$/, "");
}

function recorded({ source, revision, token }: AgentView): string {
  return [
    source, revision === undefined ? undefined : revision === 0 ? "revision not recorded" : `revision ${revision}`,
    token === undefined ? undefined : `token ${token}`,
  ].filter(Boolean).join(", ");
}

/** What the operator is about to change. */
export const agentLine = (view: AgentView): string => `${view.name ? `${view.name} (${view.id})` : view.id}, ${recorded(view)}${view.held === undefined ? "" : ", held"}`;

export function agentSummary(view: AgentView): string[] {
  const state = agentState(view);
  if (view.source === "page" && state === "configured") return [`${view.id}: Managed on the Agents page. Its owner turns it on or off there.`];
  const [sentence, next] = health(view, state);
  const line = `${view.id}: ${sentence}`;
  const action = next === undefined ? "" : " " + next;
  if (view.source === "file") return [line, "This agent is managed in the registry file." + action];
  if (view.source === "page") return [line, "This agent is managed on the Agents page." + action];
  return [line + action];
}

/** Compact list line for a listening agent, keeping route warnings visible without repeating owner or prompt boilerplate. */
export function agentActiveSummary(view: AgentView): string | undefined {
  const state = agentState(view);
  return state === "listening" ? `${view.id}: ${health(view, state)[0]}` : undefined;
}

const internetLabel: Record<InternetMode, string> = { none: "Off", "allow-list": "Approved sites", full: "Public internet" };

function internetSummary({ setting, effective, reason, sites }: InternetView): string {
  const head = `Internet: ${internetLabel[setting]}.`;
  const count = `${sites} approved ${sites === 1 ? "site" : "sites"}`;
  if (reason === "agent-stopped") return `${head} This agent is not running.`;
  if (reason === "connector-unverified") return `${head} The engine has not checked the connector yet. Access stays off until the check passes.`;
  if (reason === "connector-unavailable") return `${head} Access stays off until an operator checks the connector and its policy.`;
  if (reason === "connector-attached") return `${head} The connector zone keeps commands offline and blocks interactive browsing. An operator can review the zone's --sandbox setting.`;
  if (reason === "internet-revoke-pending") return `${head} Internet access is being revoked, so this agent stays offline for now.`;
  if (setting === "none" || reason === "internet-off") return `${head} This agent stays offline.`;
  if (reason === "host-internet-off") return `${head} This server allows no internet, so this agent stays offline.`;
  if (reason === "runner-egress-unavailable") return `${head} Internet egress is unavailable on the runner, so this agent stays offline.`;
  if (reason === "host-internet-limited") {
    if (effective === "allow-list" && sites > 0) {
      return setting === "full"
        ? `${head} This server allows at most Approved sites, so this agent uses its approved sites (${sites}).`
        : `${head} This server limits this agent to ${count}.`;
    }
    return setting === "full"
      ? `${head} This server allows at most Approved sites, and this agent has no usable approved sites, so it stays offline.`
      : `${head} This server allows none of this agent's approved sites, so this agent stays offline.`;
  }
  if (effective === "full" && setting === "full") return `${head} Active for this agent.`;
  if (effective === "allow-list" && sites > 0) return `${head} Active for ${count}.`;
  return `${head} This agent stays offline.`;
}

export function agentDetails(view: AgentView, inChat = false): string[] {
  const { bot, model, rooms, tools, skills, limits } = view;
  return [
    ...(inChat ? [] : [`Owner: ${view.source}`]),
    ...(view.revision === undefined ? [] : [`Revision: ${view.revision === 0 ? "not recorded" : view.revision}`]),
    ...(view.token === undefined ? [] : [`Token: ${view.token}`]),
    ...(view.held === undefined ? [] : [`hold code: ${view.held}`]),
    ...(inChat || bot === undefined ? [] : [`Bot user: ${bot}`]),
    ...(rooms === undefined ? [] : [`Rooms: ${view.roomMode === "dm_only" ? "direct messages only"
      : isRoomListRestricted({ onlyListedRooms: view.onlyListedRooms }) ? `${rooms} (only these rooms)` : "any joined room"}${view.roomMode === "channels_and_dm" ? " and direct messages" : ""}`]),
    ...(view.askerMode === undefined ? [] : [`Who may ask: ${view.askerMode === "all_users" ? "all eligible users" : view.askerMode === "selected_users" ? "selected users" : "all except selected users"}`]),
    ...(model === undefined ? [] : [`Model: ${model}`]),
    ...(view.toolCount === undefined ? [] : [`Tools: ${view.toolCount}`]),
    ...(tools === undefined ? [] : [`Tools: ${tools.join(", ") || "none"}`]),
    ...(skills === undefined ? [] : [`Skills: ${skills.join(", ") || "none"}`]),
    ...(limits === undefined ? [] : [`Question limits: ${limits.running} at once, ${limits.perHour} per hour, ${limits.perDay} per day`]),
    ...(view.browser === undefined ? [] : [browserSummary(view.browser)]),
    ...(view.internet === undefined ? [] : [internetSummary(view.internet)]),
  ];
}

/** Fixed text only, even for a code from a newer engine. */
export function agentProblem(code: unknown, fallback = "The engine refused the request to read agents."): string {
  switch (code) {
    case "agent-id-invalid":
    case "invalid-agent-id": return "Use an agent ID of up to 41 lowercase letters, digits and hyphens, starting with a letter or digit.";
    case "agent-not-found": return "No agent has that ID.";
    case "not-found": return "This engine does not offer agent lists or details yet.";
    case "coordinator-unavailable": return "The engine cannot read agents right now. Try again in a moment.";
    case "unauthorized":
    case "signin-throttled": return "The engine could not verify the admin request.";
    case "rate-limited": return "Too many admin requests this minute. Try again in a minute.";
    case "operator-token-required": return "Only the engine's operator can do that.";
    case "admin-role-required": return "Only an active, local workspace administrator can do that.";
    case "role-lookup-unavailable": return "The agents' engine could not check your role just now. Try again in a moment.";
    case "mixed-change": return "Save the restrictions first, then reopen the agent to add access.";
    case "agent-partly-applied": return "Restrictions were saved, but the rest could not be applied. Reopen the agent and check its settings.";
    case "agent-save-unconfirmed": return "The save could not be confirmed. Reopen the agent and check its settings before trying again.";
    case "reply-invalid": return "The engine returned an invalid agent record.";
    default: return fallback;
  }
}
