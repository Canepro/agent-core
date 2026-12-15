import { access, constants, readFile } from "node:fs/promises";
import { SettingError } from "../setting-error.ts";
import type { DockerTransport } from "./docker-http.ts";
import {
  type BrowserOnlineIsolation, browserOnlineIsolationState, type DoctorReport, type HostCapabilities, type IsolationLevel,
  isolationLevels, RunnerError, type RunnerReason,
} from "./protocol.ts";
import { type WorkspaceMount, workspaceMount } from "./workspace-mount.ts";

export { type DoctorReport, type HostCapabilities, type IsolationLevel, isolationLevels, RunnerError, type RunnerReason, runnerReasons } from "./protocol.ts";

// The isolation level an operator picks for every box on one install (SANDBOX_RUNNER_ISOLATION). "container" is the
// hardened Docker container and needs a daemon that answers and enforces seccomp (its /info names `name=seccomp`
// without `profile=unconfined`). "gvisor" runs the same hardened box on Docker's `runsc` runtime and needs a daemon
// that answers and lists `runsc`. Under both, every box checks its runtime from inside before its command runs
// (fingerprint.ts), so a `runsc` that is really runc is refused, never run as a plain container. "microvm" (a
// KVM-backed sandbox) is accepted so an operator can name it, but the runner refuses every box under it, even on a
// host with /dev/kvm. Each level also needs a workspace root on its own size-bounded or quota-backed mount, apart
// from `/` and Docker's data root, unless the operator opted out for a test host
// (SANDBOX_RUNNER_ALLOW_UNBOUNDED_WORKSPACE).

export const isolationSetting = "SANDBOX_RUNNER_ISOLATION";
export const browserOnlineIsolationSetting = "SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION";

/**
 * Effective isolation level for online browser sessions: gVisor by default, or container only on explicit opt-in
 * under container isolation (matching browser-session.ts). Absent without a browser or under microvm.
 */
export function browserOnlineIsolation(config: Pick<DoctorConfig, "isolation" | "browser">): BrowserOnlineIsolation | undefined {
  if (config.browser === undefined || config.isolation === "microvm") return undefined;
  return config.browser.onlineIsolation === "container" ? config.isolation : "gvisor";
}

/** Unset or empty means "container". Anything else unknown fails startup without repeating the value. */
export function parseIsolation(raw: string | undefined): IsolationLevel {
  const value = raw?.trim() ?? "";
  if (value === "") return "container";
  const level = isolationLevels.find((candidate) => candidate === value);
  if (level === undefined) throw new SettingError([isolationSetting], `setting-invalid: ${isolationSetting}`);
  return level;
}

export interface HostProbe {
  kvm(): Promise<boolean>;
  /** How the workspace root is mounted, from this process's own mount table. */
  workspace(root: string): Promise<WorkspaceMount>;
}

/** The host's own answers: whether /dev/kvm exists and this process may open it, and its /proc/self/mountinfo. */
export const deviceProbe: HostProbe = {
  kvm: () => access("/dev/kvm", constants.R_OK | constants.W_OK).then(() => true, () => false),
  workspace: (root) => readFile("/proc/self/mountinfo", "utf8").then((text) => workspaceMount(text, root), () => ({ mountOk: false, quotaBacked: false })),
};

/** Whether Docker's security options enforce seccomp: `name=seccomp` present and its profile not `unconfined`. */
export function seccompEnforced(securityOptions: readonly string[]): boolean {
  return securityOptions.some((option) => {
    const parts = option.split(",");
    return parts.includes("name=seccomp") && !parts.includes("profile=unconfined");
  });
}

export async function probeHost(docker: DockerTransport, host: Pick<HostProbe, "kvm">): Promise<HostCapabilities> {
  const info = await docker.info().catch(() => undefined);
  return {
    docker: info !== undefined, runsc: info?.runtimes.includes("runsc") ?? false, kvm: await host.kvm(),
    seccomp: info !== undefined && seccompEnforced(info.securityOptions),
  };
}

/**
 * Refuses unless the configured level can run a box now. "microvm" has no driver and is refused before the host is
 * asked anything, so no answer about /dev/kvm can turn into a fallback to "container". With a probe, a daemon that
 * does not answer is a transport failure; "container" without seccomp and "gvisor" without `runsc` are refused as
 * unavailable.
 */
export async function assertIsolationAvailable(level: IsolationLevel, probe?: () => Promise<HostCapabilities>): Promise<void> {
  if (level === "microvm") throw new RunnerError("isolation-unavailable");
  if (probe === undefined) return;
  const host = await probe();
  if (!host.docker) throw new RunnerError("transport");
  if (level === "container" ? !host.seccomp : !host.runsc) throw new RunnerError("isolation-unavailable");
}

/** The workspace admission: true when the root is on its own bounded mount, or there is none, or the operator opted out. */
export const workspaceAdmitted = (mount: WorkspaceMount | undefined, allowUnbounded: boolean): boolean =>
  mount === undefined || allowUnbounded || (mount.mountOk && mount.quotaBacked);

