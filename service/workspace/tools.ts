import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import type { ToolsInput } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { threadFiles } from "./thread-files.ts";
import { z } from "zod";
import { classifyError, isFenced } from "../failures.ts";
import { identities, type Ledger, ledgered, noteRead, useIdentity } from "../ledger.ts";
import { turnScope } from "../token-agent/authority.ts";
import type { RocketChatTransport } from "../token-agent/transport.ts";
import { fileKind, fromBase64, maxDocumentBytes, maxImageBytes, maxTextFileBytes } from "../tools/files.ts";
import { actorOf } from "../tools/index.ts";
import type { ScopedAppRead } from "../tools/rocketchat.ts";
import { redactLargeSource, sourceBusy } from "../tools/source-text.ts";
import { modelVisible, redactText } from "../tools/visible.ts";
import { inOpenRoom, isQuarantined } from "./locks.ts";
import { hostPathOf, postableBytes, scopeFolderOf } from "./paths.ts";
import { pausedLine } from "./sandbox-client.ts";
import { inRoomFiles, roomRelative } from "./shown-path.ts";
import { argsSha256 } from "./subject.ts";
import { ApprovalReplayRefused, callScope, type Context, logAction, noteAction, replayRefused, sha256, targetIn, tmidOf, waiverBlocked, type WorkspaceParts } from "./call.ts";
import { toolWords, turnTools } from "./tool-words.ts";
import { browserToolName, browserTools } from "./browser.ts";
import { projectedUse } from "./file-hooks.ts";

// The two tools that carry files between the thread and its workspace (ADR
// 0070). workspace_pull_attachment copies a text file attached to a message in
// the asking thread into the thread's folder, through the same scoped read as
// rocketchat_attachment_read: the room and asker checks, the message's room and
// thread, the file's canonical path and the attachment caps (scoped-read.ts).
// It writes only into the thread's own folder, never straight into `_room`.
// Only UTF-8 text is copied, and saved as the model may see it: the whole file
// is checked for registered values and its secret shapes and addresses are
// redacted (redactLargeSource, in the heavy slot when it is large) before it
// lands on disk. workspace_post_file posts
// one file from the thread's folder or the room's folder into the asking
// thread; that is the answer itself, so it waits for no card, unless the agent carries a connector: then every post
// asks on a once-only card that names the file's size, and runs only as that card approved it, once, and only while
// the file still holds the bytes the card read (ADR 0072 P3). Each call that uses the bot's credential writes its
// access-ledger rows (ADR 0047) before the file is saved or the post is
// reported; when they cannot be written, nothing is saved and the result is
// withheld. Both write one workspace_actions row and one log line, return only
// the workspace path, size and digest, and answer any failure with a fixed line.
// workspace_withdraw_room_approval ends every standing approval the asker
// holds for this agent in this room (standing.ts), from the run's own ids
// only; it can only bring cards back, so the model may call it when asked,
// and it says so plainly when the agent's policy lets saves skip cards anyway.
// A tool whose own records cannot be written answers with a fixed line too.

export interface BridgeAccess {
  scopedRead: ScopedAppRead;
  transport: RocketChatTransport;
  /** The agent's access ledger (ADR 0047). */
  ledger: Pick<Ledger, "write">;
  /** The answer's room and asker checks now (presence.readAllowed). */
  allowed(roomId: string): Promise<string | undefined>;
}

/** A pulled file read and redacted, held in memory until its ledger rows are written. */
interface Staged { staged: true; name: string; bytes: Buffer }
const isStaged = (value: unknown): value is Staged => (value as Partial<Staged> | undefined)?.staged === true;

