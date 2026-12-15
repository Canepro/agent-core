import type { Approvals, LiveStep } from "../run.ts";
import { checkJson } from "../secrets/handoff.ts";
import { inHeavySlot } from "../tools/source-text.ts";
import { commandsOn, foldersOf, sha256, targetIn, type WorkspaceParts } from "../workspace/call.ts";
import { browserCall, browserWrite, screenshotHeld, sessionOn, syncBrowserTaint } from "../workspace/browser-session.ts";
import { cleanOperation } from "../workspace/connector-thread.ts";
import { newFileInExistingFolder } from "../workspace/file-hooks.ts";
import { browserSubject } from "../workspace/browser-subject.ts";
import { commandSubject } from "../workspace/command-subject.ts";
import { auditLine, commandDigest, commandKey, commandPlace } from "../workspace/commands.ts";
import { connectorSubjectKey } from "../workspace/connector-subject.ts";
import { isQuarantined } from "../workspace/locks.ts";
import { postableBytes } from "../workspace/paths.ts";
import { pausedLine } from "../workspace/sandbox-client.ts";
import type { WorkspaceActionStore } from "../workspace/store.ts";
import { argsSha256, type Canonical, fileSubject, offeredOf, type Scope, type SubjectKind } from "../workspace/subject.ts";
import { workspaceScrub } from "../workspace/visible.ts";
import { dataGuardApprovalBlocks, dataGuardApprovalText, type Preview, renderArguments } from "./approval-blocks.ts";
import { connectorFields, type ConnectorGate } from "./connector-gate.ts";
import { type AnswerTaintSnapshot, currentAnswerTaint, type DataGuard, dataGuardSubjectKey } from "./data-guard.ts";
import type { TokenAgent } from "./model.ts";
import type { Turn } from "./presence.ts";
import type { TurnSink } from "./reply-sink.ts";
import type { Block } from "./transport.ts";

// The card a paused run posts, one per subject (ADR 0070, ADR 0071, ADR 0072 P3, ADR 0083): its row written first
// with the choices it offers, then the card from engine data only. When an answer is tainted (ADR 0083 D1), every
// outbound call posts an asker-only `data-guard` card showing exact secret-scanned canonical arguments first; if the
// action's own policy also requires a named approver, a Stage 2 spec is registered so the named-approver card posts
// after the asker consents and before the tool runs.

