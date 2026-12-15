import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import {
  browserReasonSentence,
  CAPABILITY_WORDS,
  COMMANDS_CEILING_HELP,
  COMMANDS_ROOM_HELP,
  commandsRunnerDownSentence,
  connectorCapabilityWords,
  connectorName,
  connectorPrefix,
  formatNeedSentence,
  maxReason,
  onlineBrowserSentence,
  type ReasonLead,
  SKILL_REFUSALS,
  type SkillRefusal,
  type SkillState,
  UNAVAILABLE_HELP,
  UNSTATED_GREYED_REASON,
  UNSTATED_OFFERED_REASON,
  unknownCapabilitySentence,
} from "./skill-reasons.ts";
import type { BrowserReason } from "./workspace/browser-health.ts";

export { maxReason, SKILL_REFUSALS, type SkillRefusal, type SkillState };

// What a skill needs, and whether an agent is equipped for it: the one definition every door uses (the Agents page
// report, about_me, the save check, the run, and the CLI's `skills list`).
//
// A skill states its needs in its own SKILL.md `metadata` (the Agent Skills standard's string-to-string map):
// `needs` and `needs-better-with`, each a comma-separated list of capability ids. A source whose owners have not adopted
// them can carry a sidecar `skills-needs.json` at its root, `{ "<skill>": { "needs": [...], "betterWith": [...] } }`;
// a skill's own metadata wins over the sidecar. Capability ids are plain words that mean the same outside agent-core;
// CAPABILITIES below is the only place they map onto what equips them, and a new id is a change here.
//
// Only a person with authority turns a capability on: an administrator for one agent, or an operator for the engine.
// A skill's text never does; it only says what it needs.

/**
 * A skill's needs as its source states them. `stated` is false when neither its metadata nor the sidecar names any.
 * `refused` is set when the engine will not offer the skill whatever the agent has (SKILL_REFUSALS).
 */
export interface SkillNeeds { readonly needs: readonly string[]; readonly betterWith: readonly string[]; readonly stated: boolean; readonly refused?: SkillRefusal }

/** The skills a source holds: each one's summary and needs, and whether a skill that states none is greyed. */
export interface SkillCatalogue {
  readonly entries: ReadonlyMap<string, { readonly summary: string; readonly needs: SkillNeeds }>;
  /** AGENT_CORE_SKILLS_REQUIRE_STATED_NEEDS: false by default, so a customer's existing skills work on day one. */
  readonly requireStatedNeeds: boolean;
}

/** One skill for one agent: its state, the plain reason or note, and the known capabilities it uses. */
export interface SkillVerdict { readonly skill: string; readonly state: SkillState; readonly reason?: string; readonly missingCapability?: string; readonly uses: readonly string[] }

/** What an agent, or the engine at most, can reach now: the facts each capability is equipped from. */
export interface Reach {
  /** Catalogue tool ids (service/tools/catalogue.ts) it runs. */
  readonly tools: readonly string[];
  /** The operator's connectors whose tools it runs: each one's name and the kinds it `satisfies` (connectorEquips). */
  readonly connectors: readonly ReachConnector[];
  readonly files: boolean;
  readonly commands: boolean;
  readonly runner?: boolean;
  readonly runnerDown?: boolean;
  readonly commandsOutsideRoom?: boolean;
  readonly browser?: { preview: boolean; sessions: boolean; internet?: boolean; runnerDown?: boolean; needsOperator?: boolean; previewReason?: BrowserReason | undefined; sessionsReason?: BrowserReason | undefined };
  /** Whether its commands may reach the internet (an allow-list or full). */
  readonly internet: boolean;
  readonly connectorActions: boolean;
}

/** A connector as a `connector:<kind>` need sees it: the operator's name for it and its `satisfies` setting. */
export interface ReachConnector { readonly name: string; readonly satisfies: readonly string[] }

/**
 * Whether a connector equips `connector:<kind>`: its name is the kind, or the operator lists the kind in its own
 * `satisfies` setting (service/connectors/command.ts `satisfies`). A kind is never an operator's private name.
 */
export function connectorEquips(kind: string, connector: ReachConnector): boolean {
  return connector.name === kind || connector.satisfies.includes(kind);
}

