import { Workspace, WORKSPACE_TOOLS, type WorkspaceToolHooks, type WorkspaceToolsConfig } from "@mastra/core/workspace";
import { classifyError } from "../failures.ts";
import type { SkillOptions } from "../skills.ts";
import { callFacts, type CallFacts, callScope, type Context, targetIn, type WorkspaceParts } from "./call.ts";
import { commandTool } from "./command-subject.ts";
import { commandHooks, commandSandbox, commandToolsConfig } from "./commands.ts";
import { fileHooks, fileTools, needsApproval, waived } from "./file-hooks.ts";
import { isQuarantined } from "./locks.ts";
import { touch } from "./paths.ts";
import { threadFiles } from "./thread-files.ts";
import { turnTools } from "./tool-words.ts";
import { workspaceStored } from "./visible.ts";

// One Mastra Workspace per token agent (ADR 0070): its pinned skills, when it reads skills, and the asking thread's own
// files in Mastra's contained LocalFilesystem, per run, with the room's folder at `../_room` beside it. Only the eight
// file tools (file-hooks.ts) and, with a command runner, execute_command in a box (commands.ts, ADR 0071) exist: no
// patch, AST edit, background process or computer tool. Files outlive a conversation, so they are memory: how far an
// agent's files reach follows its connector data zone (host.ts reach), read at every run and every call. A zone that
// keeps no memory leaves the agent no files at all, and one that keeps room text away from its connectors leaves it no
// room folder; a command then runs in a scratch folder, or in the thread's files alone.

export {
  ApprovalReplayRefused, type ApprovalFact, type ApprovalPolicy, type BrowserRunner, type CallFact, type CallFacts, callKey, callScope, type CommandParts, foldersOf, isReplayRefused, logAction, noteAction, replayRefused,
  runIdKey, sha256, targetIn, tmidOf, WorkspaceCallFailed, type WorkspaceParts,
} from "./call.ts";
export { needsApproval, projectedUse } from "./file-hooks.ts";
export { fileTools, workspaceNames } from "./names.ts";
export type { FilesReach } from "./thread-files.ts";

/**
 * An agent generation's files: its workspace, and the output processor that keeps its results as the model and memory
 * see them (visible.ts). Built together, so a guarded call's approval reaches that call's result and no other agent's.
 */
export function agentFiles(skills: SkillOptions | undefined, files: WorkspaceParts) {
  const facts = callFacts();
  return { workspace: agentWorkspace(skills, files, facts), stored: workspaceStored(files.settings.root, facts) };
}

/** The file hooks for file calls and the command hooks for commands, as Mastra takes one set for every workspace tool. */
function hooks(files: WorkspaceParts, own: { workspace?: Workspace }, facts: CallFacts): WorkspaceToolHooks {
  const file = fileHooks(files, own, facts), command = commandHooks(files);
  const route = (name: string) => name === commandTool ? command : fileTools.includes(name) ? file : undefined;
  return {
    beforeToolCall: (call) => {
      const handler = route(call.workspaceToolName);
      return handler === undefined ? { proceed: false, output: "unknown-tool" } : handler.beforeToolCall(call);
    },
    afterToolCall: (call) => route(call.workspaceToolName)?.afterToolCall(call),
  };
}

/** The agent's workspace: its thread and room files, its command box when the host has a runner, and its pinned skills. */
function agentWorkspace(skills: SkillOptions | undefined, files: WorkspaceParts, facts: CallFacts): Workspace {
  // Listed in a run only while its zone gives the agent files (Mastra evaluates `enabled` at every tool listing).
  const enabled = { enabled: ({ requestContext }: { requestContext?: Context }) => turnTools(files, requestContext).reach !== "none", requireApproval: false };
  // A delete, write, edit or new folder: one rule, from where its path points in the run's own folders (paths.ts); a
  // refused path never pauses, and only a room-folder save inside the fence may be waived. A check that throws asks
  // for a card, its class logged here rather than the whole error printed by Mastra.
  const approval = (tool: string) => ({
    enabled: enabled.enabled,
    requireApproval: async ({ args, requestContext }: { args: Record<string, unknown>; requestContext: Record<string, unknown> }) => {
      try {
        const scope = callScope(files, requestContext);
        // A paused room refuses the call without a card (file-hooks.ts).
        if (isQuarantined(scope.roomRoot)) return false;
        const target = await targetIn(scope, args, files.reach());
        return needsApproval(tool, target) && await waived(files, scope, tool, target, args) === undefined;
      } catch (error) { files.log({ event: "workspace-approval-check-failed", agentId: files.agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" }); return true; }
    },
  });
  const F = WORKSPACE_TOOLS.FILESYSTEM;
  const own: { workspace?: Workspace } = {};
  const tools: WorkspaceToolsConfig = {
    hooks: hooks(files, own, facts),
    [F.READ_FILE]: { ...enabled, mediaTypes: false }, [F.LIST_FILES]: enabled, [F.FILE_STAT]: enabled, [F.GREP]: enabled,
    [F.WRITE_FILE]: approval(F.WRITE_FILE), [F.EDIT_FILE]: approval(F.EDIT_FILE), [F.MKDIR]: approval(F.MKDIR), [F.DELETE]: approval(F.DELETE),
    [F.AST_EDIT]: { enabled: false }, [F.APPLY_PATCH]: { enabled: false },
    ...commandToolsConfig(files),
  };
  const sandbox = commandSandbox(files);
  own.workspace = new Workspace({
    id: `files-${files.agentId}`, name: "Agent files", ...skills, tools, ...(sandbox === undefined ? {} : { sandbox }),
    filesystem: async ({ requestContext }) => {
      const scope = callScope(files, requestContext);
      // Opened by every run of the thread, so the retention sweep never takes a folder in use (sweep.ts).
      const turn = turnTools(files, requestContext);
      const opened = await threadFiles(scope, files.reach(), turn.connectors, turn.reach, turn.threadApprovals);
      // A paused room is left exactly as its box left it: not even its folder's time changes.
      if (!isQuarantined(scope.roomRoot)) await touch(scope.thread);
      return opened;
    },
  });
  return own.workspace;
}
