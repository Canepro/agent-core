import { SettingError } from "../setting-error.ts";
import type { Config } from "../config.ts";
import { docsHosts } from "./docs.ts";
import { fileLimits } from "./files.ts";
import { type Limits, recordLimits, roomLimits } from "./visible.ts";
import { weatherLinkHosts } from "./weather.ts";
import { webSearchLimits } from "./web-search.ts";

// Every tool the core has, by id, with the short name the answer's footer
// shows for it, the settings it cannot work without, the
// limits on what its result may carry to the model, and the hosts its results
// link to. A team turns tools on by name in its team.json; none is on by
// default (ADR 0031). Every tool reads. Every result has its
// email addresses redacted, whatever the entry says (ADR 0035). An answer
// keeps a link clickable only on a host a tool the team turns on links to
// (ADR 0037). A tool that reads files is allowed by default unless team.json
// sets "attachments": false (fileTools, ADR 0035); images require "images": true.
// Each entry also states what the tool reaches (`reaches`), which decides whether
// a page-created (seat) agent may be given it (service/seats/manifest.ts), and a
// credentialed tool the credential group the operator can open to seats (`group`).

/**
 * What a tool reaches, as its code does it. A seat agent may be given a tool only when all four are false, so it reads
 * public data only, with no credential of the operator's, and changes nothing; or, for a Rocket.Chat tool in no
 * credential group, when the seat room fence covers its room, file and pairing-key facts (decision 535).
 */
export interface Reaches {
  /** Reads a Rocket.Chat room or thread. */
  readonly room: boolean;
  /** Reads a file a person or a customer posted. */
  readonly files: boolean;
  /**
   * Calls out with an operator credential, a token or a key, whenever one is configured. A plain setting, such as
   * the contact `weather_get` names itself with, is not one.
   */
  readonly credential: boolean;
  /** Changes something beyond the answer, or starts something that does. */
  readonly writes: boolean;
}
/** How the GitHub API tools run: `token` (default) sends the operator's token when configured; `public` never sends one and reads public repositories only. */
export const githubModes = ["token", "public"] as const;
export type GitHubMode = (typeof githubModes)[number];
export const defaultGitHubMode: GitHubMode = "token";

/** Operator-level tool classification policy read from configuration or the installation manifest. */
export interface ToolPolicy {
  readonly githubMode?: GitHubMode | undefined;
}

const publicRead: Reaches = { room: false, files: false, credential: false, writes: false };
// The thread and file reads are signed with the app's shared secret and noted in the access ledger (ADR 0047).
const roomRead: Reaches = { room: true, files: false, credential: true, writes: false };
const roomFile: Reaches = { room: true, files: true, credential: true, writes: false };
// Jira and authenticated GitHub tools need an operator token.
const credentialRead: Reaches = { room: false, files: false, credential: true, writes: false };
// In token mode (the default), the GitHub API tools send the operator's token whenever one is configured
// (githubReader), so they are credentialed even where they can also work without it. In public mode, no token is
// ever sent and only public repositories are read, so the tools that do not require a token are classed as public
// read-only, the same way github_read_file is (raw.githubusercontent.com, anonymous, public repositories only).
// github_search_code, github_compare and github_list_dir require a token (needs: githubToken) and stay credentialed.
const githubPublicRead = (policy?: ToolPolicy): Reaches =>
  policy?.githubMode === "public" ? publicRead : credentialRead;

interface Need {
  /** The settings, as the operator writes them. */
  settings: readonly string[];
  has: (config: Pick<Config, "github" | "jira" | "weather" | "web">) => boolean;
}

// GitHub's code search answers only an authenticated request. A compare or a folder listing can take
// several requests, which the anonymous rate limit of 60 an hour would soon stop.
const githubRepositories: Need = { settings: ["AGENT_CORE_GITHUB_REPOSITORIES"], has: (config) => config.github.repositories.length > 0 };
const githubToken: Need = { settings: ["AGENT_CORE_GITHUB_TOKEN"], has: (config) => config.github.mode !== "public" && config.github.token !== undefined };
const jira: Need = { settings: ["AGENT_CORE_JIRA_URL", "AGENT_CORE_JIRA_EMAIL", "AGENT_CORE_JIRA_API_TOKEN"], has: (config) => config.jira !== undefined };