function browserOnlineDiagnosis(level: "container" | "gvisor", host: HostCapabilities, browser: { onlineIsolation: BrowserOnlineIsolation }): string {
  const effective = browserOnlineIsolation({ isolation: level, browser });
  const state = browserOnlineIsolationState({ browserOnlineIsolation: effective, docker: host.docker, runsc: host.runsc });
  if (state === "container-opt-in") {
    return ` Online browser sessions use container isolation by explicit opt-in (${browserOnlineIsolationSetting}=container): Chromium shares the host kernel without gVisor and does not require runsc.`;
  }
  if (state === "online-isolation") {
    return ` Online browser sessions require gVisor (${browserOnlineIsolationSetting}=gvisor), but the Docker daemon has no runsc runtime, so online browser opens are refused with online-isolation unless runsc is installed or ${browserOnlineIsolationSetting}=container is set.`;
  }
  if (level === "container") {
    return ` Online browser sessions require gVisor (${browserOnlineIsolationSetting}=gvisor); Docker lists runsc, which is not runtime-probed under container isolation and does not alone prove online browser readiness.`;
  }
  return browser.onlineIsolation === "container"
    ? ` Online browser sessions use gVisor because runner isolation is gvisor even with ${browserOnlineIsolationSetting}=container.`
    : ` Online browser sessions use gVisor (${browserOnlineIsolationSetting}=gvisor).`;
}

function diagnose(
  level: IsolationLevel, host: HostCapabilities, mount: WorkspaceMount | undefined,
  allowUnbounded: boolean, runtime: boolean | "failed" | undefined,
  browser?: { onlineIsolation: BrowserOnlineIsolation },
): string {
  if (level === "microvm") {
    return `MicroVM isolation is selected. /dev/kvm is ${host.kvm ? "present" : "absent"} on this host, but this release has no microVM driver, so the runner refuses to start boxes rather than run them as plain containers.`;
  }
  const name = level === "gvisor" ? "gVisor isolation" : "Container isolation";
  if (!host.docker) return `${name} is selected, but the Docker daemon did not answer, so the runner cannot start boxes.`;
  if (level === "gvisor" && !host.runsc) return "gVisor isolation is selected, but the Docker daemon has no runsc runtime, so the runner refuses to start boxes rather than run them as plain containers.";
  if (level === "container" && !host.seccomp) return "Container isolation is selected, but the Docker daemon does not enforce a seccomp profile, so the runner refuses to start boxes.";
  if (!workspaceAdmitted(mount, allowUnbounded)) {
    return `${name} is selected, but the workspace folder is not on its own size-bounded or quota-backed mount apart from the root filesystem and Docker's data, so the runner refuses to start boxes.`;
  }
  if (runtime === false) {
    return `${name} is selected, but a probe box did not show that runtime from inside, so the runner refuses to start boxes rather than run them on another runtime.`;
  }
  if (runtime === "failed") return `${name} is selected, but a probe box could not run with the configured box image, so the runner cannot start boxes.`;
  const base = level === "gvisor"
    ? "gVisor isolation is selected and Docker offers runsc: boxes run as hardened containers with no network on gVisor's own kernel."
    : "Container isolation is selected and Docker answers with seccomp enforced: boxes run as hardened containers with no network.";
  return browser === undefined ? base : base + browserOnlineDiagnosis(level, host, browser);
}

export interface DoctorConfig {
  isolation: IsolationLevel;
  workspaceRoot?: string | undefined;
  allowUnboundedWorkspace?: boolean | undefined;
  browser?: { onlineIsolation: BrowserOnlineIsolation } | undefined;
}

/**
 * The doctor's report. `runtime`, when given, says whether a probe box showed the promised runtime from inside; it is
 * asked only once the host's own checks pass. False makes the report not ready, and so does a probe box that could
 * not run at all (that failure's reason, with no `runtimeFingerprintOk`).
 */
export async function runDoctor(config: DoctorConfig, docker: DockerTransport, host: HostProbe, runtime?: () => Promise<boolean>): Promise<DoctorReport> {
  const capabilities = await probeHost(docker, host);
  const allowUnbounded = config.allowUnboundedWorkspace === true;
  const mount = config.workspaceRoot === undefined ? undefined : await host.workspace(config.workspaceRoot);
  const facts: Omit<DoctorReport, "ready" | "reason" | "diagnosis"> = {
    isolation: config.isolation, ...capabilities, ...(mount === undefined ? {} : { workspaceMountOk: mount.mountOk, workspaceQuotaBacked: mount.quotaBacked }),
  };
  let reason: RunnerReason | undefined;
  try {
    await assertIsolationAvailable(config.isolation, () => Promise.resolve(capabilities));
    if (!workspaceAdmitted(mount, allowUnbounded)) reason = "isolation-unavailable";
  } catch (error) {
    reason = error instanceof RunnerError ? error.reason : "runner-failed";
  }
  let probed: boolean | "failed" | undefined;
  if (reason === undefined && runtime !== undefined) {
    try {
      probed = facts.runtimeFingerprintOk = await runtime();
      if (!probed) reason = "isolation-unavailable";
    } catch (error) {
      probed = "failed";
      reason = error instanceof RunnerError ? error.reason : "runner-failed";
    }
  }
  const diagnosis = diagnose(config.isolation, capabilities, mount, allowUnbounded, probed, config.browser);
  return reason === undefined ? { ...facts, ready: true, diagnosis } : { ...facts, ready: false, reason, diagnosis };
}
