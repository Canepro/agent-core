import { agentDetails, agentNeedsAttention, agentStatus, agentSummary, type AgentView } from "../../../service/admin-client/agent-state.ts";
import { idShape } from "../../../service/admin-client/agent-views.ts";
import type { IUIKitSurfaceViewParam } from "@rocket.chat/apps-engine/definition/accessors";

// The admin command's modals (ADR 0079 Phase 2), built only from Rocket.Chat's UiKit blocks: section, context and
// actions, with plain_text for anything the engine sent, so no engine value becomes a link, mention or emphasis.
// Where a view is, and which page, is a ViewState: the view's private_metadata holds it as a JSON string, and each
// button that moves between views carries the state it moves to as its value, because a click on a modal's button
// brings the app the view's id and not the view. Agent buttons also carry a signature for the viewer. A list shows 10 rows a page.

export const adminActionId = "token-agent-admin";
export const agentActionId = "token-agent-admin-agents";
export const connectorActionId = "token-agent-admin-connectors";
export const modelActionId = "token-agent-admin-models";
export const lessonActionId = "token-agent-admin-lessons";
export const pageSize = 10;
/** The engine lists at most 500 rows (GET /quality/votes `limit`), so the last page that can hold one is 49 (0-based). */
const lastPage = 49;
const screens = ["home", "votes"] as const;
export type AdminScreen = (typeof screens)[number];
export interface ViewState { v: 1; screen: AdminScreen; page: number }

/** A view state exactly as the app writes it, or undefined for anything else. */
export function viewState(text: unknown): ViewState | undefined {
  if (typeof text !== "string" || text.length > 200) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const { v, screen, page, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || v !== 1 || !(screens as readonly unknown[]).includes(screen) || !Number.isSafeInteger(page) || (page as number) < 0 || (page as number) > lastPage) return undefined;
  return { v: 1, screen: screen as AdminScreen, page: page as number };
}

export const plain = (text: string) => ({ type: "plain_text", text, emoji: false });
export const section = (text: string) => ({ type: "section", text: plain(text) });
export const context = (text: string) => ({ type: "context", elements: [plain(text)] });
const button = (text: string, to: ViewState) => ({ type: "button", text: plain(text), actionId: adminActionId, value: JSON.stringify(to) });
export const actions = (...buttons: ReturnType<typeof button>[]) => ({ type: "actions", elements: buttons });
const home: ViewState = { v: 1, screen: "home", page: 0 };
export const homeButton = (text: string) => button(text, home);

export function modal(state: ViewState | AgentScreen | Record<string, unknown>, blocks: Record<string, unknown>[]): IUIKitSurfaceViewParam {
  return {
    // UIKitSurfaceType.MODAL as its string, so the bundle requires no more of Apps-Engine at run time than before.
    type: "modal" as unknown as IUIKitSurfaceViewParam["type"], title: plain("Agent admin"), blocks,
    close: { type: "button", text: plain("Close"), actionId: `${adminActionId}-close` },
    private_metadata: JSON.stringify(state),
  };
}

const modes = ["file-only", "hybrid", "postgres-primary"];

/** The first view: the engine's admin mode and what the command offers. Undefined for a mode the engine never sends. */
export function homeView(adminCommand: string, overview: Record<string, unknown>): IUIKitSurfaceViewParam | undefined {
  const { mode } = overview;
  if (typeof mode !== "string" || !modes.includes(mode)) return undefined;
  return modal(home, [
    section(`Admin mode: ${mode}`),
    actions(
      agentButton("View agents", firstPage),
      { type: "button", text: plain("View models"), actionId: modelActionId, value: JSON.stringify({ v: 1, screen: "providers", page: 0 }) },
    ),
    context(`/${adminCommand} agents lists agents. Add an agent ID to see its details.`),
    context(`/${adminCommand} models manages model providers and routes.`),
    actions({ type: "button", text: plain("View connectors"), actionId: connectorActionId, value: JSON.stringify({ v: 1, screen: "connectors", page: 0 }) }),
    context(`/${adminCommand} connectors lists connector options. Add an ID to see its details.`),
    section("Thumbs-down queue: answers people marked down in the last 7 days, newest first."),
    actions(button("Open the queue", { v: 1, screen: "votes", page: 0 })),
    context(`/${adminCommand} votes opens the queue directly.`),
  ]);
}

