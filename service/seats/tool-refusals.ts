// The fixed codes the install refuses a page-created (seat) agent's tool with: one per fence seats lack, and one for
// a name the catalogue does not have. The one list of them: the seat manifest decides with it, and the engine's start
// checks and start-refusal lists take their codes from it. It reads no tool itself, so it loads nothing else.

import type { Reaches } from "../tools/catalogue.ts";

/**
 * The fence each fact a tool reaches would need, with the fixed code that names it. None exists yet, so a tool that
 * reaches any of them stays off seats. The type takes every fact in `Reaches` and nothing else: a new fact does not
 * compile until it names its fence. The install checks them in this order and refuses with the first a tool lacks.
 */
export const SEAT_TOOL_FENCES = {
  writes: "seat-tool-needs-write-fence",
  room: "seat-tool-needs-room-fence",
  files: "seat-tool-needs-file-fence",
  credential: "seat-tool-needs-credential-fence",
} as const satisfies Record<keyof Reaches, `seat-tool-needs-${string}-fence`>;

/** Fixed start refusal code for a seat tool id that is not in the tool catalogue. */
export const SEAT_TOOL_UNKNOWN = "seat-tool-unknown";

export type SeatToolRefusal = typeof SEAT_TOOL_UNKNOWN | typeof SEAT_TOOL_FENCES[keyof Reaches];

/**
 * Fixed code for a connector tool the operator has not approved, or no longer approves (decisions 446, 455). A record
 * or a call meets it, never the install: the install has no connectors and names any such id `seat-tool-unknown`.
 */
export const SEAT_TOOL_CONNECTOR_UNAPPROVED = "seat-tool-connector-unapproved";

/**
 * Fixed code for an agent that lists the files switch (`workspace_files`, ADR 0070) on a host that keeps no agent files
 * (no TOKEN_AGENT_WORKSPACE_ROOT, or no relay app): the agent does not start until Files is unticked or files are on.
 */
export const WORKSPACE_FILES_DISABLED = "workspace-files-disabled";

/**
 * Fixed codes for a page agent whose command ticks (ADR 0082) ask for more than the host allows: commands off (no
 * sandbox runner, or the operator's `pageComputer` is off), or "without asking" where the operator allows only "ask".
 * Seat reasons only, never withheld-tool reasons: the page takes any fixed code as a seat reason.
 */
export const WORKSPACE_COMMANDS_DISABLED = "workspace-commands-disabled";
export const WORKSPACE_COMMANDS_OVER_CEILING = "workspace-commands-over-ceiling";
/** Fixed seat reason for a page agent that ticks the browser where the host cannot run it now (ADR 0082). */
export const WORKSPACE_BROWSER_DISABLED = "workspace-browser-disabled";

/** Fixed code for a call whose agent's tools no longer sit in one data zone, after the operator changed zones (decision 471). */
export const SEAT_TOOL_ZONE_CHANGED = "seat-tool-zone-changed";

/**
 * What an admin should change when a published or edited agent breaks the operator's data zones (decision 471): the
 * seat is refused with the code, and the report carries this sentence beside it. Fixed text, no record content.
 */
export const CONNECTOR_RECORD_ADVICE = Object.freeze({
  "connector-zone-mixed": "This agent combines connector tools with tools the operator has not put in the same data zone. Remove the tools from other systems, or ask the operator to put them in one zone, then publish again.",
  "connector-memory-off": "This agent uses a connector whose data zone does not allow conversation memory. Set memory to off for this agent, or ask the operator to allow memory in that zone, then publish again.",
} as const);
export type ConnectorRecordRefusal = keyof typeof CONNECTOR_RECORD_ADVICE;

export const previousVersionNotice = " The agent keeps running on its previous saved version.";
/** Leave room for the notice on reports through 1.5.0. Never split a tool id. */
export const MAX_ZONE_ADVICE_CHARS = 500 - previousVersionNotice.length;
/** Maximum individual tool ids named in data-zone refusal advice before summarizing the rest. */
export const MAX_ZONE_ADVICE_TOOLS = 5;

const SAFE_ZONE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const SAFE_TOOL_ID = /^[a-z][a-z0-9_]{0,63}$/;

function formatBoundedToolList(prefix: string, tools: readonly string[], suffix: string): string | undefined {
  for (let count = Math.min(tools.length, MAX_ZONE_ADVICE_TOOLS); count >= 1; count -= 1) {
    const shown = tools.slice(0, count);
    const rest = tools.length - count;
    const list = rest > 0 ? `${shown.join(", ")}, and ${String(rest)} more` : shown.join(", ");
    const candidate = `${prefix}${list}${suffix}`;
    if (candidate.length <= MAX_ZONE_ADVICE_CHARS) return candidate;
  }
  return undefined;
}

/**
 * Bounded plain-language advice for a data-zone refusal (`connector-zone-mixed` or `connector-memory-off`).
 * Names only validated zone names and tool ids from the refused record, capped at `MAX_ZONE_ADVICE_TOOLS`
 * entries and `MAX_ZONE_ADVICE_CHARS` characters, and falls back to `CONNECTOR_RECORD_ADVICE` when detail is absent.
 */
