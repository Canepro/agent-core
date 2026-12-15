import { linkSafe } from "../checks.ts";
import type { LiveStep } from "../run.ts";
import { roomFilesWords, roomRelative, shownName, unnamedFile } from "../workspace/shown-path.ts";
import type { Scope } from "../workspace/subject.ts";
import type { Block } from "./transport.ts";

// An approval card's text and blocks (ADR 0070), and the checked-text helpers every token agent message shares.
// A leaf: it imports only the link rule, the room's shown path and types, so an approval subject (workspace/subject.ts) can draw its
// card without loading the answer's renderer, its sources and the workspace tools behind them. blocks.ts
// re-exports the card's names.

const stepsBlockId = "token-agent-steps";
export const approvalActionId = "token-agent-approval";
export const approvalBlockId = "token-agent-approval-card";

/** No image Markdown anywhere, so nothing can load a remote image. */
export const noImages = (text: string): string => text.replace(/!+\[/g, "[");
export const shown = (text: string, linkHosts: ReadonlySet<string>): string => noImages(linkSafe(noImages(text), linkHosts));

export const joined = (parts: readonly (string | undefined)[]): string => parts.filter((part): part is string => part !== undefined && part.trim() !== "").join("\n\n");
export const markdown = (text: string): Block => ({ type: "markdown", text });

/** A live step or working status without trailing ellipsis dots. */
export const plainStep = (text: string): string => text.replace(/(?:\s*(?:…|\.{3,}))+\s*$/, "");

export function plan(steps: readonly LiveStep[], title: string, end?: "complete" | "error"): Block {
  const tasks = steps.map((step) => ({
    task_id: step.id,
    title: plainStep(noImages(step.title)),
    status: step.failed === true ? "error" : step.done ? "complete" : end ?? "in_progress",
  }));
  return { type: "plan", blockId: stepsBlockId, title, tasks };
}

/** The card describes the proposed action. Only finished steps belong in its history. */
export function approvalPlan(steps: readonly LiveStep[]): Block {
  return plan(steps.filter((step) => step.done || step.failed === true), "Waiting for approval");
}

/**
 * What a save or an edit card shows of the call (ADR 0070): the exact arguments its approval's hash covers, already
 * scrubbed whole (approval.ts), never the model's own words; `unavailable` when they could not be scrubbed now.
 */
export type Preview = { kind: "write"; content: string } | { kind: "edit"; replace: string; with: string; all: boolean } | { kind: "unavailable" };

/** What an approval card asks, in plain words (ADR 0070): the action, the workspace path, who decides and for how long. */
export interface Card { agentId: string; actionId: string; tool: string; path: string; room: boolean; offered: ReadonlySet<Scope>; agentName: string; named: boolean; hours: number; /** The card is in a direct message with the bot. */ dm?: boolean | undefined; recursive?: boolean; bytes?: number; preview?: Preview | undefined; previewBytes?: number }

/** How many UTF-8 bytes of a saved file a card shows unless TOKEN_AGENT_APPROVAL_PREVIEW_BYTES says otherwise; each side of an edit gets half. */
const defaultPreviewBytes = 1500;
export const previewUnavailable = "(Preview unavailable right now; please check before approving.)";
const markers = ["[redacted_secret]", "[redacted_email]", "<workspace>"];

/** The start of `text` within `cap` UTF-8 bytes: whole characters only, and never part of a redaction or workspace marker. */
function previewCut(text: string, cap: number): { shown: string; bytes: number; total: number } {
  let end = 0, bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > cap) break;
    bytes += size;
    end += char.length;
  }
  // Markers never overlap, so at most one of each kind can straddle the cut, and moving back out of one splits no other.
  for (const marker of markers) {
    const at = text.indexOf(marker, Math.max(0, end - marker.length + 1));
    if (at !== -1 && at < end) end = at;
  }
  const shown = text.slice(0, end);
  return { shown, bytes: Buffer.byteLength(shown), total: Buffer.byteLength(text) };
}

const zwsp = "\u200B";
/**
 * A preview's text made inert, so it shows as written and nothing in it renders: no bidi control, no image, no fence
 * run that could close the card's code block, and a zero-width space after every "@", "#", "<", "://" and dot inside a
 * name, so no mention pings and no link, host or tag forms, even in a client that drops the code block.
 */
