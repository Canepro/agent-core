import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { writeLog } from "../log-line.ts";
import { admitImage, internetCeiling, readK8sConfig, readRunnerConfig, type RunnerConfig } from "./admission.ts";
import { admitBrowser, browserFacts, browserProbe, browserRenderer } from "./browser.ts";
import { browserOpenMs } from "./browser-protocol.ts";
import { sessionFacts } from "./browser-session.ts";
import { DockerodeTransport } from "./docker-http.ts";
import { BoxDriver, toRunnerError } from "./driver.ts";
import { Egress } from "./egress-lease.ts";
import { dockerEgressPlane, readEgressSettings } from "./egress-network.ts";
import { assertIsolationAvailable, browserOnlineIsolation, deviceProbe, probeHost, runDoctor, workspaceAdmitted } from "./isolation.ts";
import { K8sDriver } from "./k8s-driver.ts";
import { k8sEgressPlane } from "./k8s-egress.ts";
import { K8sError, k8sHttp } from "./k8s-http.ts";
import type { K8sPlace } from "./k8s-spec.ts";
import { RunnerError, type RunnerReason } from "./protocol.ts";
import { SettingError } from "../setting-error.ts";
import { createRpcServer, listenRunner } from "./rpc.ts";
import { readSecret } from "./secret.ts";

// The runner's start, in order, each step failing closed before the next: its settings; its secret; the isolation
// level ("microvm" is refused before the host is asked anything); a Docker daemon that answers and enforces seccomp
// for "container" or lists `runsc` for "gvisor"; a workspace root on its own bounded mount; the box image, from this
// host only; one hardened probe box that must show the promised runtime from inside and then run `true` as the forced
// non-root user; with a browser image, that image from this host only, the staged pages an earlier process left
// behind cleared, and one probe page it must render; then the listener. Nothing is accepted before every step has
// passed. The doctor always says whether the browser is on (`browser: true` or `false`) and, with an image, its build
// date and whether it is old. Before the listener, the egress sweep removes every egress container and network an
// earlier runner under this owner left (ADR 0081 section 10); revoke is always served, and answers 0 with nothing to
// remove. An egress image that is missing or refused leaves offline commands running and online ones refused.

export interface Runner { server: Server; driver: BoxDriver; config: RunnerConfig }
/** A serving runner of either driver, as main.ts stops it. */
export interface Serving { server: Server; driver: { drain(): Promise<number> }; config: RunnerConfig }

interface K8sRunner { driver: K8sDriver; egress: Egress<K8sPlace>; ceiling: ReturnType<typeof internetCeiling> }

/**
 * With `SANDBOX_RUNNER_DRIVER=k8s`: its settings, the API client, the egress lease (ADR 0081 section 11 amendment)
 * and the driver; else undefined (Docker). The cluster pulls the egress image, so it must name its repository.
 */
async function k8sDriver(env: Readonly<Record<string, string | undefined>>, config: RunnerConfig): Promise<K8sRunner | undefined> {
  const k8s = readK8sConfig(env, config, (path) => readFileSync(path, "utf8"));
  if (k8s === undefined) return undefined;
  const settings = readEgressSettings(env, internetCeiling(env));
  if (settings.image !== undefined && !settings.image.includes("@")) throw new SettingError(["SANDBOX_RUNNER_EGRESS_IMAGE"], "setting-invalid: SANDBOX_RUNNER_EGRESS_IMAGE");
  // A token or CA that cannot be read stops the start with one fixed reason, naming no path.
  const api = await k8sHttp({ apiHost: k8s.apiHost, apiPort: k8s.apiPort, caFile: k8s.caFile, tokenFile: k8s.tokenFile, namespace: k8s.namespace, admissionPolicy: k8s.admissionPolicy })
    .catch((error: unknown) => { throw new RunnerError(error instanceof K8sError && error.message === "k8s-token-unreadable" ? "k8s-token-unreadable" : "isolation-unavailable"); });
  const image = settings.image === undefined ? undefined : { ref: settings.image, id: settings.image.slice(settings.image.indexOf("@") + 1), inheritedEnvKeys: [] };
  // The configured owner, not the Pod's name, so a restarted runner's sweep finds what the last one left.
  const egress = new Egress(settings, k8sEgressPlane(api, k8s, settings, k8s.runner, config.owner),
    { owner: config.owner, image, limits: config.limits, actionSeconds: Math.max(config.timeoutSeconds, browserOpenMs / 1000) });
  return { driver: new K8sDriver({ config, k8s, api, image: config.image, egress }), egress, ceiling: settings.ceiling };
}

/**
 * The Kubernetes doctor's report: the driver's checks, the browser's facts and the egress lease's probe, as Docker
 * reports them. The serving runner's answer says only `egress: false` when online is off, so offline work and the
 * browser stay on; the standalone `--doctor`, which sweeps nothing, probes and fails the check, naming what to fix.
 */
