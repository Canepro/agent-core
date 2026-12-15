// The seat report contract shared by both report senders: versions, negotiation and catalogue tool entries.

import type { CatalogueToolEntry } from "../contract/builder.ts";
import { toolNames, toolReaches, workspaceBrowserTool, workspaceCommandsTool, workspaceCommandsUnaskedTool, workspaceFilesTool } from "../tools/catalogue.ts";
import type { InternetMode } from "../workspace/egress-policy.ts";

/**
 * The seat report's own contract versions this engine builds, oldest first, apart from the seat record's
 * (`SEAT_RECORD_CONTRACT_VERSION`, 1.1.0). 1.2.0 adds `seats[].allowedTools` and `catalogue.toolEntries` to 1.1.0.
 * 1.3.0 adds the operator's approved connector tools to both, each entry with the operator's scope note
 * (`toolEntries[].note`), and a fixed `seats[].advice` sentence for a seat refused for breaking the operator's data
 * zones; it changes nothing else. Decision 514 fixes the line: 1.4.0 adds the required `setup` block (the operator's
 * connectors, zones and credential groups), and 1.5.0 adds, per seat, the `removing` state and a `removal`
 * observation (ADR 0065 decision 4). The engine builds 1.4.0 and 1.5.0 only with a source for `setup`
 * (`SeatReporterOptions.setup`), since a page reads that block as the engine's whole setup. 1.6.0 adds, per running
 * seat, `toolHealth`, the `withheld` connector tools with a fixed reason each, `advice` and `retainedSelections`, a
 * `state` on a withheld tool's catalogue entry, and `setup.availability`, so a setup the engine cannot read now is
 * reported as unavailable rather than left out or sent empty. 1.7.0 adds `setup.connectorActions`, whether connector
 * actions are on for this host, on both an available and an unavailable setup. A workspace that offers only up to
 * 1.5.0 or 1.6.0 never receives that field. 1.8.0 adds `capacity`, an optional `seatsTruncated`, and an optional
 * `refusedClaims` list. A workspace that does not offer 1.8.0 stays on its own version and never receives them.
 * 1.9.0 adds `catalogue.skillEntries`: each skill the engine serves, with its summary, the capabilities it uses, and
 * its state and reason on this engine (skill-state.ts). 1.9.1 adds `capacity.newAgentAllowedTools`.
 * 1.10.0 replaces both room lists with `capacity.roomCeiling` and adds `setup.warnings` (ADR 0086).
 */
export const SEAT_REPORT_CONTRACT_VERSIONS = ["1.2.0", "1.3.0", "1.4.0", "1.5.0", "1.6.0", "1.7.0", "1.8.0", "1.9.0", "1.9.1", "1.10.0"] as const;
export type SeatReportContractVersion = (typeof SEAT_REPORT_CONTRACT_VERSIONS)[number];
/** Reasons a 1.8.0 `refusedClaims` entry may carry. A transient store failure is logged and retried, never listed. */
export const REFUSED_CLAIM_REASONS = ["capacity-full", "seat-collision", "seat-retired", "agent-not-bot", "seat-id-invalid"] as const;
export type RefusedClaimReason = (typeof REFUSED_CLAIM_REASONS)[number];
/** What the engine sends while the workspace has offered no version it builds: every workspace since 1.2.0 takes it. */
const SEAT_REPORT_DEFAULT_VERSION: SeatReportContractVersion = "1.2.0";
/** The highest version the engine builds without a source for 1.4.0's `setup` block. */
export const SEAT_REPORT_HIGHEST_WITHOUT_SETUP: SeatReportContractVersion = "1.3.0";

/** The versions that need a readable `setup` and have no way to say it is unavailable: skipped while it is. */
export const SEAT_REPORT_VERSIONS_NEEDING_SETUP: readonly SeatReportContractVersion[] = Object.freeze(["1.4.0", "1.5.0"]);

/**
 * The version to send: the highest one both the workspace's last offer and this engine name, up to `highest` and not
 * in `skip`, or 1.2.0 when the workspace offered none (an older page, or no answer yet) or none this engine builds.
 * Never a version above 1.2.0 the workspace did not offer.
 */
export function negotiateReportVersion(
  offered: readonly string[] | undefined,
  highest: SeatReportContractVersion = SEAT_REPORT_HIGHEST_WITHOUT_SETUP,
  skip: readonly SeatReportContractVersion[] = [],
): SeatReportContractVersion {
  if (offered !== undefined) {
    for (const version of [...SEAT_REPORT_CONTRACT_VERSIONS].reverse()) {
      if (reportsAtLeast(highest, version) && !skip.includes(version) && offered.includes(version)) return version;
    }
  }
  return SEAT_REPORT_DEFAULT_VERSION;
}

export const reportsAtLeast = (version: SeatReportContractVersion, floor: SeatReportContractVersion): boolean =>
  SEAT_REPORT_CONTRACT_VERSIONS.indexOf(version) >= SEAT_REPORT_CONTRACT_VERSIONS.indexOf(floor);

