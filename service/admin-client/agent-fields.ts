import { isRoomListRestricted, legacyOnlyListedRooms, validateRoomList } from "../token-agent/room-scope.ts";

// Shared by the CLI and relay forms. Inputs can be text, form selections or registry fields from a script.
// Only the engine's dry run can decide whether the requested combination is allowed.
type Row = Record<string, unknown>;
interface Shapes { word: RegExp; tool: RegExp; user: RegExp; model: RegExp }
interface Choices {
  shapes: Shapes;
  offer: () => Promise<{ skillsCommit: string; skills: string[] }>;
  routes: () => Promise<{ id: string }[]>;
}
export class FieldProblem extends Error {
  constructor(message: string, blocked = false) { super(message); this.blocked = blocked; }
  readonly blocked: boolean;
  field?: string;
  get formMessage(): string {
    if (this.field === "askers") return "Pick at least one person, or choose Everyone.";
    if (this.field === "limits") return "Give three whole numbers: at once (1 to 50), per hour and per day.";
    return this.message;
  }
}
const row = (value: unknown): Row => {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new FieldProblem("Give each part of --file as a JSON object.");
  return value as Row;
};
const strings = (raw: unknown, shape: RegExp, max: number): string[] | undefined => {
  const ids: unknown = typeof raw === "string" ? raw === "" ? [] : raw.split(",").map((s) => s.trim()) : raw;
  if (!Array.isArray(ids) || ids.length > max || new Set(ids).size !== ids.length) return undefined;
  return ids.every((item) => typeof item === "string" && shape.test(item)) ? ids as string[] : undefined;
};
const text = (value: unknown, shape: RegExp) => typeof value === "string" && shape.test(value) ? value : undefined;
const choice = (...values: string[]) => (value: unknown) => typeof value === "string" && values.includes(value) ? value : undefined;
const length = (s: string) => `${s.length} characters`;
const names = (ids: string[]) => ids.join(", ") || "none";