interface Capability {
  /** What people call it. */
  readonly name: string;
  /** Equipped when this holds for the reach; absent, nothing equips it yet. */
  readonly equips?: (reach: Reach) => boolean;
  /** Who turns it on for one agent, when the engine offers it. */
  readonly admin?: string;
  /** Who makes the engine offer it. */
  readonly operator?: string;
}

const allOf = (...ids: string[]) => (reach: Reach): boolean => ids.every((id) => reach.tools.includes(id));

/** Capability equip predicates, version 1; wording lives in skill-reasons.ts. */
const EQUIPS: ReadonlyMap<string, (reach: Reach) => boolean> = new Map<string, (reach: Reach) => boolean>([
  ["docs", allOf("docs_search", "docs_read")],
  ["web-search", allOf("web_search")],
  ["github", allOf("github_read_file")],
  ["github-token", allOf("github_search_code", "github_compare", "github_list_dir")],
  ["jira", allOf("jira_search", "jira_read_issue")],
  ["files", (reach) => reach.files],
  ["commands", (reach) => reach.commands],
  ["browser", (reach) => reach.browser?.sessions === true],
  ["browser-preview", (reach) => reach.browser?.preview === true],
  ["internet", (reach) => reach.commands && reach.internet],
  ["connector-actions", (reach) => reach.connectorActions],
]);

/** The capability an id names, or undefined for one this engine does not offer. */
function capability(id: string): Capability | undefined {
  if (!id.startsWith(connectorPrefix)) {
    const words = CAPABILITY_WORDS.get(id);
    if (words === undefined) return undefined;
    const equips = EQUIPS.get(id);
    return equips === undefined ? words : { ...words, equips };
  }
  const name = id.slice(connectorPrefix.length);
  if (!connectorName.test(name)) return undefined;
  return { ...connectorCapabilityWords(name), equips: (reach) => reach.connectors.some((one) => connectorEquips(name, one)) };
}

/** Who turns one capability on: an administrator when the engine offers it, else an operator, else nobody yet. */
function whoEquips(one: Capability, engineHas: boolean): string {
  if (engineHas && one.admin !== undefined) return one.admin;
  if (one.operator !== undefined) return one.operator;
  return UNAVAILABLE_HELP;
}

/**
 * The most needs one skill may name, both lists together. Every one is judged; past this the skill is refused
 * (`needs-over-limit`) rather than judged on part of its list. The vocabulary has 14 ids, so 128 leaves room for
 * every one plus a hundred connector kinds, and bounds the work one skill costs each report and answer.
 */
export const maxDeclaredNeeds = 128;
/** At most this many capability ids are shown in `uses`; presentation only, never judgement. */
const maxShownIds = 32;
const list = (value: unknown): string[] | undefined => {
  if (typeof value === "string") return value.split(",").map((id) => id.trim()).filter((id) => id !== "");
  if (Array.isArray(value) && value.every((id) => typeof id === "string")) return value.map((id) => id.trim()).filter((id) => id !== "");
  return undefined;
};

/** The largest pin.json or skills-needs.json a skills source may hold. */
export const maxSourceJson = 256 * 1024;

/**
 * A skills source's pin.json or skills-needs.json: a regular file, never followed through a link, at most
 * `maxSourceJson` bytes. A refusal names the file only, never its bytes.
 */
export function readSourceJson(path: string, name: string): unknown {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { throw new Error(`the skills source's ${name} is missing, unreadable or a link`); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`the skills source's ${name} is not a regular file`);
    if (stat.size > maxSourceJson) throw new Error(`the skills source's ${name} is larger than ${String(maxSourceJson)} bytes`);
    try { return JSON.parse(readFileSync(fd, "utf8")); } catch { throw new Error(`the skills source's ${name} is not JSON`); }
  } finally { closeSync(fd); }
}

/** The longest summary a door shows (the page report, about_me). */
export const maxSummary = 300;

/** Passes before text that still changes is dropped whole: enough for any real description, and never an endless loop. */
const maxPlainPasses = 8;
/** How much of the author's text is read, as a multiple of what is shown: room for what the passes remove. */
const plainInputFactor = 4;

