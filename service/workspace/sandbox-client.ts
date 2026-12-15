import type { RequestContext } from "@mastra/core/request-context";
import { type CommandResult, MastraSandbox } from "@mastra/core/workspace";
import { type ExecRequest, type ExecResult, RunnerError, type RunnerReason, type RunExecRequest } from "../sandbox-runner/protocol.ts";
import type { RpcClient } from "../sandbox-runner/rpc-client.ts";
import { inHeavySlot } from "../tools/source-text.ts";
import type { ApprovalFact } from "./call.ts";
import { untrusted } from "./visible.ts";

// The engine's command box (ADR 0071). It runs nothing on this host: every command goes to the separate
// sandbox-runner over its signed client (rpc-client.ts), which imports no Docker client. Mastra lists its
// execute_command tool only for a workspace whose sandbox can execute, so RunnerSandbox is that sandbox, but Mastra's
// own execute step never runs a command: the call's hook (commands.ts) checks the call, sends exactly the request it
// checked (runChecked) and hands Mastra the finished result, so neither Mastra's pipeline rewrite nor its browser
// intercept can change what runs or drift from what was approved. Output comes back scrubbed of secret shapes and the
// workspace root and wrapped as untrusted data before Mastra sees it. A runner failure is one fixed line per reason.

const reasonLines: Readonly<Record<RunnerReason, string>> = {
  timeout: "The command runner did not answer in time, so the command's result is unknown.",
  transport: "The command runner cannot be reached right now, so nothing ran.",
  auth: "The command runner's answer could not be verified, so its result is not shown.",
  capacity: "The command runner is busy right now. Try again shortly.",
  "isolation-unavailable": "Commands are unavailable right now: the runner's isolation is not ready.",
  "runner-failed": "The command could not be run.",
  "cleanup-unconfirmed": "The command runner could not confirm the command's box was removed, so its result is unknown.",
  "internet-not-available": "The command needs internet access this server's command runner does not give, so nothing ran.",
  "policy-invalid": "The command's internet settings did not check out, so nothing ran.",
  // C5 treats policy-stale and runner-restarted as a policy change: close cards, void consent, read the doctor again.
  "policy-stale": "This command's internet settings changed since it was approved, so nothing ran. Ask again.",
  "runner-restarted": "The command runner restarted since this command was set up, so nothing ran. Ask again.",
  "internet-revoke-pending": "This agent's internet access is changing. Commands will work again once that finishes.",
  "egress-busy": "The command runner's internet access is busy right now, so nothing ran. Try again shortly.",
  "egress-teardown-failed": "The command runner could not close an earlier internet connection, so nothing ran.",
  "egress-image-missing": "The command runner's internet proxy is not installed, so nothing ran.",
  "lease-too-short": "The command would outlast this conversation's internet access, so nothing ran.",
  "allowance-used": "This conversation has used its internet allowance for now, so nothing ran.",
  "box-not-admitted": "Commands are unavailable right now: the cluster's admission policy refuses the command box, so nothing ran.",
  "runner-node-mismatch": "Commands are unavailable right now: the command runner is moving to the files' node, so nothing ran. Try again shortly.",
  "k8s-token-unreadable": "Commands are unavailable right now: the command runner cannot read its cluster credential, so nothing ran.",
};
/** A `pvc` run whose box may still be running: its room is paused (run-quarantine.ts). Never offers a retry. */
export const stopUnconfirmedLine = "The command may still be running; its result is unknown. This room's files are paused until it is confirmed stopped. It will not be run again.";
/** A `pvc` run whose box started and is confirmed stopped, with no clean result. */
export const mayHaveRunLine = "The command may have run and its result is unknown. It will not be run again.";
/** A `pvc` run the engine fenced before any box started, on an answer it could not confirm. */
export const notStartedLine = "The command runner's answer could not be confirmed, but the command did not start and will not run.";
/** A `pvc` run whose output files could not be read as regular files. */
export const outputUnreadableLine = "The command ran, but its output could not be read, so it is not shown.";
/** Any file tool, command or pull in a paused room. */
export const pausedLine = "Refused: this room's files are paused until a command that may still be running is confirmed stopped.";
const uncheckedLine = "The command was not checked before it ran, so nothing ran.";
const busyLine = "The command ran, but its output could not be checked right now, so it is not shown.";

/** A runner failure's fixed line for the model. */
export const runnerLine = (error: RunnerError): string => reasonLines[error.reason];

export class RunnerSandbox extends MastraSandbox {
  readonly id = "agent-core-command-box";
  readonly name = "Command box";
  readonly provider = "sandbox-runner";
  status: MastraSandbox["status"] = "pending";
  readonly #instructions: (requestContext: RequestContext | undefined) => string;

  constructor(instructions: (requestContext: RequestContext | undefined) => string) {
    super({ name: "Command box" });
    this.#instructions = instructions;
  }

  // Nothing to start here: the runner is its own service, checked by its own doctor.
  override start(): Promise<void> { return Promise.resolve(); }

  /** How this agent's commands see its files, for the run's instructions (commands.ts). */
  override getInstructions(opts?: { requestContext?: RequestContext }): string {
    return this.#instructions(opts?.requestContext);
  }

  /** Never reached through the hook, which answers every call itself; anything else is refused. */
  override executeCommand(): Promise<CommandResult> {
    return Promise.reject(new Error(uncheckedLine));
  }
}

/** One checked request sent to the runner: its answer, or its failure as one fixed reason. */
export async function runChecked(client: RpcClient, request: ExecRequest | RunExecRequest, signal: AbortSignal | undefined): Promise<ExecResult | RunnerError> {
  try {
    return await ("runId" in request ? client.run(request, signal) : client.exec(request, signal));
  } catch (error) {
    return error instanceof RunnerError ? error : new RunnerError("runner-failed");
  }
}

/** What the model gets for a command: a fixed line for a failure, else its scrubbed output as untrusted data, as JSON text. */
export async function commandOutput(result: ExecResult | RunnerError, scrub: (text: string) => string, approval: ApprovalFact | undefined): Promise<string> {
  if (result instanceof RunnerError) return runnerLine(result);
  let stdout: string, stderr: string;
  try {
    // A large output's whole-text scrub takes the service's one heavy slot (source-text.ts), or is refused while busy.
    stdout = await inHeavySlot(result.stdout, () => scrub(result.stdout));
    stderr = await inHeavySlot(result.stderr, () => scrub(result.stderr));
  } catch {
    return busyLine;
  }
  const content = {
    exitCode: result.exitCode, timedOut: result.timedOut, stdout, stderr, ...(result.truncated ? { cut: "Output was cut at the runner's limit." } : {}),
    ...(result.outputIncomplete === true ? { incomplete: "Output could not all be saved, so it may be incomplete." } : {}),
  };
  return JSON.stringify({ ...untrusted(content), ...(approval === undefined ? {} : { approval }) });
}
