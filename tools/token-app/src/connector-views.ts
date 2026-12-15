import type { IHttp, IRead, IUIKitSurfaceViewParam } from "@rocket.chat/apps-engine/definition/accessors";
import {
  connectorCatalogue,
  connectorChoice,
  connectorDirectory,
  type ConnectorChoice,
  type ConnectorStatus,
} from "../../../service/admin-client/connector-catalogue.ts";
import { adminProblem, adminRequest, navigationSigner } from "./admin-request.ts";
import { actions, connectorActionId, context, homeButton, modal, pageSize, plain, section, type Sign } from "./admin-view.ts";

// Read-only `/<command>-admin connectors [id]` views: browse trusted setup options from
// service/admin-client/connector-catalogue.ts with real status from GET /v1/admin/connectors/catalogue.
// Every string renders as plain_text (emoji: false), never Markdown. No credentials, links from users,
// engine writes or dynamic engine text appear here. Against an older engine (HTTP 404), the directory
// stays browsable with an explicit status-unavailable notice.

const unavailable = "The agents' engine is not available right now. Try again in a moment.";
const lastConnectorPage = 49;
const maxButtonValueChars = 300;

export { connectorActionId };

export const isConnectorAction = (actionId: unknown): boolean => actionId === connectorActionId;

export interface ConnectorScreen {
  readonly v: 1;
  readonly screen: "connectors";
  readonly page: number;
  readonly id?: string;
}

export const firstConnectorPage: ConnectorScreen = { v: 1, screen: "connectors", page: 0 };

type LiveDirectory =
  | { readonly kind: "on"; readonly byId: ReadonlyMap<string, ConnectorStatus> }
  | { readonly kind: "off" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "older-engine" };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isValidPage = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= lastConnectorPage;

export function connectorButton(text: string, state: ConnectorScreen, sign?: Sign) {
  const value = JSON.stringify(state);
  return {
    type: "button",
    text: plain(text),
    actionId: connectorActionId,
    value: sign === undefined ? value : JSON.stringify({ state, tag: sign(value) }),
  };
}

/** Verify a signed navigation button for this administrator; anything else returns to page 0. */
export function connectorDestination(value: unknown, sign: Sign): ConnectorScreen {
  if (typeof value !== "string" || value.length > maxButtonValueChars) return firstConnectorPage;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return firstConnectorPage;
  }
  if (!isPlainObject(parsed)) return firstConnectorPage;
  const { state, tag, ...outerRest } = parsed;
  if (Object.keys(outerRest).length > 0 || typeof tag !== "string" || !isPlainObject(state)) return firstConnectorPage;
  const { v, screen, page, id, ...innerRest } = state;
  if (Object.keys(innerRest).length > 0 || v !== 1 || screen !== "connectors" || !isValidPage(page)) return firstConnectorPage;
  if (id === undefined) {
    if (tag !== sign(JSON.stringify(state))) return firstConnectorPage;
    return { v: 1, screen: "connectors", page };
  }
  if (typeof id !== "string" || connectorChoice(id) === undefined) return firstConnectorPage;
  if (tag !== sign(JSON.stringify(state))) return firstConnectorPage;
  return { v: 1, screen: "connectors", page, id };
}

function listStatusLabel(id: string, live: LiveDirectory): string {
  switch (live.kind) {
    case "off":
      return "Connectors off";
    case "unavailable":
      return "Status unavailable";
    case "older-engine":
      return "Status unavailable (older engine)";
    case "on": {
      const row = live.byId.get(id);
      if (row === undefined) return "Status unknown";
      if (row.configured === 0) return "No declaration";
      if (row.available === 0) return `${row.configured} configured, no tools available`;
      return `${row.configured} configured, ${row.available} with tools available`;
    }
  }
}

function listBanner(adminCommand: string, live: LiveDirectory): string {
  switch (live.kind) {
    case "off":
      return "Connectors are off on this engine. Ask the operator to enable connectors before setting one up.";
    case "unavailable":
      return "Connector status is unavailable right now. Try again in a moment.";
    case "older-engine":
      return "Connector status is unavailable on this engine. Upgrade the engine to see live connector status.";
    case "on":
      return `Counts show which connections have approved tools. Use /${adminCommand} connectors <id> to open one directly.`;
  }
}

function detailStatusLine(id: string, live: LiveDirectory): string {
  switch (live.kind) {
    case "off":
      return "Status: Connectors are off on this engine.";
    case "unavailable":
      return "Status: Unavailable right now. Try again in a moment.";
    case "older-engine":
      return "Status: Unavailable on this engine. Upgrade the engine to see live connector status.";
    case "on": {
      const row = live.byId.get(id);
      if (row === undefined) return "Status: Unknown (this engine did not report status for this option).";
      if (row.configured === 0) return "Status: No declaration. Ask the operator to check the satisfies list for any existing connector.";
      if (row.available === 0) {
        return `Status: ${row.configured} configured, no tools available yet.`;
      }
      return `Status: ${row.configured} configured, ${row.available} with tools available.`;
    }
  }
}