const safeName = (name: string): string => basename(name).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 120) || "file";
const refused = (error: string) => modelVisible({ error });
const outside = "Refused: that path is outside this thread's files and this room's folder.";
const context = (ctx: unknown) => ctx as { requestContext?: Parameters<typeof callScope>[1]; agent?: { toolCallId?: string } };
const utf8 = (bytes: Buffer): string | undefined => { try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; } };
const idPattern = /^[A-Za-z0-9_-]{1,64}$/;
/** A bridge call whose records failed, a database's included: a fixed line, never the error's text; a lost fence or a
 * refused approval replay as itself, so the turn ends without running it. */
const settled = async (work: () => Promise<unknown>): Promise<unknown> => {
  try { return await work(); } catch (error) { if (isFenced(error) || error instanceof ApprovalReplayRefused) throw error; return refused("The file action could not be completed."); }
};
const allowLine = "This agent's administrator policy lets saves to this room's files run without asking; deleting a file still asks for approval.";
const commandAllowLine = "This agent's administrator policy lets commands run without asking, so they still run without a card.";
const noFile = "There is no such file in this thread's files.";
const changedFile = "The file changed after it was approved, so it was not posted. Ask again to post the updated file.";
interface Pull { messageId: string; fileId: string; path?: string | undefined }