function askers(value: unknown, { shapes }: Choices, fromDocument: boolean) {
  const input = typeof value === "string" ? /^(only|except):(.+)$/.exec(value) : undefined;
  const scope = typeof value !== "string" ? row(value) : value === "everyone" ? { mode: "all_users", userIds: [] }
    : input ? { mode: input[1] === "only" ? "selected_users" : "all_except_selected", userIds: input[2] } : {};
  const mode = choice("all_users", "selected_users", "all_except_selected")(scope["mode"]);
  const userIds = strings(scope["userIds"], shapes.user, 5000);
  if (!mode || !userIds || (!fromDocument && mode !== "all_users" && !userIds.length)) return undefined;
  return { mode, userIds };
}
function limits(value: unknown) {
  const parts = typeof value === "string" ? value.split(",").map((v) => /^\d+$/.test(v) ? Number(v) : NaN)
    : ["running", "perHour", "perDay"].map((key) => row(value)[key]);
  if (parts.length !== 3 || !parts.every((v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0)) return undefined;
  const [running = 0, perHour = 0, perDay = 0] = parts as number[];
  return running > 0 && running <= 50 && perHour <= 100000 && perDay <= 1000000 ? { running, perHour, perDay } : undefined;
}
async function model(value: unknown, { shapes, routes }: Choices, fromDocument: boolean) {
  if (!fromDocument && typeof value !== "string") return undefined;
  const split = typeof value === "string" ? value.indexOf("/") : -1;
  const provider = text(typeof value === "string" ? value.slice(0, split) : row(value)["provider"], shapes.model);
  const id = text(typeof value === "string" ? value.slice(split + 1) : row(value)["id"], shapes.model);
  if (!provider || !id || provider.length > 64 || provider.includes("/") || (typeof value === "string" && split < 1)) return undefined;
  if (typeof value === "string" && !(await routes()).some((route) => route.id === value)) throw new FieldProblem("Choose an available model route.", true);
  return { provider, id };
}
async function skills(value: unknown, { shapes, offer }: Choices, fromDocument: boolean) {
  const selection = typeof value === "string" || Array.isArray(value);
  if (!selection && !fromDocument) return undefined;
  const ids = strings(selection ? value : row(value)["ids"], shapes.word, 32);
  if (!ids) return undefined;
  if (!selection) {
    const commit = text(row(value)["commit"], /^[0-9a-f]{40}$/);
    return commit ? { ids, commit } : undefined;
  }
  const catalogue = await offer();
  if (!catalogue.skillsCommit) throw new FieldProblem("The engine's offer names no skills version, so give the deployment a skills source first.", true);
  const unknown = ids.filter((id) => !catalogue.skills.includes(id));
  if (unknown.length) throw new FieldProblem(`Not in this deployment's skills: ${names(unknown)}`, true);
  return { ids, commit: catalogue.skillsCommit };
}

function field<T>(path: string, problem: string, read: (value: unknown, choices: Choices, fromDocument: boolean) => T | undefined | Promise<T | undefined>,
  summary: (v: T) => string = String, input: (v: T) => unknown = (v) => v) {
  const parts = path.split("."), key = parts.pop() ?? path;
  const valueIn = (entry: Row) => parts.reduce((parent, part) => row(parent[part]), entry)[key];
  async function parse(flag: string, value: unknown, choices: Choices, fromDocument: boolean) {
    try {
      const parsed = await read(value, choices, fromDocument);
      if (parsed === undefined) throw new FieldProblem(problem);
      return { parsed, line: summary(parsed) };
    } catch (error) {
      if (error instanceof FieldProblem) error.field = flag;
      throw error;
    }
  }
  async function current(flag: string, value: unknown, choices: Choices) {
    const { parsed } = await parse(flag, value, choices, true);
    return input(parsed);
  }
  return { path: parts, key, valueIn, parse, current };
}

// Same public DNS host rules as service/workspace/egress-policy.ts, using global URL instead of node:url so the relay app can bundle it.
export const maxAgentHosts = 100;
const reservedTops = new Set(["localhost", "local", "internal", "arpa", "test", "invalid", "example", "onion"]);
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const numericTop = /^(?:[0-9]+|0x[0-9a-f]*)$/;

function canonicalHost(input: string): string | undefined {
  if (input.length === 0 || input.length > 1024 || /[\s/\\:@?#[\]%*\p{Cc}]/u.test(input)) return undefined;
  let parsed: URL;
  try { parsed = new URL(`https://${input}`); } catch { return undefined; }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "" || parsed.port !== "" || parsed.username !== "" || parsed.password !== "") return undefined;
  let ascii = parsed.hostname.toLowerCase();
  if (ascii.endsWith(".")) ascii = ascii.slice(0, -1);
  if (ascii.length === 0 || ascii.length > 253) return undefined;
  const labels = ascii.split(".");
  const top = labels.at(-1) ?? "";
  if (labels.length < 2 || !labels.every((one) => hostLabel.test(one)) || numericTop.test(top) || reservedTops.has(top)) return undefined;
  return ascii;
}

/** One allow-list entry in canonical ASCII form: an exact public host, or `*.` and a host of at least two labels. */
export function canonicalEntry(input: string): string | undefined {
  if (!input.startsWith("*.")) return canonicalHost(input);
  const rest = canonicalHost(input.slice(2));
  return rest === undefined ? undefined : `*.${rest}`;
}

/** Split multiline host text (a CLI sites file or modal textarea) into entries, dropping blank lines and `#` comments. */
export function approvedSiteLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.replace(/(?:^|\s)#.*/, "").trim()).filter((line) => line !== "");
}

export type InternetChoice = "off" | "approved-sites" | "public";
export type InternetServerMode = "none" | "allow-list" | "full";
export interface InternetOffer { readonly mode: InternetServerMode; readonly hosts?: readonly string[] }
export interface InternetOption { readonly value: InternetChoice; readonly label: string; readonly offered: boolean; readonly note: string }
export interface InternetDisplay {
  readonly max: InternetChoice;
  readonly offered: InternetChoice[];
  readonly options: InternetOption[];
  readonly unavailable: { readonly value: InternetChoice; readonly label: string; readonly reason: string }[];
  readonly maxLine: string;
  readonly limitLine?: string;
  readonly hostLimitNote?: string;
}

export const internetChoices: readonly InternetChoice[] = ["off", "approved-sites", "public"];
export const internetLabels: Readonly<Record<InternetChoice, string>> = {
  off: "Off", "approved-sites": "Approved sites", public: "Public internet",
};
const internetHelp: Readonly<Record<InternetChoice, string>> = {
  off: "Commands and the browser stay offline.",
  "approved-sites": "Commands and the browser reach only the sites you list. A fooled command can send any file it can see to these sites.",
  public: "Commands and the browser reach any public website. Commands normally ask for approval each time, unless an operator sets conversation approval; the browser asks for each new site.",
};
const internetUnavailable = "Not allowed on this server.";
const internetToServer: Readonly<Record<InternetChoice, InternetServerMode>> = { off: "none", "approved-sites": "allow-list", public: "full" };
const internetFromServer: Readonly<Record<InternetServerMode, InternetChoice>> = { none: "off", "allow-list": "approved-sites", full: "public" };
const internetRank = (value: InternetChoice) => internetChoices.indexOf(value);

function serverInternetMode(internet: unknown): InternetServerMode {
  const raw = typeof internet === "string" ? internet
    : internet !== null && typeof internet === "object" && !Array.isArray(internet) ? (internet as Row)["mode"] : undefined;
  return raw === "allow-list" || raw === "full" ? raw : "none";
}

function serverInternetHosts(internet: unknown): readonly string[] | undefined {
  if (internet === null || typeof internet !== "object" || Array.isArray(internet)) return undefined;
  const hosts = (internet as Row)["hosts"];
  return Array.isArray(hosts) && hosts.every((one): one is string => typeof one === "string") ? hosts : undefined;
}

function internetMode(value: unknown, _choices: Choices, fromDocument: boolean): InternetServerMode | undefined {
  if (typeof value !== "string") return undefined;
  if (fromDocument) return value === "none" || value === "allow-list" || value === "full" ? value : undefined;
  return Object.hasOwn(internetToServer, value) ? internetToServer[value as InternetChoice] : undefined;
}

function approvedSites(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > maxAgentHosts) return undefined;
  const hosts: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    const host = canonicalEntry(item);
    if (host === undefined) return undefined;
    hosts.push(host);
  }
  return new Set(hosts).size === hosts.length ? hosts : undefined;
}