/**
 * The credential groups an operator can open to page-created (seat) agents with `seats.credentialGroups` (decision
 * 441). Each names the tools that call out with one product's credential, and the settings prefix that credential
 * uses in a seat's credential file. A group opens a seat's tools only when that seat's credential file configures
 * the credential (`need`); GitHub's means the token, since the operator's group decision is about that token.
 */
export const credentialGroups = ["github", "jira"] as const;
export type CredentialGroup = typeof credentialGroups[number];
const groups: Record<CredentialGroup, { need: Need; settingsPrefix: string }> = {
  github: { need: githubToken, settingsPrefix: "AGENT_CORE_GITHUB_" },
  jira: { need: jira, settingsPrefix: "AGENT_CORE_JIRA_" },
};
const weatherContact: Need = { settings: ["AGENT_CORE_WEATHER_CONTACT"], has: (config) => config.weather?.contact !== undefined };
const webSearchProvider: Need = { settings: ["AGENT_CORE_WEB_PROVIDER"], has: (config) => config.web !== undefined && config.web.provider !== "none" };

/**
 * Where a tool's calls go beyond the Rocket.Chat workspace: `public`, a host fixed in code on the public internet
 * (GitHub, Atlassian, the docs sites, the weather service); `search`, the web search provider the operator configures,
 * which is on the operator's own network only as a SearXNG endpoint at a literal private address; `workspace`, the
 * Rocket.Chat workspace alone. Every tool states it, so a new tool cannot reach a public host offline by leaving it out:
 * the offline profile holds back every tool this says leaves the network (offlineHeld).
 */
type Egress = "workspace" | "public" | "search";

type Links = (config: Pick<Config, "jira" | "rocketChatWebHost">) => string[];
const github: Links = () => ["github.com"];
const docs: Links = () => [...docsHosts];
const weather: Links = () => [...weatherLinkHosts];
// An issue's link is on the Jira site, also when the API is Atlassian's gateway.
const jiraSite: Links = (config) => config.jira === undefined ? [] : [new URL(config.jira.siteUrl).hostname];
// A room permalink is on the configured workspace host (ADR 0037, ADR 0053); the service never calls it.
const rocketChatWeb: Links = (config) => config.rocketChatWebHost === undefined ? [] : [config.rocketChatWebHost];

