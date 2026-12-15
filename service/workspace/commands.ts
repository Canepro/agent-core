import { join, posix, relative } from "node:path";
import { commandWords, turnTools } from "./tool-words.ts";
import { WORKSPACE_TOOLS, type WorkspaceToolHooks, type WorkspaceToolsConfig } from "@mastra/core/workspace";
import { classifyError } from "../failures.ts";
import { type ExecRequest, type ExecResult, type RunExecRequest, RunnerError } from "../sandbox-runner/protocol.ts";
import type { CommandWhere } from "../token-agent/command-blocks.ts";
import { commandInternet, dispatchOnline, type Online } from "./command-off.ts";
import { commandSubject, commandTool, offlineCommandKey } from "./command-subject.ts";
import { isQuarantined, lockFolder } from "./locks.ts";
import { ensureDir, folderUse, hostReadPrefix, roomKey, threadKey } from "./paths.ts";
import { createRun, fenceRun, retireRun, type RunDir } from "./run-dirs.ts";
import { restoreRoom } from "./run-quarantine.ts";
import { roomRelative } from "./shown-path.ts";
import {
  commandOutput, mayHaveRunLine, notStartedLine, outputUnreadableLine, pausedLine, RunnerSandbox, runChecked, runnerLine, stopUnconfirmedLine,
} from "./sandbox-client.ts";
import { matchStanding } from "./standing.ts";
import type { WorkspaceActionStore } from "./store.ts";
import { argsSha256 } from "./subject.ts";
import { workspaceScrub } from "./visible.ts";
import {
  bounded, callScope, commandsOn, type Context, factOf, type HookContext, logAction, noteAction, replayRefused, type Scope,
  targetIn, type Waived, waiverBlocked, withWaiver, WorkspaceCallFailed, type WorkspaceParts,
} from "./call.ts";

// Commands in a box (ADR 0071): the hooks around Mastra's execute_command. Before any card, a command is refused with
// one plain line, and no card, when commands are off for this agent or room, its arguments are not a command the box
// runs, its folder is outside this thread's files and the room's, the room's files are over their limits, or the runner
// does not answer. Then, under the room's lock (so no host file write and no other command of this room runs beside
// it), it runs only as its card approved it, once, or under the policy or a standing `computer` approval checked again
// now, never for an agent that carries a connector. The hook sends exactly the request it checked, the room's remaining
// bytes as its file-size limit, and answers the call itself (sandbox-client.ts). Afterwards the thread's folder is
// made safe again (sanitize.ts), and one row (subject_kind 'command', its command line scrubbed and cut) and one log
// line record it. The command runs with no credential, so nothing here writes the access ledger (ADR 0047).
// In `pvc` mode (ADR 0080) the command goes to the runner as a run directory's id (run-dirs.ts). Afterwards the engine
// fences the run, and only a box confirmed stopped, or one that never started, lets the room be made safe again and
// the run retired; otherwise the room is paused until the runner settles it (run-quarantine.ts).

const S = WORKSPACE_TOOLS.SANDBOX;
const offLine = "Refused: running commands is turned off for this agent in this room.";
const invalidLine = "Refused: that is not a command the box can run. Give one shell command line, no background run.";
const folderLine = "Refused: that folder is outside this thread's files and this room's folder. Use the file tools' paths, such as `notes` or `../_room`.";
const timeoutLine = (seconds: number): string => `Refused: a command may run for at most ${String(seconds)} seconds.`;
const quotaLine = "Refused: this room's files have reached their storage limit. Delete files first.";
const unreadableLine = "Refused: this room's files could not all be read to check their storage limit, so nothing ran.";
const unavailableLine = "Refused: the command runner cannot be reached right now, so nothing ran.";

/** Where one command runs: its box folders, its folder in the box, and how its card and row name them. */
export interface CommandPlace { online?: Online; files: ExecRequest["files"]; cwd: string; where: CommandWhere; roomFiles: boolean; targetPath: string; scope: "scratch" | "thread" | "room" }

/**
 * The folders a command's box gets from the agent's reach now, and its folder there from `cwd` as the file tools read
 * a path: none in reach, a scratch folder only; the thread's, its folder writable at /workspace; and the room's too,
 * read-only at /workspace/_room. Undefined when `cwd` points anywhere else.
 */
