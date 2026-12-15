import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { type Workspace, WORKSPACE_TOOLS, type WorkspaceToolHooks } from "@mastra/core/workspace";
import { isQuarantined, lockOpenRoom } from "./locks.ts";
import { fileTools } from "./names.ts";
import { type Classified, folderUse, hostPathOf, hostRead, scopeFolderOf, touch } from "./paths.ts";
import { pausedLine } from "./sandbox-client.ts";
import { inRoomFiles, roomRelative } from "./shown-path.ts";
import { threadRule } from "./connector-thread.ts";
import { matchStanding } from "./standing.ts";
import { argsSha256, fileSubject } from "./subject.ts";
import { threadFiles } from "./thread-files.ts";
import { workspaceScrub } from "./visible.ts";
import {
  bounded, type CallFacts, callScope, factOf, type HookContext, keyOf, logAction, noteAction, record, replayRefused, type Scope, sha256, targetIn,
  type Waived, waiverBlocked, withWaiver, WorkspaceCallFailed, type WorkspaceParts,
} from "./call.ts";

// The eight file tools' hooks (ADR 0070). Every call passes the path fence, and every change the room's byte and
// file-count limits under the room's lock; a delete, or a write, edit or new folder in `../_room`, pauses for a card
// and runs only as approved, once. Only a room-folder save with no card may run under the roomSaves "allow" policy or
// a standing approval (standing.ts). With connectors only ADR 0088's new-file rule can waive a save.
// Reads see text scrubbed (visible.ts). Each call leaves one workspace_actions row and one
// log line, never a path; a throw hands on its class only.

const F = WORKSPACE_TOOLS.FILESYSTEM;
export { fileTools };
const writes = new Set<string>([F.WRITE_FILE, F.EDIT_FILE, F.MKDIR]);

/** Whether a call is one a card guards: a delete inside the fence; a write, edit or new folder in the room's folder. */
export function needsApproval(tool: string, target: Classified): boolean {
  return tool === F.DELETE ? target.scope !== "refused" : writes.has(tool) && target.scope === "room";
}

function missingFile(target: Exclude<Classified, { scope: "refused" }>, folders: { thread: string; room: string }) {
  return lstat(hostPathOf(target, folders.thread, folders.room)).then(() => false, (error: unknown) => (error as { code?: unknown }).code === "ENOENT");
}

// A recursive write can also create folders. A connector thread grant covers only the new file.
export async function newFileInExistingFolder(target: Exclude<Classified, { scope: "refused" }>, folders: { thread: string; room: string }) {
  const parent = dirname(hostPathOf(target, folders.thread, folders.room));
  return await lstat(parent).then(stat => stat.isDirectory(), () => false) && await missingFile(target, folders);
}

/**
 * Why a room-folder save may skip its card now: the agent's policy, or a standing approval its policy still honours.
 * Never a delete, and never a write or edit of a file the room's folder already holds: replacing it can empty another
 * person's file, which is a delete in effect (ADR 0070). A file it cannot check counts as there.
 */
export async function waived(parts: WorkspaceParts, scope: Scope, tool: string, target: Classified, args: unknown): Promise<Waived | undefined> {
  if (target.scope !== "room") return undefined;
  const call = { toolName: tool, targetPath: target.relativePath };
  if (!fileSubject.standing(call)) return undefined;
  if (waiverBlocked(parts)) {
    if (!await newFileInExistingFolder(target, scope)) return undefined;
    const standingApprovalId = await threadRule(parts, scope, call, args);
    return standingApprovalId ? { decision: "standing", standingApprovalId } : undefined;
  }
  if (tool !== F.MKDIR && !await missingFile(target, scope)) return undefined;
  const policy = parts.approvalPolicy();
  if (policy.roomSaves === "allow") return { decision: "policy" };
  if (parts.standingHeld?.() === true) return undefined;
  const { roomId, threadId } = scope.conversation;
  const standingApprovalId = await matchStanding(parts.actions, fileSubject, { toolName: tool, targetPath: target.relativePath }, { agentId: parts.agentId, roomId, threadId, requesterUserId: scope.userId, policy });
  return standingApprovalId === undefined ? undefined : { decision: "standing", standingApprovalId };
}