/**
 * Skill author text as plain text for the doors that show it: no links, markdown, HTML or mentions, one line, at most
 * `max` characters. The skill's own instructions still reach the model whole; this is only what a person sees.
 * Each pass drops control and format characters (bidi overrides, zero-width marks), then markup and punctuation, then
 * addresses, even one glued to a word, so nothing removed early can split an address that a later step would rejoin;
 * the text is cut to a few times `max` first, so each pass costs a bounded amount. Passes repeat until the text stops
 * changing; text that never settles is dropped. A bare domain such as `example.org/path` is left as text (ADR 0037,
 * Known gaps).
 */
export function plainText(text: string, max: number): string {
  const pass = (one: string): string => one
    .replace(/\p{Cc}/gu, " ")
    .replace(/\p{Cf}/gu, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[@#*_`~|<>[\]\\]/g, "")
    .replace(/[a-z0-9+.-]*:\/\/\S*/gi, "")
    .replace(/www\.\S+/gi, "");
  // Capped first, so every pattern below costs a bounded amount however long the author's text is.
  let plain = text.slice(0, plainInputFactor * max), settled = false;
  for (let round = 0; round < maxPlainPasses && !settled; round += 1) {
    const next = pass(plain);
    settled = next === plain;
    plain = next;
  }
  // Text still changing after the last pass could rebuild an address on the next: none of it is shown.
  plain = settled ? plain.replace(/\s+/g, " ").trim() : "";
  return plain.length <= max ? plain : `${plain.slice(0, max - 1).trimEnd()}…`;
}

const capped = (reason: string): string => reason.length <= maxReason ? reason : `${reason.slice(0, maxReason - 1).trimEnd()}…`;

/**
 * A skill's needs: from its SKILL.md `metadata` when that names `needs` or `needs-better-with`, else from its sidecar
 * entry, else not stated.
 */
export function needsOf(metadata: unknown, sidecar: { needs?: readonly string[]; betterWith?: readonly string[] } | undefined): SkillNeeds {
  const own = typeof metadata === "object" && metadata !== null ? metadata as Record<string, unknown> : {};
  const needs = Object.hasOwn(own, "needs") ? list(own["needs"]) : undefined;
  const betterWith = Object.hasOwn(own, "needs-better-with") ? list(own["needs-better-with"]) : undefined;
  const stated = (one: readonly string[], better: readonly string[]): SkillNeeds =>
    one.length + better.length > maxDeclaredNeeds ? { needs: [], betterWith: [], stated: true, refused: "needs-over-limit" } : { needs: one, betterWith: better, stated: true };
  if (needs !== undefined || betterWith !== undefined) return stated(needs ?? [], betterWith ?? []);
  if (sidecar !== undefined) return stated([...(sidecar.needs ?? [])], [...(sidecar.betterWith ?? [])]);
  return { needs: [], betterWith: [], stated: false };
}

/** The sidecar `skills-needs.json`, checked; a mistake stops the start with the file named. */
export function parseSidecar(value: unknown): ReadonlyMap<string, { needs: string[]; betterWith: string[] }> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("skills-needs.json must be an object of skill names");
  const ids = (entry: Record<string, unknown>, key: string): string[] => {
    const one = entry[key];
    if (one === undefined) return [];
    if (!Array.isArray(one) || one.some((id) => typeof id !== "string")) throw new Error(`skills-needs.json ${key} must be a list of capability ids`);
    return one as string[];
  };
  return new Map(Object.entries(value).map(([skill, raw]) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("skills-needs.json must map each skill to { needs, betterWith }");
    const entry = raw as Record<string, unknown>;
    if (Object.keys(entry).some((key) => key !== "needs" && key !== "betterWith")) throw new Error("skills-needs.json takes only needs and betterWith");
    return [skill, { needs: ids(entry, "needs"), betterWith: ids(entry, "betterWith") }];
  }));
}

/**
 * One skill for one agent. `have` is what the agent is equipped with now, `engine` what this engine could equip at most:
 * the reason names who turns a missing capability on. A skill the catalogue does not hold states no needs.
 */