export function connectorZoneAdvice(
  reason: ConnectorRecordRefusal,
  detail?: { readonly zone?: string | undefined; readonly blockedTools?: readonly string[] | undefined },
): string {
  const zone = detail?.zone !== undefined && SAFE_ZONE_NAME.test(detail.zone) ? detail.zone : undefined;
  const tools = detail?.blockedTools === undefined
    ? []
    : [...new Set(detail.blockedTools.filter((id) => SAFE_TOOL_ID.test(id)))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (reason === "connector-memory-off") {
    const fallback = zone === undefined
      ? CONNECTOR_RECORD_ADVICE["connector-memory-off"]
      : `This agent uses a connector in data zone ${zone}, which does not allow conversation memory. Set memory to off for this agent, or ask the operator to allow memory in that zone, then publish again.`;
    if (tools.length === 0) return fallback;
    const single = tools.length === 1;
    const prefix = zone === undefined
      ? (single
        ? "This agent uses a connector whose data zone does not allow conversation memory or the tool "
        : "This agent uses a connector whose data zone does not allow conversation memory or these tools: ")
      : (single
        ? `This agent uses a connector in data zone ${zone}, which does not allow conversation memory or the tool `
        : `This agent uses a connector in data zone ${zone}, which does not allow conversation memory or these tools: `);
    const suffix = single
      ? ". Set memory to off and remove it, or ask the operator to widen that zone, then publish again."
      : ". Set memory to off and remove those tools, or ask the operator to widen that zone, then publish again.";
    return formatBoundedToolList(prefix, tools, suffix) ?? fallback;
  }
  if (tools.length === 0) {
    return zone === undefined
      ? CONNECTOR_RECORD_ADVICE["connector-zone-mixed"]
      : `This agent combines connector tools with tools outside data zone ${zone}. Remove the tools from other systems, or ask the operator to put them in one zone, then publish again.`;
  }
  const single = tools.length === 1;
  const prefix = zone === undefined
    ? (single
      ? "This agent combines connector tools with a tool outside its data zone: "
      : "This agent combines connector tools with tools outside its data zone: ")
    : (single
      ? `This agent combines connector tools with a tool outside data zone ${zone}: `
      : `This agent combines connector tools with tools outside data zone ${zone}: `);
  const suffix = single
    ? ". Remove it, or ask the operator to put them in one zone, then publish again."
    : ". Remove those tools, or ask the operator to put them in one zone, then publish again.";
  return formatBoundedToolList(prefix, tools, suffix) ?? CONNECTOR_RECORD_ADVICE["connector-zone-mixed"];
}

/**
 * What an admin should know when a running agent keeps answering without one of its connector tools (report 1.6.0
 * `advice`): one fixed sentence for each fixed reason a tool is withheld, with no record or server content.
 */
export const WITHHELD_TOOL_ADVICE = Object.freeze({
  "tool-needs-reapproval": "A connector tool this agent uses changed on its server, or its connector's credential changed, and needs the operator to approve it or reseed the credential again. The agent keeps answering without it.",
  "connector-unreachable": "A connector this agent uses cannot be reached right now. The agent keeps answering without its tools until the connector answers again.",
  "connector-unverified": "A connector this agent uses has not been checked since the engine started. The agent keeps answering without its tools until the check succeeds.",
  "connector-drops-unavailable": "The engine cannot save or read its record of changed connector tools. The agent keeps answering without the affected tools until the operator fixes it.",
  "tool-unapproved": "The operator no longer approves a connector tool this agent uses. The agent keeps answering without it; remove the tool before you publish this agent again.",
  "connector-registry-unreadable": "The engine cannot read the operator's connector settings right now. The agent keeps answering without its connector tools and other external data tools until they can be read.",
  "connector-actions-disabled": "Connector actions are turned off on this engine, so acting connector tools cannot run. The agent keeps answering without them until the operator turns connector actions on.",
  // The offline profile (service/offline.ts): a built-in tool that reaches a public host, never a connector's.
  "not-available-offline": "Not available offline: this engine runs without internet access, so a tool this agent uses that reaches a public site cannot run. The agent keeps answering without it.",
} as const);
export type WithheldToolReason = keyof typeof WITHHELD_TOOL_ADVICE;
/** The reasons a connector tool is withheld for; the offline reason is a built-in tool's and has no connector log line. */
export type ConnectorWithheldReason = Exclude<WithheldToolReason, "not-available-offline">;

/** The fixed `reason` a `connector-tool-withheld` log line carries for each withheld reason. */
export const WITHHELD_LOG_REASON = Object.freeze({
  "tool-needs-reapproval": "tool-changed",
  "connector-unreachable": "relist-failed",
  "connector-unverified": "pending-verification",
  "connector-drops-unavailable": "drops-unavailable",
  "tool-unapproved": "unapproved",
  "connector-registry-unreadable": "registry-unreadable",
  "connector-actions-disabled": "actions-disabled",
} as const satisfies Record<ConnectorWithheldReason, string>);

/** The fixed `reason` a `connector-tool-restored` log line carries, by the reason the tool was withheld for. */
export const RESTORED_LOG_REASON = Object.freeze({
  "tool-needs-reapproval": "reapproved",
  "tool-unapproved": "reapproved",
  "connector-registry-unreadable": "reapproved",
  "connector-actions-disabled": "reapproved",
  "connector-unreachable": "relist-succeeded",
  "connector-drops-unavailable": "relist-succeeded",
  "connector-unverified": "verified",
} as const satisfies Record<ConnectorWithheldReason, string>);

/** The facts in the order the install checks them. */
export const SEAT_TOOL_FENCE_ORDER = Object.keys(SEAT_TOOL_FENCES) as (keyof Reaches)[];

/** Every fixed code a seat tool can be refused with at install. */
export const SEAT_TOOL_REFUSALS: readonly SeatToolRefusal[] = Object.freeze([SEAT_TOOL_UNKNOWN, ...Object.values(SEAT_TOOL_FENCES)]);