// A tool redacts a source's text whole (service/tools/source-text.ts) before it cuts, pages or clips it, and the Jira
// tools redact the issue fields they return beside it (summary, assignee, project name, plus latestComments[].author on
// jira_read_issue), which recordLimits can cut. modelVisible then redacts secret shapes in every result, with no
// opt-out (ADR 0035, ADR 0053); limits set only list and size caps.
export const catalogue = {
  // Each thread message (a pasted config, a log with a key) is redacted whole, then cut to 4,000 characters, for every
  // team, without byte or list caps beyond the endpoint's 1-100 message bound (ADR 0053, ADR 0069).
  rocketchat_thread_read: { name: "Thread", reaches: roomRead, egress: "workspace" },
  // Listed rooms an administrator opens to the bot (ADR 0053): own 16,384-byte / 20-message caps; each message is
  // redacted whole before its 1,000-character cut, and room search matches the redacted text.
  rocketchat_room_read: { name: "Room", reaches: roomRead, egress: "workspace", limits: roomLimits, links: rocketChatWeb },
  rocketchat_room_search: { name: "Room search", reaches: roomRead, egress: "workspace", limits: roomLimits, links: rocketChatWeb },
  // A text window is capped; an image passes beside it (ADR 0035). A file's text (a pasted config, a log with a key),
  // a document's text and an archive entry's are read whole and redacted whole before any window is cut, and windows
  // count bytes of the redacted text (decision 535).
  rocketchat_attachment_read: { name: "Thread file", reaches: roomFile, egress: "workspace", limits: fileLimits },
  github_search_issues: { name: "GitHub issues", reaches: githubPublicRead, egress: "public", group: "github", needs: githubRepositories, links: github },
  github_read_issue: { name: "GitHub issue", reaches: githubPublicRead, egress: "public", group: "github", needs: githubRepositories, links: github },
  github_search_releases: { name: "GitHub releases", reaches: githubPublicRead, egress: "public", group: "github", needs: githubRepositories, links: github },
  github_latest_releases: { name: "Latest releases", reaches: githubPublicRead, egress: "public", group: "github", needs: githubRepositories, links: github },
  github_search_code: { name: "GitHub code", reaches: credentialRead, egress: "public", group: "github", needs: [githubRepositories, githubToken], links: github },
  github_read_file: { name: "GitHub file", reaches: publicRead, egress: "public", needs: githubRepositories, links: github },
  github_compare: { name: "GitHub compare", reaches: credentialRead, egress: "public", group: "github", needs: [githubRepositories, githubToken], links: github },
  github_list_dir: { name: "GitHub folder", reaches: credentialRead, egress: "public", group: "github", needs: [githubRepositories, githubToken], links: github },
  docs_search: { name: "Docs search", reaches: publicRead, egress: "public", links: docs },
  docs_read: { name: "Docs page", reaches: publicRead, egress: "public", links: docs },
  weather_get: { name: "Weather", reaches: publicRead, egress: "public", needs: weatherContact, links: weather },
  // Public web search returns titles, URLs and short descriptions only; off by default when web.provider is "none".
  // No link hosts are added here so ADR 0037 disarms arbitrary web URLs in delivered answers.
  web_search: { name: "Web search", reaches: publicRead, egress: "search", needs: webSearchProvider, limits: webSearchLimits },
  // Jira issues may hold sensitive internal records: apply record caps.
  jira_search: { name: "Jira search", reaches: credentialRead, egress: "public", group: "jira", needs: jira, limits: recordLimits, links: jiraSite },
  jira_read_issue: { name: "Jira issue", reaches: credentialRead, egress: "public", group: "jira", needs: jira, limits: recordLimits, links: jiraSite },
} satisfies Record<string, { name: string; reaches: Reaches | ((policy?: ToolPolicy) => Reaches); egress: Egress; group?: CredentialGroup; needs?: Need | readonly Need[]; limits?: Limits; links?: Links }>;

export type ToolName = keyof typeof catalogue;

/**
 * The per-agent switch for working files (ADR 0070), never a catalogue tool: ticking it on the Agents page (or listing it
 * in a registry entry) lets that agent keep thread files and, with approval, room files, once the host has files on
 * (TOKEN_AGENT_WORKSPACE_ROOT with the relay app). No agent has it by default (model.ts defaultRegistryTools). The file
 * tools it turns on are built for each run (workspace.ts), so a team's tool list never carries it.
 */
export const workspaceFilesTool = "workspace_files";

/**
 * The Agents page's two command switches (ADR 0082), never catalogue tools: `workspace_commands` runs a page agent's
 * commands with an approval card (`computer: "ask"`), and `workspace_commands_unasked`, alone or with the other, without
 * one (`computer: "allow"`). Only a page record's ticks are read (page-source.ts); a registry entry sets
 * `approvalPolicy.computer` itself.
 */
export const workspaceCommandsTool = "workspace_commands";
export const workspaceCommandsUnaskedTool = "workspace_commands_unasked";
/**
 * The Agents page's browser switch (ADR 0082, "The offline browser"), never a catalogue tool: ticked, a page agent's
 * `approvalPolicy.browser` is "allow". Only a page record's ticks are read; a registry entry sets it itself.
 */
export const workspaceBrowserTool = "workspace_browser";
/** The ids in a record's tools that switch something on rather than name a tool: Files, the command switches, the browser. */
export const switchTools: readonly string[] = [workspaceFilesTool, workspaceCommandsTool, workspaceCommandsUnaskedTool, workspaceBrowserTool];
export const isSwitchTool = (id: string): boolean => switchTools.includes(id);
export type Computer = "off" | "ask" | "allow";
const computerRank: readonly Computer[] = ["off", "ask", "allow"];
/** What a page record's ticks ask for (ADR 0082). */
export const computerOf = (tools: readonly string[]): Computer =>
  tools.includes(workspaceCommandsUnaskedTool) ? "allow" : tools.includes(workspaceCommandsTool) ? "ask" : "off";