// The catalogue's switch tools govern policy. They are not ordinary tool selections.
const ask = "workspace_commands", unasked = "workspace_commands_unasked", browser = "workspace_browser";
export const switchTools: readonly string[] = ["workspace_files", ask, unasked, browser];
export function offeredModes(tools: readonly string[], internet?: unknown) {
  const commands = ["off"];
  if (tools.includes(ask)) commands.push("ask");
  if (tools.includes(unasked)) commands.push("allow");
  const max = internetFromServer[serverInternetMode(internet)];
  return {
    commands,
    browser: tools.includes(browser) ? ["off", "ask", "allow"] : ["off"],
    internet: internetChoices.filter((value) => internetRank(value) <= internetRank(max)),
  };
}

/** Shared offer display for the Internet choice: available options, greyed-out options, accurate help lines and any active limit. */
export function internetOfferDisplay(internet: unknown, current?: unknown, sites?: readonly string[]): InternetDisplay {
  const max = internetFromServer[serverInternetMode(internet)];
  const maxIndex = internetRank(max);
  const options: InternetOption[] = internetChoices.map((value) => {
    const offered = internetRank(value) <= maxIndex;
    return { value, label: internetLabels[value], offered, note: offered ? internetHelp[value] : internetUnavailable };
  });
  const offered = options.filter((one) => one.offered).map((one) => one.value);
  const unavailable = options.filter((one) => !one.offered).map(({ value, label, note }) => ({ value, label, reason: note }));
  const maxLine = max === "off" ? "This server allows no internet."
    : max === "approved-sites" ? "This server allows at most Approved sites."
    : "This server allows up to Public internet.";
  const active = typeof current === "string" && (internetChoices as readonly string[]).includes(current)
    ? current as InternetChoice
    : current === "none" || current === "allow-list" || current === "full" ? internetFromServer[current] : undefined;
  let limitLine: string | undefined;
  if (active !== undefined && internetRank(active) > maxIndex) {
    const label = internetLabels[active];
    limitLine = max === "off"
      ? `Internet: ${label}. This server allows no internet, so this agent stays offline.`
      : sites?.length === 0
        ? `Internet: ${label}. This server allows at most Approved sites, and this agent has no approved sites, so it stays offline.`
        : `Internet: ${label}. This server allows at most Approved sites, so this agent uses its approved sites.`;
  }
  const hosts = serverInternetHosts(internet);
  const hostLimitNote = max === "off" || hosts === undefined ? undefined
    : hosts.length === 0 ? "This server's host list allows no approved sites."
    : "This server limits approved sites to its allowed host list.";
  return {
    max, offered, options, unavailable, maxLine,
    ...(limitLine === undefined ? {} : { limitLine }),
    ...(hostLimitNote === undefined ? {} : { hostLimitNote }),
  };
}