const refusedLine = "Refused: that path is outside this thread's files and this room's folder.";
export const quotaLine = "Refused: this room's files have reached their storage limit. Delete files first.";
export const quotaUnreadableLine = "Refused: this room's files could not all be read to check their storage limit, so nothing was saved.";
const encodingLine = "Refused: only UTF-8 text reads are allowed.";
const tooLargeLine = (maxReadBytes: number): string => `Refused: this file is larger than ${maxReadBytes / 1024 / 1024} MiB, too large to read or search.`;
/** A file's size as the room's limit counts it (paths.ts folderUse): what it holds or the blocks it takes, whichever is more. */
const fileSize = (path: string): Promise<number> => lstat(path).then((stat) => stat.isFile() ? Math.max(stat.size, stat.blocks * 512) : 0, () => 0);
const isThere = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

// The bytes and entries a room's whole folder would hold after a write or edit: the old file's bytes out, the new in,
// an edit's from its edited text made as Mastra 1.86.0 makes it (replaceString), since one can split a UTF-16 pair into
// 3-byte halves; a new file or folder adds one entry. Throws when part of the room cannot be read (folderUse), and the
// caller refuses the save as quota-unreadable. The old file is read through hostRead inside the target's own folder: a
// link or pipe in its place, or a file a swapped parent leads outside that folder to, counts as empty, never followed or
// waited on.
export async function projectedUse(tool: string, args: Record<string, unknown>, roomRoot: string, file: { path: string; folder: string }): Promise<{ bytes: number; inodes: number }> {
  const { path } = file;
  const used = await folderUse(roomRoot);
  const inodes = used.inodes + (await isThere(path) ? 0 : 1);
  const [content, from, to] = [args["content"], args["old_string"], args["new_string"]];
  if (tool === F.WRITE_FILE || tool === "workspace_pull_attachment") return { inodes, bytes: used.bytes - await fileSize(path) + (typeof content === "string" ? Buffer.byteLength(content) : Buffer.isBuffer(content) ? content.byteLength : 0) };
  if (tool !== F.EDIT_FILE || typeof from !== "string" || typeof to !== "string" || from === "") return { inodes, bytes: used.bytes };
  const old = await hostRead(path, [file.folder]);
  const text = old.kind === "file" ? old.bytes.toString("utf8") : "";
  const edited = args["replace_all"] === true ? text.split(from).join(to) : text.replace(from, () => to);
  return { inodes, bytes: used.bytes - await fileSize(path) + Buffer.byteLength(edited, "utf8") };
}

interface Held { release: () => void; actionId: string | undefined; waiver: Waived | undefined }

