import type { ConnectorBlock } from "./browser-health.ts";
import type { Page } from "./browser-session.ts";
import { createHash } from "node:crypto";
import type { RequestContext } from "@mastra/core/request-context";
import { isFenced } from "../failures.ts";
import type { RunnerDoctor } from "../sandbox-runner/protocol.ts";
import type { rpcClient, RpcClient } from "../sandbox-runner/rpc-client.ts";
import { isAnswerTainted } from "../token-agent/data-guard.ts";
import { noteApproval } from "../token-agent/metrics.ts";
import type { TokenAgent } from "../token-agent/model.ts";
import { type Conversation, conversationKey } from "../tools/rocketchat.ts";
import type { CommandSettings, WorkspaceSettings } from "./config.ts";
import type { RunCustody } from "./run-quarantine.ts";
import { classifyWorkspacePath, type Classified, roomDir, roomRootDir, threadDir } from "./paths.ts";
import type { Decision, NewAction, WorkspaceActionStore } from "./store.ts";
import type { FilesReach } from "./thread-files.ts";

// What every workspace tool call shares (ADR 0070, ADR 0071): the agent's parts, the run's conversation and folders
// from the engine's own ids, the one path classifier, the row and log line each call leaves, and the refusals a call
// ends with. File calls (file-hooks.ts), commands (commands.ts) and the engine's own tools (tools.ts) all use these.

/** The run id a run sets on its request context (run.ts), which the approval guard keys a call by. */
export const runIdKey = "agent-core-run-id";

/** A paused call's approval was replayed, drifted or never given: the turn ends without running it. */
export class ApprovalReplayRefused extends Error { constructor() { super("approval-replay-refused"); this.name = "ApprovalReplayRefused"; } }