const modes = offeredModes(switchTools, { mode: "full" });
const routeId = (v: { provider: string; id: string }) => `${v.provider}/${v.id}`;
const fields = {
  "bot-user": field("agent.userId", "Choose a bot user ID.", (v, c) => text(v, c.shapes.user)),
  rooms: field("agent.roomScope.roomIds", "Give up to 500 distinct room IDs.", (v, c) => validateRoomList(Array.isArray(v) ? v : typeof v === "string" ? (v.trim() ? v.split(",").map((one) => one.trim()) : []) : undefined, c.shapes.user), (v) => String(v.length)),
  "room-mode": field("agent.roomScope.mode", "Choose channels_only, channels_and_dm or dm_only.", choice("channels_only", "channels_and_dm", "dm_only")),
  "only-listed-rooms": field(
    "agent.roomScope.onlyListedRooms",
    "Choose on or off for Only these rooms.",
    (v, _c, fromDocument) => fromDocument
      ? (typeof v === "boolean" ? v : undefined)
      : v === "on" || v === true ? true : v === "off" || v === false ? false : undefined,
    (v) => v ? "only listed rooms" : "any joined room",
    (v) => v ? "on" : "off",
  ),
  askers: field("agent.askerScope", "Use everyone, only:<ids> or except:<ids>.", askers,
    ({ mode, userIds }) => mode === "all_users" ? "everyone" : `${mode === "selected_users" ? "only" : "except"} ${userIds.length}`),
  model: field("profile.model", "Use provider/model for the model route.", model, routeId, routeId),
  tools: field("profile.tools", "Give up to 32 distinct tool names.", (v, c) => strings(v, c.shapes.tool, 32), names),
  skills: field("profile.skills", "Give up to 32 distinct skill names.", skills, (v) => `${names(v.ids)} at ${v.commit.slice(0, 7)}`, (v) => v.ids),
  limits: field("limits", "Give running (1 to 50), per-hour and per-day counts, comma-separated.", limits, (v) => `${v.running} at once, ${v.perHour} per hour, ${v.perDay} per day`,
    (v) => [v.running, v.perHour, v.perDay].join(",")),
  commands: field("agent.approvalPolicy.computer", "Choose off, ask or allow for commands.", choice(...modes.commands)),
  "command-rooms": field("agent.approvalPolicy.computerRoomIds", "Give up to 500 distinct command room IDs or any.",
    (v, c) => v === "any" || v === null ? null : strings(v, c.shapes.user, 500), (v) => v === null ? "any" : String(v.length)),
  "connector-workspace-approval": field("agent.approvalPolicy.connectorWorkspaceApproval", "Choose once or conversation for new room files and offline browser actions with connectors.", choice("once", "conversation")),
  browser: field("agent.approvalPolicy.browser", "Choose off, ask or allow for the browser.", choice(...modes.browser)),
  internet: field("agent.approvalPolicy.internet", "Choose off, approved-sites or public for internet.", internetMode,
    (v) => internetFromServer[v], (v) => internetFromServer[v]),
  "approved-sites": field("agent.approvalPolicy.allowList", "Give up to 100 distinct public hosts or *.wildcards.", approvedSites, (v) => String(v.length)),
  name: field("profile.name", "Give a name of 1 to 256 characters.", (v) => typeof v === "string" && v.length && v.length <= 256 ? v : undefined, length),
  "instructions-file": field("profile.instructions", "Give instructions of 1 to 16,384 characters.", (v) =>
    typeof v === "string" && v.length >= 1 && v.length <= 16_384 ? v : undefined, length),
};
export const agentFlags = Object.keys(fields);
export const agentListFlags = ["rooms", "tools", "skills", "command-rooms"];
export const agentEditFlags = agentFlags.filter((flag) => flag !== "bot-user");

