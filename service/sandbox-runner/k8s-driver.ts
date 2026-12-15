import { randomBytes } from "node:crypto";
import { writeLog } from "../log-line.ts";
import type { K8sConfig, RunnerConfig } from "./admission.ts";
import { browserSessions } from "./browser-session.ts";
import { browserOnlineIsolation } from "./isolation.ts";
import { conversationHash, ownerLabel } from "./docker-spec.ts";
import type { Egress } from "./egress-lease.ts";
import { k8sSessionHost, removeSessions, sessionReason } from "./k8s-session.ts";
import { sessionPod } from "./k8s-pods.ts";
import { admissionReason, boxLabels, engineNode, policiesReason, previousPairOpen, probeAgrees, volumeReason } from "./k8s-checks.ts";
import { type Json, type K8sApi, K8sError } from "./k8s-http.ts";
import { arbitrate, deadline, ownedBy, type Outcome, podPhase, quiescent, RunBook, stopRun, wait } from "./k8s-runs.ts";
import { assertHardenedK8s, boxLabel, buildJob, type K8sBoxInput, type K8sPlace } from "./k8s-spec.ts";
import { type BrowserFacts, type DoctorReport, type ExecResult, k8sJobWallSeconds, type RenderRequest, type RenderResult, RunnerError, type RunnerReason, type RunExecRequest, type Settled } from "./protocol.ts";

// The Kubernetes driver (ADR 0080): one batch/v1 Job per command run on the shared files volume, made from the one
// hardened shape (k8s-spec.ts), its result read only from the box container's termination message and exit code,
// never from Pod logs. A command reaches a box by its run id alone: the engine wrote `_runs/<id>/cmd.sh` and reads
// `_runs/<id>/out/` itself. Every answer but `cleanup-unconfirmed` means the run's Job and every Pod it ever had are
// confirmed gone, or no Job was made. The driver takes no command until the files volume, the namespace's
// NetworkPolicies, the admission policy and a probe box all agree with its settings, and checks them again at every
// sweep. It never retries a create, never reads a Pod's logs, and never sends a command as text.
// With a browser image it also runs browser sessions as Pods (k8s-session.ts) on the shared session pool, and a file
// preview as a one-shot session; with an egress lease (k8s-egress.ts) an online run's box gets its member policies
// before its Job exists, and the epoch fence runs in the same turn as that create (ADR 0081 section 11 amendment).

const createCutoffMs = 15_000;
const teardownWaitMs = 10_000;
const pollMs = 500;
const sweepMs = 30_000;
const drainMs = 20_000;

export interface K8sDriverOptions {
  config: RunnerConfig;
  k8s: K8sConfig;
  api: K8sApi;
  /** The box image by digest (`repo@sha256:...`): the cluster pulls it, so nothing is inspected here. */
  image: string;
  /** ADR 0081's online runs and sessions; absent, every online request is `internet-not-available`. */
  egress?: Egress<K8sPlace> | undefined;
}

interface Watched { outcome: Outcome | "timeout"; startedAt: number; noRoom?: true }

/** Pending only because no node has the CPU or memory for it now, by the scheduler's own condition: capacity, not isolation. */
const noRoom = (pod: Json): boolean => podPhase(pod) === "Pending" && (Array.isArray(obj(pod["status"])["conditions"]) ? obj(pod["status"])["conditions"] as unknown[] : [])
  .map(obj).some((one) => one["type"] === "PodScheduled" && one["status"] === "False" && one["reason"] === "Unschedulable" && /\bInsufficient (?:cpu|memory)\b/.test(String(one["message"])));

const obj = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {});
const segment = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;

/** A run's folders under the volume's `files/`, from the request's fixed segments; any other shape is refused. */
function runFolders(files: RunExecRequest["files"]): K8sBoxInput["files"] {
  if (files === false) return {};
  const [agent, room] = files.room;
  if (![agent, room, files.thread].every((part) => segment.test(part) && part !== "_room" && part !== "_runs")) throw new RunnerError("runner-failed");
  const thread = `${agent}/${room}/${files.thread}`;
  return files.includeRoom === false ? { thread } : { thread, room: `${agent}/${room}/_room` };
}