/** The narrower of two command settings. */
export const lowerComputer = (a: Computer, b: Computer): Computer => computerRank[Math.min(computerRank.indexOf(a), computerRank.indexOf(b))] ?? "off";

/** The tools that read files, from what each reaches: forbidden when team.json sets "attachments": false (ADR 0035). */
export const fileTools: readonly ToolName[] = (Object.keys(catalogue) as ToolName[]).filter((name) => toolReaches(name)?.files === true);

/** The footer's names of the catalogue's tools, by id. */
export const toolNames: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(catalogue).map(([id, entry]) => [id, entry.name]));

export function isToolName(name: string): name is ToolName {
  return Object.hasOwn(catalogue, name);
}

/** What the catalogue's tool reaches under `policy`; undefined for a name that is not in the catalogue. */
export function toolReaches(name: string, policy?: ToolPolicy): Reaches | undefined {
  if (!isToolName(name)) return undefined;
  const entry = catalogue[name].reaches;
  return typeof entry === "function" ? entry(policy) : entry;
}

export function isCredentialGroup(name: unknown): name is CredentialGroup {
  return typeof name === "string" && (credentialGroups as readonly string[]).includes(name);
}

/** The credential group a catalogue tool belongs to under `policy`; undefined when it is public read-only, in no group, or unknown. */
export function toolGroup(name: string, policy?: ToolPolicy): CredentialGroup | undefined {
  if (!isToolName(name)) return undefined;
  if (toolReaches(name, policy)?.credential !== true) return undefined;
  return (catalogue[name] as { group?: CredentialGroup }).group;
}

/** Every catalogue tool in `group` under `policy`, in catalogue order. */
export function groupTools(group: CredentialGroup, policy?: ToolPolicy): readonly ToolName[] {
  return (Object.keys(catalogue) as ToolName[]).filter((name) => toolGroup(name, policy) === group);
}

/** Whether `config` configures the credential `group` calls out with. */
export function groupConfigured(group: CredentialGroup, config: Pick<Config, "github" | "jira" | "weather" | "web">): boolean {
  return groups[group].need.has(config);
}

/** Whether `setting` is one of the settings of an open group, which a seat's credential file may then carry. */
export function isGroupSetting(setting: string, open: readonly CredentialGroup[]): boolean {
  return open.some((group) => setting.startsWith(groups[group].settingsPrefix));
}

/**
 * Throws, naming the settings, when a tool the team turns on lacks its
 * credentials. The service then refuses to start instead of answering
 * without a source the team expects (ADR 0031).
 */
export function requireSettings(names: readonly ToolName[], config: Pick<Config, "github" | "jira" | "weather" | "web">): void {
  const missing = new Map<Need, ToolName[]>();
  for (const name of names) {
    const raw: Need | readonly Need[] | undefined = (catalogue[name] as { needs?: Need | readonly Need[] }).needs;
    const needs: readonly Need[] = raw === undefined ? [] : "settings" in raw ? [raw] : raw;
    for (const need of needs) {
      if (!need.has(config)) missing.set(need, [...(missing.get(need) ?? []), name]);
    }
  }
  if (missing.size > 0) throw new SettingError([...missing.keys()].flatMap(need => need.settings), [...missing].map(([need, tools]) => `${need.settings.join(" and ")} must be set for ${tools.join(", ")}, which the team turns on`).join("; "));
}

/**
 * The tools of `names` that would reach a host outside the operator's network, which the offline profile
 * (service/offline.ts) holds back: every `public` tool, and web search unless its provider is SearXNG, which the
 * offline profile admits only at a private address and only when the operator declares it operator-local.
 */
export function offlineHeld(names: readonly ToolName[], config: Pick<Config, "web">): ToolName[] {
  return names.filter((name) => {
    const egress: Egress = catalogue[name].egress;
    return egress === "public" || (egress === "search" && config.web?.provider !== "searxng");
  });
}

/** The exact hosts an answer may link to: those the team's tools link to, from code and configuration only. */
export function answerLinkHosts(names: readonly ToolName[], config: Pick<Config, "jira" | "rocketChatWebHost">): ReadonlySet<string> {
  return new Set(names.flatMap((name) => (catalogue[name] as { links?: Links }).links?.(config) ?? []).map((host) => host.toLowerCase()));
}
