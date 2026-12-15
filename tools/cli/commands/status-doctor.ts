import type { SandboxReadiness } from "../../../service/token-agent/self-check-db.ts";
import type { Context } from "../catalogue.ts";
import type { Answer } from "../output.ts";
import { driverOf, step } from "../shared.ts";

function egressEvidence(sandbox: SandboxReadiness): string {
  const ceiling = sandbox.internetCeiling;
  if (ceiling === "none") return "egress disabled · internet ceiling none";
  if (sandbox.egress === true && ceiling !== undefined) return `egress available · internet ceiling ${ceiling}`;
  if (sandbox.egress === false) {
    return ceiling === undefined ? "egress unavailable · internet ceiling unknown" : `egress unavailable · internet ceiling ${ceiling}`;
  }
  return ceiling === undefined ? "egress unknown" : `egress unknown · internet ceiling ${ceiling}`;
}

function browserIsolationEvidence(sandbox: SandboxReadiness): string {
  if (sandbox.browser === false) return "browser unavailable or disabled";
  switch (sandbox.browserOnlineIsolationState) {
    case undefined:
    case "unknown":
      return "browser online isolation unknown";
    case "online-isolation":
      return "browser online isolation unavailable · reason online-isolation";
    case "container-opt-in":
      return "browser online isolation container-opt-in";
    case "gvisor":
      return sandbox.isolation === "gvisor"
        ? "browser online isolation gvisor"
        : "browser online isolation gvisor · runsc listed (unprobed)";
  }
}

/**
 * Whether the engine beside this CLI can run commands in a box (ADR 0071), from the same signed doctor call the
 * engine's self-check makes. The answer carries fixed fields only: the isolation level, the runner's reason, whether
 * the workspace is its own bounded mount, and the runner's bounded egress and browser online isolation status. Never
 * a path, a container id, a digest, a raw setting value or the secret.
 */
export async function run(context: Context): Promise<Answer> {
  const check = await step(driverOf(context), "sandboxDoctor")();
  if (check === undefined) {
    return { state: "ATTENTION", answer: `Commands in a box are not set up on ${context.where}: TOKEN_AGENT_SANDBOX_URL is unset`, evidence: ["sandbox-runner not-configured"] };
  }
  const sandbox: SandboxReadiness = check.sandbox ?? {};
  const known = (name: string, value: boolean | undefined) => value === undefined ? [] : [`${name} ${value ? "yes" : "no"}`];
  const reported = sandbox.isolation === undefined ? [] : [egressEvidence(sandbox), browserIsolationEvidence(sandbox)];
  const evidence = [
    `isolation ${sandbox.isolation ?? "unknown"}${sandbox.doctorReason === undefined ? "" : ` · reason ${sandbox.doctorReason}`}`,
    ...known("runtime fingerprint ok", sandbox.runtimeFingerprintOk),
    ...known("workspace on its own mount", sandbox.workspaceMountOk),
    ...known("workspace size-bounded", sandbox.workspaceQuotaBacked),
    ...reported,
  ];
  if (check.status === "ok") {
    // A ready runner that still reports a check as false is not taken at its word.
    if ([sandbox.runtimeFingerprintOk, sandbox.workspaceMountOk, sandbox.workspaceQuotaBacked].includes(false)) {
      return { state: "ATTENTION", answer: `The sandbox runner says it is ready on ${context.where}, but reports a check that is not ok`, evidence };
    }
    return { state: "OK", answer: `The sandbox runner is ready on ${context.where} (${sandbox.isolation ?? "unknown"} isolation)`, evidence };
  }
  // No report arrived: the runner is away, its answer was not signed with the shared secret, or it did not answer in time.
  if (sandbox.isolation === undefined) return { state: "ERROR", answer: `The sandbox runner did not answer on ${context.where} (${sandbox.doctorReason ?? "runner-failed"})`, evidence };
  return { state: "BLOCKED", answer: `The sandbox runner on ${context.where} is not ready (${sandbox.doctorReason ?? "runner-failed"})`, evidence };
}
