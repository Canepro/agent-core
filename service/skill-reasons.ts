import type { BrowserReason } from "./workspace/browser-health.ts";

// Pure skill-need wording and safe greyed-reason validation shared between the engine (skill-state.ts)
// and admin clients / relay app (admin-client/agent-views.ts). No node:* or external dependencies.

/** How a skill stands for one agent. */
export const SKILL_STATES = ["ready", "ready-partial", "greyed", "needs-not-stated"] as const;
export type SkillState = (typeof SKILL_STATES)[number];

/** Why a skill is greyed for every agent, with the fixed reason a person sees and the name a refused save gives. */
export const SKILL_REFUSALS = {
  "needs-over-limit": { reason: "It names more than 128 needs, more than this engine reads; its author shortens the list.", name: "a shorter needs list" },
  "file-over-limit": { reason: "A file in it is larger than 2 MiB, so this engine does not load it; its author makes the file smaller.", name: "smaller skill files" },
} as const;
export type SkillRefusal = keyof typeof SKILL_REFUSALS;

export type ReasonLead = "Needs" | "Works without";

export interface CapabilityWords {
  /** What people call it. */
  readonly name: string;
  /** Who turns it on for one agent, when the engine offers it. */
  readonly admin?: string;
  /** Who makes the engine offer it. */
  readonly operator?: string;
}

export const UNSTATED_GREYED_REASON = "It states no needs, and this engine offers only skills that state them.";
export const UNSTATED_OFFERED_REASON = "It states no needs, so it is offered as it is.";
export const UNAVAILABLE_HELP = "this engine cannot equip it yet";
export const COMMANDS_CEILING_HELP = "an operator allows Commands for agents on this engine";
export const COMMANDS_ROOM_HELP = "an administrator allows Commands in this room";
const BROWSER_PAGE_CEILING_HELP = "an operator enables Browser for the Agents page";
const BROWSER_ROOM_HELP = "an administrator enables Browser for this room";
const BROWSER_CONNECTOR_HELP = "an operator checks the connector zone's sandbox permission";
const BROWSER_PENDING_HELP = "the engine finishes checking the connector";
const BROWSER_UNAVAILABLE_HELP = "an operator checks the connector and its policy";
const BROWSER_CLEANUP_HELP = "an operator checks pending browser approval cleanup";

const FILES_WORDS = {
  name: "Files",
  admin: "an administrator turns on Files for this agent",
  operator: "an operator turns on agent files on this engine",
} as const;

const BROWSER_WORDS = {
  browser: {
    name: "an interactive browser",
    admin: "an administrator enables Browser and Files for this agent and room",
    operator: "an operator enables interactive browser sessions on the runner",
  },
  "browser-preview": {
    name: "a browser preview",
    admin: "an administrator enables Browser and Files for this agent and room",
    operator: "an operator enables browser previews on the runner",
  },
} as const;

/** Capability wording, version 1: shared by verdict formatting and safe client-side reason validation. */
export const CAPABILITY_WORDS: ReadonlyMap<string, CapabilityWords> = new Map<string, CapabilityWords>([
  ["docs", { name: "Docs search", admin: "an administrator turns on Docs search and Docs page for this agent", operator: "an operator turns on the docs tools on this engine" }],
  ["web-search", { name: "Web search", admin: "an administrator turns on Web search for this agent", operator: "an operator picks a web search provider for this engine" }],
  ["github", { name: "GitHub read", admin: "an administrator turns on GitHub file for this agent", operator: "an operator turns on the GitHub tools on this engine" }],
  ["github-token", { name: "GitHub code search", admin: "an administrator turns on GitHub code, compare and folder for this agent", operator: "an operator opens the GitHub group with a token" }],
  ["jira", { name: "Jira", admin: "an administrator turns on Jira for this agent", operator: "an operator connects Jira to this engine" }],
  ["files", FILES_WORDS],
  ["commands", { name: "Commands", admin: "an administrator turns on Commands for this agent", operator: "an operator adds a command runner to this engine" }],
  ["browser", BROWSER_WORDS.browser],
  ["browser-preview", BROWSER_WORDS["browser-preview"]],
  ["internet", { name: "internet for commands", admin: "an administrator gives this agent's commands internet access", operator: "an operator raises this engine's internet limit for commands" }],
  ["connector-actions", { name: "connector actions", operator: "an operator turns on connector actions" }],
  ["checkout", { name: "a repository checkout" }],
  ["gh-cli", { name: "the GitHub command line" }],
]);

