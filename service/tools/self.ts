import type { BrowserState } from "../workspace/browser-state.ts";
import type { InternetMode } from "../workspace/egress-policy.ts";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { type EffectiveSet, isReadOnly } from "../capabilities.ts";
import { type Config, defaultFirstContentSeconds, promptTokens } from "../config.ts";
import { contractVersion } from "../contract/version.ts";
import { helpNote } from "../help.ts";
import { limitsStatus, type QuestionLimits } from "../limits.ts";
import type { Team } from "../team.ts";
import { toolNames } from "./catalogue.ts";
import { modelVisible } from "./visible.ts";

// The bot's facts about itself (#220): how people ask it, what it reads, its
// versions, its limits and what changed in its last releases. Every fact
// comes from a file the running release ships (version.txt, tools/token-app/app.json,
// service/contract/version.ts, CHANGELOG.md, the team's folder) or from the service's settings, so each
// release brings its own answer and nothing has to be kept up to date by
// hand. No network call, no customer data, no key. A token agent adds its own
// id, name, room scope, model and limits (token-agent/host.ts), so each agent
// describes itself and no other, and never names the host team it runs on.

/** The footer name for the tool, as the catalogue gives one for each team tool. */
export const selfToolNames: Readonly<Record<string, string>> = { about_me: "About me" };

interface Release { version: string; date: string; changes: string[] }

