import { createHash } from "node:crypto";
import type { LiveStep } from "../run.ts";
import { approvalBlocks, approvalText, type Card, type Preview } from "../token-agent/approval-blocks.ts";
import type { CommandCard } from "../token-agent/command-blocks.ts";
import { browserSubject } from "./browser-subject.ts";
import { fileTools } from "./names.ts";
import { commandSubject } from "./command-subject.ts";
import type { Block } from "../token-agent/transport.ts";

// What an approval card is about (ADR 0070 section 3): one shared card, store
// and click path for every subject that pauses a run, so file actions today,
// and later commands (ADR 0071) and connector tools that act (ADR 0072), reuse
// it instead of forking it. A subject makes a call's arguments canonical and
// hashes them, draws its card from engine data only, and says which choices
// its card may offer and which standing rule may cover it. The choices a card
// offered are kept on its row when it is posted (`offered_scopes`): a click is a UiKit block
// action the client sends, so a modified client could send "always in this
// room" for a card that showed only Approve and Deny. A click is honoured only
// within what the card offered and what the subject allows now.

export type Scope = "once" | "thread" | "room";
export type SubjectKind = "file" | "command" | "browser" | "connector-tool" | "data-guard";
export type StandingKind = "room-save" | "computer" | "browser" | "connector-tool";

/** A paused call as its row keeps it: the tool, the workspace-relative target and, for a connector, its definition key. */
export interface SubjectCall { toolName: string; targetPath: string; subjectKey?: string | undefined }

/** A call as the engine holds it before any row: the tool, its own arguments and, when known, its target and definition key. */
export interface CallArgs {
  browser?: { root: string; folder: string; path: string; role: string; name: string };
  toolName: string; args: unknown; targetPath?: string | undefined; subjectKey?: string | undefined;
  /** The agent, room, thread and asker a connector call's `args_sha256` binds (ADR 0072); files ignore it. */
  context?: { agentId: string; roomId: string; threadId: string; requesterUserId: string } | undefined;
}

/** A call's engine-normalised arguments and their digest, or a fixed refusal code before any card posts. */
export type Canonical = { ok: true; args: Record<string, unknown>; argsSha256: string } | { ok: false; reason: string };

/**
 * What a card shows beside the call, all of it the engine's own: ids, whether the classifier put the target in the room's
 * folder, the agent's name, who decides, the expiry, the run's steps and a scrubbed preview.
 */
export interface CardFacts {
  agentId: string; room: boolean; actionId: string; appId: string; agentName: string; named: boolean; hours: number; steps: readonly LiveStep[]; preview?: Preview | undefined; previewBytes?: number;
  /** The question came in a direct message with the bot, so the card says how to stop a room rule there. */
  dm?: boolean | undefined;
  /** The size the card names when its arguments carry no content: the file a post would send (approval.ts). */
  bytes?: number | undefined;
  /** A command card's scrubbed command, where it runs and whether the room's files are mounted (command-card.ts). */
  command?: Pick<CommandCard, "command" | "where" | "roomFiles" | "internet"> | undefined;
}

export interface ApprovalSubject {
  readonly kind: SubjectKind;
  /** The call's canonical arguments and args_sha256, the same at the card and at the run, or a refusal. */
  canonical(call: CallArgs): Canonical;
  /** The card's text and blocks, from engine data only: never model prose, a server's description or earlier tool output. */
  card(call: CallArgs & CardFacts, offered: ReadonlySet<Scope>, linkHosts: ReadonlySet<string>): { msg: string; blocks: Block[] };
  /** The choices a card for this call may offer now. Every delete, send to people and spend is once only. */
  scopes(call: SubjectCall): ReadonlySet<Scope>;
  /** The standing rule that may cover this call, or undefined when none may; a connector's names its registration. */
  standing(call: SubjectCall): { kind: StandingKind; subjectKey?: string | undefined; registrationId?: string | undefined } | undefined;
}

/** The stored form of a card's offered choices: once only, once or this conversation, or all three. */
export type Offered = "once" | "once-thread" | "once-thread-room";
export const offeredValues: readonly Offered[] = ["once", "once-thread", "once-thread-room"];