async function k8sReport({ driver, egress, ceiling }: K8sRunner, standalone: boolean) {
  const report = await driver.doctor();
  const facts = { ...report, ...driver.facts(), internetCeiling: ceiling, commandImage: driver.config.image.slice(driver.config.image.indexOf("@") + 1),
    runnerRevision: egress.revision, incarnation: egress.incarnation };
  if (!standalone) return { ...facts, egress: ceiling !== "none" && await egress.available().catch(() => false) };
  const online = report.ready && ceiling !== "none" && await egress.probe().catch(() => false);
  const missing = report.ready && ceiling !== "none" && !online;
  return { ...facts, egress: online,
    ...(missing ? { ready: false, reason: "isolation-unavailable" as const, diagnosis: report.diagnosis + " Internet unavailable. Check the egress image, the egress NetworkPolicy and the two egress admission rules. Offline commands can still run." } : {}) };
}

/**
 * The Kubernetes runner: every check, the egress sweep and probe, the browser's probe page, then a listener for
 * run, settle, render, sessions and revoke. Text commands (`exec` without a run id) are Docker's.
 */
async function startK8sRunner(config: RunnerConfig, runner: K8sRunner): Promise<Serving> {
  const { driver, egress, ceiling } = runner;
  const keys = readSecret(config.secretFile);
  await driver.start();
  // Always, as on Docker: a runner restarted with a lower ceiling still removes the gates and policies the last one left.
  await egress.sweep(true);
  if (ceiling !== "none") await egress.probe().catch(() => false);
  let server: Server | undefined;
  try {
    // A failed session check turns the browser off and keeps commands running; only a browser whose checks passed must render.
    if (driver.facts().browser) await driver.probeBrowser().catch((error: unknown) => { throw new BrowserProbeFailed(error); });
    server = createRpcServer(keys, {
      concurrency: config.concurrency, sessions: driver.sessions, sessionCap: config.browser?.sessions ?? 0,
      exec: () => Promise.reject(new RunnerError("runner-failed")), render: (request, signal) => driver.render(request, signal),
      egress: { incarnation: egress.incarnation, revoke: (agentId, epoch) => egress.revoke(agentId, epoch) },
      doctor: () => k8sReport(runner, false),
      run: (request, signal) => driver.run(request, signal), settle: (runId) => driver.settle(runId),
    });
    await listenRunner(server, config.listen);
  } catch (error) {
    if (server?.listening === true) server.close();
    await driver.drain();
    throw error;
  }
  // At ceiling none too: nothing online starts, but each tick's sweep keeps removing what an earlier runner with the
  // internet on left (its gates and member policies) until none is left, whatever the start sweep could not confirm.
  egress.start(Math.min(config.reapSeconds, 60) * 1000);
  writeLog({ event: "sandbox-runner-started", isolation: config.isolation, driver: "k8s", browser: driver.facts().browser });
  return { server, driver, config };
}

/**
 * The browser's probe page failed, so the start stops (fail-closed, commands too): main.ts logs the step as
 * `browser-probe` beside the fixed reason, so an operator sees the browser stopped it and not the box image.
 */
export class BrowserProbeFailed extends Error {
  readonly step = "browser-probe";
  readonly reason: RunnerReason;
  constructor(error: unknown) {
    super("browser-probe");
    this.reason = toRunnerError(error).reason;
  }
}

async function runnerEgress(env: Readonly<Record<string, string | undefined>>, config: RunnerConfig, docker: DockerodeTransport, owner: string) {
  const settings = readEgressSettings(env, internetCeiling(env));
  const egressImage = settings.image === undefined ? undefined : await admitImage(settings.image, docker, "SANDBOX_RUNNER_EGRESS_IMAGE").catch(() => undefined);
  const egress = new Egress(settings, dockerEgressPlane(docker, settings.pool, owner), { owner, image: egressImage, limits: config.limits, actionSeconds: Math.max(config.timeoutSeconds, browserOpenMs / 1000) });
  return { settings, egress };
}

/**
 * The doctor's report for these settings, from the same daemon and mount checks the start makes and, once those
 * pass, one probe box that must show the promised runtime from inside; and the browser's facts.
 */