export function skillVerdict(skill: string, catalogue: SkillCatalogue | undefined, have: Reach, engine: Reach): SkillVerdict {
  const needs = catalogue?.entries.get(skill)?.needs ?? { needs: [], betterWith: [], stated: false };
  if (needs.refused !== undefined) return { skill, state: "greyed", reason: SKILL_REFUSALS[needs.refused].reason, uses: [] };
  const uses = [...new Set([...needs.needs, ...needs.betterWith])].filter((id) => capability(id) !== undefined).slice(0, maxShownIds);
  if (!needs.stated) {
    return catalogue?.requireStatedNeeds === true
      ? { skill, state: "greyed", reason: UNSTATED_GREYED_REASON, uses }
      : { skill, state: "needs-not-stated", reason: UNSTATED_OFFERED_REASON, uses };
  }
  // Command internet cannot equip a browser that only opens local files.
  const online = needs.needs.includes("browser") || needs.needs.includes("browser-preview");
  const missing = (id: string) => id === "internet" && online ? have.browser?.internet !== true : capability(id)?.equips?.(have) !== true;
  const required = [...new Set(needs.needs.filter(missing))];
  const explain = (id: string, lead: ReasonLead) => id === "internet" && online
    ? onlineBrowserSentence(lead) : sentence(id, have, engine, lead);
  const first = required[0];
  if (first !== undefined) {
    // Only engine labels for instructions. The full reason can name a connector or repeat an unknown need.
    const missingCapability = first === "internet" && online ? "an online browser"
      : CAPABILITY_WORDS.get(first)?.name ?? (capability(first) ? "a connector" : "an unsupported capability");
    return { skill, state: "greyed", missingCapability, reason: capped(required.map((id) => explain(id, "Needs")).join(" ")), uses };
  }
  const optional = [...new Set(needs.betterWith.filter(missing))];
  const notes = optional.map((id) => explain(id, "Works without"));
  const partial = optional.some((id) => capability(id) !== undefined);
  return { skill, state: partial ? "ready-partial" : "ready", ...(notes.length > 0 ? { reason: capped(notes.join(" ")) } : {}), uses };
}

function sentence(id: string, have: Reach, engine: Reach, lead: ReasonLead): string {
  const one = capability(id);
  if (one === undefined) return unknownCapabilitySentence(id, lead);
  if (id === "commands" && have.commandsOutsideRoom) return formatNeedSentence(one.name, COMMANDS_ROOM_HELP, lead);
  if (id === "commands" && have.runnerDown) return commandsRunnerDownSentence(lead);
  if (id === "browser" || id === "browser-preview") {
    return browserReasonSentence(id, lead, {
      reason: id === "browser" ? have.browser?.sessionsReason : have.browser?.previewReason,
      runnerDown: have.browser?.runnerDown,
      needsOperator: have.browser?.needsOperator,
      engineRunner: engine.runner,
      engineFiles: engine.files,
      engineBrowserPreview: engine.browser?.preview,
      engineEquips: one.equips?.(engine) === true,
    });
  }
  const help = id === "commands" && engine.runner && !engine.commands
    ? COMMANDS_CEILING_HELP
    : whoEquips(one, one.equips?.(engine) === true);
  return formatNeedSentence(one.name, help, lead);
}

/** Each skill an agent names, judged; the greyed ones are what it runs without. */
export function skillVerdicts(skills: readonly string[], catalogue: SkillCatalogue | undefined, have: Reach, engine: Reach): readonly SkillVerdict[] {
  return skills.map((skill) => skillVerdict(skill, catalogue, have, engine));
}

/** Only content defects refuse a selection. A tool change can never repair one. */
export function refusedNeeds(skills: readonly string[], catalogue: SkillCatalogue | undefined): readonly { skill: string; defect: string }[] {
  if (catalogue === undefined) return [];
  return skills.flatMap((skill) => {
    const needs = catalogue.entries.get(skill)?.needs;
    if (needs?.refused !== undefined) return [{ skill, defect: SKILL_REFUSALS[needs.refused].name }];
    return catalogue.requireStatedNeeds && !needs?.stated ? [{ skill, defect: "a list of what it uses" }] : [];
  });
}
