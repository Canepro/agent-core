import { randomBytes } from "node:crypto";
import { writeLog } from "../log-line.ts";
import { removeBox } from "./session-reaper.ts";
import { browserSessions } from "./browser-session.ts";
import { dockerSessionHost } from "./session-docker.ts";
import { type AdmittedImage, type DriverOptions, type BoxPlan, commandPlan } from "./admission.ts";
import type { Output } from "./docker-http.ts";
import { assertHardened, assertHardenedOnline, buildSpec, conversationHash, conversationLabel, instanceLabel, onlineBoxSpec, type OnlinePlace, ownerLabel } from "./docker-spec.ts";
import type { Egress, OnlineSlot } from "./egress-lease.ts";
import { splitVerified } from "./fingerprint.ts";
import { assertIsolationAvailable } from "./isolation.ts";
import { browserPlan, foreignGraceSeconds } from "./browser.ts";
import { type Conversation, type ExecRequest, type ExecResult, type RenderRequest, RunnerError } from "./protocol.ts";

export type { DriverOptions, BoxPlan } from "./admission.ts";
export type { Conversation, ExecRequest, ExecResult } from "./protocol.ts";

// Stage (a)'s box driver: one disposable container per foreground command. A conversation has at most one box at a
// time, a thread's folder at most one, and the host at most `concurrency`. A box that overruns its deadline is killed,
// and so is one whose caller went away. Every box is removed with its anonymous volumes and confirmed gone (404) before
// its result returns; one that cannot be confirmed keeps its conversation's lease until the reaper removes it. Each
// runner process labels its boxes with its own random instance id: the reaper removes this process's boxes that no
// command holds at once, and another process's under the same owner only once they are older than any command could
// run, so two runners on one daemon never remove each other's live boxes. Every failure leaves as one fixed reason;
// no host path, container id or raw error does. Every box proves its runtime from inside before its command runs
// (fingerprint.ts). The runner runs one probe box at start; a box whose runtime does not match fails with
// `isolation-unavailable`, and so does every command after it until a probe box matches again, which the runner tries
// at once and then at every reaper sweep. A command (exec) and a browser page (browser.ts) are two plans for the same lifecycle: each
// names its image, fixed command, folders, limits, deadline and output cap, and nothing else.
// Interactive sessions have a separate lease pool and owner label (browser-session.ts).
// ADR 0081: every exec and render except the probe box passes the egress fence first (egress-lease.ts), which tears down a
// conversation's live egress before an offline request runs. An online command's box joins its own member network and
// starts on a hold: its command goes in on stdin only once the network holds exactly the proxy and the box.

interface Lease { id?: string; folder?: string; running: boolean }

interface BoxRun { exitCode: number; timedOut: boolean; output: Output; durationMs: number }
type Online = Pick<ExecRequest, "egress" | "egressEpoch">;

const killGraceMs = 10_000;
const probeConversation = { agentId: "sandbox-runner", roomId: "startup", threadId: "shell-probe" };

/** Maps any failure to one fixed reason. */
export function toRunnerError(error: unknown): RunnerError {
  if (error instanceof RunnerError) return error;
  const { code, statusCode, name } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; statusCode?: unknown; name?: unknown };
  if (name === "AbortError" || name === "TimeoutError" || code === "ABORT_ERR") return new RunnerError("timeout");
  if (code === "EACCES" || code === "EPERM" || statusCode === 401 || statusCode === 403) return new RunnerError("auth");
  if (code === "ECONNREFUSED" || code === "ENOENT" || code === "ECONNRESET" || code === "EPIPE") return new RunnerError("transport");
  return new RunnerError("runner-failed");
}

export class BoxDriver {
  readonly #options: DriverOptions;
  readonly #egress: Egress | undefined;
  readonly #key = randomBytes(32);
  readonly #instance = randomBytes(12).toString("hex");
  readonly #leases = new Map<string, Lease>();
  readonly #inFlight = new Set<{ abort: AbortController; done: Promise<unknown>; removed: () => boolean }>();
  #timer: NodeJS.Timeout | undefined;
  #closed = false;
  #admitted = true;
  // No box has shown a wrong runtime yet. Each box still checks its own before its command runs, so this flag only
  // refuses early; the start runs a probe box before the runner takes a request.
  #runtimeOk = true;
  #verifying: Promise<void> | undefined;