/** One row of the queue the view shows; nothing else of the engine's row is read. */
interface VoteRow { agentId: string; downCount: number; upCount: number; lastDownAt: string; triageStatus: string | null }
const agentShape = /^[A-Za-z0-9._:-]{1,128}$/;
const statusShape = /^[a-z][a-z-]{0,31}$/;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function voteRow(value: unknown): VoteRow | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { agentId, downCount, upCount, lastDownAt, triageStatus } = value as Record<string, unknown>;
  if (typeof agentId !== "string" || !agentShape.test(agentId) || !count(downCount) || !count(upCount)) return undefined;
  if (typeof lastDownAt !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(lastDownAt)) return undefined;
  if (triageStatus !== null && (typeof triageStatus !== "string" || !statusShape.test(triageStatus))) return undefined;
  return { agentId, downCount, upCount, lastDownAt: lastDownAt.slice(0, 10), triageStatus };
}

/** How many rows to ask the engine for so page `page` is full and one more row says whether a next page exists. */
export const votesLimit = (page: number): number => Math.min(500, (page + 1) * pageSize + 1);

/** One page of the thumbs-down queue, or undefined when the engine's list has a row this view cannot read. */
export function votesView(state: ViewState, listed: Record<string, unknown>): IUIKitSurfaceViewParam | undefined {
  const { items } = listed;
  if (!Array.isArray(items)) return undefined;
  const rows = items.map(voteRow);
  if (rows.some((row) => row === undefined)) return undefined;
  const from = state.page * pageSize;
  const shown = (rows as VoteRow[]).slice(from, from + pageSize);
  const more = rows.length > from + pageSize && state.page < lastPage;
  const moves = [button("Back", home), ...(state.page > 0 ? [button("Previous", { ...state, page: state.page - 1 })] : []), ...(more ? [button("Next", { ...state, page: state.page + 1 })] : [])];
  return modal(state, [
    context(shown.length === 0 ? "No thumbs-down answers on this page." : `Thumbs-down answers from the last 7 days, newest first. Rows ${String(from + 1)} to ${String(from + shown.length)}.`),
    ...shown.map((row) => section(`${row.agentId}: ${String(row.downCount)} down, ${String(row.upCount)} up, last ${row.lastDownAt}, ${row.triageStatus ?? "not triaged"}`)),
    actions(...moves),
  ]);
}

/** A view that says one fixed sentence, for a page turn the engine refused, with the way back to the first view. */
export function problemView(text: string): IUIKitSurfaceViewParam {
  return modal(home, [section(text), actions(button("Back", home))]);
}

export interface AgentScreen { form?: "create" | "edit" | "remove"; v: 1; screen: "agents"; page: number; id?: string }
export const firstPage: AgentScreen = { v: 1, screen: "agents", page: 0 };
export type Sign = (state: string) => string;

export function signedButton(text: string, actionId: string, state: object, sign?: Sign) {
  const payload = JSON.stringify(state);
  return { type: "button", text: plain(text), actionId, value: sign === undefined ? payload : JSON.stringify({ state, tag: sign(payload) }) };
}

export function verifySignedState(value: unknown, maxLen: number, sign: Sign): Record<string, unknown> | undefined {
  if (typeof value !== "string" || value.length > maxLen) return undefined;
  try {
    const { state, tag } = JSON.parse(value) as { state?: unknown; tag?: unknown };
    if (typeof state !== "object" || state === null || Array.isArray(state)) return undefined;
    if (tag !== sign(JSON.stringify(state))) return undefined;
    return state as Record<string, unknown>;
  } catch { return undefined; }
}

export function agentButton(text: string, state: AgentScreen, sign?: Sign) {
  return signedButton(text, agentActionId, state, sign);
}

// Block clicks carry only the button value and the host's view id. Never take a user or view id from metadata.
export function agentDestination(value: unknown, sign: Sign): AgentScreen {
  const state = verifySignedState(value, 300, sign) as Partial<Record<keyof AgentScreen, unknown>> | undefined;
  if (state?.v === 1 && state.screen === "agents" && count(state.page)
    && (state.id === undefined || (typeof state.id === "string" && idShape.test(state.id)))) {
    const form = state.form;
    if (form !== undefined && form !== "create" && form !== "edit" && form !== "remove") return firstPage;
    return { ...firstPage, page: state.page, id: state.id, form };
  }
  return firstPage;
}