export const connectorPrefix = "connector:";
export const connectorName = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A capability id a reason may quote: any other unknown id is named only as unrecognised, so author text never reaches it. */
export const quotableId = /^[a-z0-9][a-z0-9:-]{0,63}$/;
/** The longest reason a door shows (the page report, about_me, admin writes). */
export const maxReason = 600;
const maxSkillReasonParts = 3;

export const fallbackSkillReason = "Needs a capability this agent does not have right now: an administrator or operator can check what it needs.";

export function connectorCapabilityWords(name: string): CapabilityWords {
  return {
    name: `the ${name} connector`,
    admin: `an administrator turns on the ${name} connector's tools for this agent`,
    operator: `an operator adds the ${name} connector`,
  };
}

export function formatNeedSentence(name: string, help: string, lead: ReasonLead): string {
  return lead === "Needs" ? `Needs ${name}: ${help}.` : `Works without ${name}; for fuller results, ${help}.`;
}

export function commandsRunnerDownSentence(lead: ReasonLead): string {
  return `${lead} Commands: the command runner is not answering right now. An operator can check it.`;
}

export function browserRunnerDownSentence(lead: ReasonLead): string {
  return `${lead} the browser: the browser runner is not answering right now. An operator can check it.`;
}

export function onlineBrowserSentence(lead: ReasonLead): string {
  return `${lead} an online browser. This engine cannot provide one right now.`;
}

export function unknownCapabilitySentence(id: string, lead: ReasonLead): string {
  const named = quotableId.test(id) ? `${id}, which this engine does not offer` : "a capability this engine does not recognise";
  return lead === "Needs" ? `Needs ${named}.` : `Ignores ${named}.`;
}

export interface BrowserAdviceInput {
  readonly reason?: BrowserReason | undefined;
  readonly runnerDown?: boolean | undefined;
  readonly needsOperator?: boolean | undefined;
  readonly engineRunner?: boolean | undefined;
  readonly engineFiles?: boolean | undefined;
  readonly engineBrowserPreview?: boolean | undefined;
  readonly engineEquips: boolean;
}

/** Browser advice: let the agent's actual refusal reason select advice when available before the page ceiling. */
export function browserReasonSentence(id: "browser" | "browser-preview", lead: ReasonLead, input: BrowserAdviceInput): string {
  const words = BROWSER_WORDS[id];
  const { reason } = input;
  if (reason === "runner-unavailable" || (reason === undefined && input.runnerDown === true)) {
    return browserRunnerDownSentence(lead);
  }
  let help: string;
  if (reason !== undefined) {
    switch (reason) {
      case "browser-off":
        help = input.engineRunner === true && input.engineBrowserPreview === false
          ? BROWSER_PAGE_CEILING_HELP
          : input.engineEquips ? words.admin : words.operator;
        break;
      case "host-browser-off":
      case "browser-image-missing":
      case "sessions-unsupported":
        help = words.operator;
        break;
      case "files-off":
        help = input.engineFiles === true ? FILES_WORDS.admin : FILES_WORDS.operator;
        break;
      case "room-not-allowed":
        help = BROWSER_ROOM_HELP;
        break;
      case "connector-unverified":
        help = BROWSER_PENDING_HELP;
        break;
      case "connector-unavailable":
        help = BROWSER_UNAVAILABLE_HELP;
        break;
      case "connector-attached":
        help = BROWSER_CONNECTOR_HELP;
        break;
      case "consent-cleanup":
        help = BROWSER_CLEANUP_HELP;
        break;
    }
  } else {
    help = input.engineRunner === true && input.engineBrowserPreview === false
      ? BROWSER_PAGE_CEILING_HELP
      : input.needsOperator !== true && input.engineEquips ? words.admin : words.operator;
  }
  return formatNeedSentence(words.name, help, lead);
}