  readonly sessions: ReturnType<typeof browserSessions<OnlinePlace>>;
  constructor(options: DriverOptions, egress?: Egress) {
    this.#options = options;
    this.#egress = egress;
    this.sessions = browserSessions(dockerSessionHost(options), this.#instance, () => !this.#closed && this.#admitted && this.#runtimeOk, () => { this.#runtimeMismatch(); }, egress);
  }

  /** Commands running now plus boxes still waiting for the reaper. */
  get leases(): number {
    return this.#leases.size;
  }

  /** False from the first box that showed a runtime other than the one the level promises until a probe box matches. */
  get runtimeFingerprintOk(): boolean {
    return this.#runtimeOk;
  }

  /**
   * Runs one probe box with no files: the image's shell must run `true` under the forced user, inside the runtime the
   * level promises. Throws `isolation-unavailable` when the runtime does not match and `runner-failed` when the
   * shell does not run; the outcome decides whether commands are taken.
   */
  verifyRuntime(): Promise<void> {
    this.#verifying ??= (async () => {
      try {
        const result = await this.#exec({ conversation: probeConversation, command: "true", files: false, cwd: "/tmp", timeoutSeconds: Math.min(this.#options.config.timeoutSeconds, 30) }, undefined, true);
        if (result.exitCode !== 0 || result.timedOut) throw new RunnerError("runner-failed");
        this.#runtimeOk = true;
      } catch (error) {
        if (toRunnerError(error).reason === "isolation-unavailable") this.#runtimeOk = false;
        throw toRunnerError(error);
      } finally {
        this.#verifying = undefined;
      }
    })();
    return this.#verifying;
  }

  /** Runs one command; `signal` aborting (its caller went away) kills the box at once and still confirms its removal. */
  exec(request: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
    return this.#exec(request, signal, false);
  }

  async #exec(request: ExecRequest, signal: AbortSignal | undefined, probe: boolean): Promise<ExecResult> {
    const ran = await this.#start(request.conversation, () => commandPlan(this.#options, request), signal, probe, request);
    return { exitCode: ran.exitCode, timedOut: ran.timedOut, stdout: ran.output.stdout.toString("utf8"), stderr: ran.output.stderr.toString("utf8"), truncated: ran.output.truncated, durationMs: ran.durationMs };
  }

  /** The browser image this driver was given, if any. */
  get browserImage(): AdmittedImage | undefined {
    return this.#options.browserImage;
  }

  /** One browser box for a staged page. The caller names only the stage id; the driver builds the rest (browserPlan). */
  render(conversation: Conversation, kind: RenderRequest["kind"], stageId: string, signal?: AbortSignal): Promise<BoxRun> {
    return this.#start(conversation, () => browserPlan(this.#options.config, this.#options.browserImage, kind, stageId), signal, false);
  }

  async #start(conversation: Conversation, plan: () => Promise<BoxPlan>, signal: AbortSignal | undefined, probe: boolean, online: Online = {}): Promise<BoxRun> {
    const abort = new AbortController();
    const onAbort = () => { abort.abort(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true) abort.abort();
    let removed = false;
    const done = this.#guarded(conversation, plan, abort.signal, () => { removed = true; }, probe, online);
    const entry = { abort, done: done.catch(() => undefined), removed: () => removed };
    this.#inFlight.add(entry);
    try {
      return await done;
    } finally {
      this.#inFlight.delete(entry);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async #guarded(ids: Conversation, plan: () => Promise<BoxPlan>, cancel: AbortSignal, onRemoved: () => void, probe: boolean, online: Online): Promise<BoxRun> {
    const { config } = this.#options;
    try {
      if (this.#closed || cancel.aborted) throw new RunnerError("capacity");
      await assertIsolationAvailable(config.isolation);
      if (!this.#admitted || (!probe && !this.#runtimeOk)) throw new RunnerError("isolation-unavailable");
      if (online.egress !== undefined && this.#egress === undefined) throw new RunnerError("internet-not-available");
      const { egress, egressEpoch } = online;
      const slot = probe ? undefined : await this.#egress?.enter(ids, egress === undefined ? undefined : { egress, egressEpoch: egressEpoch ?? 0 }, cancel);
      try {
        const conversation = conversationHash(this.#key, ids);
        if (this.#leases.has(conversation) || this.#leases.size >= config.concurrency) throw new RunnerError("capacity");
        const lease: Lease = { running: true };
        this.#leases.set(conversation, lease);
        try {
          return await this.#run(await plan(), conversation, lease, cancel, onRemoved, slot);
        } finally {
          lease.running = false;
          if (lease.id === undefined) this.#leases.delete(conversation);
        }
      } finally {
        await slot?.finished();
      }
    } catch (error) {
      throw toRunnerError(error);
    }
  }

  async #run(plan: BoxPlan, conversation: string, lease: Lease, cancel: AbortSignal, onRemoved: () => void, slot?: OnlineSlot): Promise<BoxRun> {
    const { config, docker } = this.#options;
    const { image, mounts } = plan;
    if (plan.folder !== undefined) {
      for (const active of this.#leases.values()) {
        if (active.folder === plan.folder) throw new RunnerError("capacity");
      }
      lease.folder = plan.folder;
    }
    const offline = buildSpec({
      image: image.id, imageId: image.id, isolation: config.isolation, uid: config.uid, gid: config.gid, inheritedEnvKeys: image.inheritedEnvKeys,
      command: plan.command, cwd: plan.cwd, mounts, limits: plan.limits, owner: config.owner, instance: this.#instance, conversation,
    });
    const spec = slot === undefined ? offline : onlineBoxSpec(offline, image.id, slot.place);
    if (slot === undefined) assertHardened(spec, image.id, mounts, config.isolation);
    else assertHardenedOnline(spec, { kind: "box", imageId: image.id, mounts, isolation: config.isolation, place: slot.place });
    if (cancel.aborted) throw new RunnerError("timeout");
    const started = Date.now();
    const id = await docker.createContainer(`agent-core-box-${conversation.slice(0, 24)}-${randomBytes(4).toString("hex")}`, spec);
    lease.id = id;
    const attachAbort = new AbortController();
    const { deadlineMs } = plan;
    const attachTimer = setTimeout(() => { attachAbort.abort(); }, deadlineMs + 2 * killGraceMs);
    attachTimer.unref();
    const onCancel = () => { attachAbort.abort(); };
    // Read through a call: the signal can abort while this awaits, which a narrowed property read would not see.
    const cancelled = (): boolean => cancel.aborted;
    cancel.addEventListener("abort", onCancel, { once: true });
    let result: BoxRun | undefined;
    let failure: unknown;
    try {
      await slot?.created(id);
      const attached = await docker.attachOutput(id, plan.outputBytes, attachAbort.signal);
      if (cancelled()) throw new RunnerError("timeout");
      await docker.startContainer(id);
      const deadline = AbortSignal.timeout(deadlineMs);
      const stop = AbortSignal.any([deadline, cancel]);
      // The hold: nothing the request asked for exists in the box until its network is exactly the pair (egress-lease.ts).
      await slot?.dispatch(id, plan.command, stop);
      let timedOut = false;
      let exitCode: number;
      try {
        exitCode = await docker.waitContainer(id, stop);
      } catch (error) {
        if (!stop.aborted) throw error;
        await docker.killContainer(id);
        // A caller that went away gets nothing back: the box is only removed.
        if (cancelled()) throw new RunnerError("timeout");
        timedOut = true;
        exitCode = await docker.waitContainer(id, AbortSignal.timeout(killGraceMs));
      }
      const drainTimer = setTimeout(() => { attachAbort.abort(); }, killGraceMs);
      drainTimer.unref();
      let output: Output;
      try {
        output = await attached.done;
      } finally {
        clearTimeout(drainTimer);
      }
      const stderr = splitVerified(output.stderr.toString("utf8"));
      // A box stopped at its deadline before the check finished never ran its command; anything else unverified is
      // a runtime that is not the one promised.
      if (!stderr.verified && !timedOut) throw new RunnerError("isolation-unavailable");
      result = { exitCode, timedOut, output: { ...output, stderr: Buffer.from(stderr.stderr, "utf8") }, durationMs: Date.now() - started };
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(attachTimer);
      cancel.removeEventListener("abort", onCancel);
      attachAbort.abort();
    }
    if (!(await this.#removeConfirmed(id))) throw new RunnerError("runner-failed");
    onRemoved();
    this.#leases.delete(conversation);
    await plan.cleanup?.();
    if (failure instanceof RunnerError && failure.reason === "isolation-unavailable") this.#runtimeMismatch();
    if (result === undefined) throw failure;
    return result;
  }

  /** A box showed the wrong runtime: refuse commands now and let a probe box decide, at once and at each sweep. */
  #runtimeMismatch(): void {
    this.#runtimeOk = false;
    if (!this.#closed) void this.verifyRuntime().catch(() => undefined);
  }

  async #removeConfirmed(id: string): Promise<boolean> {
    return removeBox(this.#options.docker, id).then(() => true, () => false);
  }

  /**
   * Removes boxes under this runner's owner that no running command holds, by exact id, and frees their leases: this
   * process's own at once, another process's only once the daemon says it is older than any command could run.
   */
  async reap(): Promise<number> {
    const { config, docker } = this.#options;
    const listed = await docker.listContainers(`${ownerLabel}=${config.owner}`);
    const oldest = Date.now() / 1000 - (config.timeoutSeconds + foreignGraceSeconds);
    let removed = 0;
    for (const box of listed) {
      const own = box.labels[instanceLabel] === this.#instance;
      if (own && this.#leases.get(box.labels[conversationLabel] ?? "")?.running === true) continue;
      if (!own && !(Number.isFinite(box.created) && box.created < oldest)) continue;
      if (await this.#removeConfirmed(box.id)) removed++;
    }
    const remaining = new Set((await docker.listContainers(`${ownerLabel}=${config.owner}`)).map((box) => box.id));
    for (const [conversation, lease] of this.#leases) {
      if (!lease.running && (lease.id === undefined || !remaining.has(lease.id))) this.#leases.delete(conversation);
    }
    return removed;
  }

  /** Reaps once now (a daemon that is down is retried by the timer) and then every `reapSeconds`. */
  async start(): Promise<void> {
    const sweep = async () => {
      const { probe, config } = this.#options;
      if (probe !== undefined) this.#admitted = await assertIsolationAvailable(config.isolation, probe).then(() => true, () => false);
      if (this.#admitted && !this.#runtimeOk) await this.verifyRuntime().catch(() => undefined);
      try {
        const removed = await this.reap();
        if (removed > 0) writeLog({ event: "sandbox-runner-reaped", removed });
        await this.sessions.reap().catch((error: unknown) => { writeLog({ event: "sandbox-runner-error", reason: toRunnerError(error).reason }); });
        await this.#options.sweep?.();
      } catch (error) {
        writeLog({ event: "sandbox-runner-error", reason: toRunnerError(error).reason });
      }
    };
    await sweep();
    this.#timer = setInterval(() => void sweep(), this.#options.config.reapSeconds * 1000);
    this.#timer.unref();
  }

  /** Takes no new command, kills every running box, waits for each removal, reaps leftovers; returns how many went. */
  async drain(): Promise<number> {
    this.close();
    const running = [...this.#inFlight];
    for (const one of running) one.abort.abort();
    await Promise.allSettled([this.sessions.drain(), ...running.map((one) => one.done)]);
    await this.#egress?.drain().catch(() => false);
    return running.filter((one) => one.removed()).length + await this.reap().catch(() => 0);
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#timer);
  }
}