export async function commandPlace(parts: WorkspaceParts, scope: { conversation: { roomId: string; threadId: string }; thread: string; room: string }, args: Record<string, unknown>, runId: string, execute = false): Promise<CommandPlace | undefined> {
  const online = await commandInternet(parts, { key: runId + ":" + argsSha256(commandTool, args), execute });
  const reach = online ? "none" : parts.reach(), cwd = args["cwd"];
  if (reach === "none") return cwd === undefined || cwd === null ? { ...online && { online }, files: false, cwd: "/tmp", where: { kind: "scratch" }, roomFiles: false, targetPath: "", scope: "scratch" } : undefined;
  const target = await targetIn(scope, { cwd: cwd ?? "." }, reach, "cwd");
  if (target.scope === "refused") return undefined;
  const { roomId, threadId } = scope.conversation;
  const files = { room: [parts.agentId, roomKey(roomId)] as const, thread: threadKey(roomId, threadId), includeRoom: reach === "room" };
  const path = target.scope === "room" ? roomRelative(target.relativePath) : target.relativePath;
  return { files, cwd: posix.join("/workspace", target.relativePath), where: { kind: target.scope, path }, roomFiles: reach === "room", targetPath: target.relativePath, scope: target.scope };
}

/** A command line as its row keeps it: scrubbed, no control or bidi character, at most 512 characters. */
export const auditLine = (root: string, command: string): string => Array.from(workspaceScrub(root).text(command).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ")).slice(0, 512).join("");

type Outcome = Parameters<WorkspaceActionStore["finish"]>[1];
type Checked = { ok: true; argsSha256: string; args: Record<string, unknown>; place: CommandPlace; headroom: number } | { ok: false; argsSha256: string; reason: string; outcome: Outcome; line: string };

/** Every check a command passes before any card and again right before it runs: the policy, the call, its folder, the room's limits and the runner. */
async function check(parts: WorkspaceParts, scope: Scope, input: unknown, phase: "check" | "execute", context: Context): Promise<Checked> {
  const canonical = commandSubject.canonical({ toolName: commandTool, args: input });
  const digest = canonical.ok ? canonical.argsSha256 : argsSha256(commandTool, input);
  const refuse = (reason: string, line: string, outcome: Outcome = "refused"): Checked => ({ ok: false, argsSha256: digest, reason, outcome, line });
  const commands = parts.commands;
  if (commands === undefined || !commandsOn(parts, scope.conversation.roomId)) return refuse("commands-off", offLine);
  if (isQuarantined(scope.roomRoot)) return refuse("room-paused", pausedLine, "unavailable");
  if (!canonical.ok) return refuse(canonical.reason, invalidLine);
  const timeout = canonical.args["timeout"];
  if (typeof timeout === "number" && timeout > commands.settings.timeoutSeconds) return refuse("command-timeout-invalid", timeoutLine(commands.settings.timeoutSeconds));
  // Never switch between the temporary box and saved files underneath an already prepared answer.
  const { internet, reach } = turnTools(parts, context);
  if (internet.reason === "runner-unavailable") {
    return refuse("runner-unavailable", "The runner has not confirmed internet access for this answer. Nothing ran. Try again shortly.", "unavailable");
  }
  let place: CommandPlace | undefined;
  try { place = await commandPlace(parts, scope, canonical.args, scope.runId, phase === "execute"); } catch (error) {
    if (error instanceof RunnerError) return refuse(error.reason, runnerLine(error), "unavailable");
    throw error;
  }
  if (internet.effective === "none" && (place ? !place.online && commandKey(place) !== offlineCommandKey(reach) : parts.reach() !== reach)) {
    return refuse("files-changed", "File access changed during this answer. Nothing ran. Ask again in a new message.", "unavailable");
  }
  if (place === undefined) return refuse("command-cwd-invalid", folderLine, "path-refused");
  if (internet.reason === "internet-revoke-pending") return refuse(internet.reason, runnerLine(new RunnerError(internet.reason)), "unavailable");
  if (internet.effective !== (place.online?.egress.policy.mode ?? "none")) {
    return refuse("internet-changed", "Internet access changed during this answer. Nothing ran. Ask again in a new message.", "unavailable");
  }
  let headroom = parts.settings.maxBytes;
  if (place.files !== false) {
    const use = await folderUse(scope.roomRoot).catch(() => undefined);
    if (use === undefined) return refuse("quota-unreadable", unreadableLine, "quota-unreadable");
    if (use.bytes >= parts.settings.maxBytes || use.inodes >= parts.settings.maxInodes) return refuse("quota-exceeded", quotaLine, "quota-exceeded");
    headroom = parts.settings.maxBytes - use.bytes;
  }
  if (!await commands.client.health()) return refuse("runner-unavailable", unavailableLine, "unavailable");
  return { ok: true, argsSha256: commandDigest(digest, place), args: canonical.args, place, headroom };
}

export const commandKey = (place: CommandPlace) =>
  place.online?.subjectKey ?? offlineCommandKey(place.files === false ? "none" : place.roomFiles ? "room" : "thread");

export const commandDigest = (digest: string, place: CommandPlace) =>
  argsSha256(commandTool, { digest, cwd: place.cwd, policy: commandKey(place) });

/** Why a command may skip its card now: the policy, or a standing `computer` approval its policy still honours; never with a connector or a tainted answer. */
async function waived(parts: WorkspaceParts, scope: Scope, place: CommandPlace): Promise<Waived | undefined> {
  if (waiverBlocked(parts)) return undefined;
  const policy = parts.approvalPolicy();
  if (!place.online && policy.computer === "allow") return { decision: "policy" };
  if (parts.standingHeld?.() === true) return undefined;
  const { roomId, threadId } = scope.conversation;
  const standingApprovalId = await matchStanding(parts.actions, commandSubject, { toolName: commandTool, targetPath: "", subjectKey: commandKey(place) }, { agentId: parts.agentId, roomId, threadId, requesterUserId: scope.userId, policy });
  return standingApprovalId === undefined ? undefined : { decision: "standing", standingApprovalId };
}

interface Base { toolCallId: string; toolName: string; targetPath: string; argsSha256: string; subjectKind: "command" }
interface Call { base: Base; actionId: string | undefined; waiver: Waived | undefined; place: CommandPlace; line: string }

/** The call's row (its approved card's, or one of its own) and its log line. */
async function recordCall(parts: WorkspaceParts, scope: Scope, call: Call, outcome: Outcome, ran: ExecResult | undefined): Promise<void> {
  const command = { commandLine: call.line, ...(ran === undefined ? {} : { exitCode: ran.exitCode, durationMs: Math.round(ran.durationMs), outputBytes: Buffer.byteLength(ran.stdout) + Buffer.byteLength(ran.stderr), timedOut: ran.timedOut }) };
  if (call.actionId === undefined) await noteAction(parts, scope, withWaiver({ ...call.base, command }, call.waiver), call.place.scope, outcome, call.waiver?.decision);
  else {
    await parts.actions.finish(call.actionId, outcome, undefined, undefined, command);
    logAction(parts, scope, { ...call.base, command }, call.actionId, call.place.scope, "approved", outcome);
  }
}

/**
 * After the box is gone, under the room's lock still: the thread's folder made safe again before anything reads it,
 * the room's limits checked again, then the call's row and log line, and what the model gets (`line` when it is fixed).
 */
async function settle(parts: WorkspaceParts, scope: Scope, call: Call, result: ExecResult | RunnerError, line?: string): Promise<string> {
  const ran = result instanceof RunnerError ? undefined : result;
  const ids = { agentId: parts.agentId, roomId: scope.conversation.roomId, replyId: scope.replyId };
  if (call.place.files !== false) await restoreRoom(parts.settings, scope.roomRoot, [scope.thread], (line) => { parts.log(line); }, ids, parts.commands?.settings.ioMode === "pvc");
  await recordCall(parts, scope, call, ran === undefined ? "unavailable" : ran.timedOut ? "timed-out" : "ok", ran);
  return line ?? commandOutput(result, workspaceScrub(parts.settings.root).text, ran === undefined ? undefined : factOf(call.actionId, call.waiver));
}

/** A clean `pvc` result with the output its box wrote, read at most to the cap; undefined when a file is not a regular file. */
async function withOutput(run: RunDir, result: ExecResult, maxBytes: number): Promise<ExecResult | undefined> {
  const outDir = join(run.dir, "out");
  const [out, err] = await Promise.all([hostReadPrefix(join(outDir, "stdout"), [outDir], maxBytes), hostReadPrefix(join(outDir, "stderr"), [outDir], maxBytes)]);
  if (out.kind !== "file" || err.kind !== "file") return undefined;
  return { ...result, stdout: out.bytes.toString("utf8"), stderr: err.bytes.toString("utf8"), truncated: result.truncated || out.oversize || err.oversize };
}

async function dispatch(parts: WorkspaceParts, call: Call, request: ExecRequest | RunExecRequest, signal?: AbortSignal) {
  const client = parts.commands?.client;
  if (!client) throw new Error("command-runner-missing");
  const online = call.place.online;
  if (!online) return runChecked(client, request, signal);
  const { egress, incarnation, egressEpoch } = online;
  const result = await dispatchOnline(parts, online, "command", abort => runChecked(client, { ...request, egress, incarnation, egressEpoch },
    signal ? AbortSignal.any([abort, signal]) : abort)).catch(() => new RunnerError("egress-busy"));
  if (result instanceof RunnerError && (result.reason === "policy-stale" || result.reason === "runner-restarted")) {
    await commandInternet(parts, "stale").catch(() => undefined);
  }
  return result;
}

/**
 * One command on the shared files volume (`pvc`), under the room's lock. The run's directory is made, only its id is
 * sent, and whatever comes back the run is fenced first. Then, by who made `claim/started` and whether the runner
 * itself signed its answer:
 * - fenced (no box ever ran or will): retired; the runner's own reason if it signed one, else "did not start".
 * - claimed, signed, and not `cleanup-unconfirmed`: every box is gone. A clean answer shows the output it wrote; a
 *   failure says the command may have run. Retired.
 * - claimed otherwise: the room pauses, untouched, until the runner settles the run.
 */
async function runOnVolume(parts: WorkspaceParts, scope: Scope, call: Call, request: ExecRequest, signal: AbortSignal | undefined): Promise<string> {
  const commands = parts.commands;
  if (commands?.custody === undefined) throw new Error("command-custody-missing");
  const { custody, settings } = commands;
  // The box's read-only room mount point, made here so the files volume never gets one owned by root.
  if (request.files !== false && request.files.includeRoom === true) await ensureDir(join(scope.thread, "_room"));
  let run: RunDir;
  try { run = await createRun(parts.settings.root, relative(parts.settings.root, scope.roomRoot), request.command); } catch { return settle(parts, scope, call, new RunnerError("runner-failed")); }
  // Every field of the request but the command text, egress included: a runner that cannot give a box internet refuses
  // it (`internet-not-available`) rather than running it offline.
  const { conversation, files, cwd, timeoutSeconds, fileBytes, egress, incarnation, egressEpoch } = request;
  return custody.track(run.runId, signal, async (aborted) => {
    const result = await dispatch(parts, call, { conversation, files, cwd, timeoutSeconds, fileBytes, egress, incarnation, egressEpoch, runId: run.runId }, aborted);
    const fence = await fenceRun(run.dir);
    const failed = result instanceof RunnerError ? result : undefined;
    if (fence !== "fenced" && (failed?.verified === false || failed?.reason === "cleanup-unconfirmed")) {
      custody.pause({ runId: run.runId, dir: run.dir, roomRoot: scope.roomRoot, thread: scope.thread, ids: { agentId: parts.agentId, roomId: scope.conversation.roomId }, since: Date.now() });
      parts.log({ event: "workspace-command-quarantined", agentId: parts.agentId, roomId: scope.conversation.roomId, replyId: scope.replyId, reason: "stop-unconfirmed" });
      await recordCall(parts, scope, call, "unavailable", undefined);
      return stopUnconfirmedLine;
    }
    // Output only from a run the engine's own checks call claimed; a `foreign` one is shown as unreadable.
    const shown = fence !== "claimed" || failed !== undefined ? undefined : await withOutput(run, result as ExecResult, settings.maxOutputBytes);
    // The thread is cleaned first and the run's record retired last, so a crash between them still finds the record.
    const line = fence === "fenced" ? await settle(parts, scope, call, failed ?? new RunnerError("runner-failed"), failed?.verified === true ? runnerLine(failed) : notStartedLine)
      : failed !== undefined ? await settle(parts, scope, call, failed, mayHaveRunLine)
      : shown === undefined ? await settle(parts, scope, call, result, outputUnreadableLine) : await settle(parts, scope, call, shown);
    await retireRun(run.dir);
    return line;
  });
}

/**
 * The hooks around Mastra's execute_command. Every call is answered here, Mastra's own execute step never runs: a
 * refusal as one plain line, a command by sending exactly the request checked here to the runner and returning its
 * finished result (sandbox-client.ts commandOutput), which Mastra passes to the model as it is.
 */
export function commandHooks(parts: WorkspaceParts): Required<Pick<WorkspaceToolHooks, "beforeToolCall" | "afterToolCall">> {
  const refusedLog = (scope: Scope, reason: string): void => { parts.log({ event: "workspace-command-refused", agentId: parts.agentId, roomId: scope.conversation.roomId, threadId: scope.conversation.threadId, replyId: scope.replyId, reason }); };
  return {
    async beforeToolCall({ input, context }) {
      let release: (() => void) | undefined;
      try {
        const ctx = context as HookContext;
        const scope = callScope(parts, ctx.requestContext);
        release = await lockFolder(scope.roomRoot);
        const checked = await check(parts, scope, input, "execute", ctx.requestContext);
        const base: Base = { toolCallId: ctx.agent?.toolCallId ?? "", toolName: commandTool, targetPath: checked.ok ? checked.place.targetPath : "", argsSha256: checked.argsSha256, subjectKind: "command" };
        const consumed = await parts.actions.consumeApproved(parts.agentId, scope.runId, base.toolCallId, base.argsSha256);
        if (consumed.status === "refused") replayRefused(parts, scope, "command");
        const actionId = consumed.status === "approved" ? consumed.actionId : undefined;
        if (!checked.ok) {
          refusedLog(scope, checked.reason);
          if (actionId === undefined) await noteAction(parts, scope, base, "thread", checked.outcome);
          else { await parts.actions.finish(actionId, checked.outcome); logAction(parts, scope, base, actionId, "thread", "approved", checked.outcome); }
          return { proceed: false, output: checked.line };
        }
        const waiver = actionId === undefined ? await waived(parts, scope, checked.place) : undefined;
        if (actionId === undefined && waiver === undefined) { await noteAction(parts, scope, base, checked.place.scope, "replay-refused"); replayRefused(parts, scope, "command"); }
        if (checked.place.files !== false) {
          await Promise.all([ensureDir(scope.thread), ...(checked.place.roomFiles ? [ensureDir(scope.room)] : [])]);
          // ADR 0083: load taint for every mounted folder before releasing output, and persist conservative taint
          // on the writable thread folder before starting the box so failures fail closed.
          await parts.taint?.onFileRead(scope.conversation, false);
          if (checked.place.roomFiles) await parts.taint?.onFileRead(scope.conversation, true);
          await parts.taint?.recordFileWrite(scope.conversation, false);
        }
        const { timeout } = checked.args;
        const { conversation } = scope;
        const request: ExecRequest = {
          conversation: { agentId: parts.agentId, roomId: conversation.roomId, threadId: conversation.threadId }, command: String(checked.args["command"]), files: checked.place.files, cwd: checked.place.cwd,
          timeoutSeconds: typeof timeout === "number" ? timeout : parts.commands?.settings.timeoutSeconds, ...(checked.place.files === false ? {} : { fileBytes: Math.max(1, checked.headroom) }),
        };
        const call: Call = { base, actionId, waiver, place: checked.place, line: auditLine(parts.settings.root, request.command) };
        const output = parts.commands?.settings.ioMode === "pvc"
          ? await runOnVolume(parts, scope, call, request, ctx.abortSignal)
          : await settle(parts, scope, call, await dispatch(parts, call, request, ctx.abortSignal));
        return { proceed: false, output };
      } catch (error) {
        throw bounded(error);
      } finally {
        release?.();
      }
    },
    // Reached only if a call ever went on to Mastra's own step, which the sandbox refuses.
    afterToolCall({ error }) {
      if (error !== undefined) throw new WorkspaceCallFailed(error);
      return Promise.resolve();
    },
  };
}

/** Whether the command tool is listed in this run, and whether this call asks first: refused calls never pause, waived ones run. */
export function commandToolsConfig(parts: WorkspaceParts): WorkspaceToolsConfig {
  const on = ({ requestContext }: { requestContext?: Context }) => turnTools(parts, requestContext).commands !== undefined;
  const requireApproval = async ({ args, requestContext }: { args: Record<string, unknown>; requestContext: Record<string, unknown> }): Promise<boolean> => {
    try {
      const scope = callScope(parts, requestContext);
      const checked = await check(parts, scope, args, "check", requestContext);
      return checked.ok && await waived(parts, scope, checked.place) === undefined;
    } catch (error) { parts.log({ event: "workspace-approval-check-failed", agentId: parts.agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" }); return true; }
  };
  return { [S.EXECUTE_COMMAND]: { enabled: on, requireApproval }, [S.GET_PROCESS_OUTPUT]: { enabled: false }, [S.KILL_PROCESS]: { enabled: false } };
}

/** How this run's commands see its files and internet access, for the workspace's instructions; nothing while commands are off here. */
function commandInstructions(parts: WorkspaceParts, requestContext: Context): string {
  const { reach, commands, internet } = turnTools(parts, requestContext);
  return commands ? commandWords(reach, commands, internet) : "";
}

/** The engine's command sandbox for one agent workspace, when the host has a runner. */
export const commandSandbox = (parts: WorkspaceParts): RunnerSandbox | undefined =>
  parts.commands === undefined ? undefined : new RunnerSandbox((requestContext) => commandInstructions(parts, requestContext));