export const filesOffLine = "Files were turned off for this agent, so this approval can no longer be used.";
export const internetChangedLine = "This agent's internet access changed, so this request was cancelled. Ask again.";
export const commandsOffLine = "Running commands was turned off for this agent, so this request was cancelled.";
export const unpreparedLine = "This action could not be prepared for approval, so nothing ran.";
export const roomRemovedLine = (agentName: string): string =>
  `This request ended because ${agentName.replace(/[@#`[\]\r\n]/g, "").trim() || "this agent"} was removed from this room.`;

/** Suffix added to `tool_call_id` on Stage 1 of a two-stage D1 approval so Stage 2 owns the real `tool_call_id`. */
export const DATA_GUARD_STAGE1_SUFFIX = ":data-guard";

/** Prepared Stage 2 named-approver card created only after Stage 1 asker consent lands (ADR 0083 D1). */
export interface Stage2Spec {
  readonly realToolCallId: string;
  readonly subjectKind: Exclude<SubjectKind, "data-guard">;
  readonly subjectKey?: string | undefined;
  readonly targetPath: string;
  readonly argsSha256: string;
  readonly bytes?: number | undefined;
  readonly contentSha256?: string | undefined;
  readonly commandLine?: string | undefined;
  readonly policyApproverNow: (userId: string) => Promise<boolean>;
  readonly renderCard: (actionId: string, steps: readonly LiveStep[]) => { msg: string; blocks: Block[] };
  readonly logFields: Record<string, unknown>;
}

/** What one paused turn's card needs from the desk (approval.ts forTurn). */
export interface PauseContext {
  agentId: string; hours: number; appId: string; actions: WorkspaceActionStore; files: WorkspaceParts | undefined; connectors: ConnectorGate | undefined; dataGuard?: DataGuard | undefined;
  question: Turn["question"]; agent: () => TokenAgent; agentName: () => string; sink: () => TurnSink; linkHosts: ReadonlySet<string>;
  log: (line: Record<string, unknown>) => void;
  /** Ends the turn's answer as a closed card with one line. */
  closeNow: (text: string) => Promise<void>;
  /** Files unticked, or switched off and on again, since the turn began, or the card's folder out of reach now. */
  filesInvalid: (targetPath?: string) => boolean;
  /** The agent's approval policy changed since the turn began (host.ts policyEpoch). */
  policyChanged: () => boolean;
  /** Checks whether `userId` satisfies the agent's workspace approvalPolicy in this room right now. */
  workspaceApproverNow?: ((userId: string) => Promise<boolean>) | undefined;
  /** Registers Stage 2 named-approver handoff for a Stage 1 `data-guard` actionId (ADR 0083 D1). */
  registerStage2?: ((stage1ActionId: string, spec: Stage2Spec) => void) | undefined;
}
type Request = Parameters<Approvals["paused"]>[0][number];
type Memory = Parameters<Approvals["paused"]>[1];

const onceThread = new Set<Scope>(["once", "thread"]);
const onceOnly = new Set<Scope>(["once"]);

/** Recursively scrubs string values (secret shapes, emails, workspace root) before card rendering. */
function scrubValue(value: unknown, scrub: (text: string) => string): unknown {
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, scrub));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, scrubValue(v, scrub)]));
  }
  return value;
}

/**
 * A save's or an edit's preview from the call's own arguments, the ones argsSha256 hashes, never the model's prose. Each
 * text is scrubbed whole (secret shapes, addresses, the workspace root in either spelling) before the card cuts it; when
 * that cannot run now, such as a heavy slot that is busy, the card says so instead of showing anything unscrubbed.
 */
export async function previewOf(tool: string, args: Record<string, unknown>, root: string): Promise<Preview | undefined> {
  if (tool !== "mastra_workspace_write_file" && tool !== "mastra_workspace_edit_file") return undefined;
  const scrub = workspaceScrub(root);
  const clean = (value: unknown): Promise<string> => {
    if (typeof value !== "string") return Promise.reject(new Error("preview-not-text"));
    const text = value;
    return inHeavySlot(text, () => scrub.text(text));
  };
  try {
    return tool === "mastra_workspace_write_file" ? { kind: "write", content: await clean(args["content"]) }
      : { kind: "edit", replace: await clean(args["old_string"]), with: await clean(args["new_string"]), all: args["replace_all"] === true };
  } catch {
    return { kind: "unavailable" };
  }
}

const where = (ctx: PauseContext, request: Request, memory: Memory) => ({
  agentId: ctx.agentId, roomId: ctx.question.roomId, threadId: ctx.question.threadId, replyId: ctx.question.replyId, runId: memory.runId, toolCallId: request.toolCallId, requesterUserId: ctx.question.user.id,
});
const facts = (ctx: PauseContext, actionId: string) => ({ agentId: ctx.agentId, actionId, appId: ctx.appId, agentName: ctx.agentName(), named: ctx.agent().approvalPolicy.mode === "named_approvers", hours: ctx.hours, dm: ctx.question.dm === true });

interface DataGuardPostSpec {
  readonly toolLabel: string;
  readonly args: unknown;
  readonly argsSha256: string;
  readonly subjectKey: string;
  readonly targetPath?: string | undefined;
  readonly bytes?: number | undefined;
  readonly contentSha256?: string | undefined;
  readonly commandLine?: string | undefined;
  readonly sources: readonly string[];
  readonly recalled: boolean;
  readonly scrubRoot?: string | undefined;
  readonly extraLog?: Record<string, unknown> | undefined;
  readonly stage2?: Stage2Spec | undefined;
  readonly cancelCheck?: ((actionId: string) => Promise<boolean>) | undefined;
}

/**
 * Shared `data-guard` card writer (ADR 0083): validates registered credentials and card byte cap, writes the pending
 * row (Stage 1 `:data-guard` when a Stage 2 named-approver card follows), posts the asker-only card, and logs.
 */
async function postDataGuardCard(ctx: PauseContext, request: Request, memory: Memory, spec: DataGuardPostSpec): Promise<boolean> {
  try { checkJson(JSON.stringify([spec.args])); } catch { await ctx.closeNow(unpreparedLine); return false; }
  const shownArgs = spec.scrubRoot === undefined ? spec.args : scrubValue(spec.args, workspaceScrub(spec.scrubRoot).text);
  const rendered = renderArguments(shownArgs);
  const maxBytes = ctx.dataGuard?.cardMaxBytes ?? 3072;
  if (Buffer.byteLength(rendered) > maxBytes) { await ctx.closeNow(unpreparedLine); return false; }
  if (spec.stage2 !== undefined && ctx.registerStage2 === undefined) { await ctx.closeNow(unpreparedLine); return false; }
  const toolCallId = spec.stage2 === undefined ? request.toolCallId : `${request.toolCallId}${DATA_GUARD_STAGE1_SUFFIX}`;
  const actionId = await ctx.actions.createPending({
    ...where(ctx, request, memory),
    toolCallId,
    toolName: request.toolName,
    targetPath: spec.targetPath ?? "",
    argsSha256: spec.argsSha256,
    subjectKind: "data-guard",
    subjectKey: spec.subjectKey,
    ...(spec.bytes === undefined ? {} : { bytes: spec.bytes }),
    ...(spec.contentSha256 === undefined ? {} : { contentSha256: spec.contentSha256 }),
    ...(spec.commandLine === undefined ? {} : { command: { commandLine: spec.commandLine } }),
  }, offeredOf(onceOnly));
  if (spec.cancelCheck !== undefined && await spec.cancelCheck(actionId)) return false;
  if (spec.stage2 !== undefined) ctx.registerStage2?.(actionId, spec.stage2);
  const card = {
    agentId: ctx.agentId,
    actionId,
    hours: ctx.hours,
    toolLabel: spec.toolLabel,
    sources: spec.sources,
    recalled: spec.recalled,
    needsNamedApprover: spec.stage2 !== undefined,
    rendered,
  };
  await ctx.sink().paused((steps) => ({ msg: dataGuardApprovalText(card, ctx.linkHosts), blocks: dataGuardApprovalBlocks(steps, card, ctx.appId, ctx.linkHosts) }));
  if (spec.cancelCheck !== undefined && await spec.cancelCheck(actionId)) return false;
  ctx.log({ event: "workspace-approval-requested", agentId: ctx.agentId, roomId: ctx.question.roomId, threadId: ctx.question.threadId, replyId: ctx.question.replyId, actionId, subject_kind: "data-guard", tool: request.toolName, ...spec.extraLog });
  return true;
}

/**
 * A connector tool's card (ADR 0072 P3): its canonical arguments, choices and subject key fixed on its row now. As
 * defence in depth it is posted only for a call whose own preflight chose a card (connector-gate.ts cardIntent),
 * whose arguments carry no registered credential, and that someone may approve; anything else closes unprepared.
 * Returns false (without closing) only when `tryOnly` is true and the connector gate did not capture a card intent
 * (e.g. a read-only connector carded by `dataGuard`).
 */
export async function pausedConnector(ctx: PauseContext, request: Request, memory: Memory, tryOnly = false): Promise<boolean> {
  const { connectors, question } = ctx;
  const tool = connectors?.tool(request.toolName);
  const context = { agentId: ctx.agentId, roomId: question.roomId, threadId: question.threadId, requesterUserId: question.user.id };
  const canonical = connectors?.subject.canonical({ toolName: request.toolName, args: request.args, context });
  if (connectors === undefined || tool === undefined || canonical?.ok !== true) {
    if (tryOnly) return false;
    await ctx.closeNow(unpreparedLine);
    return true;
  }
  const intent = connectors.cardIntent(memory.runId, request.toolName, canonical.argsSha256);
  if (!intent) {
    if (tryOnly) return false;
    await ctx.closeNow(unpreparedLine);
    return true;
  }
  const subjectKey = connectorSubjectKey(tool, intent.personalSubject);
  if (intent.dataGuard === true) {
    const stage2: Stage2Spec | undefined = intent.needsNamedApprover === true ? {
      realToolCallId: request.toolCallId,
      subjectKind: "connector-tool",
      subjectKey,
      targetPath: "",
      argsSha256: intent.argsSha256,
      policyApproverNow: (userId) => connectors.approverNow(tool, question.user.id, question.roomId, userId),
      renderCard: (actionId, steps) => connectors.subject.card({
        toolName: request.toolName, args: canonical.args, agentId: ctx.agentId, room: false, actionId, appId: ctx.appId,
        agentName: ctx.agentName(), named: false, hours: ctx.hours, dm: question.dm === true, steps,
      }, onceOnly, ctx.linkHosts),
      logFields: connectorFields(tool),
    } : undefined;
    await postDataGuardCard(ctx, request, memory, {
      toolLabel: `${tool.connector}: ${tool.tool}`,
      args: canonical.args,
      argsSha256: intent.argsSha256,
      subjectKey,
      sources: intent.taintSources ?? [],
      recalled: intent.recalled === true,
      extraLog: { connector: tool.connector },
      stage2,
    });
    return true;
  }
  try { checkJson(JSON.stringify([canonical.args])); } catch { await ctx.closeNow(unpreparedLine); return true; }
  if (tool.class === "free-read" || tool.policy.approvers === "nobody") { await ctx.closeNow(unpreparedLine); return true; }
  const offered = connectors.subject.scopes({ toolName: request.toolName, targetPath: "" });
  const actionId = await ctx.actions.createPending({ ...where(ctx, request, memory), toolName: request.toolName, targetPath: "", argsSha256: intent.argsSha256, subjectKind: "connector-tool", subjectKey }, offeredOf(offered));
  const card = { toolName: request.toolName, args: canonical.args, agentId: ctx.agentId, room: false, actionId, appId: ctx.appId, agentName: ctx.agentName(), named: false, hours: ctx.hours, dm: question.dm === true };
  await ctx.sink().paused((steps) => connectors.subject.card({ ...card, steps }, offered, ctx.linkHosts));
  ctx.log({ event: "workspace-approval-requested", agentId: ctx.agentId, roomId: question.roomId, threadId: question.threadId, replyId: question.replyId, actionId, ...connectorFields(tool) });
  return true;
}

/** A per-answer data-guard card (ADR 0083) for an outbound built-in tool or read-only cross-connector call. */
export async function pausedDataGuard(ctx: PauseContext, request: Request, memory: Memory): Promise<void> {
  const { dataGuard, question } = ctx;
  if (dataGuard === undefined) { await ctx.closeNow(unpreparedLine); return; }
  const context = { agentId: ctx.agentId, roomId: question.roomId, threadId: question.threadId, requesterUserId: question.user.id };
  const intent = dataGuard.cardIntent(memory.runId, request.toolName, request.args, context);
  if (intent === undefined) { await ctx.closeNow(unpreparedLine); return; }
  await postDataGuardCard(ctx, request, memory, {
    toolLabel: dataGuard.labelOf(request.toolName),
    args: intent.args,
    argsSha256: intent.argsSha256,
    subjectKey: dataGuardSubjectKey(request.toolName),
    sources: intent.sources,
    recalled: intent.recalled,
  });
}

const isRecalled = (taint: AnswerTaintSnapshot): boolean => taint.fromMemory || taint.fromFiles || taint.fromChat === true;

type WorkspaceDataGuardSpec = Omit<DataGuardPostSpec, "sources" | "recalled" | "scrubRoot" | "stage2" | "extraLog"> & {
  readonly subjectKind: "file" | "command" | "browser";
  readonly stage2Key?: string | undefined;
  readonly scope: string;
  readonly requireNamedApprover?: boolean | undefined;
  readonly renderStage2: Stage2Spec["renderCard"];
};

/** Shared tainted-answer handoff for workspace subjects (files, commands, browsers). */
async function postWorkspaceDataGuard(ctx: PauseContext, request: Request, memory: Memory, files: WorkspaceParts, taint: AnswerTaintSnapshot, spec: WorkspaceDataGuardSpec): Promise<void> {
  const { subjectKind, stage2Key, scope, requireNamedApprover, renderStage2, ...post } = spec;
  const needsStage2 = requireNamedApprover !== false && ctx.agent().approvalPolicy.mode === "named_approvers";
  if (needsStage2 && ctx.workspaceApproverNow === undefined) { await ctx.closeNow(unpreparedLine); return; }
  const stage2: Stage2Spec | undefined = needsStage2 && ctx.workspaceApproverNow !== undefined ? {
    realToolCallId: request.toolCallId, subjectKind, targetPath: spec.targetPath ?? "", argsSha256: spec.argsSha256,
    ...(stage2Key === undefined ? {} : { subjectKey: stage2Key }),
    ...(spec.bytes === undefined ? {} : { bytes: spec.bytes }),
    ...(spec.contentSha256 === undefined ? {} : { contentSha256: spec.contentSha256 }),
    ...(spec.commandLine === undefined ? {} : { commandLine: spec.commandLine }),
    policyApproverNow: ctx.workspaceApproverNow, renderCard: renderStage2,
    logFields: { tool: request.toolName, ...(subjectKind === "file" ? {} : { subjectKind }), scope },
  } : undefined;
  await postDataGuardCard(ctx, request, memory, {
    ...post, sources: taint.sources, recalled: isRecalled(taint), scrubRoot: files.settings.root, extraLog: { scope }, stage2,
  });
}

/** A file action's card (ADR 0070): a delete, or a save, edit or new folder in the room's folder. */
export async function pausedFile(ctx: PauseContext, request: Request, memory: Memory): Promise<void> {
  const { files, question, actions } = ctx;
  const cancelLate = async (actionId: string, kind: "file" | "data-guard" = "file"): Promise<void> => {
    if (await actions.cancelPendingById(actionId, kind)) ctx.log({ event: "workspace-approval-cancelled", agentId: ctx.agentId, roomId: question.roomId, threadId: question.threadId, replyId: question.replyId, actionId, reason: "files-disabled" });
  };
  if (files === undefined || ctx.filesInvalid()) { await ctx.closeNow(filesOffLine); return; }
  const folders = foldersOf(files, question);
  const target = await targetIn(folders, request.args, files.reach());
  // A refused path never pauses (file-hooks.ts needsApproval) while Files reaches it, so a refusal here means the
  // reach changed meanwhile: no row and no card that names no path.
  if (target.scope === "refused" || ctx.filesInvalid(target.relativePath)) { await ctx.closeNow(filesOffLine); return; }
  const targetPath = target.relativePath;
  const posting = request.toolName === "workspace_post_file";
  const canonical: Canonical = posting ? { ok: true, args: { path: targetPath }, argsSha256: argsSha256(request.toolName, request.args) }
    : fileSubject.canonical({ toolName: request.toolName, args: request.args, targetPath });
  if (!canonical.ok) { await ctx.closeNow(unpreparedLine); return; }
  const args = canonical.args;
  if (isQuarantined(folders.roomRoot)) { await ctx.closeNow(pausedLine); return; }
  const content = args["content"];
  const bytes = posting ? await postableBytes(target, folders, files.settings.maxBytes) : typeof content === "string" ? Buffer.from(content) : undefined;
  if (posting && bytes === undefined) { await ctx.closeNow(unpreparedLine); return; }
  if (posting) {
    try { await files.taint?.onFileRead(question, target.scope === "room"); } catch { await ctx.closeNow(unpreparedLine); return; }
  }
  const taint = currentAnswerTaint();
  const outboundTainted = taint.tainted && (posting || (target.scope === "room" && question.dm !== true));
  if (outboundTainted) {
    const contentSha256 = bytes === undefined ? undefined : sha256(bytes);
    const preview = await previewOf(request.toolName, args, files.settings.root);
    if (ctx.filesInvalid(targetPath)) { await ctx.closeNow(filesOffLine); return; }
    const scope = target.scope === "room" ? "room" : "thread";
    await postWorkspaceDataGuard(ctx, request, memory, files, taint, {
      subjectKind: "file", toolLabel: posting ? "Post file" : request.toolName,
      args: { ...args, path: targetPath, ...(bytes === undefined ? {} : { bytes: bytes.byteLength }) },
      argsSha256: canonical.argsSha256, subjectKey: dataGuardSubjectKey(request.toolName), targetPath,
      ...(bytes === undefined ? {} : { bytes: bytes.byteLength, contentSha256 }), scope,
      renderStage2: (actionId, steps) => fileSubject.card({ ...facts(ctx, actionId), toolName: request.toolName, args, targetPath, room: target.scope === "room", preview, previewBytes: files.settings.previewBytes, bytes: bytes?.byteLength, steps }, onceOnly, ctx.linkHosts),
      cancelCheck: async (actionId) => { if (!ctx.filesInvalid(targetPath)) return false; await cancelLate(actionId, "data-guard"); await ctx.closeNow(filesOffLine); return true; },
    });
    return;
  }
  const call = { toolName: request.toolName, targetPath };
  const offered = !files.hasConnectors() ? fileSubject.scopes(call)
    : target.scope === "room" && cleanOperation(files, call, args) && await newFileInExistingFolder(target, folders) ? onceThread : onceOnly;
  const actionId = await actions.createPending({
    ...where(ctx, request, memory), toolName: request.toolName, targetPath, argsSha256: canonical.argsSha256, subjectKind: fileSubject.kind,
    ...(bytes === undefined ? {} : { bytes: bytes.byteLength, contentSha256: sha256(bytes) }),
  }, offeredOf(offered));
  if (ctx.filesInvalid(targetPath)) { await cancelLate(actionId); await ctx.closeNow(filesOffLine); return; }
  const preview = await previewOf(request.toolName, args, files.settings.root);
  if (ctx.filesInvalid(targetPath)) { await cancelLate(actionId); await ctx.closeNow(filesOffLine); return; }
  const card = { ...facts(ctx, actionId), toolName: request.toolName, args, targetPath, room: target.scope === "room", preview, previewBytes: files.settings.previewBytes, bytes: bytes?.byteLength };
  await ctx.sink().paused((steps) => fileSubject.card({ ...card, steps }, offered, ctx.linkHosts));
  if (ctx.filesInvalid(targetPath)) { await cancelLate(actionId); await ctx.closeNow(filesOffLine); return; }
  ctx.log({ event: "workspace-approval-requested", agentId: ctx.agentId, roomId: question.roomId, threadId: question.threadId, replyId: question.replyId, actionId, tool: request.toolName, scope: target.scope === "room" ? "room" : "thread" });
}

/**
 * A command's card (ADR 0071, ADR 0083 D1): when tainted, requires asker-only data-guard consent showing the exact
 * secret-scanned canonical command arguments first, followed by Stage 2 named-approver consent when policy is named_approvers.
 */
export async function pausedCommand(ctx: PauseContext, request: Request, memory: Memory): Promise<void> {
  const { files, question, actions } = ctx;
  const off = (): boolean => files === undefined || !commandsOn(files, question.roomId) || ctx.policyChanged();
  const cancelLate = async (actionId: string, kind: "command" | "data-guard" = "command"): Promise<void> => {
    if (await actions.cancelPendingCommandById(actionId, "commands-disabled", kind)) ctx.log({ event: "workspace-approval-cancelled", agentId: ctx.agentId, roomId: question.roomId, threadId: question.threadId, replyId: question.replyId, actionId, reason: "commands-disabled" });
  };
  if (files === undefined || off()) { await ctx.closeNow(commandsOffLine); return; }
  const canonical = commandSubject.canonical({ toolName: request.toolName, args: request.args });
  const place = canonical.ok ? await commandPlace(files, { conversation: question, ...foldersOf(files, question) }, canonical.args, memory.runId) : undefined;
  if (!canonical.ok || place === undefined) { await ctx.closeNow(unpreparedLine); return; }
  const line = auditLine(files.settings.root, String(canonical.args["command"]));
  const subjectKey = commandKey(place);
  const digest = commandDigest(canonical.argsSha256, place);
  const taint = currentAnswerTaint();
  if (taint.tainted) {
    await postWorkspaceDataGuard(ctx, request, memory, files, taint, {
      subjectKind: "command", toolLabel: place.online ? "Online command" : "Command",
      args: { ...canonical.args, cwd: place.cwd, internet: place.online?.egress.policy.mode ?? "none" },
      argsSha256: digest, subjectKey, stage2Key: subjectKey, targetPath: place.targetPath, commandLine: line, scope: place.scope,
      renderStage2: (actionId, steps) => commandSubject.card({
        ...facts(ctx, actionId), toolName: request.toolName, args: canonical.args, targetPath: place.targetPath, room: place.scope === "room",
        command: { command: line, where: place.where, roomFiles: place.roomFiles, internet: place.online?.egress.policy }, steps,
      }, onceOnly, ctx.linkHosts),
      cancelCheck: async (actionId) => { if (!off()) return false; await cancelLate(actionId, "data-guard"); await ctx.closeNow(commandsOffLine); return true; },
    });
    return;
  }
  const offered = files.hasConnectors() ? onceOnly : commandSubject.scopes({ toolName: request.toolName, targetPath: place.targetPath, subjectKey });
  const actionId = await actions.createPending({
    ...where(ctx, request, memory), toolName: request.toolName, targetPath: place.targetPath, subjectKey, argsSha256: digest, subjectKind: "command", command: { commandLine: line },
  }, offeredOf(offered));
  if (off()) { await cancelLate(actionId); await ctx.closeNow(commandsOffLine); return; }
  const card = { ...facts(ctx, actionId), toolName: request.toolName, args: canonical.args, targetPath: place.targetPath, room: place.scope === "room", command: { command: line, where: place.where, roomFiles: place.roomFiles, internet: place.online?.egress.policy } };
  await ctx.sink().paused((steps) => commandSubject.card({ ...card, steps }, offered, ctx.linkHosts));
  if (off()) { await cancelLate(actionId); await ctx.closeNow(commandsOffLine); return; }
  ctx.log({ event: "workspace-approval-requested", agentId: ctx.agentId, roomId: question.roomId, threadId: question.threadId, replyId: question.replyId, actionId, tool: request.toolName, subjectKind: "command", scope: place.scope });
}

export async function pausedBrowser(ctx: PauseContext, request: Request, memory: Memory): Promise<void> {
  const { files, question, actions } = ctx;
  if (!files) return ctx.closeNow(unpreparedLine);
  const connectors = files.hasConnectors();
  const active = () => !ctx.policyChanged() && !ctx.filesInvalid()
    && !(request.toolName === "browser_screenshot" && screenshotHeld())
    && (connectors || !files.hasConnectors())
    && sessionOn(files, question.roomId);
  if (active()) {
    try { await syncBrowserTaint(files, question, request.toolName); } catch { return ctx.closeNow(unpreparedLine); }
  }
  const call = active() ? await browserCall(files, question, request.toolName, request.args, memory.runId).catch(() => undefined) : undefined;
  if (!call || !active()) return ctx.closeNow(unpreparedLine);
  if (call.tainted) {
    const taint = currentAnswerTaint();
    const digest = argsSha256(call.toolName, call.args);
    await postWorkspaceDataGuard(ctx, request, memory, files, taint, {
      subjectKind: "browser", toolLabel: call.toolName, args: call.args, argsSha256: digest,
      subjectKey: call.subjectKey, stage2Key: call.subjectKey, scope: "thread",
      requireNamedApprover: call.policyMandated || (browserWrite(call.toolName) && (connectors || ctx.agent().approvalPolicy.browser === "ask")),
      renderStage2: (actionId, steps) => {
        const rendered = renderArguments(scrubValue(call.args, workspaceScrub(files.settings.root).text));
        const card = { agentId: ctx.agentId, actionId, hours: ctx.hours, toolLabel: call.toolName, sources: taint.sources, recalled: isRecalled(taint), audience: "named_approvers" as const, rendered };
        return { msg: dataGuardApprovalText(card, ctx.linkHosts), blocks: dataGuardApprovalBlocks(steps, card, ctx.appId, ctx.linkHosts) };
      },
      cancelCheck: async (actionId) => { if (active()) return false; await actions.cancelPendingBrowserById(actionId, "data-guard"); await ctx.closeNow(unpreparedLine); return true; },
    });
    return;
  }
  const checked = browserSubject.canonical(call);
  if (!checked.ok) return ctx.closeNow(unpreparedLine);
  const offered = !connectors ? browserSubject.scopes(call) : cleanOperation(files, call, checked.args) ? onceThread : onceOnly;
  const actionId = await actions.createPending({ ...where(ctx, request, memory), toolName: call.toolName, targetPath: "", subjectKey: call.subjectKey,
    argsSha256: checked.argsSha256, subjectKind: "browser" }, offeredOf(offered));
  if (active()) await ctx.sink().paused(steps => browserSubject.card({ ...facts(ctx, actionId), ...call, steps, room: false }, offered, ctx.linkHosts));
  if (!active()) {
    await actions.cancelPendingBrowserById(actionId);
    return ctx.closeNow(unpreparedLine);
  }
  ctx.log({ event: "workspace-approval-requested", agentId: ctx.agentId, roomId: question.roomId, threadId: question.threadId, replyId: question.replyId, actionId, tool: request.toolName, subjectKind: "browser", scope: "thread" });
}