/** Tools and wording for each answer. The tools themselves always check live access. */
export function workspaceBridgeTools(parts: WorkspaceParts, access: BridgeAccess) {
  const recorded = <I>(tool: string, work: (input: I, ctx: unknown) => Promise<unknown>) => ledgered(tool, work, access.ledger, actorOf, (line) => { parts.log(line); });
  const rowOf = (tool: string, input: unknown, ctx: unknown) => ({ toolCallId: context(ctx).agent?.toolCallId ?? "", toolName: tool, targetPath: "", argsSha256: sha256(Buffer.from(JSON.stringify(input))) });

  const stage = recorded<Pull>("workspace_pull_attachment", async (input, ctx) => {
    const { roomId, threadId } = callScope(parts, context(ctx).requestContext).conversation;
    useIdentity(identities.rocketChatApp);
    const read = await access.scopedRead("file", { roomId, threadId, messageId: input.messageId, fileId: input.fileId, offset: 0, length: maxTextFileBytes }, Math.ceil(Math.max(maxImageBytes, maxDocumentBytes, maxTextFileBytes) * 4 / 3) + 64 * 1024);
    const body = await read.json() as { name?: unknown; data?: unknown; error?: unknown };
    if (!read.ok || typeof body.data !== "string") return { error: typeof body.error === "string" ? body.error : "The file could not be read from the thread." };
    noteRead("rocketchat", "file", [input.fileId]);
    const name = typeof body.name === "string" ? body.name : "file";
    const bytes = fileKind(name) === "text" ? fromBase64(body.data) : undefined;
    const text = bytes === undefined ? undefined : utf8(bytes);
    if (text === undefined) return { error: "Only a UTF-8 text file can be copied into this thread's files." };
    const source = await redactLargeSource(text);
    return { staged: true, name, bytes: Buffer.from(redactText(source.text), "utf8") } satisfies Staged;
  });
  const pull = createTool({
    id: "workspace_pull_attachment",
    description: "Copy a text file attached to a chat message in this thread into this thread's files, so the file tools can read or change it. Give that message's id, the attachment's file id, and optionally a path to save it as. A file already saved in this thread's files needs no copying. Email addresses and secret-shaped text in it are redacted as it is saved.",
    inputSchema: z.object({ messageId: z.string().regex(idPattern), fileId: z.string().regex(idPattern), path: z.string().min(1).max(512).optional() }),
    execute: (input, ctx) => settled(async () => {
      const scope = callScope(parts, context(ctx).requestContext);
      const base = rowOf("workspace_pull_attachment", input, ctx);
      if (isQuarantined(scope.roomRoot)) { await noteAction(parts, scope, base, "thread", "unavailable"); return refused(pausedLine); }
      // Only into the thread's own folder: a path anywhere else, the room's folder included, is refused like one outside.
      const fence = async (path: string) => { const target = await targetIn(scope, { path }, parts.reach()); return target.scope === "thread" ? target : { scope: "refused" as const }; };
      // A path outside the thread's files, or the folder itself, is refused before anything is read; so is any pull
      // once the agent's zone no longer lets the thread's text in.
      const asked = input.path === undefined ? undefined : await fence(input.path);
      if (parts.reach() === "none" || !parts.pulls() || (asked !== undefined && (asked.scope === "refused" || asked.relativePath === "."))) { await noteAction(parts, scope, base, "thread", "path-refused"); return refused(outside); }
      let staged: unknown;
      try { staged = await stage(input, ctx); } catch (error) { staged = { error: error instanceof Error && error.message === sourceBusy ? sourceBusy : "The file could not be read from the thread." }; }
      if (!isStaged(staged)) { await noteAction(parts, scope, base, "thread", "error"); return modelVisible(staged); }
      const target = asked ?? await fence(safeName(staged.name));
      const row = { ...base, targetPath: target.scope === "refused" ? "" : target.relativePath, bytes: staged.bytes.byteLength, contentSha256: sha256(staged.bytes) };
      if (target.scope === "refused") { await noteAction(parts, scope, row, "thread", "path-refused"); return refused(outside); }
      const path = hostPathOf(target, scope.thread, scope.room);
      return inOpenRoom(scope.roomRoot, async () => {
        if ((await lstat(path).catch(() => undefined))?.isDirectory() === true) { await noteAction(parts, scope, row, "thread", "path-refused"); return refused("Refused: that path is a folder, not a file."); }
        const projected = await projectedUse("workspace_pull_attachment", { content: staged.bytes }, scope.roomRoot, { path, folder: scopeFolderOf(target, scope.thread, scope.room) }).catch(() => undefined);
        if (projected === undefined) { await noteAction(parts, scope, row, "thread", "quota-unreadable"); return refused("Refused: this room's files could not all be read to check their storage limit, so nothing was saved."); }
        if (projected.bytes > parts.settings.maxBytes || projected.inodes > parts.settings.maxInodes) { await noteAction(parts, scope, row, "thread", "quota-exceeded"); return refused("Refused: this room's files have reached their storage limit."); }
        // ADR 0083: taint this answer if the attachment came from a previously delivered tainted message, then persist folder taint BEFORE writing bytes.
        await parts.taint?.onRocketChatRead({ roomId: scope.conversation.roomId, messageIds: [input.messageId] });
        await parts.taint?.recordFileWrite(scope.conversation, false);
        try { await (await threadFiles(scope, "thread")).writeFile(target.relativePath, staged.bytes, { recursive: true }); } catch { await noteAction(parts, scope, row, "thread", "error"); return refused("The file could not be saved."); }
        await noteAction(parts, scope, row, "thread", "ok");
        return modelVisible({ path: target.relativePath, bytes: row.bytes, sha256: row.contentSha256 });
      }, async () => { await noteAction(parts, scope, row, "thread", "unavailable"); return refused(pausedLine); });
    }),
  });

  const send = recorded<{ path: string; bytes: Buffer }>("workspace_post_file", async (input, ctx) => {
    const scope = callScope(parts, context(ctx).requestContext);
    const { roomId, threadId } = scope.conversation;
    const { bytes } = input;
    const signal = turnScope.getStore()?.signal;
    const transport = signal === undefined ? access.transport : access.transport.withSignal(signal);
    // The answer's own thread: a DM or a slash answer outside a thread has none.
    const tmid = tmidOf({ roomId, threadId, replyId: scope.replyId });
    useIdentity(identities.rocketChatApp);
    const sent = await transport.upload(roomId, { name: safeName(input.path), type: "application/octet-stream", bytes }, { tmid });
    return { messageId: sent.id, path: input.path, bytes: bytes.byteLength, sha256: sha256(bytes) };
  });
  const post = createTool({
    id: "workspace_post_file",
    description: "Post one file from this thread's files, or from this room's folder at `../_room`, into this thread, as part of the answer. Give its path, such as `report.md` or `../_room/notes.md`.",
    inputSchema: z.object({ path: z.string().min(1).max(512) }),
    // With a connector on the agent or a tainted answer (ADR 0072 P3, ADR 0083), a post inside the fence pauses on a card; a check that throws asks.
    requireApproval: async (input, ctx) => {
      try {
        const scope = callScope(parts, ctx?.requestContext);
        if (isQuarantined(scope.roomRoot)) return false;
        const target = await targetIn(scope, input, parts.reach());
        if (target.scope === "refused") return false;
        // ADR 0083: load the file's folder taint BEFORE deciding whether this post requires a data-guard card.
        await parts.taint?.onFileRead(scope.conversation, target.scope === "room");
        return waiverBlocked(parts);
      } catch (error) { parts.log({ event: "workspace-approval-check-failed", agentId: parts.agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" }); return true; }
    },
    execute: (input, ctx) => settled(async () => {
      const scope = callScope(parts, context(ctx).requestContext);
      if (isQuarantined(scope.roomRoot)) { await noteAction(parts, scope, { ...rowOf("workspace_post_file", input, ctx), targetPath: "", argsSha256: argsSha256("workspace_post_file", input) }, "thread", "unavailable"); return refused(pausedLine); }
      const target = await targetIn(scope, input, parts.reach());
      // Hashed as its card hashed it (subject.ts), so the approved row is the one this call consumes, once.
      const base = { ...rowOf("workspace_post_file", input, ctx), targetPath: target.scope === "refused" ? "" : target.relativePath, argsSha256: argsSha256("workspace_post_file", input) };
      const consumed = await parts.actions.consumeApproved(parts.agentId, scope.runId, base.toolCallId, base.argsSha256);
      if (consumed.status === "refused") replayRefused(parts, scope);
      const actionId = consumed.status === "approved" ? consumed.actionId : undefined;
      const approvedSha256 = consumed.status === "approved" ? consumed.contentSha256 : undefined;
      /** Records the outcome on the approved row, or as a call that waited on no card. */
      const settle = async (where: string, outcome: "ok" | "error" | "path-refused" | "unavailable", sizes: { bytes?: number; contentSha256?: string } = {}) => {
        if (actionId === undefined) { await noteAction(parts, scope, { ...base, ...sizes }, where, outcome); return; }
        await parts.actions.finish(actionId, outcome, sizes.bytes, sizes.contentSha256);
        logAction(parts, scope, { ...base, ...sizes }, actionId, where, "approved", outcome);
      };
      if (target.scope === "refused") { await settle("thread", "path-refused"); return refused(outside); }
      // ADR 0083: load the file's folder taint before the approval check and before sending.
      await parts.taint?.onFileRead(scope.conversation, target.scope === "room");
      if (waiverBlocked(parts) && actionId === undefined) { await noteAction(parts, scope, base, target.scope, "replay-refused"); replayRefused(parts, scope); }
      if (await access.allowed(scope.conversation.roomId) !== undefined) { if (actionId !== undefined) await settle(target.scope, "error"); return refused("This room is outside where the agent works."); }
      // The bytes this post sends, read just now through the card's own door, the path classified again first. A carded
      // post sends them only when they are the bytes its card read; anything else, a link in the file's place included,
      // posts nothing.
      // Both under the room's lock, as a command box of this room runs: no box swaps a folder for a link between them.
      // The pause is checked again there: a post that waited on its card or its room check never reads a room a command
      // paused meanwhile.
      const read = await inOpenRoom<{ bytes: Buffer | undefined } | "paused">(scope.roomRoot, async () => {
        const now = await targetIn(scope, input, parts.reach());
        const same = now.scope !== "refused" && now.scope === target.scope && now.relativePath === target.relativePath;
        const bytes = same ? await postableBytes(target, scope, parts.settings.maxBytes) : undefined;
        // ADR 0083: the folder's taint read again under the lock, after the bytes: a box that wrote here since the first
        // read cannot get its bytes posted without a card.
        await parts.taint?.onFileRead(scope.conversation, target.scope === "room");
        return { bytes };
      }, () => Promise.resolve("paused"));
      if (read === "paused") { await settle(target.scope, "unavailable"); return refused(pausedLine); }
      if (waiverBlocked(parts) && actionId === undefined) { await noteAction(parts, scope, base, target.scope, "replay-refused"); replayRefused(parts, scope); }
      const bytes = read.bytes;
      const sizes: { bytes?: number; contentSha256?: string } = bytes === undefined ? {} : { bytes: bytes.byteLength, contentSha256: sha256(bytes) };
      if (actionId !== undefined && (approvedSha256 === undefined || sizes.contentSha256 !== approvedSha256)) { await settle(target.scope, "error", sizes); return refused(changedFile); }
      if (bytes === undefined) { await settle(target.scope, "error"); return refused(noFile); }
      let sent: Record<string, unknown>;
      try { sent = modelVisible(await send({ path: target.relativePath, bytes }, ctx)); } catch { sent = { error: "The file could not be posted." }; }
      const messageId = typeof sent["messageId"] === "string" ? sent["messageId"] : undefined;
      if (messageId !== undefined) await parts.taint?.recordDelivery({ roomId: scope.conversation.roomId, messageId });
      await settle(target.scope, messageId !== undefined ? "ok" : "error", messageId !== undefined ? sizes : {});
      // How the post was allowed, from the engine's own row: never inside what the file or the model wrote. A file posted
      // from the room's folder also says how a person reads its path (shown-path.ts).
      const told = messageId !== undefined && target.scope === "room" ? { ...sent, tellPeople: inRoomFiles(roomRelative(target.relativePath)) } : sent;
      return messageId !== undefined && actionId !== undefined ? { ...told, approval: "approved-by-click" } : told;
    }),
  });
  const withdraw = createTool({
    id: "workspace_withdraw_room_approval",
    description: "Stop saving to this room's files without asking, for the person asking now: their approvals for this conversation and this room end. Call it when they ask you to stop saving without asking, and tell them what it answers.",
    inputSchema: z.object({}),
    execute: (input, ctx) => settled(async () => {
      const scope = callScope(parts, context(ctx).requestContext);
      const ended = await parts.actions.withdrawStanding(parts.agentId, scope.conversation.roomId, scope.userId), withdrawn = ended.length;
      for (const one of ended) parts.log({ event: "workspace-standing-withdrawn", agentId: parts.agentId, roomId: one.roomId, ...(one.threadId === undefined ? {} : { threadId: one.threadId }), standingApprovalId: one.standingId, scope: one.scope, reason: "user-withdrawn" });
      await noteAction(parts, scope, rowOf("workspace_withdraw_room_approval", input, ctx), "room", "ok");
      // The agent's policy, as it is now, may let every save skip its card whatever this person approved (never on a connector agent).
      if (parts.approvalPolicy().roomSaves === "allow" && !parts.hasConnectors()) return modelVisible({ withdrawn, result: `${withdrawn === 0 ? "No standing approvals of yours were active." : "Done: your standing approvals for this room's files are withdrawn."} ${allowLine}` });
      return modelVisible({ withdrawn, result: withdrawn === 0 ? "Nothing to stop: saves to this room's files already ask first." : "Done: saves to this room's files will ask for approval again." });
    }),
  });
  // Commands (ADR 0071): ends only this person's `computer` rules in this room, never a room-save rule.
  const withdrawCommands = createTool({
    id: "workspace_withdraw_command_approval",
    description: "Stop running commands without asking, for the person asking now: their approvals to run commands in this conversation and this room end. Call it when they ask you to stop running commands without asking, and tell them what it answers.",
    inputSchema: z.object({}),
    execute: (input, ctx) => settled(async () => {
      const scope = callScope(parts, context(ctx).requestContext);
      const ended = await parts.actions.withdrawStanding(parts.agentId, scope.conversation.roomId, scope.userId, "computer"), withdrawn = ended.length;
      for (const one of ended) parts.log({ event: "workspace-standing-withdrawn", agentId: parts.agentId, roomId: one.roomId, ...(one.threadId === undefined ? {} : { threadId: one.threadId }), standingApprovalId: one.standingId, scope: one.scope, kind: "computer", reason: "user-withdrawn" });
      await noteAction(parts, scope, rowOf("workspace_withdraw_command_approval", input, ctx), "room", "ok");
      if (parts.approvalPolicy().computer === "allow" && !parts.hasConnectors()) return modelVisible({ withdrawn, result: `${withdrawn === 0 ? "No standing approvals of yours for commands were active." : "Done: your standing approvals for commands are withdrawn."} ${commandAllowLine}` });
      return modelVisible({ withdrawn, result: withdrawn === 0 ? "Nothing to stop: commands already ask first." : "Done: commands will ask for approval again." });
    }),
  });
  // Pulling an attachment in brings the thread's text into the files, so only under a zone that lets it in (pulls).
  const commands: ToolsInput = parts.commands === undefined ? {} : { workspace_withdraw_command_approval: withdrawCommands };
  // The browser (browser.ts): previews and screenshots are listed with or without a connector and held per answer once it is
  // tainted (screenshotHeld, ADR 0083); interactive sessions require sandbox permission in any declared zone.
  const browserScreenshotTool = "browser_screenshot";
  const { [browserToolName]: preview, [browserScreenshotTool]: sessionScreenshot, ...sessions } = browserTools(parts, access);
  const browser = { ...(preview ? { [browserToolName]: preview } : {}), workspace_withdraw_browser_approval: createTool({
    id: "workspace_withdraw_browser_approval", inputSchema: z.object({}),
    description: "End the asker's standing approvals for browser actions in this room when they ask to stop approving browser actions automatically.",
    execute: (input, ctx) => settled(async () => {
      const scope = callScope(parts, context(ctx).requestContext);
      const ended = await parts.actions.withdrawStanding(parts.agentId, scope.conversation.roomId, scope.userId, "browser");
      for (const one of ended) parts.log({ event: "workspace-standing-withdrawn", agentId: parts.agentId, roomId: one.roomId, ...(one.threadId === undefined ? {} : { threadId: one.threadId }), standingApprovalId: one.standingId, scope: one.scope, kind: one.kind, reason: "user-withdrawn" });
      await noteAction(parts, scope, rowOf("workspace_withdraw_browser_approval", input, ctx), "room", "ok");
      return modelVisible({ withdrawn: ended.length, result: parts.approvalPolicy().browser === "allow" && !parts.hasConnectors()
        ? "Your standing approvals have ended. The administrator still allows browser actions without asking."
        : "Browser actions will ask for approval again." });
    }),
  }) };
  const listed = (ctx: Context): ToolsInput => {
    const turn = turnTools(parts, ctx);
    const { reach, browser: state } = turn;
    const previewAvailable = state.preview.available;
    return turn.listed ??= reach === "none" ? commands : {
      ...commands, workspace_post_file: post, ...(parts.pulls() ? { workspace_pull_attachment: pull } : {}),
      ...(reach === "room" ? { workspace_withdraw_room_approval: withdraw } : {}),
      ...(previewAvailable && browser),
      ...(state.sessions.available && sessions),
      ...(state.sessions.available && previewAvailable && sessionScreenshot !== undefined ? { [browserScreenshotTool]: sessionScreenshot } : {}),
    };
  };
  return {
    listed, reach: (ctx: Context) => turnTools(parts, ctx).reach,
    words: (ctx: Context) => {
      const turn = turnTools(parts, ctx);
      return toolWords(listed(ctx), turn.browser, turn.internet, turn.connectors, turn.threadApprovals);
    },
  };
}