const displayName = (agent: AgentView) => agent.name ?? agent.botUsername ?? agent.id;
const needsWarning = (agent: AgentView) => agentNeedsAttention(agent) || agent.held !== undefined
  || (agent.listening === undefined && agent.routeState === "available");
const needsAttention = (agent: AgentView) => agent.lastRefusal !== undefined || needsWarning(agent);

function identity(agent: AgentView) {
  const owner = agent.source === "page" ? "Agents page" : agent.source === "file" ? "Server file" : "Admin";
  return context([agent.botUsername && `@${agent.botUsername}`, agentStatus(agent), owner, `ID ${agent.id}`].filter(Boolean).join(" · "));
}

function warnings(agent: AgentView) {
  const refused = agent.lastRefusal;
  const blocks = [];
  if (refused) {
    const when = refused.at ? ` on ${refused.at.slice(0, 10)} at ${refused.at.slice(11, 16)} UTC` : "";
    blocks.push({ type: "callout", variant: "warning", title: plain("Save not applied"),
      text: plain(`${displayName(agent)} could not apply the last save${when}. The previous version is still in use. ${refused.advice}`) });
  }
  if (needsWarning(agent)) {
    blocks.push({ type: "callout", variant: "warning", text: plain(agentSummary({ ...agent, id: displayName(agent) }).join(" ")) });
  }
  return blocks;
}

export function agentsView(requested: AgentScreen, agents: AgentView[], sign: Sign): IUIKitSurfaceViewParam {
  const visible = agents.filter((agent) => agent.held !== "retired");
  const attention = visible.filter(needsAttention);
  const ordered = [...attention, ...visible.filter((agent) => !needsAttention(agent))];
  const state = requested.page * pageSize < ordered.length ? requested : firstPage;
  const from = state.page * pageSize;
  const shown = ordered.slice(from, from + pageSize);
  const moves: ReturnType<typeof button>[] = [];
  if (from > 0) moves.push(agentButton("Previous", { ...state, page: state.page - 1 }, sign));
  if (from + pageSize < ordered.length) moves.push(agentButton("Next", { ...state, page: state.page + 1 }, sign));
  const countLine = `${visible.length} agent${visible.length === 1 ? "" : "s"}, ${attention.length} need${attention.length === 1 ? "s" : ""} attention`;
  return modal(state, [
    context(visible.length === 0 ? "No agents configured." : countLine),
    { type: "actions", elements: [{ ...agentButton("New agent", { ...firstPage, form: "create" }, sign), style: "primary" }] },
    ...shown.flatMap(warnings),
    ...shown.flatMap((agent) => [
      { type: "divider" },
      { ...section(displayName(agent)), accessory: { ...agentButton("Open", { ...state, id: agent.id }, sign), accessibility_label: `Open ${displayName(agent)}` } },
      identity(agent),
    ]),
    actions(...moves, button("Back", home)),
  ]);
}

export function agentView(state: AgentScreen, agent: AgentView, sign: Sign): IUIKitSurfaceViewParam {
  const lessonsButton = signedButton("Lessons", lessonActionId, { v: 1, op: "list", agentId: agent.id, page: 0 }, sign);
  const controls: Record<string, unknown>[] = [];
  if (agent.source === "admin" && agent.revision && !agent.retiring) {
    controls.push({ ...agentButton("Edit", { ...state, form: "edit" }, sign), style: "primary" }, agentButton("Remove", { ...state, form: "remove" }, sign));
  }
  return modal(state, [
    section(displayName(agent)), identity(agent),
    ...warnings(agent),
    ...agentDetails(agent, true).map(section),
    ...(agent.source === "page" ? [{ type: "callout", variant: "info", text: plain("Read only here. To edit this agent, open Administration → AI Center → Agents in the workspace.") }] : []),
    { type: "actions", elements: [...controls, lessonsButton] },
    actions(button("Overview", home), agentButton("Back to agents", { ...firstPage, page: state.page }, sign)),
  ]);
}