/** The run's Job and its Pods as the API server has them now; `signal` cuts both reads. */
async function look(api: K8sApi, name: string, signal: AbortSignal | undefined): Promise<{ job: Json | undefined; pods: Json[] }> {
  const job = await api.getJob(name, signal);
  const uid = obj(job?.["metadata"])["uid"];
  return { job, pods: job === undefined ? [] : ownedBy(await api.listPods(`batch.kubernetes.io/job-name=${name}`, signal), typeof uid === "string" ? uid : "") };
}

/** Read through a call: the signal changes across the awaits of a run. */
const aborted = (signal: AbortSignal): boolean => signal.aborted;

const jobDone = (job: Json | undefined): boolean => job !== undefined && quiescent([job], []);

export class K8sDriver {
  readonly #options: K8sDriverOptions;
  readonly #book: RunBook;
  readonly #key = randomBytes(32);
  readonly #instance = randomBytes(12).toString("hex");
  readonly #owner: string;
  #reason: RunnerReason | undefined = "isolation-unavailable";
  #unconfirmed = new Set<string>();
  #moved = 0;
  #sweeping: Promise<void> | undefined;
  /** Bumped when a run finds the box runtime differs, so a round already under way cannot reopen the driver. */
  #tripped = 0;
  #busy = 0;
  readonly #waiting: (() => void)[] = [];
  #timer: NodeJS.Timeout | undefined;
  #closed = false;
  /** Why sessions are refused now (the session policy, rule or probe), apart from commands. */
  #sessionReason: RunnerReason | undefined = "isolation-unavailable";
  /**
   * The last probe box that ran: its verdict, or "isolation-unavailable" before any has, after a box tripped, and after
   * any check before the probe failed. Kept through a full node only until `#probedAt` plus the grace has passed.
   */
  #probed: RunnerReason | undefined = "isolation-unavailable";
  #probedAt = 0;
  readonly sessions: ReturnType<typeof browserSessions<K8sPlace>> | undefined;