export function fileHooks(parts: WorkspaceParts, own: { workspace?: Workspace }, facts: CallFacts): Required<Pick<WorkspaceToolHooks, "beforeToolCall" | "afterToolCall">> {
  // Each running call that changes files: its room's lock and, for an approved call, the row it consumed.
  const held = new Map<string, Held>();
  const clean = workspaceScrub(parts.settings.root);
  const callOf = async (tool: string, input: unknown, context: unknown) => {
    const ctx = context as HookContext;
    const scope = callScope(parts, ctx.requestContext), target = await targetIn(scope, input, parts.reach());
    const base = { toolCallId: ctx.agent?.toolCallId ?? "", toolName: tool, targetPath: target.scope === "refused" ? "" : target.relativePath, argsSha256: argsSha256(tool, input) };
    return { scope, target, base, key: keyOf(context) };
  };
  // Mastra 1.86.0 takes a file call's filesystem from that call's own context (wrapTool, wrapWithReadTracker): a read
  // or a search gets one whose file text comes back scrubbed, before its result reaches the run or its snapshot.
  const scrubbed = async (context: unknown, scope: Scope): Promise<void> => {
    const ctx = context as { workspace?: Workspace };
    const files = Object.assign(await threadFiles(scope, parts.reach(), parts.hasConnectors()), { scrub: clean.text, maxReadBytes: parts.settings.maxReadBytes });
    const workspace = ctx.workspace ?? own.workspace;
    if (workspace === undefined) throw new Error("workspace-missing");
    ctx.workspace = new Proxy(workspace, { get: (target, prop) => prop === "filesystem" ? files : Reflect.get(target, prop) as unknown });
  };
  return {
    async beforeToolCall({ workspaceToolName: tool, input, context }) {
      let release: (() => void) | undefined;
      try {
        // A paused room refuses every file call before any path is looked at (run-quarantine.ts).
        const room = callScope(parts, (context as HookContext).requestContext);
        if (isQuarantined(room.roomRoot)) {
          await noteAction(parts, room, { toolCallId: (context as HookContext).agent?.toolCallId ?? "", toolName: tool, targetPath: "", argsSha256: argsSha256(tool, input) }, "thread", "unavailable");
          return { proceed: false, output: pausedLine };
        }
        const { scope, target, base, key } = await callOf(tool, input, context);
        if (target.scope === "refused") {
          // A path that no longer passes the fence closes the call's approved card as path-refused, its path kept.
          const consumed = await parts.actions.consumeApproved(parts.agentId, scope.runId, base.toolCallId, base.argsSha256);
          if (consumed.status === "refused") replayRefused(parts, scope);
          if (consumed.status === "no-card") await noteAction(parts, scope, base, "thread", "path-refused");
          else { await parts.actions.finish(consumed.actionId, "path-refused"); logAction(parts, scope, base, consumed.actionId, "thread", "approved", "path-refused"); }
          return { proceed: false, output: refusedLine };
        }
        const encoding = record(input)["encoding"];
        if (tool === F.READ_FILE && encoding !== undefined && encoding !== "utf-8" && encoding !== "utf8") { await noteAction(parts, scope, base, target.scope, "error"); return { proceed: false, output: encodingLine }; }
        if (tool === F.READ_FILE || tool === F.GREP) {
          if (await fileSize(hostPathOf(target, scope.thread, scope.room)) > parts.settings.maxReadBytes) { await noteAction(parts, scope, base, target.scope, "too-large"); return { proceed: false, output: tooLargeLine(parts.settings.maxReadBytes) }; }
          await scrubbed(context, scope);
        }
        if (!writes.has(tool) && tool !== F.DELETE) {
          // Every read, a listing and a stat included, is checked again after its last await, right before Mastra runs
          // it: a pause set meanwhile refuses it. Tainted folders taint this answer before file text is released (ADR 0083).
          await parts.taint?.onFileRead(scope.conversation, target.scope === "room");
          if (isQuarantined(scope.roomRoot)) { await noteAction(parts, scope, base, target.scope, "unavailable"); return { proceed: false, output: pausedLine }; }
          return undefined;
        }
        // Under the room's lock, right before it runs: a carded call runs only as its card approved it, once; a guarded call
        // with no card only under the policy or a standing approval as they are now. Then the room's size check.
        // The pause is checked again under the lock: a change that waited behind a command sees the pause it set.
        release = await lockOpenRoom(scope.roomRoot);
        if (release === undefined) { await noteAction(parts, scope, base, target.scope, "unavailable"); return { proceed: false, output: pausedLine }; }
        const guarded = needsApproval(tool, target), consumed = await parts.actions.consumeApproved(parts.agentId, scope.runId, base.toolCallId, base.argsSha256);
        const connector = parts.hasConnectors();
        const waiver = guarded && consumed.status === "no-card" ? await waived(parts, scope, tool, target, input) : undefined;
        if (consumed.status === "refused") replayRefused(parts, scope);
        if (guarded && consumed.status === "no-card" && waiver === undefined) { await noteAction(parts, scope, base, target.scope, "replay-refused"); replayRefused(parts, scope); }
        const actionId = consumed.status === "approved" ? consumed.actionId : undefined;
        const projected = writes.has(tool) ? await projectedUse(tool, record(input), scope.roomRoot, { path: hostPathOf(target, scope.thread, scope.room), folder: scopeFolderOf(target, scope.thread, scope.room) }).catch(() => undefined) : { bytes: 0, inodes: 0 };
        if (projected === undefined || projected.bytes > parts.settings.maxBytes || projected.inodes > parts.settings.maxInodes) {
          const outcome = projected === undefined ? "quota-unreadable" : "quota-exceeded";
          if (actionId === undefined) await noteAction(parts, scope, withWaiver(base, waiver), target.scope, outcome, waiver?.decision);
          else { await parts.actions.finish(actionId, outcome); logAction(parts, scope, base, actionId, target.scope, "approved", outcome); }
          release();
          release = undefined;
          return { proceed: false, output: projected === undefined ? quotaUnreadableLine : quotaLine };
        }
        // ADR 0083: persist conservative folder taint BEFORE any bytes touch disk; fail the write closed if persistence fails.
        if (writes.has(tool)) {
          await parts.taint?.recordFileWrite(scope.conversation, target.scope === "room");
        }
        if (waiver && connector) {
          const live = await threadRule(parts, scope, { toolName: tool, targetPath: target.relativePath }, input);
          if (waiver.decision !== "standing" || waiver.standingApprovalId !== live) replayRefused(parts, scope);
        } else if (waiver && waiverBlocked(parts)) replayRefused(parts, scope);
        held.set(key, { release, actionId, waiver });
        return undefined;
      } catch (error) {
        release?.();
        throw bounded(error);
      }
    },
    async afterToolCall({ workspaceToolName: tool, input, context, output, error }) {
      const key = keyOf(context), call = held.get(key);
      held.delete(key);
      try {
        const { scope, target, base } = await callOf(tool, input, context);
        const where = target.scope === "room" ? "room" : "thread";
        // Mastra hands back an edit it would not make (text not found, not unique, a binary file) as a message, not a
        // throw: that edit changed nothing, so it is refused, with no bytes counted.
        const outcome = error !== undefined ? "error" : tool === F.EDIT_FILE && !(typeof output === "string" && output.startsWith("Replaced ")) ? "edit-refused" : "ok";
        // What a write or edit left: its size and digest, read back from the file, never kept itself.
        const left = outcome === "ok" && target.scope !== "refused" && (tool === F.WRITE_FILE || tool === F.EDIT_FILE)
          ? await hostRead(hostPathOf(target, scope.thread, scope.room), [scopeFolderOf(target, scope.thread, scope.room)]) : undefined;
        const sizes = left?.kind !== "file" ? {} : { bytes: left.bytes.byteLength, contentSha256: sha256(left.bytes) };
        if (call?.actionId === undefined) await noteAction(parts, scope, withWaiver({ ...base, ...sizes }, call?.waiver), where, outcome, call?.waiver?.decision);
        else {
          await parts.actions.finish(call.actionId, outcome, sizes.bytes, sizes.contentSha256);
          logAction(parts, scope, { ...base, ...sizes }, call.actionId, where, "approved", outcome);
        }
        // A guarded call that ran as a click, a standing approval or the policy allowed it: its result says which. A
        // change that landed in the room's folder, as the fence classified it, also says how a person reads its path.
        const approval = outcome === "ok" ? factOf(call?.actionId, call?.waiver) : undefined;
        const tellPeople = outcome === "ok" && target.scope === "room" && (writes.has(tool) || tool === F.DELETE) ? inRoomFiles(roomRelative(target.relativePath)) : undefined;
        if (approval !== undefined || tellPeople !== undefined) facts.put(key, { approval, tellPeople });
        if (!isQuarantined(scope.roomRoot)) await touch(scope.thread);
      } catch (failure) {
        throw bounded(failure);
      } finally {
        call?.release();
      }
      if (error !== undefined) throw new WorkspaceCallFailed(error);
    },
  };
}
