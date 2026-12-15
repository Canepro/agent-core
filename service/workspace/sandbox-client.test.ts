import { describe, expect, it } from "vitest";
import { type ExecRequest, type ExecResult, RunnerError, runnerReasons } from "../sandbox-runner/protocol.ts";
import type { RpcClient } from "../sandbox-runner/rpc-client.ts";
import { commandOutput, RunnerSandbox, runChecked, runnerLine } from "./sandbox-client.ts";
import { untrustedNote } from "./visible.ts";

// The engine's command box (ADR 0071) against a stand-in for the runner's signed client: Mastra's own execute step
// never runs a command, only the request a call's hook checked is sent, and what the model gets is built here.

const request: ExecRequest = { conversation: { agentId: "agent-1", roomId: "room-1", threadId: "thread-1" }, command: "ls", files: false, cwd: "/tmp", timeoutSeconds: 5 };
const client = (answer: () => Promise<ExecResult>) => {
  const seen: { request: ExecRequest; signal: AbortSignal | undefined }[] = [];
  const rpc: RpcClient = { exec: (one, signal) => { seen.push({ request: one, signal }); return answer(); }, render: () => Promise.reject(new Error("unused")), doctor: () => Promise.reject(new Error("unused")), run: () => Promise.reject(new Error("unused")), settle: () => Promise.reject(new Error("unused")), health: () => Promise.resolve(true), revoke: () => Promise.reject(new Error("unused")) };
  return { rpc, seen };
};

describe("the engine's command box", () => {
  it("refuses Mastra's own execute step, sends only the checked request with its abort signal, and hands back scrubbed output as untrusted data", async () => {
    const { rpc, seen } = client(() => Promise.resolve({ exitCode: 3, timedOut: false, stdout: "/srv/synthetic-root/x", stderr: "e", truncated: true, durationMs: 7 }));
    await expect(new RunnerSandbox(() => "").executeCommand()).rejects.toThrow("The command was not checked before it ran, so nothing ran.");
    const abort = new AbortController();
    const result = await runChecked(rpc, request, abort.signal);
    expect(seen).toEqual([{ request, signal: abort.signal }]);
    const output = JSON.parse(await commandOutput(result, (text) => text.replace("/srv/synthetic-root", "<workspace>"), "approved-by-click")) as unknown;
    expect(output).toEqual({
      source: "workspace", untrusted: true, note: untrustedNote, approval: "approved-by-click",
      content: { exitCode: 3, timedOut: false, stdout: "<workspace>/x", stderr: "e", cut: "Output was cut at the runner's limit." },
    });
  });

  it("turns a runner failure into its one fixed line, and anything else into the runner failing", async () => {
    const busy = await runChecked(client(() => Promise.reject(new RunnerError("capacity"))).rpc, request, undefined);
    const odd = await runChecked(client(() => Promise.reject(new Error("synthetic"))).rpc, request, undefined);
    expect([await commandOutput(busy, (text) => text, undefined), await commandOutput(odd, (text) => text, undefined)])
      .toEqual(["The command runner is busy right now. Try again shortly.", "The command could not be run."]);
    // Each reason ADR 0081 names keeps its own line, so C5 can tell policy-stale from a failed runner.
    const named = [
      "internet-not-available", "policy-invalid", "policy-stale", "runner-restarted", "egress-busy", "egress-teardown-failed",
      "egress-image-missing", "lease-too-short", "allowance-used",
    ] as const;
    const lines = named.map((reason) => runnerLine(new RunnerError(reason)));
    expect(new Set([...runnerReasons.map((reason) => runnerLine(new RunnerError(reason))), ...lines]).size).toBe(runnerReasons.length);
    expect(lines).not.toContain(runnerLine(new RunnerError("runner-failed")));
  });
});