  constructor(options: K8sDriverOptions) {
    this.#options = options;
    this.#book = new RunBook(options.api);
    this.#owner = options.k8s.self?.pod ?? `sandbox-runner-${this.#instance}`;
    const browser = options.config.browser;
    if (browser !== undefined) {
      const { config, k8s, api } = options;
      const host = k8sSessionHost({ config, k8s, api, image: browser.image, reason: () => this.#sessionReason ?? this.#reason });
      this.sessions = browserSessions(host, this.#instance, () => !this.#closed && this.#reason === undefined && this.#sessionReason === undefined,
        () => { this.#sessionReason = "isolation-unavailable"; this.#probed = "isolation-unavailable"; void this.#sweep(); }, options.egress);
    }
  }

  get config(): RunnerConfig {
    return this.#options.config;
  }

  /** Why the driver takes no command now, or undefined when it does. */
  get reason(): RunnerReason | undefined {
    return this.#reason;
  }

  /** Every check once, then again at every sweep; the driver takes commands only while the last round passed. */
  async start(): Promise<void> {
    await this.check();
    if (this.#reason !== undefined) throw new RunnerError(this.#reason);
    // Only the serving runner removes: a standalone check (start.ts) shares check() and must leave its sessions alone.
    await this.#reapSessions();
    this.#timer = setInterval(() => { void this.#sweep(); }, sweepMs);
    this.#timer.unref();
  }

  #input(runId: string, conversation: string, extra: Partial<K8sBoxInput>): K8sBoxInput {
    const { config, k8s, image } = this.#options;
    return {
      runId, image, isolation: config.isolation, runtimeClass: k8s.runtimeClass, owner: this.#owner, instance: this.#instance, conversation,
      limits: config.limits, maxOutputBytes: config.maxOutputBytes, fileBytes: config.limits.fileBytes, pvc: k8s.pvc,
      serviceAccount: k8s.boxServiceAccount, engine: k8s.engine, ...extra,
    };
  }

  /** One round of every check; `reason` says what it found. `--doctor` runs one round and nothing else. */
  async check(): Promise<void> {
    this.#reason = await this.#round();
    this.#sessionReason = await this.#sessionRound();
  }

  /** With the browser on, the session pool's reaper; with it off, every session Pod under this owner an earlier runner left. */
  #reapSessions(): Promise<unknown> {
    const { api, config } = this.#options;
    return (this.sessions?.reap() ?? removeSessions(api, config.owner)).catch(() => { writeLog({ event: "sandbox-runner-error", reason: "cleanup-unconfirmed" }); });
  }

  /** Sessions' own checks (k8s-session.ts sessionReason) on a sample Pod built the way a session builds one. */
  async #sessionRound(): Promise<RunnerReason | undefined> {
    const { config, k8s, api } = this.#options;
    if (config.browser === undefined) return "isolation-unavailable";
    const sample = sessionPod({ sessionId: "0".repeat(32), image: config.browser.image, isolation: config.isolation, runtimeClass: k8s.runtimeClass, serviceAccount: k8s.boxServiceAccount,
      owner: config.owner, instance: this.#instance, conversation: "0".repeat(64), ends: Math.floor(Date.now() / 1000) + 60, idle: config.browser.idle,
      secret: "0".repeat(64), limits: config.browser.limits, engine: k8s.engine });
    return await sessionReason(api, k8s.runner, sample).catch(() => "isolation-unavailable" as const);
  }

  /** Every check once, answering what it found without changing `reason`, so a round never opens the driver midway. */
  async #round(): Promise<RunnerReason | undefined> {
    const { api, k8s, config } = this.#options;
    const probe = this.#input(randomBytes(16).toString("hex"), "0".repeat(64), { probeArgs: [k8s.dnsIp ?? "", `${k8s.apiHost}:${String(k8s.apiPort)}`, k8s.egressProbeTarget] });
    const sample = buildJob(this.#input(randomBytes(16).toString("hex"), "0".repeat(64), { files: {} }));
    const before = await volumeReason(api, k8s, config.allowUnboundedWorkspace).catch(() => "isolation-unavailable" as const)
      ?? await policiesReason(api, k8s, boxLabels(sample)).catch(() => "isolation-unavailable" as const)
      ?? await admissionReason(api, k8s, sample).catch(() => "isolation-unavailable" as const);
    // A failed check here voids the last probe's verdict too: only a probe that runs again may reopen the runner.
    if (before !== undefined) { this.#probed = "isolation-unavailable"; return before; }
    return await this.#probe(probe);
  }

  /** One probe box with no volume: it must exit 0 and its message must say what this runner promises. */
  async #probe(input: K8sBoxInput): Promise<RunnerReason | undefined> {
    const job = buildJob(input);
    assertHardenedK8s(job, input.runId, input.isolation);
    try {
      await this.#options.api.createJob(job);
    } catch (error) {
      this.#probed = "isolation-unavailable";
      return error instanceof K8sError && error.admission ? "box-not-admitted" : "isolation-unavailable";
    }
    const watched = await this.#watch(input.runId, undefined, false).catch(() => undefined);
    const left = await stopRun(this.#options.api, input.runId, performance.now() + teardownWaitMs);
    if (left > 0) this.#unconfirmed.add(input.runId);
    // A probe the scheduler had no room for proved nothing either way: the last probe's verdict stands, once one exists.
    if (watched?.noRoom === true) {
      const grace = this.#options.k8s.probeGraceSeconds * 1000;
      return performance.now() - this.#probedAt <= grace ? this.#probed : this.#probed = "isolation-unavailable";
    }
    const outcome = watched?.outcome;
    const agrees = typeof outcome === "object" && outcome.kind === "result" && outcome.exitCode === 0 && probeAgrees(outcome.message, input.isolation, input.limits);
    this.#probed = agrees ? undefined : "isolation-unavailable";
    this.#probedAt = performance.now();
    return this.#probed;
  }

  /**
   * Waits for the run's Pods to finish. A Pod still `Pending` after `max(10, 60 - timeout)` s, or a box still running
   * `timeout` s after its Pod started, is a timeout; an abort is one too.
   */
  async #watch(runId: string, signal: AbortSignal | undefined, claims: boolean): Promise<Watched> {
    const name = `box-${runId}`;
    const timeout = this.#options.config.timeoutSeconds;
    const created = performance.now();
    let startedAt: number | undefined;
    for (;;) {
      if (signal?.aborted === true) return { outcome: "timeout", startedAt: startedAt ?? created };
      // An abort cuts a read in flight: the run is then over as a timeout, like an abort between reads.
      const seen = await look(this.#options.api, name, signal).catch((error: unknown) => { if (signal?.aborted === true) return undefined; throw error; });
      if (seen === undefined) return { outcome: "timeout", startedAt: startedAt ?? created };
      const { job, pods } = seen;
      if (job === undefined) return { outcome: { kind: "failed" }, startedAt: startedAt ?? created };
      if (jobDone(job) && pods.every((pod) => podPhase(pod) === "Succeeded" || podPhase(pod) === "Failed")) return { outcome: arbitrate(pods, claims), startedAt: startedAt ?? created };
      if (startedAt === undefined && pods.some((pod) => podPhase(pod) !== "Pending")) startedAt = performance.now();
      const now = performance.now();
      if (startedAt === undefined && now - created > Math.max(10, k8sJobWallSeconds - timeout) * 1000) return { outcome: "timeout", startedAt: created, ...(pods.length > 0 && pods.every(noRoom) ? { noRoom: true as const } : {}) };
      if (startedAt !== undefined && now - startedAt > timeout * 1000) return { outcome: "timeout", startedAt };
      await wait(pollMs, signal);
    }
  }

  /** Waits for one of the host's `concurrency` slots; the caller gives it back with #release. */
  async #slot(): Promise<void> {
    if (this.#busy < this.#options.config.concurrency) { this.#busy += 1; return; }
    await new Promise<void>((resolve) => { this.#waiting.push(resolve); });
  }

  #release(): void {
    const next = this.#waiting.shift();
    if (next === undefined) this.#busy -= 1; else next();
  }

  /**
   * `POST /v1/exec` with a run id: one Job, its result, and every Pod of it confirmed gone. A run that waited more than
   * 15 s for a slot is refused `capacity` and never gets a Job: the engine's own deadline leaves it no time to run.
   */
  run(request: RunExecRequest, signal?: AbortSignal): Promise<ExecResult> {
    const accepted = performance.now();
    return this.#book.run(request.runId, signal, async (abort) => {
      await this.#slot();
      try {
        return await this.#runInSlot(request, signal, abort, accepted);
      } finally {
        this.#release();
      }
    });
  }

  async #runInSlot(request: RunExecRequest, signal: AbortSignal | undefined, abort: AbortSignal, accepted: number): Promise<ExecResult> {
    if (this.#closed || this.#reason !== undefined) throw new RunnerError(this.#reason ?? "isolation-unavailable");
    // The box's working folder is fixed: the admission policy refuses `workingDir`.
    if (request.cwd !== undefined && request.cwd !== "/workspace") throw new RunnerError("runner-failed");
    const { egress } = this.#options;
    if (request.egress !== undefined && egress === undefined) throw new RunnerError("internet-not-available");
    const files = runFolders(request.files);
    // Every run passes the egress fence: an offline one tears its conversation's live egress down first.
    const online = request.egress === undefined ? undefined : { egress: request.egress, egressEpoch: request.egressEpoch ?? 0 };
    const slot = await egress?.enter(request.conversation, online, abort);
    try {
      // An online box never sees the room's folder (ADR 0081 section 1).
      if (slot !== undefined && files?.room !== undefined) throw new RunnerError("runner-failed");
      return await this.#create(request, abort, accepted, files, slot);
    } finally {
      await slot?.finished();
    }
  }

  async #create(request: RunExecRequest, abort: AbortSignal, accepted: number, files: K8sBoxInput["files"], slot: Awaited<ReturnType<Egress<K8sPlace>["enter"]>>): Promise<ExecResult> {
    const conversation = conversationHash(this.#key, request.conversation);
    const input = this.#input(request.runId, conversation, { files, fileBytes: Math.min(this.#options.config.limits.fileBytes, request.fileBytes ?? Infinity), online: slot?.place });
    const job = buildJob(input);
    assertHardenedK8s(job, request.runId, input.isolation, slot?.place);
    // The member's two policies are exactly as built and nothing else selects it, before the box exists (ADR 0081
    // section 11); they are checked again once it does.
    await slot?.created(`box-${request.runId}`);
    // No await between these checks and the create: a settle that lands first always wins, and so does a revoke that
    // raised the agent's epoch floor (the fence sends nothing then).
    if (performance.now() - accepted > createCutoffMs) throw new RunnerError("capacity");
    if (this.#book.cancelled(request.runId) || abort.aborted) throw new RunnerError("runner-failed");
    slot?.fence();
    const made = await this.#options.api.createJob(job).then(() => undefined, (error: unknown) => error);
    // The member's two policies are exactly as built and nothing else opened it; this also hands the pair's lock back.
    const refused = made === undefined && slot !== undefined ? await slot.admitted(`box-${request.runId}`).then(() => undefined, (error: unknown) => error) : undefined;
    // A token that cannot be read now was never sent, so nothing was made.
    if (made instanceof K8sError && made.message === "k8s-token-unreadable") throw new RunnerError("k8s-token-unreadable");
    if (made instanceof K8sError && made.status >= 400 && made.status < 500 && made.status !== 409) {
      throw new RunnerError(made.admission ? "box-not-admitted" : "runner-failed");
    }
    const watched = made === undefined && refused === undefined ? await this.#watch(request.runId, abort, true).catch(() => undefined) : undefined;
    const left = await stopRun(this.#options.api, request.runId, performance.now() + teardownWaitMs);
    if (left > 0) {
      this.#unconfirmed.add(request.runId);
      throw new RunnerError("cleanup-unconfirmed");
    }
    this.#unconfirmed.delete(request.runId);
    if (refused !== undefined) throw refused instanceof RunnerError ? refused : new RunnerError("isolation-unavailable");
    // Torn down and confirmed gone. No Job made (409 or no answer) or no reading of it: nothing can be shown.
    if (watched === undefined) throw new RunnerError("runner-failed");
    const { outcome } = watched;
    const durationMs = Math.round(performance.now() - watched.startedAt);
    if (outcome === "timeout") {
      // Stopped by its caller going away or by a settle: no result. Else the command overran its own limit.
      if (aborted(abort)) throw new RunnerError("timeout");
      return { exitCode: 124, timedOut: true, stdout: "", stderr: "", truncated: false, durationMs };
    }
    if (outcome.kind === "isolation") {
      this.#tripped += 1;
      this.#probed = "isolation-unavailable";
      if (this.#moved === 0) this.#reason = "isolation-unavailable";
      writeLog({ event: "sandbox-runner-runtime-mismatch", driver: "k8s" });
      void this.#sweep();
      throw new RunnerError("isolation-unavailable");
    }
    if (outcome.kind === "failed") throw new RunnerError("runner-failed");
    return { exitCode: outcome.exitCode, timedOut: false, stdout: "", stderr: "", truncated: false, durationMs, ...(outcome.outputIncomplete ? { outputIncomplete: true as const } : {}) };
  }

  /**
   * `POST /v1/render`: one file preview as a one-shot offline session Pod, on one of the host's command slots, so
   * previews never take a person's session lease. Any session failure answers with one runner reason.
   */
  async render(request: RenderRequest, signal?: AbortSignal): Promise<RenderResult> {
    const { sessions } = this;
    if (sessions === undefined) throw new RunnerError("isolation-unavailable");
    await this.#slot();
    try {
      if (this.#closed || this.#reason !== undefined || this.#sessionReason !== undefined) throw new RunnerError(this.#reason ?? this.#sessionReason ?? "isolation-unavailable");
      return await sessions.preview(request, signal)
        .catch((error: unknown) => { throw error instanceof RunnerError ? error : new RunnerError("runner-failed"); });
    } finally {
      this.#release();
    }
  }

  /** One preview of a fixed page before the listener opens: the image must run the relay and the driver under every rule. */
  async probeBrowser(): Promise<void> {
    await this.render({ conversation: { agentId: "sandbox-runner", roomId: "startup", threadId: "browser-probe" }, kind: "html", page: Buffer.from("<!doctype html><title>probe</title><p>ok</p>").toString("base64") });
  }

  /** What the doctor says about the browser here: on only while every session check passed; no image dates (nothing is inspected). */
  facts(): BrowserFacts {
    const { config } = this.#options;
    const on = config.browser !== undefined && this.#reason === undefined && this.#sessionReason === undefined;
    const onlineIsolation = browserOnlineIsolation(config);
    return { browser: on, browserSessions: on, browserDriver: on, ...(onlineIsolation === undefined ? {} : { browserOnlineIsolation: onlineIsolation }),
      ...(this.sessions === undefined ? {} : { liveSessions: this.sessions.liveSessions, sessionCleanupPending: this.sessions.cleanupPending }) };
  }

  /** `POST /v1/settle`. */
  settle(runId: string): Promise<Settled> {
    return this.#book.settle(runId).then((settled) => {
      if (settled.state === "stopped") this.#unconfirmed.delete(runId); else this.#unconfirmed.add(runId);
      return settled;
    });
  }

  /** One sweep at a time: a tick while one runs joins it, so an older round never overwrites what a newer one found. */
  #sweep(): Promise<void> {
    this.#sweeping ??= this.#sweepOnce().finally(() => { this.#sweeping = undefined; });
    return this.#sweeping;
  }

  /**
   * Each sweep retries unconfirmed stops and repeats every check. Without CNI encryption it also runs gate 6.
   * After two consecutive sweeps find the engine Ready on another node, the runner drains and deletes its own Pod,
   * so the files volume never has a runner on a node the engine left. An encrypted CNI protects traffic between
   * the engine and runner across nodes, so gate 6 does not run. A Pending, unready or terminating engine does not
   * count. `reason` is set once, after the checks, so a round never reopens the driver midway. From the first sweep
   * that finds the engine moved it stays `runner-node-mismatch`, through the drain and the self-delete, even one
   * that failed.
   */
  async #sweepOnce(): Promise<void> {
    if (this.#closed) return;
    const tripped = this.#tripped;
    for (const runId of [...this.#unconfirmed]) if (await stopRun(this.#options.api, runId, performance.now() + teardownWaitMs) === 0) this.#unconfirmed.delete(runId);
    const found = await this.#round();
    this.#sessionReason = await this.#sessionRound();
    await this.#reapSessions();
    // The egress checks at every sweep too (the static policy, both admission rules): a rule removed turns online off.
    await this.#options.egress?.probe().catch(() => false);
    const { engine, self } = this.#options.k8s;
    const where = self === undefined ? undefined : await engineNode(this.#options.api, engine, self.node).catch(() => "absent" as const);
    this.#moved = where === "moved" ? this.#moved + 1 : 0;
    this.#reason = this.#moved >= 1 ? "runner-node-mismatch" : this.#tripped === tripped ? found : "isolation-unavailable";
    if (this.#moved < 2 || self === undefined) return;
    // Closed already, so no new run starts: every run in flight is aborted and torn down, then the runner deletes
    // its own Pod by UID.
    writeLog({ event: "sandbox-runner-self-delete", reason: "runner-node-mismatch" });
    await this.#abortRunning();
    await this.#options.api.deletePod(self.pod, self.uid, 1, deadline(performance.now() + teardownWaitMs)).catch(() => undefined);
  }

  /** Aborts every run in flight and waits, within the drain budget, for each to finish its own teardown. */
  async #abortRunning(): Promise<number> {
    const running = this.#book.running;
    for (const one of running) one.abort.abort();
    await Promise.race([Promise.all(running.map((one) => one.done)), wait(drainMs)]);
    return running.length;
  }

  async doctor(): Promise<DoctorReport> {
    const reason = this.#reason;
    return {
      // No daemon lists runtimes here: `runsc` says the probe box proved gVisor (protocol.ts browserOnlineIsolationState).
      isolation: this.#options.config.isolation, docker: false, runsc: this.#options.config.isolation === "gvisor" && reason === undefined, kvm: false, seccomp: true, ready: reason === undefined,
      ...(reason === undefined ? {} : { reason }), diagnosis: reason === undefined ? "kubernetes: ready" : `kubernetes: ${reason}`,
      runtimeFingerprintOk: reason !== "isolation-unavailable", previousPairOpen: await previousPairOpen(this.#options.k8s.admissionDir),
      unconfirmed: this.#unconfirmed.size,
    };
  }

  /**
   * SIGTERM: no new run, every run in flight aborted and torn down, then the quiescence barrier: wait, within one
   * budget, until no Job of this runner is live and none of its Pods runs. Answers how many runs it stopped.
   */
  async drain(): Promise<number> {
    this.#closed = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    const until = performance.now() + drainMs;
    const budget = deadline(until);
    const [stopped] = await Promise.all([this.#abortRunning(), this.sessions?.drain()]);
    await this.#options.egress?.drain().catch(() => false);
    const selector = `${boxLabel}=true,${ownerLabel}=${this.#owner}`;
    for (;;) {
      const quiet = await Promise.all([this.#options.api.listJobs(selector, budget), this.#options.api.listPods(selector, budget)]).then(([jobs, pods]) => quiescent(jobs, pods), () => false);
      if (quiet) return stopped;
      if (budget.aborted) {
        writeLog({ event: "sandbox-runner-not-quiescent", driver: "k8s" });
        return stopped;
      }
      await wait(pollMs, budget);
    }
  }
}