function neutraliseLinks(line: string): string {
  let text = line.slice(0, 2000).replace(/ ?\(\[[0-9a-f]{7,40}\]\([^)]*\)\)/g, "")
    .replace(/\[(#\d+)\]\([^)]*\)/g, "$1")
    .replace(/^\*\*([^*]+):\*\*\s*/, "$1: ");
  let previous: string | undefined;
  while (text !== previous) {
    previous = text;
    text = text.replace(/!?\[([^[\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
      .replace(/<(?:mailto|javascript|data|tel|vbscript):([^>\s<]*)>/gi, "$1")
      .replace(/<([a-z][a-z0-9+.-]{1,31}:[^>\s<]*)>/gi, "$1")
      .replace(/[a-z][a-z0-9+.-]{0,31}:\/\//gi, "");
  }
  return text.trim();
}

/**
 * Read the newest releases and their changes from CHANGELOG.md.
 * Keep the change description, drop the commit link, reduce
 * every Markdown link or image to its label and every autolink to its target
 * without a mailto, javascript, data, tel or vbscript scheme, and strip every
 * remaining `scheme://`. checkAnswer disarms bare hosts in replies.
 */
function recentReleases(changelog: string | undefined, count = 3): Release[] {
  if (changelog === undefined) return [];
  const releases: Release[] = [];
  for (const section of changelog.split(/^## /m).slice(1)) {
    const head = /^\[(\d{1,4}\.\d{1,4}\.\d{1,6})\][^\n]*?\((\d{4}-\d{2}-\d{2})\)/.exec(section);
    if (head === null) continue;
    const changes = [...section.matchAll(/^\* (.+)$/gm)].map(([, line = ""]) => neutraliseLinks(line));
    releases.push({ version: head[1] ?? "", date: head[2] ?? "", changes });
    if (releases.length === count) break;
  }
  return releases;
}

/** A token agent's own facts, in place of its host team's (token-agent/host.ts). */
interface AgentSelf {
  agentId: string;
  /** The name people see, already cleaned (relay-notify.ts sanitizeAgentName). */
  name: string;
  howToAsk: string;
  /** The model its route answers with now, as `provider/id`. */
  model: string;
  promptTokens: number;
  modelStartSeconds: number;
  /** Its own question limits and the host's slots. */
  limits: QuestionLimits;
  /** How far its working files reach now (ADR 0070), or absent when the host keeps none. */
  files?: "none" | "thread" | "room" | undefined;
  /** Who decides its file cards now, and whether new room saves ask (its approvalPolicy). */
  approvals?: FilesPolicy | undefined;
  /** A connector tool on it may change something in a connected system now, behind its approval card (ADR 0072 P3). */
  connectorActions?: boolean | undefined;
  /** Whether it runs commands in a box now (ADR 0071), and how: absent when it runs none. */
  commands?: CommandsPolicy | undefined;
  /** Whether it can screenshot a file or run browser sessions now (ADR 0071 sections 5 and 6, workspace/browser.ts browserSelf). */
  browser?: BrowserState & { someRooms: boolean } | undefined;
  /** Effective internet state shared by commands and interactive browser sessions (ADR 0081), absent or `none` when offline. */
  internet?: InternetSelf | undefined;
  /** Effective conversation memory retention in days (0 means conversation memory is turned off). */
  memoryRetentionDays?: number | undefined;
  /** How long one question may run and how many steps it may take now, and what its record asked for above the host's. */
  runLimits?: { deadlineSeconds: number; maxSteps: number; partialOnTimeout: boolean; clamped: { deadlineSeconds?: number; maxSteps?: number } } | undefined;
}

/** Its run limits in plain words, with a note when its record asks for more than this server allows. */
function runLimitsFact(limits: NonNullable<AgentSelf["runLimits"]>): Record<string, unknown> {
  const asked = [
    ...(limits.clamped.deadlineSeconds === undefined ? [] : [`${String(limits.clamped.deadlineSeconds)} seconds per question`]),
    ...(limits.clamped.maxSteps === undefined ? [] : [`${String(limits.clamped.maxSteps)} steps per question`]),
  ];
  return {
    secondsPerQuestion: limits.deadlineSeconds, stepsPerQuestion: limits.maxSteps,
    whenTimeRunsOut: limits.partialOnTimeout ? "it posts what it found so far, marked Unfinished, within the same seconds per question" : "it says it ran out of time or steps",
    ...(asked.length === 0 ? {} : { note: `Its administrator set ${asked.join(" and ")}, more than this server allows, so it runs with the numbers above. The people who run the server can raise its ceiling.` }),
  };
}

/** Effective internet state shared by commands and interactive browser sessions (workspace/internet-state.ts); count only, never host names. */
export interface InternetSelf {
  effective: InternetMode; sites?: number | undefined; reason?: "internet-revoke-pending" | "runner-unavailable" | undefined;
  fullApproval?: "once" | "conversation" | undefined; browserOnlineReady?: boolean | undefined;
}

/** Its command policy now: whether commands ask, what files they see, whether only some rooms, and whether it carries a connector. */
interface CommandsPolicy { mode: "ask" | "allow"; files: "none" | "thread" | "room"; named: boolean; someRooms: boolean; connectors: boolean }

/** A connector still requires a card for every post. New room files may qualify under ADR 0088. */
interface FilesPolicy { mode: "asker" | "named_approvers"; roomSaves: "ask" | "allow"; connectorWorkspaceApproval?: "once" | "conversation" | undefined; connectors?: boolean | undefined }

const readOnlyAccess = "reads only; it cannot create, change or delete anything in the systems it reads";
/** What a connector tool that may act lets it do (ADR 0072 P3): never without the approval its tool is set up to ask for. */
const connectorAccess = "Some of its connector tools can create, change or delete records in a connected system. Each such call waits for approval on a card, unless it is already approved for the conversation or the room, or its administrator lets the tool run without asking";

/** What its files let it do and who decides, from its reach and its approval policy now (workspace.ts waived). */
function filesFact(reach: "thread" | "room", policy: FilesPolicy = { mode: "asker", roomSaves: "ask" }): string {
  const decider = policy.mode === "named_approvers" ? "one of the approvers its administrator named" : "the person who asked";
  const keeps = "It keeps working files for each conversation, which it can read, write and post back into the thread";
  const deletes = `Deleting any file always waits for the approval of ${decider}.`;
  if (policy.connectors === true) {
    if (reach === "room" && policy.mode === "asker" && policy.connectorWorkspaceApproval === "conversation") {
      return `${keeps}, and a shared folder that every conversation in this room can read. You can approve new room files for this thread. Changes, new folders, posts and saves after reading private data still ask. ${deletes}`;
    }
    const asks = `Because it also uses external connectors, ${reach === "room" ? "saving to a room's folder and posting a file into the thread each wait" : "posting a file into the thread waits"} for the approval of ${decider} every time.`;
    return reach === "thread" ? `${keeps}. ${asks} ${deletes}` : `${keeps}, and a shared folder for each room that every conversation with it in that room can read. ${asks} ${deletes}`;
  }
  if (reach === "thread") return `${keeps}. ${deletes}`;
  const saves = policy.roomSaves === "allow"
    ? `Its administrator lets it save new files to a room's folder without asking; changing a file already there waits for the approval of ${decider}.`
    : `Saving to a room's folder waits for the approval of ${decider}, unless they allowed new saves for the conversation or the room; changing a file already there always waits.`;
  return `${keeps}, and a shared folder for each room that every conversation with it in that room can read. ${saves} ${deletes}`;
}

/** Show a pending withdrawal even on an offline host. An empty list never grants access. */
export function effectiveInternet(raw: InternetSelf | undefined, operatorOffline = false): InternetSelf {
  if (raw?.reason === "internet-revoke-pending") return { effective: "none", reason: "internet-revoke-pending" };
  if (operatorOffline || raw === undefined) return { effective: "none" };
  if (raw.reason === "runner-unavailable") return { effective: "none", reason: "runner-unavailable" };
  if (raw.effective === "none") return { effective: "none" };
  if (raw.effective === "allow-list" && (raw.sites === undefined || !Number.isFinite(raw.sites) || raw.sites <= 0)) {
    return { effective: "none" };
  }
  return raw;
}

export function approvedSitesText(count?: number): string {
  if (count === undefined || !Number.isFinite(count) || count <= 0) return "approved sites or patterns";
  return count === 1 ? "1 approved site or pattern" : `${String(count)} approved sites or patterns`;
}

/** What its commands can do and who decides, from its policy, files' reach and effective internet now (workspace/commands.ts). */
function commandsFact(policy: CommandsPolicy, internet: InternetSelf): string {
  if (internet.reason === "internet-revoke-pending") return "This agent's internet access is changing; commands are paused until that finishes.";
  if (internet.reason === "runner-unavailable") return "Commands are unavailable right now; the command runner cannot confirm its internet state.";
  const decider = policy.named ? "one of the approvers its administrator named" : "the person who asked";
  const rooms = policy.someRooms ? ["Commands run only in the rooms its administrator chose."] : [];
  if (internet.effective === "none") {
    const box = "It can run shell commands in a locked box with no internet, no secrets and nothing of the server; each command runs once and nothing keeps running after it.";
    const files = policy.files === "none" ? "Commands run in a temporary scratch folder that is thrown away."
      : policy.files === "thread" ? "Commands can change or delete the conversation's working files." : "Commands can read a room's saved files and change or delete the conversation's working files; they never change the room's saved files.";
    const asks = policy.connectors ? `Because it also uses external connectors, every command waits for the approval of ${decider} every time.`
      : policy.mode === "allow" ? "Its administrator lets commands run without asking." : `Running commands waits for the approval of ${decider}, unless they allowed commands for the conversation or the room.`;
    return [box, files, asks, ...rooms].join(" ");
  }
  const reach = internet.effective === "full" ? "public websites over HTTPS" : `only ${approvedSitesText(internet.sites)} over HTTPS`;
  const box = `It can run shell commands in a locked box that can reach ${reach}, with no secrets and nothing of the server; each command runs once and nothing keeps running after it.`;
  const files = "Online commands run in a temporary scratch folder that is thrown away, with no saved files.";
  const asks = policy.connectors ? `Because it also uses external connectors, every command waits for the approval of ${decider} every time.`
    : internet.effective === "allow-list" ? `Running online commands waits for the approval of ${decider}, unless they allowed commands for the conversation or the room.`
      : internet.fullApproval === "once" ? `Because commands can reach public websites, every command waits for the approval of ${decider} every time.`
        : internet.fullApproval === "conversation" ? `Running online commands waits for the approval of ${decider}, unless they allowed commands for the conversation.`
          : `Running online commands waits for the approval of ${decider}, unless already approved for the conversation.`;
  return [box, files, asks, ...rooms].join(" ");
}

/** What running offline means for a person asking, with the names of the tools it holds back (toolNames). */
function offlineFact(held: readonly string[]): string {
  const names = held.map((id) => toolNames[id] ?? id);
  return `It runs without internet access, on its organization's own network only, so it cannot reach public websites${names.length === 0 ? "" : `: ${names.join(", ")} ${names.length === 1 ? "is" : "are"} not available here`}. Answer from what it can read on this network.`;
}

function browserFact(state: BrowserState & { someRooms: boolean }, internet: InternetSelf, connectors = false, threadApprovals = false): string {
  const reasons = {
    "browser-off": "The browser is off.", "host-browser-off": "The browser is off on this host.",
    "runner-unavailable": "The browser host is unreachable.", "files-off": "The browser needs access to files.",
    "connector-unverified": "The browser is waiting for the connector check.",
    "connector-unavailable": "The browser cannot verify connector access. An operator can check the connector and its policy.",
    "connector-attached": "The connector zone blocks interactive browsing.", "room-not-allowed": "The browser is unavailable in this room.",
    "browser-image-missing": "The browser is missing from its host.",
    "consent-cleanup": "Interactive sessions are paused while old approvals are cleared.", "sessions-unsupported": "This browser supports previews only.",
  };
  if (!state.preview.available && !state.sessions.available) {
    if (state.preview.reason === "connector-attached" && state.sessions.reason !== undefined && state.sessions.reason !== "connector-attached") {
      if (state.sessions.reason === "sessions-unsupported") {
        return "Browser previews are unavailable while a connector is attached, and this host does not support interactive sessions.";
      }
      return reasons[state.sessions.reason];
    }
    return reasons[state.preview.reason ?? "browser-off"];
  }
  const rooms = state.someRooms ? " It works only in the rooms its administrator chose." : "";
  // ADR 0083: with a connector, a screenshot is held once the answer has read connected-account data (screenshotHeld).
  const held = connectors && state.preview.available ? " It posts no screenshot once an answer has read data from a connected account." : "";
  if (!state.sessions.available) return `It can preview HTML and SVG files and post screenshots in the thread. The browser has no internet.${held} ${state.sessions.reason === "connector-attached" ? "Interactive sessions are unavailable. An operator can check whether the connector zone permits them." : reasons[state.sessions.reason ?? "sessions-unsupported"]}${rooms}`;
  const connectorOnly = connectors || state.preview.reason === "connector-attached";
  const online = internet.effective !== "none" && internet.browserOnlineReady !== false;
  const connectorCards = threadApprovals
    ? ` On offline pages you can approve clicks, typing or selections separately for this thread. I ask again after reading private data.${online ? " Online actions still ask." : ""}`
    : " Clicks, typing and selections ask for approval every time.";
  const cards = (connectorOnly
    ? connectorCards
    : state.sessions.cards ? " Clicks, typing and selections need approval unless already approved." : "") + held;
  const previewUnavailable = state.preview.reason === "connector-attached"
    ? "Browser previews and screenshots are unavailable while a connector is attached."
    : "Browser previews and screenshots are unavailable.";
  const base = state.preview.available
    ? "It can preview HTML and SVG files and post screenshots in the thread with no internet. It can also open a copy of a folder, read pages, click, type and choose options."
    : `It can open a copy of a folder in an interactive browser session, read pages, click, type and choose options. ${previewUnavailable}`;
  if (internet.reason === "internet-revoke-pending") return `${base}${cards} Website access is paused while this agent's internet access changes.${rooms}`;
  if (internet.reason === "runner-unavailable") return `${base}${cards} Online website visits are paused while the browser host cannot confirm its internet state.${rooms}`;
  if (internet.effective === "none") {
    return state.preview.available
      ? `It can preview HTML and SVG files and post screenshots in the thread. The browser has no internet. It can also open a copy of a folder, read pages, click, type and choose options.${cards}${rooms}`
      : `It can open a copy of a folder in an interactive browser session, read pages, click, type and choose options. The browser has no internet. ${previewUnavailable}${cards}${rooms}`;
  }
  if (internet.browserOnlineReady === false) return `${base}${cards} Website sessions are unavailable on this server's browser isolation.${rooms}`;
  if (internet.effective === "allow-list") return `${base} In interactive sessions it can also open ${approvedSitesText(internet.sites)} over HTTPS.${cards}${rooms}`;
  const fullCards = connectorOnly
    ? cards
    : state.sessions.cards
      ? " Clicks, typing and selections need approval (each action asks on public websites, and local-folder actions ask unless already approved)."
      : " Actions on an unapproved site also wait for approval.";
  return `${base} In interactive sessions it can also open public websites over HTTPS; a person approves each new site for the conversation.${fullCards}${rooms}`;
}

export interface SelfInput {
  team: Pick<Team, "name" | "agent" | "help" | "tools" | "persona" | "app" | "skills" | "offlineHeld"> & { images?: boolean };
  config: Pick<Config, "model" | "memoryRetentionDays" | "limits" | "peerBots">;
  versions: { version?: string; appVersion?: string };
  changelog: string | undefined;
  capabilities?: EffectiveSet;
  agent?: AgentSelf | undefined;
}

/**
 * How a person asks a token agent: in the rooms its scope allows (authority.ts), by a mention there or, in a DM, a
 * plain message, or through the Agent Core relay's slash command (tools/token-app) with the name it answers to, plus
 * `/<command> <alias> status` for a private status check (ADR 0076). Names no room and no person. The relay has no
 * help command, and the bot has no alerts room.
 */
export function tokenHowToAsk(mode: "channels_only" | "channels_and_dm" | "dm_only", restricted: boolean, command: string, alias: string): string {
  const slash = `/${command} ${alias} <question>`;
  const status = `Allowed users can run /${command} ${alias} status where they can ask me for a private status check; my owner or a workspace administrator can run it from any channel, private group, or direct message, including when I am offline.`;
  const room = restricted
    ? `Mention me with your question in a room I work in, or type ${slash} there. I usually answer in that thread or start one under your message.`
    : `Mention me with your question in any channel or private group I've joined within the host room limit, or type ${slash} there. I usually answer in that thread or start one under your message.`;
  const dm = "In a direct message with me, a plain message is enough";
  const connections = 'If you connected a personal account, send me "my connections" in our direct message to see your sign-ins and disconnect one for all agents.';
  if (mode === "channels_only") return `${room} I don't answer direct messages. ${status}`;
  if (mode === "channels_and_dm") return `${room} You can also send me a direct message${restricted ? " if you are a member of one of those rooms" : ""}. ${dm}. If you connect a personal account, I answer questions that may use it in our direct message. If a Share button appears, only you can use it. ${connections} ${status}`;
  return `Send me a direct message${restricted ? " if you are a member of one of the rooms I am set up for" : ""}. ${dm}, or type ${slash} there. I don't answer in channels or private groups. ${connections} ${status}`;
}

/** What about_me returns: the running release's facts about this bot. */
export function aboutFacts(input: SelfInput): Record<string, unknown> {
  const { team, config, agent } = input;
  const tools = input.capabilities?.tools ?? team.tools;
  const files = agent?.files === undefined || agent.files === "none" ? undefined : agent.files;
  const internet = effectiveInternet(agent?.internet, team.offlineHeld !== undefined);
  return {
    name: agent?.name ?? team.persona.displayName,
    // A token agent's host team is a template it runs on, not who it is: only a team's own bot names its team.
    ...(agent === undefined ? { team: team.name } : {}),
    // The agent that answers: a token agent's own id, else team.json's agent.id (ADR 0060).
    agentId: agent?.agentId ?? team.agent.id,
    command: `/${team.app.command}`,
    // How people ask this bot: a token agent's own scope line, else the team's help note or fallback summary.
    howToAsk: agent !== undefined ? agent.howToAsk : input.capabilities === undefined ? helpNote(team, config.memoryRetentionDays) : `Ask with /${team.app.command} <alias> <question>, a mention in an allowed room, or a direct message.`,
    tools,
    images: team.images === true,
    ...(input.capabilities?.shadowedSkills?.length && { "shadowed-by-source": input.capabilities.shadowedSkills }),
    skills: input.capabilities?.skills ?? team.skills?.skills ?? [],
    // Each skill it was given, as it stands for this answer (skill-state.ts): a greyed one is off, with who turns its need on.
    ...(input.capabilities?.skillStates === undefined ? {} : { skillStates: input.capabilities.skillStates.map((one) => ({ skill: one.skill, state: one.state, ...(one.reason === undefined ? {} : { reason: one.reason }), uses: one.uses })) }),
    ...(input.capabilities === undefined ? {} : { limitsThisRun: { pageOff: input.capabilities.pageOff, hostOff: input.capabilities.hostOff, removed: input.capabilities.removed, unavailable: input.capabilities.dropped } }),
    // Named "access", not "sources", so it is not read as the answer's Sources list. It names no
    // system, so it holds for every team: howToAsk lists what this team reads. Read-only or not is the rule the
    // instructions' readOnly condition asks too (capabilities.ts isReadOnly), so the prompt and this fact never disagree.
    access: agent?.connectorActions === true
      ? `It reads the systems its tools connect to. ${connectorAccess}${isReadOnly(tools, agent.files) ? "" : ". It can save, change and delete files only in its own working folders, after the approvals it is set up to ask for"}`
      : isReadOnly(tools, agent?.files) ? readOnlyAccess : `${readOnlyAccess}. It can save, change and delete files only in its own working folders, after the approvals it is set up to ask for`,
    // The offline profile (service/offline.ts): set by the operator, it holds back every tool that reaches a public site.
    ...(team.offlineHeld === undefined ? {} : { offline: offlineFact(team.offlineHeld) }),
    ...(files === undefined ? {} : { files: filesFact(files, agent?.approvals) }),
    ...(agent?.commands === undefined ? {} : { commands: commandsFact(agent.commands, internet) }),
    ...(agent?.browser === undefined ? {} : { browser: browserFact(agent.browser, internet, agent.approvals?.connectors === true, agent.approvals?.mode === "asker" && agent.approvals.connectorWorkspaceApproval === "conversation") }),
    ...(input.versions.version === undefined ? {} : { serviceVersion: input.versions.version }),
    ...(input.versions.appVersion === undefined ? {} : { appVersion: input.versions.appVersion }),
    // The signed API between the app and this service, from its one definition (service/contract/version.ts).
    // A live answer gave the app version as the contract version when this field was missing (20 November 2026).
    contractVersion,
    versionNames: "serviceVersion is this service's release, appVersion is the Rocket.Chat app release bundled with this service (the installed app can be another), and contractVersion is the signed API between the app and the service. They are three independently versioned fields: give the one asked for by its name, and say it is unknown when its field is missing here.",
    ...(team.skills === undefined ? {} : { skillsCommit: team.skills.commit.slice(0, 7) }),
    model: agent?.model ?? `${config.model.provider}/${config.model.id}`,
    // What one question may hold: older turns past this are left out of the prompt, and a longer question is refused (#209).
    promptTokens: agent?.promptTokens ?? promptTokens(config.model.budget),
    // How long the model may send nothing before one more try; a second silence ends the run as "model did not start" (#210).
    modelStartSeconds: agent?.modelStartSeconds ?? (config.model.firstContentMs ?? defaultFirstContentSeconds * 1000) / 1000,
    memoryRetentionDays: agent?.memoryRetentionDays ?? config.memoryRetentionDays,
    ...(agent?.runLimits === undefined ? {} : { runLimits: runLimitsFact(agent.runLimits) }),
    questionLimits: limitsStatus(agent?.limits ?? config.limits),
    recentReleases: recentReleases(input.changelog),
    // The deployment's AGENT_CORE_PEER_BOTS: what each neighbour bot answers and how to ask it, for a one-line answer.
    // Rocket.Chat shows a mention as the bot's name when the workspace uses real names, so "Scout (@qa-agent.bot)"
    // read "Scout (Scout)" in a live answer (10 November 2026). knownAs is there so a person who types the name is
    // understood; writeItAs keeps the name out of what the bot writes.
    otherBots: config.peerBots.length === 0
      ? "none listed: you know no other bot on this workspace. Asked about one, say in one full sentence that you don't know that bot and can't say what it answers."
      : config.peerBots.map((bot) => ({ mention: `@${bot.username}`, knownAs: bot.name, writeItAs: `People call this bot ${bot.name}. When you name it, write the mention @${bot.username} alone: Rocket.Chat shows its name, so never write ${bot.name} or a second mention beside the mention.`, answers: bot.scope, howToAsk: bot.howToAsk })),
  };
}

/**
 * The core tool every team gets: its facts come from the running release and the effective set for this run. Given a
 * function, it reads the facts only when the model calls the tool, so they are the agent's own as they are then.
 */
export function selfTools(facts: Record<string, unknown> | (() => Record<string, unknown>)) {
  const aboutMe = createTool({
    id: "about_me",
    description: `Facts about yourself from the release that is running now: how people ask you (a mention, your slash command, a direct message), what you read, whether you run offline without internet access and which tools that turns off, where you answer questions that may use a personal account and how people can disconnect one, whether any connector tools can change records behind approval cards, whether you keep working files, run commands or use a browser for file screenshots and interactive sessions, whether those have internet access, and their approvals, your service, app and contract versions (each under its own name), your skills with whether each is ready or off and why, skills commit and model, the changes in your last three releases, your memory retention (0 means conversation memory is turned off), question limits and the time and steps one question may take, and the other bots on this workspace you know of, with what each answers and how to ask it. Explain changes in the reader's words. Describe what people see. Never use "engine", "shared engine", "move" or "switch" when answering a person, even if those words appear in release notes or other facts. Call it when someone asks about you, what you can do, how to use you, what changed, whether something about you works now, or what another bot here is for, and answer from these facts.`,
    inputSchema: z.object({}),
    execute: () => Promise.resolve(modelVisible(typeof facts === "function" ? facts() : facts)),
  });
  return { about_me: aboutMe };
}