// What the Agents page shows beside a Rocket.Chat room tool (decision 535, ADR 0053 Rule 1): who can end up reading
// what the tool reads. Selecting public channels for a listed-room tool is the admin's publication choice, so the note
// names that whole audience, including readers of the answer room who cannot ask the agent.
const answerAudience = "Answers are posted in the room where the question was asked, so everyone who can read that room, now or later, can read them, including people who can view the room but cannot ask this agent, and they can be forwarded from there.";
const listedRooms = `It reads messages and thread replies from every public channel selected for this agent. Anyone allowed to ask the agent can get that text in an answer, even if they cannot open that channel themselves. ${answerAudience}`;
const ROOM_TOOL_NOTES: Readonly<Record<string, string>> = Object.freeze({
  rocketchat_thread_read: `It reads the thread the question was asked in. ${answerAudience}`,
  rocketchat_attachment_read: `It reads files posted in the thread the question was asked in, with secret-looking text such as keys and passwords hidden first; it reads images such as screenshots only when the engine allows images and the agent's model can read them. ${answerAudience}`,
  rocketchat_room_read: listedRooms,
  rocketchat_room_search: listedRooms,
});

/** What ticking Files on the Agents page allows, in one sentence (1.3.0 and later, ADR 0070). */
export const workspaceFilesNote = "Allows this agent to keep files for a conversation and, with a person's approval, save to the room's shared files.";

/** What ticking each command switch or the browser on the Agents page allows, in a short note (1.3.0 and later, ADR 0082); a Map, so no
 * inherited key such as `constructor` reads as a switch. */
export const commandSwitchNotes: ReadonlyMap<string, { name: string; note: string }> = new Map([
  [workspaceCommandsTool, { name: "Commands", note: "Lets this agent run commands on its own offline computer. A person approves each command, or all commands in a conversation or a room. Commands cannot reach the internet, other rooms or the server." }],
  [workspaceCommandsUnaskedTool, { name: "Commands without asking", note: "Lets this agent run commands on its own offline computer with no approval card. Agents with a connector still ask every time." }],
  [workspaceBrowserTool, { name: "Browser", note: "Lets this agent preview files, fill forms, click and post screenshots on a copy of its working files with no internet. Requires Files. Agents with a connector can use interactive sessions only when enabled for the agent (clicks, typing and selections ask every time). With a connector, no screenshot is posted once an answer has read data from a connected account." }],
]);

/** What ticking each command switch or the browser on the Agents page allows when the host allows internet (1.3.0 and later, ADR 0081 / 0082). */
const onlineSwitchNotes: Readonly<Record<Exclude<InternetMode, "none">, ReadonlyMap<string, string>>> = {
  "allow-list": new Map([
    [workspaceCommandsTool, "Lets this agent run commands on its own computer. Offline by default; this server can also allow commands to reach operator-approved sites (without saved files). A person approves each command, or all commands in a conversation or a room. Commands cannot reach other rooms or the server."],
    [workspaceCommandsUnaskedTool, "Lets this agent run offline commands on its own computer with no approval card. Agents with a connector still ask every time, and online commands still require approval cards."],
    [workspaceBrowserTool, "Lets this agent preview HTML or SVG files as offline screenshots and run interactive browser sessions on a copy of working files, or on operator-approved websites when enabled for the agent (subject to online browser isolation). Requires Files. Agents with a connector can use interactive sessions only when enabled for the agent (clicks, typing and selections ask every time). With a connector, no screenshot is posted once an answer has read data from a connected account."],
  ]),
  full: new Map([
    [workspaceCommandsTool, "Lets this agent run commands on its own computer. Offline by default; this server can also allow commands to reach approved sites or public websites (without saved files). Online commands wait for approval on a card according to the agent's policy. Commands cannot reach other rooms or the server."],
    [workspaceCommandsUnaskedTool, "Lets this agent run offline commands on its own computer with no approval card. Agents with a connector still ask every time, and online commands still require approval cards."],
    [workspaceBrowserTool, "Previews HTML or SVG as offline screenshots. Sessions use a copy of working files or, when the agent has internet access and online browser isolation, approved or public websites. Each new public site needs approval in the conversation. Requires Files. Agents with a connector can use interactive sessions only when enabled for the agent (clicks, typing and selections ask every time). With a connector, no screenshot is posted once an answer has read data from a connected account."],
  ]),
};

/** A catalogue entry for a tool; `includeNote` false (a report below 1.3.0, whose entries take no `note`) leaves the note out. */
export function toolEntry(id: string, includeNote = true, sessionReason?: string, internet: InternetMode = "none"): CatalogueToolEntry {
  // The files switch is no catalogue tool (catalogue.ts workspaceFilesTool): it changes files, so it is a change.
  if (id === workspaceFilesTool) return Object.freeze({ id, name: "Files", effect: "change" as const, ...(includeNote && { note: workspaceFilesNote }) });
  const command = commandSwitchNotes.get(id);
  if (id === workspaceBrowserTool && sessionReason && includeNote) return Object.freeze({ id, name: "Browser", effect: "change" as const,
    note: `Previews HTML or SVG files as screenshots with no internet. Requires Files. Interactive sessions unavailable (${sessionReason}).` });
  if (command !== undefined) {
    const note = internet === "none" ? command.note : onlineSwitchNotes[internet].get(id) ?? command.note;
    return Object.freeze({ id, name: command.name, effect: "change" as const, ...(includeNote && { note }) });
  }
  const note = includeNote ? ROOM_TOOL_NOTES[id] : undefined;
  return Object.freeze({ id, name: toolNames[id] ?? id, effect: toolReaches(id)?.writes === false ? "read" as const : "change" as const,
    ...(note !== undefined && { note }) });
}