export function offeredOf(scopes: ReadonlySet<Scope>): Offered {
  return scopes.has("room") && scopes.has("thread") ? "once-thread-room" : scopes.has("thread") ? "once-thread" : "once";
}

export function scopesOf(offered: string): ReadonlySet<Scope> {
  return new Set<Scope>(offered === "once-thread-room" ? ["once", "thread", "room"] : offered === "once-thread" ? ["once", "thread"] : ["once"]);
}

const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const defaults: Readonly<Record<string, Record<string, unknown>>> = {
  mastra_workspace_delete: { recursive: false }, mastra_workspace_write_file: { overwrite: true }, mastra_workspace_edit_file: { replace_all: false }, mastra_workspace_mkdir: { recursive: true },
};
/** A file call's arguments with the tool's defaults filled in, nothing undefined, and keys sorted. */
const canonicalArgs = (tool: string, args: unknown): Record<string, unknown> =>
  Object.fromEntries(Object.entries({ ...defaults[tool], ...record(args) }).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : 1));

const digestOf = (tool: string, canonical: Record<string, unknown>): string => createHash("sha256").update(JSON.stringify([tool, canonical])).digest("hex");

/** SHA-256 of a call's tool and arguments, the tool's defaults filled in and keys sorted, as approved and as run. */
export function argsSha256(tool: string, args: unknown): string {
  return digestOf(tool, canonicalArgs(tool, args));
}

const roomSaveTools = new Set(["mastra_workspace_write_file", "mastra_workspace_edit_file", "mastra_workspace_mkdir"]);
const inRoomFolder = (path: string): boolean => path === "_room" || path.startsWith("_room/");
/** A save, edit or new folder in the room's folder: the one file action that may be approved beyond once. */
const isRoomSave = (call: SubjectCall): boolean => roomSaveTools.has(call.toolName) && inRoomFolder(call.targetPath);

/** A workspace file action (ADR 0070): a delete is once only; a room-folder save may be approved for a conversation or the room. */
export const fileSubject: ApprovalSubject = {
  kind: "file",
  canonical: (call) => {
    if (!fileTools.includes(call.toolName)) return { ok: false, reason: "unknown-tool" };
    const args = canonicalArgs(call.toolName, call.args);
    return { ok: true, args, argsSha256: digestOf(call.toolName, args) };
  },
  // The card names the room only when the path classifier put the target there (approval.ts): a thread's own
  // subfolder may also be called `_room`, so the path string alone cannot say.
  card: (call, offered, linkHosts) => {
    const args = record(call.args), content = args["content"], path = call.targetPath ?? "";
    const card: Card = {
      agentId: call.agentId, actionId: call.actionId, tool: call.toolName, path, room: call.room, offered, agentName: call.agentName, named: call.named, hours: call.hours, dm: call.dm === true,
      recursive: args["recursive"] === true, ...(typeof content === "string" ? { bytes: Buffer.byteLength(content) } : call.bytes === undefined ? {} : { bytes: call.bytes }), preview: call.preview, ...(call.previewBytes === undefined ? {} : { previewBytes: call.previewBytes }),
    };
    return { msg: approvalText(card, linkHosts), blocks: approvalBlocks(call.steps, card, call.appId, linkHosts) };
  },
  scopes: (call) => new Set<Scope>(isRoomSave(call) ? ["once", "thread", "room"] : ["once"]),
  standing: (call) => isRoomSave(call) ? { kind: "room-save" } : undefined,
};

/** A kind no subject is registered for: refused before any card, never drawn, and never approved beyond once. */
const unknownSubject: ApprovalSubject = {
  kind: "file",
  canonical: () => ({ ok: false, reason: "unknown-subject" }),
  card: () => { throw new Error("unknown-approval-subject"); },
  scopes: () => new Set<Scope>(["once"]),
  standing: () => undefined,
};

/** The subject a row names: a file action, command or browser action; an unknown kind is never approved beyond once. */
export function subjectOf(kind: string): ApprovalSubject {
  return kind === "file" ? fileSubject : kind === "command" ? commandSubject : kind === "browser" ? browserSubject : unknownSubject;
}