export async function doctor(env: Readonly<Record<string, string | undefined>>) {
  const config = readRunnerConfig(env);
  const k8s = await k8sDriver(env, config);
  if (k8s !== undefined) {
    // A standalone check creates nothing but dry runs, so it never sweeps the serving runner's egress.
    await k8s.driver.check();
    return await k8sReport(k8s, true);
  }
  const docker = new DockerodeTransport(config.dockerSocket);
  // A standalone check must never sweep the serving runner or look like a second instance of it.
  // A dot cannot occur in a configured owner. Only the check's own temporary network uses this label.
  const { settings, egress } = await runnerEgress(env, config, docker, config.owner + ".doctor");
  const runtime = async () => {
    const driver = new BoxDriver({ config, image: await admitImage(config.image, docker), docker });
    try {
      return await driver.verifyRuntime().then(() => true, (error: unknown) => {
        if (error instanceof RunnerError && error.reason === "isolation-unavailable") return false;
        throw error;
      });
    } finally {
      driver.close();
    }
  };
  const report = await runDoctor(config, docker, deviceProbe, runtime);
  // A previous doctor might have stopped while its probe was running. Only reap the diagnostic owner.
  const online = report.ready && settings.ceiling !== "none" && await egress.sweep(true).catch(() => false)
    && await egress.probe().catch(() => false);
  const missing = report.ready && settings.ceiling !== "none" && !online;
  return { ...report, ...await sessionFacts(config, docker, await admitBrowser(config, docker).catch(() => undefined)),
    internetCeiling: settings.ceiling, egress: online,
    ...(missing ? { ready: false, reason: "isolation-unavailable" as const, diagnosis: report.diagnosis + " Internet unavailable. Check the proxy image, lease, upstream bridge and Docker network support. Offline commands can still run." } : {}) };
}

/** The runner of the driver its settings name: Kubernetes Jobs with `SANDBOX_RUNNER_DRIVER=k8s`, else Docker. */
export async function startServing(env: Readonly<Record<string, string | undefined>>): Promise<Serving> {
  const k8s = await k8sDriver(env, readRunnerConfig(env));
  return k8s === undefined ? startRunner(env) : startK8sRunner(k8s.driver.config, k8s);
}

export async function startRunner(env: Readonly<Record<string, string | undefined>>): Promise<Runner> {
  const host = deviceProbe;
  const config = readRunnerConfig(env);
  const keys = readSecret(config.secretFile);
  const docker = new DockerodeTransport(config.dockerSocket);
  const probe = () => probeHost(docker, host);
  await assertIsolationAvailable(config.isolation, probe);
  const mount = config.workspaceRoot === undefined ? undefined : await host.workspace(config.workspaceRoot);
  if (!workspaceAdmitted(mount, config.allowUnboundedWorkspace)) throw new RunnerError("isolation-unavailable");
  const image = await admitImage(config.image, docker);
  const browserImage = await admitBrowser(config, docker);
  const { settings, egress } = await runnerEgress(env, config, docker, config.owner);
  await egress.sweep(true);
  await egress.probe().catch(() => false);
  // The driver's sweep clears the renderer's leftovers, and the renderer runs its boxes on the driver. Egress has its own timer.
  const late: { renderer?: ReturnType<typeof browserRenderer> } = {};
  const sweep = async () => { await late.renderer?.sweep(); };
  const driver = new BoxDriver({ config, image, browserImage, docker, probe, sweep }, egress);
  const browser = browserRenderer(driver, config);
  late.renderer = browser;
  let server: Server | undefined;
  try {
    await driver.start();
    await driver.verifyRuntime();
    if (browserImage !== undefined) await browserProbe(browser).catch((error: unknown) => { throw new BrowserProbeFailed(error); });
    const runtime = () => Promise.resolve(driver.runtimeFingerprintOk);
    server = createRpcServer(keys, {
      concurrency: config.concurrency, sessions: driver.sessions, sessionCap: config.browser?.sessions ?? 0,
      exec: (request, signal) => driver.exec(request, signal), render: (request, signal) => browser.render(request, signal),
      egress: { incarnation: egress.incarnation, revoke: (agentId, epoch) => egress.revoke(agentId, epoch) },
      doctor: async () => {
        // The probe first: it reads the daemon's pools, which the reported runnerRevision covers.
        const online = await egress.available().catch(() => false);
        return { ...await runDoctor(config, docker, host, runtime), ...await sessionFacts(config, docker, browserImage, driver.sessions.cleanupPending, driver.sessions.liveSessions),
          internetCeiling: settings.ceiling, commandImage: image.id, runnerRevision: egress.revision, incarnation: egress.incarnation, egress: online };
      },
    });
    await listenRunner(server, config.listen);
  } catch (error) {
    if (server?.listening === true) server.close();
    driver.close();
    throw error;
  }
  if (settings.ceiling !== "none") egress.start(Math.min(config.reapSeconds, 60) * 1000);
  const facts = await browserFacts(config, docker, browserImage);
  writeLog({ event: "sandbox-runner-started", isolation: config.isolation, browser: facts.browser, ...(facts.browserImageOld === true ? { browserImageOld: true } : {}),
    ...(browserOnlineIsolation(config) === "container" ? { browserOnlineIsolation: "container" } : {}) });
  return { server, driver, config };
}