export function inert(text: string): string {
  return text.replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/!+\[/g, "[")
    .replace(/`{3,}|~{3,}/g, (run) => run.replace(/(?<=.)(?=.)/g, zwsp))
    .replace(/[@#<]/g, (char) => `${char}${zwsp}`)
    .replace(/:\/\//g, `:${zwsp}//`)
    .replace(/(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, `.${zwsp}`);
}

function fencedPreview(label: string, text: string, cap: number): string {
  if (text === "") return `${label} (Empty, 0 bytes.)`;
  const cut = previewCut(text, cap);
  const hidden = cut.total - cut.bytes;
  return `${label}\n\`\`\`text\n${inert(cut.shown)}\n\`\`\`${hidden === 0 ? "" : `\nShowing the first ${String(cut.bytes)} of ${String(cut.total)} bytes (${String(hidden)} bytes not shown).`}`;
}

/** The preview as Markdown, through the link rule with no host allowed: a code block of the exact text and how much is not shown. */
function previewMarkdown(preview: Preview, cap = defaultPreviewBytes): string {
  const side = Math.floor(cap / 2);
  const text = preview.kind === "unavailable" ? previewUnavailable
    : preview.kind === "write" ? preview.content === "" ? "(Empty file, 0 bytes.)" : fencedPreview("Content:", preview.content, cap)
    : [fencedPreview("Replace:", preview.replace, side), fencedPreview("With:", preview.with, side), ...(preview.all ? ["Every match is replaced."] : [])].join("\n");
  return shown(text, new Set());
}

/** A card's hours in words: "1 hour" or "N hours". */
export const forHours = (hours: number): string => hours === 1 ? "1 hour" : `${String(hours)} hours`;

/** The card's question, for a save or an edit its preview, then each choice's words: the message text clients without blocks show. */
export function approvalText(card: Card, linkHosts: ReadonlySet<string>): string {
  return joined([approvalQuestion(card, linkHosts), card.preview === undefined ? undefined : previewMarkdown(card.preview, card.previewBytes), choicesText(card, saveChoices(card), linkHosts)]);
}

function approvalQuestion(card: Card, linkHosts: ReadonlySet<string>): string {
  // The room folder's own name is not shown: the sentence says which folder.
  const named = card.room ? roomRelative(card.path) : card.path;
  const path = shownName(named);
  const what = named === "" || named === "." ? "the whole folder" : path === "" ? unnamedFile : `\`${path}\``;
  const { place, files } = placeOf(card.dm === true);
  const where = card.room ? files : "this thread's files";
  const who = card.named ? "Only a named approver can decide." : "Only the person who asked can decide.";
  const hours = forHours(card.hours);
  // Never a mention: the name is the agent's, shown as plain text.
  const agent = card.agentName.replace(/[@`\r\n]/g, "").trim().slice(0, 80) || "this agent";
  const readers = card.room ? ` ${agent} will be able to read it in every thread of ${place}.` : "";
  const size = card.bytes === undefined ? "" : ` (${String(card.bytes)} bytes)`;
  const ask = card.tool === "mastra_workspace_delete" ? `Delete ${what}${card.recursive === true ? " and everything in it" : ""} from ${where}?`
    : card.tool === "workspace_post_file" ? `Post ${what}${size} from ${where} into this thread?`
    : card.tool === "mastra_workspace_edit_file" ? `Edit ${what} in ${where}?${readers}`
    : card.tool === "mastra_workspace_mkdir" ? `Create the folder ${what} in ${where}?${readers}`
    : `Save ${what}${size} to ${where}?${readers}`;
  return shown(`${ask} ${who} Expires in ${hours}.`, linkHosts);
}

/**
 * What each approve choice covers, in its own words, shown with its own button so the card's question asks about this
 * one action only: `once` this action alone, `thread` the asker's questions in this thread until the card's hours pass,
 * `room` the asker's questions in any thread of this room until withdrawn.
 */
export interface Choices { once: string; thread: string; room: string }

/**
 * Whose questions a standing choice covers, in words for whoever decides: the rule is always the asker's (approval.ts
 * createStanding). Where only the asker decides, `lets` reads "Lets ... for your questions <where>"; on a card a named
 * approver or another person may decide, the person comes first: "For the person who asked: lets ... <where>".
 */
export const covers = (askerDecides: boolean) => (lets: string, where: string): string =>
  askerDecides ? `${lets.charAt(0).toUpperCase()}${lets.slice(1)} for your questions ${where}` : `For the person who asked: ${lets} ${where}`;

/**
 * How the asker ends a room rule, in words that work where the card is (standing.ts withdrawStanding ends this room's
 * rules for that person): in a room the bot answers only a mention, in a direct message any message (docs/using.md).
 */
/** The place a standing "Always in this room" choice covers, named as the person sees it: a direct message is never called a room. */
export const placeOf = (dm: boolean): { place: string; files: string } => dm ? { place: "this direct message", files: "this direct message's files" } : { place: "this room", files: roomFilesWords };

export const stopWords = (askerDecides: boolean, dm: boolean, words: string): string => {
  const who = askerDecides ? "you" : "they";
  return dm ? `until ${who} tell me "${words}" in this direct message` : `until ${who} mention me in this room and say "${words}"`;
};

/**
 * A room save's choices: what each covers and how to undo "Always in this room". A standing rule skips new files and
 * folders only, so an edit card's wider choices say they make this edit and that later changes to existing files still ask.
 */
const saveChoices = (card: Pick<Card, "tool" | "hours" | "named" | "dm" | "offered">): Choices => {
  const lets = covers(!card.named), { place, files } = placeOf(card.dm === true);
  const threadOnly = card.offered.has("thread") && !card.offered.has("room");
  const save = threadOnly ? `lets me save new files to ${files}` : `lets me save new files and folders to ${files}`;
  const edit = card.tool === "mastra_workspace_edit_file";
  const still = edit ? "Later changes to existing files still ask." : "Changing a file that is already there still asks.";
  // An edit goes ahead under either wider choice; on a card another person may decide, the person still comes first.
  const words = (where: string): string => !edit ? lets(save, where)
    : card.named ? `For the person who asked: makes this edit, and ${save} ${where}` : `Makes this edit. ${lets(save, where)}`;
  return {
    once: edit ? "Only this edit." : card.tool === "mastra_workspace_mkdir" ? "Only this folder." : "Only this save.",
    thread: threadOnly
      ? `${words(`in this thread for ${forHours(card.hours)} or ${stopWords(!card.named, card.dm === true, "stop saving without asking")}.`)} I ask again to create folders, change existing files or save after reading private data.`
      : `${words(`in this thread without asking again, for ${forHours(card.hours)}.`)} ${still}`,
    room: `${words(`in any thread of ${place} without asking again, ${stopWords(!card.named, card.dm === true, "stop saving without asking")}.`)} ${still}`,
  };
};

const onceLabel = "Approve once", threadLabel = "Approve for this thread", roomLabel = "Always in this room";
const onceOnly = (card: Pick<Card, "offered">): boolean => !card.offered.has("thread") && !card.offered.has("room");

/** Each offered choice's label and words, one line each, for the message text: nothing when the card offers Approve and Deny only. */
export function choicesText(card: Pick<Card, "offered">, choices: Choices, linkHosts: ReadonlySet<string>): string | undefined {
  if (onceOnly(card)) return undefined;
  const lines = [`${onceLabel}: ${choices.once}`, ...(card.offered.has("thread") ? [`${threadLabel}: ${choices.thread}`] : []), ...(card.offered.has("room") ? [`${roomLabel}: ${choices.room}`] : [])];
  return shown(lines.join("\n"), linkHosts);
}

/**
 * The card's buttons: the choices its row offers (subject.ts), each value naming only the agent and the action id. A card
 * offering once only gets one row, Approve and Deny. Any other card puts each approve choice in a row of its own with
 * the words that say what it covers on a context line right under it and a divider after them, so the words cannot be
 * read as the next button's, then Deny in the last row. A row is full width,
 * so a long label never runs off a narrow thread panel; each button keeps the card's block id, so a click is unchanged.
 */
export function cardButtons(card: Pick<Card, "agentId" | "actionId" | "offered">, appId: string, choices: Choices, linkHosts: ReadonlySet<string>): Block[] {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(card.agentId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(card.actionId)) throw new Error("token-agent-approval-value-invalid");
  const button = (decision: string, text: string, style?: string) => ({ type: "button", appId, blockId: approvalBlockId, actionId: approvalActionId, ...(style === undefined ? {} : { style }), text: { type: "plain_text", text }, value: `${decision}:${card.agentId}:${card.actionId}` });
  const deny = button("deny", "Deny", "danger");
  if (onceOnly(card)) return [{ type: "actions", appId, blockId: approvalBlockId, elements: [button("approve", "Approve", "primary"), deny] }];
  const choice = (scope: keyof Choices, decision: string, label: string, style?: string): Block[] => [
    { type: "actions", appId, blockId: `${approvalBlockId}-${scope}`, elements: [button(decision, label, style)] },
    { type: "context", blockId: `token-agent-approval-words-${scope}`, elements: [{ type: "mrkdwn", text: shown(choices[scope], linkHosts) }] },
    { type: "divider" },
  ];
  return [
    ...choice("once", "approve", onceLabel, "primary"),
    ...(card.offered.has("thread") ? choice("thread", "approve-thread", threadLabel) : []),
    ...(card.offered.has("room") ? choice("room", "approve-room", roomLabel) : []),
    { type: "actions", appId, blockId: approvalBlockId, elements: [deny] },
  ];
}

/**
 * The paused answer: its steps so far, the card's sentence and preview, and the buttons for the relay app to route. The buttons are
 * the choices the card's row offers (subject.ts), never read from the tool: once, this conversation, always in this
 * room, or Deny for a room-folder save; Approve or Deny for anything once only, such as a delete.
 */
export function approvalBlocks(steps: readonly LiveStep[], card: Card, appId: string, linkHosts: ReadonlySet<string>): Block[] {
  const preview = card.preview === undefined ? [] : [markdown(previewMarkdown(card.preview, card.previewBytes))];
  return [approvalPlan(steps), markdown(approvalQuestion(card, linkHosts)), ...preview, ...cardButtons(card, appId, saveChoices(card), linkHosts)];
}

/** Any control, line or paragraph separator, which covers every bidirectional control (all are format characters). */
const unprintable = /[\p{C}\p{Zl}\p{Zp}]/gu;
/** An object's keys in code unit order at every depth, so the same arguments always print the same way. */
const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
  : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, sorted(child)]))
  : value;

/**
 * A connector call's exact arguments as its card shows them (ADR 0072 P3), in this order: canonical JSON pretty-printed;
 * every control, line or paragraph separator and bidirectional control inside a string token (key or value) written as
 * `\u{XXXX}`, while the pretty-print's own line feeds stay (JSON.stringify has already escaped every one inside a
 * string, so a raw line feed is never part of one); then `inert()`. The caller counts the result's UTF-8 bytes against
 * TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES and refuses a larger call rather than cutting it.
 */
export function renderArguments(args: unknown): string {
  const pretty = JSON.stringify(sorted(args), null, 2);
  return inert(pretty.replace(unprintable, (char) => char === "\n" ? char : `\\u{${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}}`));
}

/** What a connector tool's card shows (ADR 0072 P3): engine data only, never model prose, a server's text or a tool result. */
export interface ConnectorCard {
  agentId: string; actionId: string; offered: ReadonlySet<Scope>; hours: number;
  /** The card is in a direct message with the bot. */
  dm?: boolean | undefined;
  /** The connector's name, its public host and the real listed tool name, from the operator's registry. */
  connector: string; host: string; tool: string;
  class: "routine" | "ask" | "ask-once";
  approvers: "askerOnly" | "named_approvers" | "nobody" | "all-askers";
  /** An `--auth none` connector: its calls carry no service account. */
  personal?: boolean | undefined;
  anonymous?: boolean | undefined;
  /** renderArguments' output, already within the byte cap. */
  rendered: string;
}

const classLine = (card: Pick<ConnectorCard, "class">): string =>
  card.class === "ask-once" ? "This call can change, delete or send something in that system, so it asks every time."
    : card.class === "routine" ? "This routine call asks before it runs."
    : "This call asks before it runs.";
const deciders: Readonly<Record<ConnectorCard["approvers"], string>> = {
  askerOnly: "Only the person who asked can decide.",
  named_approvers: "Only a named approver can decide.",
  "all-askers": "Anyone who may ask this agent in this room can decide.",
  nobody: "Nobody can approve this call.",
};
/** A connector tool's choices: each says the tool runs with any arguments, and "Always in this room" until an administrator changes it. */
const connectorChoices = (card: Pick<ConnectorCard, "hours" | "approvers" | "dm">): Choices => {
  const lets = covers(card.approvers === "askerOnly"), run = "lets this tool run with any arguments", { place } = placeOf(card.dm === true);
  return {
    once: "Only this call.",
    thread: lets(run, `in this thread without asking again, for ${forHours(card.hours)}.`),
    room: lets(run, `in any thread of ${place} without asking again, until an administrator changes the tool or its connector settings.`),
  };
};

/** The connector card's question and its argument block: the message text clients without blocks show. */
function connectorQuestion(card: ConnectorCard): string {
  const hours = forHours(card.hours);
  // Names from the operator's registry, each through inert() too, so no part of a host or a name can link or ping.
  const name = (text: string) => inert(text.replace(/[`\r\n]/g, "")).slice(0, 200);
  const account = card.personal === true ? `as your own ${name(card.connector)} account` : card.anonymous === true ? "without a service account" : `as the shared ${name(card.connector)} service account`;
  return `Run \`${name(card.tool)}\` on ${name(card.connector)} (${name(card.host)}) ${account}? ${classLine(card)} ${deciders[card.approvers]} Expires in ${hours}.`;
}
const connectorArguments = (card: Pick<ConnectorCard, "rendered">): string => `Arguments (${String(Buffer.byteLength(card.rendered))} bytes):\n\`\`\`text\n${card.rendered}\n\`\`\``;

export function connectorApprovalText(card: ConnectorCard, linkHosts: ReadonlySet<string>): string {
  return joined([
    shown(connectorQuestion(card), linkHosts),
    shown(connectorArguments(card), new Set()),
    choicesText(card, connectorChoices(card), linkHosts),
  ]);
}

export function connectorApprovalBlocks(steps: readonly LiveStep[], card: ConnectorCard, appId: string, linkHosts: ReadonlySet<string>): Block[] {
  return [approvalPlan(steps), markdown(shown(connectorQuestion(card), linkHosts)), markdown(shown(connectorArguments(card), new Set())), ...cardButtons(card, appId, connectorChoices(card), linkHosts)];
}

/** What a per-answer data-guard card shows (ADR 0083): engine data only, always once-only and asker-only. */
export interface DataGuardCard {
  agentId: string;
  actionId: string;
  hours: number;
  /** Display label of the target outbound tool (built-in, another connector, command, browser, or file action). */
  toolLabel: string;
  /** Connector or cross-turn sources that tainted this answer. */
  sources: readonly string[];
  /** True when the taint entered this answer from recalled memory, working files, or chat history. */
  recalled?: boolean | undefined;
  /** Who may decide this card: the asker for Stage 1 data-guard consent, or a named approver for Stage 2. */
  audience?: "asker" | "named_approvers" | undefined;
  /** True when a named approver must still approve the action after the asker consents (D1). */
  needsNamedApprover?: boolean | undefined;
  /** renderArguments' output, already within the byte cap. */
  rendered: string;
}

const dataGuardOnce = new Set<Scope>(["once"]);
const dataGuardChoices: Choices = { once: "Only this call.", thread: "", room: "" };

function dataGuardQuestion(card: DataGuardCard): string {
  const safe = (text: string) => inert(text.replace(/[`\r\n]/g, "")).slice(0, 200);
  const sources = card.sources.map(safe).filter((s) => s !== "").join(", ") || "a connected account";
  const reason = card.recalled === true
    ? `This conversation previously read private data from ${sources}.`
    : `This answer read private data from ${sources}.`;
  const who = card.audience === "named_approvers"
    ? "The person who asked consented to sharing private data. Only a named approver can decide."
    : "Only the person who asked can decide.";
  const next = card.audience !== "named_approvers" && card.needsNamedApprover === true
    ? " After you consent, a named approver must still approve this action."
    : "";
  return `Allow \`${safe(card.toolLabel)}\`? ${reason} Check the arguments below before sending them outside. ${who}${next} Expires in ${forHours(card.hours)}.`;
}

export function dataGuardApprovalText(card: DataGuardCard, linkHosts: ReadonlySet<string>): string {
  return joined([
    shown(dataGuardQuestion(card), linkHosts),
    shown(connectorArguments(card), new Set()),
  ]);
}

export function dataGuardApprovalBlocks(steps: readonly LiveStep[], card: DataGuardCard, appId: string, linkHosts: ReadonlySet<string>): Block[] {
  return [
    approvalPlan(steps),
    markdown(shown(dataGuardQuestion(card), linkHosts)),
    markdown(shown(connectorArguments(card), new Set())),
    ...cardButtons({ agentId: card.agentId, actionId: card.actionId, offered: dataGuardOnce }, appId, dataGuardChoices, linkHosts),
  ];
}

/** A card that can no longer be decided: its sentence only, with no buttons. */
export const closedCard = (text: string, linkHosts: ReadonlySet<string>): Block[] => [markdown(shown(text, linkHosts))];