/** Whether an error, or one it wraps, is that refusal: Mastra hands a tool's error on inside its own. */
export function isReplayRefused(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth += 1) {
    if ((current as { name?: unknown }).name === "ApprovalReplayRefused") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export type ApprovalPolicy = TokenAgent["approvalPolicy"];

/** The command runner (ADR 0071): its settings and its signed client, only with TOKEN_AGENT_SANDBOX_URL set. */
export interface CommandParts {
  settings: CommandSettings; client: RpcClient;
  /** In `pvc` mode: the runs in flight and the rooms paused until their box is confirmed stopped (run-quarantine.ts). */
  custody?: RunCustody | undefined;
}

/** The same runner's browser (browser.ts): a client sized for page screenshots and what its signed doctor last said. */
export interface BrowserRunner {
  client: RpcClient & Partial<Pick<ReturnType<typeof rpcClient>, "browser">>;
  sessions?: () => boolean;
  reachable?: () => boolean;
  pages?: Map<string, Page>;
  doctor?: () => RunnerDoctor | undefined;
  /** Whether the last doctor said the browser renders pages; a stale answer is asked again in the background. */
  ready(): boolean;
  /** A render said the browser is gone: off until the doctor says otherwise. */
  lost(): void;
  /**
   * What the doctor last answered, kept through a failed ask, and undefined before its first answer: an Agents page
   * agent's browser tick is admitted unless this is false (ADR 0082). `onAnswered` hears each change.
   */
  answered(): boolean | undefined;
  onAnswered(listener: () => void): void;
}

export interface WorkspaceParts {
  readonly operatorOffline?: boolean;
  settings: WorkspaceSettings;
  actions: WorkspaceActionStore;
  agentId: string;
  /** The agent's approvalPolicy as it is now, read at every call: who may approve, whether room saves ask, and commands. */
  approvalPolicy(): ApprovalPolicy;
  /** How far its files reach under its connector data zone now, read at every run and call (host.ts). */
  reach(): FilesReach;
  /** Whether that zone lets it copy a file posted in the thread into its files now (connectors.ts pulls). */
  pulls(): boolean;
  /**
   * Whether the agent holds or names a connector now (connectors.ts guarded): then posted files and commands are
   * once-only. ADR 0088 limits the exceptions for new room files and offline browser actions.
   */
  hasConnectors(): boolean;
  connectorSandbox?(): boolean;
  connectorBlock?(): ConnectorBlock | undefined;
  /** Whether a standing-approval withdrawal for this agent is pending or failed: no standing rule counts meanwhile. */
  standingHeld?(): boolean;
  /** The command runner, when the host has one; absent, no agent has a command tool. */
  commands?: CommandParts | undefined;
  /** The runner's browser, with a runner; absent, no agent has a browser tool. */
  browser?: BrowserRunner | undefined;
  browserEpoch?: () => number;
  /** Per-answer taint hooks (ADR 0083) for working-file, command, browser, and Rocket.Chat cross-turn taint propagation. */
  taint?: {
    recordFileWrite(where: { roomId: string; threadId: string }, isRoom: boolean): Promise<void>;
    onFileRead(where: { roomId: string; threadId: string }, isRoom: boolean): Promise<{ readonly sources: readonly string[]; readonly personal: boolean } | undefined>;
    markFromRecord(record: { readonly sources: readonly string[]; readonly personal: boolean }, from?: { fromFiles?: boolean; fromChat?: boolean }): Promise<void>;
    onRocketChatRead(info: { roomId: string; messageIds: readonly string[] }): Promise<void>;
    recordDelivery(where: { roomId: string; messageId: string }): Promise<void>;
  } | undefined;
  log(line: Record<string, unknown>): void;
}

/** Whether ordinary standing and policy waivers are blocked: the agent carries a connector or the answer is tainted (ADR 0072 P3, ADR 0083). */
export const waiverBlocked = (parts: Pick<WorkspaceParts, "hasConnectors">): boolean => parts.hasConnectors() || isAnswerTainted();

/** Whether this agent may run commands in this room now (ADR 0071): a runner, its policy on, and the room on its list. */
export function commandsOn(parts: Pick<WorkspaceParts, "commands" | "approvalPolicy">, roomId: string): boolean {
  const policy = parts.approvalPolicy();
  const on = policy.computer === "ask" || policy.computer === "allow";
  return parts.commands !== undefined && on && (policy.computerRoomIds === undefined || policy.computerRoomIds.includes(roomId));
}

export const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
/** A reply's message is in a thread unless it is a DM's own message or a slash answer outside a thread. */
export const tmidOf = (at: { roomId: string; threadId: string; replyId: string }): string | undefined => at.threadId === at.roomId || at.threadId === at.replyId ? undefined : at.threadId;

/** A run's folders, from the engine's own conversation ids only: the room's whole folder, its `_room` and the thread's. */
export function foldersOf(parts: Pick<WorkspaceParts, "settings" | "agentId">, where: { roomId: string; threadId: string }) {
  const { root } = parts.settings;
  return { roomRoot: roomRootDir(root, parts.agentId, where.roomId), room: roomDir(root, parts.agentId, where.roomId), thread: threadDir(root, parts.agentId, where.roomId, where.threadId) };
}

/**
 * Where a call's path points, from its own thread's folders: the one classifier approval, the fence and the card use.
 * Without the room folder in its reach, a path into it is refused like any path outside.
 */
export async function targetIn(folders: { thread: string; room: string }, args: unknown, reach: FilesReach, key = "path"): Promise<Classified> {
  if (reach === "none") return { scope: "refused" };
  const target = await classifyWorkspacePath(record(args)[key] ?? ".", folders.thread, folders.room);
  return target.scope === "room" && reach !== "room" ? { scope: "refused" } : target;
}

export type Context = RequestContext | Readonly<Record<string, unknown>> | undefined;
// Mastra hands a dynamic tool setting the request context as a plain object, and a tool call the context itself.
const read = (context: Context, key: string): unknown => typeof (context as RequestContext | undefined)?.get === "function" ? (context as RequestContext).get(key) : (context as Record<string, unknown> | undefined)?.[key];

/** The run's conversation, run id and folders; a run without them gets no files at all. */
export function callScope(parts: Pick<WorkspaceParts, "settings" | "agentId">, requestContext: Context) {
  const conversation = read(requestContext, conversationKey) as Conversation | undefined;
  const runId = read(requestContext, runIdKey) as string | undefined;
  if (conversation?.replyId === undefined || conversation.userId === undefined || runId === undefined) throw new Error("workspace-context-missing");
  return { conversation, runId, replyId: conversation.replyId, userId: conversation.userId, ...foldersOf(parts, conversation) };
}
export type Scope = ReturnType<typeof callScope>;

type Logged = Pick<NewAction, "toolName" | "standingApprovalId" | "bytes" | "subjectKind" | "command">;

/** Records one call that waited on no card and logs it: ids, the tool, scope, why no card and outcome, never the path. */
export async function noteAction(parts: WorkspaceParts, scope: Scope, call: Omit<NewAction, "agentId" | "roomId" | "threadId" | "replyId" | "runId" | "requesterUserId">, where: string, outcome: string, decision: "not-needed" | "standing" | "policy" | "denied" = "not-needed"): Promise<void> {
  const action = { ...call, agentId: parts.agentId, roomId: scope.conversation.roomId, threadId: scope.conversation.threadId, replyId: scope.replyId, runId: scope.runId, requesterUserId: scope.userId };
  const actionId = await parts.actions.record(action, outcome, decision);
  logAction(parts, scope, action, actionId, where, decision, outcome);
}

/** One call's log line: ids, the tool, scope, decision and outcome; a command's exit, time, output size and timeout, never its text. */
export function logAction(parts: WorkspaceParts, scope: Scope, call: Logged, actionId: string, where: string, decision: Decision, outcome: string): void {
  const { command } = call;
  parts.log({ event: "workspace-action", agentId: parts.agentId, roomId: scope.conversation.roomId, threadId: scope.conversation.threadId, replyId: scope.replyId, actionId, tool: call.toolName, scope: where, needsApproval: decision === "approved", decision, outcome,
    ...(call.standingApprovalId === undefined ? {} : { standingApprovalId: call.standingApprovalId }), ...(call.bytes === undefined ? {} : { bytes: call.bytes }),
    ...(call.subjectKind === "command" ? { subjectKind: "command", exitCode: command?.exitCode, timedOut: command?.timedOut, durationMs: command?.durationMs, outputBytes: command?.outputBytes } : {}) });
}

/** A card refused, or a guarded call with neither card nor waiver: logged, and the turn ends without running it. */
export function replayRefused(parts: WorkspaceParts, scope: Scope, subject: "file" | "command" = "file"): never {
  parts.log({ event: "workspace-approval-refused", agentId: parts.agentId, roomId: scope.conversation.roomId, replyId: scope.replyId, reason: "replay-refused" });
  noteApproval(subject, "refused", 0);
  throw new ApprovalReplayRefused();
}

/** A file call that threw: the model, memory and logs get the error's class name only, never its text or a path. */
export class WorkspaceCallFailed extends Error {
  constructor(cause: unknown) { super(`The file action failed (${cause instanceof Error && /^[A-Za-z]{1,40}$/.test(cause.name) ? cause.name : "Error"}).`); this.name = "WorkspaceCallFailed"; }
}

/** A hook's own failure, a database's included, as its class only; a refusal, a bounded error or a lost fence as itself. */
export const bounded = (error: unknown): unknown => error instanceof ApprovalReplayRefused || error instanceof WorkspaceCallFailed || isFenced(error) ? error : new WorkspaceCallFailed(error);

/** Why a guarded call may skip its card now: the agent's policy, or a standing approval its policy still honours. */
export type Waived = { decision: "policy" } | { decision: "standing"; standingApprovalId: string };
/** A call's row with the standing approval that waived its card, when one did. */
export const withWaiver = <T extends object>(call: T, waiver: Waived | undefined) => waiver?.decision === "standing" ? { ...call, standingApprovalId: waiver.standingApprovalId } : call;

/** How a guarded call that ran was allowed, as its result tells the model: a click, a standing approval or the policy. */
export type ApprovalFact = "approved-by-click" | "standing-approval" | "policy";
/** The fact a waiver or a click gives a call that ran, if any. */
export const factOf = (actionId: string | undefined, waiver: Waived | undefined): ApprovalFact | undefined =>
  actionId !== undefined ? "approved-by-click" : waiver?.decision === "standing" ? "standing-approval" : waiver?.decision === "policy" ? "policy" : undefined;

/**
 * What a file call that ran tells the model beside its result: how a guarded call was allowed, and, for a save, edit,
 * delete or new folder that landed in the room's folder, how a person reads its path (shown-path.ts inRoomFiles).
 */
export interface CallFact { approval?: ApprovalFact | undefined; tellPeople?: string | undefined }

/**
 * The fact a file call's afterToolCall hands its own processToolResult (visible.ts), keyed by run id and tool call
 * id. Taken once; the oldest goes first past the cap, so a run that ended between the two leaves nothing behind.
 */
export interface CallFacts { put(key: string, fact: CallFact): void; take(key: string): CallFact | undefined }
const factsCap = 256;
export function callFacts(): CallFacts {
  const facts = new Map<string, CallFact>();
  return {
    put(key, fact) { facts.delete(key); facts.set(key, fact); for (const oldest of facts.keys()) { if (facts.size <= factsCap) break; facts.delete(oldest); } },
    take(key) { const fact = facts.get(key); facts.delete(key); return fact; },
  };
}

/** A call's key from its run's request context and its tool call id: the hooks and processToolResult use the same. */
export const callKey = (requestContext: Context, toolCallId: string | undefined): string => `${String(read(requestContext, runIdKey))}\0${toolCallId ?? ""}`;

/** The hooks' view of a Mastra tool call's context, and its key from the run id and tool call id alone. */
export interface HookContext { requestContext?: RequestContext; agent?: { toolCallId?: string }; abortSignal?: AbortSignal }
export const keyOf = (context: unknown): string => { const ctx = context as HookContext; return callKey(ctx.requestContext, ctx.agent?.toolCallId); };
