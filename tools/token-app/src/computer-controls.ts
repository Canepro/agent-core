import {
  approvedSiteLines, internetLabels, internetOfferDisplay, maxAgentHosts, offeredModes,
  type InternetDisplay, type InternetOffer,
} from "../../../service/admin-client/agent-fields.ts";
import { plain } from "./admin-view.ts";

type Row = Record<string, unknown>;
interface Option { value: string; text: ReturnType<typeof plain> }

export interface ComputerOffer {
  readonly tools: readonly string[];
  readonly internet?: InternetOffer;
}

export interface ComputerFields {
  readonly add: (key: string, label: string, element: Row, optional?: boolean, hint?: string) => void;
  readonly select: (key: string, label: string, options: Option[], value?: unknown) => void;
  readonly rooms: (key: string, label: string) => void;
  readonly section: (text: string) => void;
  readonly context: (text: string) => void;
}

export const computerDefaults: Readonly<Record<string, string>> = { commands: "off", browser: "off", internet: "off", "connector-workspace-approval": "once" };

const option = (value: string, label = value): Option => ({ value, text: plain(label) });
const commandLabels: Readonly<Record<string, string>> = { off: "Off", ask: "Ask for approval", allow: "Allow without approval" };
const browserLabels: Readonly<Record<string, string>> = { off: "Off", ask: "Ask", allow: "Allow" };

const siteList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

function modeOptions(offered: readonly string[], labels: Readonly<Record<string, string>>, current: unknown): Option[] {
  const items = offered.map((mode) => option(mode, labels[mode] ?? mode));
  if (typeof current === "string" && current !== "" && !offered.includes(current)) {
    items.push(option(current, `${labels[current] ?? current} (not allowed on this server)`));
  }
  return items;
}

function internetNotes(display: InternetDisplay, hostCount: number | undefined): string[] {
  const lines = [display.options.filter((one) => one.offered).map((one) => `${one.label}: ${one.note}`).join(" ")];
  if (display.unavailable.length > 0) {
    lines.push(`Not allowed on this server: ${display.unavailable.map((one) => one.label).join(", ")}.`);
  }
  if (display.limitLine !== undefined) lines.push(display.limitLine);
  else if (display.unavailable.length > 0) lines.push(display.maxLine);
  if (display.hostLimitNote !== undefined) {
    lines.push(hostCount !== undefined && hostCount > 0
      ? `${display.hostLimitNote.replace(/\.$/, "")} (${hostCount} ${hostCount === 1 ? "pattern" : "patterns"}).`
      : display.hostLimitNote);
  }
  return lines;
}

/** Computer controls: independent Commands and Browser permissions sharing one Internet choice and site list. */
export function addComputerControls(fields: ComputerFields, offer: ComputerOffer, values: Readonly<Row>): void {
  const modes = offeredModes(offer.tools, offer.internet);
  const savedCommands = values["commands"] ?? "off";
  const savedBrowser = values["browser"] ?? "off";
  const savedInternet = values["internet"] ?? "off";
  const savedSites = siteList(values["approved-sites"]);
  const display = internetOfferDisplay(offer.internet, savedInternet, savedSites);

  fields.section("Computer");
  fields.select("commands", "Commands", modeOptions(modes.commands, commandLabels, savedCommands), savedCommands);
  if (modes.commands.length > 1 || values["command-rooms"] !== undefined) {
    fields.rooms("command-rooms", "Restrict commands to rooms");
    fields.context(values["command-rooms"] === undefined ? "Leave blank to allow commands and the browser in all the agent's rooms." : "Clearing the list stops commands and the browser in every room.");
  }
  fields.select("browser", "Browser", modeOptions(modes.browser, browserLabels, savedBrowser), savedBrowser);
  if (offer.tools.includes("workspace_files") || values["connector-workspace-approval"] !== undefined) {
    fields.select("connector-workspace-approval", "With connectors", [
      option("once", "Ask every time"), option("conversation", "Let the asker approve for this thread"),
    ], values["connector-workspace-approval"] ?? "once");
    fields.context("Only for new room files and offline browser actions. Each action type asks separately. Reading private data or requiring a named approver keeps approvals single-use.");
  }
  if (display.max === "off" && savedInternet === "off" && savedSites.length === 0) {
    fields.context(display.maxLine);
    return;
  }
  fields.select("internet", "Internet", modeOptions(modes.internet, internetLabels, savedInternet), savedInternet);
  fields.context("One Internet choice and site list cover both Commands and Browser whenever either is enabled.");
  for (const note of internetNotes(display, offer.internet?.hosts?.length)) {
    fields.context(note);
  }
  if (display.max !== "off" || savedInternet === "approved-sites" || savedSites.length > 0) {
    fields.add("approved-sites", "Approved sites", {
      type: "plain_text_input",
      multiline: true,
      placeholder: plain(`One host or *.wildcard per line, up to ${maxAgentHosts}`),
      ...(savedSites.length > 0 ? { initialValue: savedSites.join("\n") } : {}),
    }, true, "Only used when Internet is Approved sites.");
  }
}

/** Split the multiline host list with the shared agent-fields parser without duplicating host validation. */
export function readApprovedSites(raw: string | undefined): string[] | undefined {
  return raw === undefined ? undefined : approvedSiteLines(raw);
}

export function computerRefusalField(code: unknown): string | undefined {
  if (code === "internet-not-available" || code === "internet-above-ceiling") return "internet";
  if (code === "internet-allow-list-empty" || code === "internet-host-outside-ceiling") return "approved-sites";
  return undefined;
}

const computerPaths: Readonly<Record<string, string>> = {
  "agent.approvalPolicy.computer": "commands",
  "agent.approvalPolicy.computerRoomIds": "command-rooms",
  "agent.approvalPolicy.connectorWorkspaceApproval": "connector-workspace-approval",
  "agent.approvalPolicy.browser": "browser",
  "agent.approvalPolicy.internet": "internet",
  "agent.approvalPolicy.allowList": "approved-sites",
};

export function computerErrorField(code: unknown, name: string): string | undefined {
  if (code === "token-agent-registry-invalid") {
    return Object.entries(computerPaths).find(([path]) => name === path || name.startsWith(`${path}.`))?.[1];
  }
  if (code !== "over-offer") return undefined;
  if (name === "computer") return "commands";
  if (name === "browser") return "browser";
  if (name === "internet") return "internet";
  if (name === "allowList") return "approved-sites";
  return undefined;
}