/** Editable inputs from the registry entry inside GET /agents/:id. No token, policy grants or bot identity. */
export async function agentInputs(entry: unknown, choices: Choices) {
  const doc = row(entry);
  const values: Row = { commands: "off", browser: "off", internet: "off", "approved-sites": [] };
  for (const [flag, spec] of Object.entries(fields)) {
    if (!agentEditFlags.includes(flag)) continue;
    const value = spec.valueIn(doc);
    if (value === undefined && !["askers", "room-mode", "rooms"].includes(flag)) continue;
    // A stored model or skills object never needs a catalogue lookup.
    if (flag === "model" || flag === "skills") row(value);
    values[flag] = await spec.current(flag, value, choices);
  }
  if (values["only-listed-rooms"] === undefined) {
    values["only-listed-rooms"] = isRoomListRestricted({}) ? "on" : "off";
  }
  return values;
}

/** Field paths are fixed above. Build only the changed branches, never copying the whole read into a write. */
export async function agentFields(id: string, create: boolean, input: Row, file: Row, choices: Choices) {
  const body = { ...file }, lines: string[] = [];
  const supplied = Object.entries(fields).map(([flag, spec]) => {
    const { key, path } = spec;
    const fromFile = spec.valueIn(file);
    const value = input[flag];
    const cliFlag = flag === "approved-sites" ? "approved-sites-file" : flag;
    if (value !== undefined && fromFile !== undefined) throw new FieldProblem(`--file and --${cliFlag} both set ${[...path, key].join(".")}.`);
    const suppliedValue = value === undefined ? fromFile : value;
    if (!create && suppliedValue !== undefined && !agentEditFlags.includes(flag)) throw new FieldProblem("Choose the bot user only when creating an agent.");
    return { flag, spec, key, path, value: suppliedValue, fromFile: fromFile !== undefined };
  });
  if (create) body["agent"] = { ...row(body["agent"]), agentId: id };
  for (const { flag, spec, key, path, value, fromFile } of supplied) {
    const raw = value === undefined && create && flag === "askers" ? "everyone" : value;
    if (raw === undefined) continue;
    const { parsed, line } = fromFile && raw === null && path.length === 2 && flag !== "command-rooms"
      ? { parsed: null, line: "clear" } : await spec.parse(flag, raw, choices, fromFile);
    let parent = body;
    for (const part of path) parent = parent[part] = { ...row(parent[part]) };
    if (!fromFile || parsed === null) parent[key] = parsed;
    lines.push(`${flag.replace("-file", "").replaceAll("-", " ")}: ${line}`);
  }
  if (create) {
    const agent = row(body["agent"]);
    if (agent["roomScope"] === undefined) agent["roomScope"] = { mode: "channels_and_dm", roomIds: [], onlyListedRooms: false };
    else if (row(agent["roomScope"])["mode"] === undefined) lines.push("room mode: channels_and_dm");
    if (agent["approvalPolicy"] !== undefined && row(agent["approvalPolicy"])["mode"] === undefined) lines.push("approvers: the asker");
    completeAgent(body, {});
  }
  return { body, lines };
}

/** PATCH merges agent/profile only one level. Preserve even operator-only policy fields on an unrelated edit. */
export function completeAgent(body: Row, before: Row) {
  const agent = row(body["agent"]);
  for (const [key, defaults] of Object.entries({ roomScope: { mode: "channels_and_dm", roomIds: [] }, approvalPolicy: { mode: "asker", approverUserIds: [] } })) {
    if (agent[key] === undefined) continue;
    // Omission preserves a restriction, null removes it, and [] permits no rooms.
    const merged = { ...defaults, ...row(before[key]), ...row(agent[key]) };
    const cleaned: Row = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== null));
    if (key === "roomScope" && cleaned["onlyListedRooms"] === undefined) {
      const beforeScope = before["roomScope"] === undefined ? undefined : row(before["roomScope"]);
      cleaned["onlyListedRooms"] = beforeScope !== undefined
        ? legacyOnlyListedRooms({ mode: beforeScope["mode"], roomIds: Array.isArray(beforeScope["roomIds"]) ? beforeScope["roomIds"] : [] })
        : Array.isArray(cleaned["roomIds"]) && cleaned["roomIds"].length > 0;
    }
    agent[key] = cleaned;
  }
  return body;
}