function detailNextStep(choice: ConnectorChoice, live: LiveDirectory): string {
  const row = live.kind === "on" ? live.byId.get(choice.id) : undefined;
  if (row?.available) return `Assign the approved tools to an agent, then try one read with the intended account. ${choice.setup}`;
  if (row?.configured) return `Have the operator review and approve the reads you need. For a personal connection, sign in with the agent in a direct message after setup. ${choice.setup}`;
  return choice.setup;
}

function connectorsListView(
  adminCommand: string,
  requested: ConnectorScreen,
  live: LiveDirectory,
  sign: Sign,
): IUIKitSurfaceViewParam {
  const state: ConnectorScreen = requested.page * pageSize < connectorCatalogue.length
    ? { v: 1, screen: "connectors", page: requested.page }
    : firstConnectorPage;
  const from = state.page * pageSize;
  const shown = connectorCatalogue.slice(from, from + pageSize);
  const moves = [homeButton("Back")];
  if (from > 0) moves.push(connectorButton("Previous", { v: 1, screen: "connectors", page: state.page - 1 }, sign));
  if (from + pageSize < connectorCatalogue.length) moves.push(connectorButton("Next", { v: 1, screen: "connectors", page: state.page + 1 }, sign));
  return modal({ ...state }, [
    context(shown.length === 0
      ? "No connector options listed."
      : `Connector options ${from + 1} to ${from + shown.length} of ${connectorCatalogue.length}.`),
    context(listBanner(adminCommand, live)),
    ...shown.flatMap((choice) => [
      section(`${choice.title} (${choice.id}) · ${choice.group} — ${listStatusLabel(choice.id, live)}`),
      actions(connectorButton(`View ${choice.title}`, { v: 1, screen: "connectors", page: state.page, id: choice.id }, sign)),
    ]),
    actions(...moves),
  ]);
}

function connectorDetailView(
  state: ConnectorScreen,
  choice: ConnectorChoice,
  live: LiveDirectory,
  sign: Sign,
): IUIKitSurfaceViewParam {
  const blocks: Record<string, unknown>[] = [
    section(`${choice.title} (${choice.id}) · ${choice.group}`),
    section(`Example: ${choice.example}`),
    section(detailStatusLine(choice.id, live)),
    section(detailNextStep(choice, live)),
    context("Ask the operator to set up access. Keep keys and private server addresses out of chat."),
  ];
  if (choice.endpoint !== undefined && choice.endpoint !== "") {
    blocks.push(section(`Default endpoint: ${choice.endpoint}`));
  }
  blocks.push(
    section(`Docs: ${choice.docs}`),
    context("Counts show tool availability on the engine. Agent assignment and sign-in are separate. This list makes no provider calls."),
    actions(connectorButton("Back to connectors", { v: 1, screen: "connectors", page: state.page }, sign), homeButton("Overview")),
  );
  return modal({ ...state }, blocks);
}

async function fetchDirectory(read: IRead, http: IHttp, actorId: string): Promise<LiveDirectory | string> {
  const answer = await adminRequest(read, http, actorId, { method: "GET", path: "/connectors/catalogue" });
  if (typeof answer === "string") return adminProblem(answer) ?? unavailable;
  if (answer.status === 404) return { kind: "older-engine" };
  if (answer.status < 200 || answer.status >= 300) return adminProblem(answer) ?? unavailable;
  const parsed = connectorDirectory(answer.body);
  if (parsed === undefined) return "The connector list from the engine is invalid. Try again in a moment.";
  switch (parsed.state) {
    case "off":
      return { kind: "off" };
    case "unavailable":
      return { kind: "unavailable" };
    case "on":
      return { kind: "on", byId: new Map(parsed.items.map((item) => [item.id, item])) };
  }
}

/**
 * Open `/<command>-admin connectors [id]` or follow a signed connector button click.
 * Direct unknown or forged IDs fail locally before any engine call and never echo the ID.
 */
export async function connectorsFor(
  read: IRead,
  http: IHttp,
  adminCommand: string,
  actorId: string,
  destination: { readonly id?: string; readonly value?: unknown },
): Promise<IUIKitSurfaceViewParam | string> {
  const sign = await navigationSigner(read, actorId);
  if (sign === undefined) return adminProblem("off") ?? unavailable;
  if (destination.id !== undefined) {
    const choice = connectorChoice(destination.id.toLowerCase());
    if (choice === undefined) {
      return `No connector option has that ID. Use /${adminCommand} connectors to see the list.`;
    }
    const live = await fetchDirectory(read, http, actorId);
    if (typeof live === "string") return live;
    const index = connectorCatalogue.findIndex((item) => item.id === choice.id);
    const page = index >= 0 ? Math.min(lastConnectorPage, Math.floor(index / pageSize)) : 0;
    return connectorDetailView({ v: 1, screen: "connectors", page, id: choice.id }, choice, live, sign);
  }
  const state = connectorDestination(destination.value, sign);
  const live = await fetchDirectory(read, http, actorId);
  if (typeof live === "string") return live;
  if (state.id !== undefined) {
    const choice = connectorChoice(state.id);
    if (choice !== undefined) return connectorDetailView(state, choice, live, sign);
  }
  return connectorsListView(adminCommand, state, live, sign);
}