const BROWSER_EXTRA_HELPS: readonly string[] = [
  BROWSER_PAGE_CEILING_HELP,
  FILES_WORDS.admin,
  FILES_WORDS.operator,
  BROWSER_ROOM_HELP,
  BROWSER_CONNECTOR_HELP, BROWSER_PENDING_HELP, BROWSER_UNAVAILABLE_HELP,
  BROWSER_CLEANUP_HELP,
];

const FIXED_GREYED_REASONS: readonly string[] = [
  UNSTATED_GREYED_REASON,
  ...Object.values(SKILL_REFUSALS).map((entry) => entry.reason),
];

const NEED_SENTENCES: readonly string[] = [...new Set([
  ...[...CAPABILITY_WORDS.entries()].flatMap(([id, words]) => {
    const helps: string[] = [];
    if (words.admin !== undefined) helps.push(words.admin);
    if (words.operator !== undefined) helps.push(words.operator);
    if (helps.length === 0) helps.push(UNAVAILABLE_HELP);
    if (id === "commands") helps.push(COMMANDS_CEILING_HELP, COMMANDS_ROOM_HELP);
    if (id === "browser" || id === "browser-preview") helps.push(...BROWSER_EXTRA_HELPS);
    return helps.map((help) => formatNeedSentence(words.name, help, "Needs"));
  }),
  commandsRunnerDownSentence("Needs"),
  browserRunnerDownSentence("Needs"),
  onlineBrowserSentence("Needs"),
  unknownCapabilitySentence("", "Needs"),
])];

const DYNAMIC_NEED_PATTERNS: readonly RegExp[] = [
  /^Needs the ([a-z0-9][a-z0-9-]{0,62}) connector: (?:an administrator turns on the \1 connector's tools for this agent|an operator adds the \1 connector)\./,
  /^Needs [a-z0-9][a-z0-9:-]{0,63}, which this engine does not offer\./,
];

/** Recognises only exact engine greyed-reason sentences; unfamiliar or untrusted text returns undefined for fallback. */
export function safeSkillReason(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > maxReason) return undefined;
  if (FIXED_GREYED_REASONS.includes(value)) return value;
  const matched: string[] = [];
  let rest = value;
  let truncated = false;
  while (rest.length > 0) {
    const hit = NEED_SENTENCES.find((one) => rest.startsWith(one))
      ?? DYNAMIC_NEED_PATTERNS.map((pattern) => pattern.exec(rest)?.[0]).find((one) => one !== undefined);
    if (hit === undefined) {
      if (matched.length > 0 && value.length >= maxReason - 1 && rest.endsWith("…") && /^[A-Za-z0-9 ,':.-]+$/.test(rest.slice(0, -1))) {
        truncated = true;
        break;
      }
      return undefined;
    }
    matched.push(hit);
    rest = rest.slice(hit.length);
    if (rest.length > 0) {
      if (rest === "…" && value.length >= maxReason - 1) {
        truncated = true;
        break;
      }
      if (!rest.startsWith(" ")) return undefined;
      rest = rest.slice(1);
    }
  }
  if (matched.length === 0) return undefined;
  const shown = matched.slice(0, maxSkillReasonParts);
  const extra = matched.length - shown.length;
  if (extra > 0) return `${shown.join(" ")} (${extra} more missing.)`;
  return truncated ? `${shown.join(" ")} (More requirements are missing.)` : shown.join(" ");
}