// Skill refusals report capability names ("the GitHub command line") or defect phrases ("smaller skill files").
export const skillNeedShape = /^[a-z][a-z0-9 '-]{0,79}$/i;

export function writeProblem(code: unknown, fields: readonly string[], shapes: Shapes, agentProblem: (code: unknown, fallback: string) => string) {
  return agentProblem(code, fieldRefusal(typeof code === "string" ? code : "", fields, shapes));
}

/** Shared by the HTTP client's evidence and the relay's sentences. Only valid names count toward the limit. */
export function refusalFields(code: string, names: readonly unknown[], shapes: Shapes): string[] {
  return names.filter((name): name is string => {
    if (typeof name !== "string") return false;
    if (code === "skill-needs-unmet" || code === "skill-refused") return skillNeedShape.test(name);
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) return false;
    if (code === "token-agent-registry-invalid") return /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*$/.test(name);
    return code !== "over-offer" || shapes.tool.test(name) || shapes.word.test(name);
  }).slice(0, 32);
}

export function fieldRefusal(code: string, fields: readonly string[], shapes: Shapes): string {
  const valid = refusalFields(code, fields, shapes);
  const suffix = valid.length ? ` (${valid.join(", ")})` : "";
  switch (code) {
    case "over-offer": return `Ask the operator to review the settings outside the engine's offer${suffix}.`;
    case "internet-not-available": return "This server allows no internet for agents.";
    case "internet-above-ceiling": return "That internet setting is above what this server allows.";
    case "internet-allow-list-empty": return "List at least one approved site for Approved sites.";
    case "internet-host-outside-ceiling": return "One or more approved sites are outside what this server allows.";
    case "skill-needs-unmet": return `The chosen skills need capabilities this agent lacks${suffix}.`;
    case "skill-refused": return `A chosen skill cannot be used as written${valid.length ? `: it needs ${valid.join(", ")}` : ""}. Ask its author to fix it, or remove it.`;
    case "sealed-secrets-disabled": return "This engine cannot store a pasted token. Ask its operator to set up token sealing.";
    case "agent-not-bot": return "Choose an active bot account with the roles the engine allows.";
    case "identity-unconfirmed": return "The engine could not confirm the bot account with Rocket.Chat. Try again in a moment.";
    case "token-dir-unset": return "Ask the operator to configure the bot token folder on the host.";
    case "token-unreadable": return "Ask the operator to check the bot token file and its permissions.";
    case "team-mismatch": return "Leave the team out. The engine sets it.";
    case "offer-unavailable": return "The engine cannot list the available tools and skills right now. Try again in a moment.";
    case "invalid-body": return "Check the agent fields and submit the change again.";
    case "model-route-unavailable": return "Choose an available model route.";
    case "name-taken": return "Another agent uses that name.";
    case "identity-mismatch": return "The token does not match the bot account.";
    case "identity-taken": return "Another agent uses that bot account.";
    case "agent-id-taken": return "Another agent uses that ID.";
    case "agent-id-reserved": return "That agent ID is reserved. Choose another.";
    case "agent-id-retired": return "That agent ID has retired. Choose another ID.";
    case "agent-limit-reached": return "The engine has reached its agent limit.";
    case "agent-owned-by-file": return "The operator manages this agent in the registry file.";
    case "agent-owned-by-page": return "The owner manages this agent on the Agents page.";
    case "already-exists": return "That agent already exists.";
    case "if-match-required": return "Read the agent's revision before changing it.";
    case "revision-conflict": return "The agent changed since it was read. Open it again and check your change.";
    case "sealed-body-required": return "This engine requires sealed agent forms. Ask the operator to upgrade the relay app.";
    case "invalid-sealed-body": return "The agents' engine could not verify the sealed request. Check that the admin secret matches on both sides.";
    case "invalid-body-encoding": return "The agents' engine refused the request encoding.";
    case "token-agent-registry-invalid": return `Check these agent fields${suffix}.`;
    default: return "The engine refused the agent change.";
  }
}
