import type { Json, K8sApi } from "./k8s-http.ts";
import { jobNameLabel, missingExit, setupExit, wrapperWords } from "./k8s-spec.ts";
import { mismatchExit } from "./fingerprint.ts";
import type { Settled } from "./protocol.ts";

// The runs of the Kubernetes driver: which Pod's result counts, how every Pod of a run is stopped and confirmed gone,
// and `settle`, the engine's way to make a run it lost track of stop for good (ADR 0080, Rev 7 res. 3 and 4).

/** Resolves after `ms`, or at once when `signal` aborts; never rejects. */
export function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** A signal that fires at `until` (a `performance.now()` time), on the global timers; at once when it has passed. */
export function deadline(until: number): AbortSignal {
  const controller = new AbortController();
  const ms = until - performance.now();
  if (ms <= 0) controller.abort();
  else setTimeout(() => { controller.abort(); }, ms).unref();
  return controller.signal;
}

const obj = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(obj) : []);
/** A container's terminated state by name, from one of a Pod's status lists. */
const terminated = (pod: Json, field: "initContainerStatuses" | "containerStatuses", name: string): Json | undefined => {
  const status = list(obj(pod["status"])[field]).find((one) => one["name"] === name);
  const state = obj(obj(status)["state"]);
  return "terminated" in state ? obj(state["terminated"]) : undefined;
};
const text = (value: unknown): string => (typeof value === "string" ? value : "");
export const podName = (pod: Json): string => text(obj(pod["metadata"])["name"]);
export const podUid = (pod: Json): string => text(obj(pod["metadata"])["uid"]);
export const podPhase = (pod: Json): unknown => obj(pod["status"])["phase"];
/** A Pod that will run nothing more: a terminal phase and no container still running. */
export const podStopped = (pod: Json): boolean => (podPhase(pod) === "Succeeded" || podPhase(pod) === "Failed")
  && ![...list(obj(pod["status"])["initContainerStatuses"]), ...list(obj(pod["status"])["containerStatuses"])].some((one) => "running" in obj(one["state"]));
/** Every Pod the Job with this UID owns, never stopping at the first label match. */
export const ownedBy = (pods: Json[], jobUid: string): Json[] => pods.filter((pod) => list(obj(pod["metadata"])["ownerReferences"]).some((ref) => ref["uid"] === jobUid));

/** What one run's Pods say: the command's exit, a runtime that did not match, or nothing that can be shown. */
export type Outcome =
  | { kind: "result"; exitCode: number; outputIncomplete: boolean; message: string }
  | { kind: "isolation" }
  | { kind: "failed" };

/**
 * The result of a run from all of its Pods. A user run's winner is the one Pod whose claim container exited 0; a
 * claim's 120, 121 or 122 means that Pod's command never ran, and those codes are read from the claim container only.
 * No winner, more than one, or a winner whose box never terminated: nothing can be shown. A box's 119, 120 or 123 is
 * the wrapper's only with its exact word; any other exit is the command's own, complete only with `capture-ok`.
 */
export function arbitrate(pods: Json[], claims: boolean): Outcome {
  const winners = claims ? pods.filter((pod) => terminated(pod, "initContainerStatuses", "claim")?.["exitCode"] === 0) : pods;
  if (winners.length !== 1 || winners[0] === undefined) return { kind: "failed" };
  const box = terminated(winners[0], "containerStatuses", "box");
  const exitCode = box?.["exitCode"];
  if (box === undefined || typeof exitCode !== "number" || !Number.isInteger(exitCode)) return { kind: "failed" };
  const message = typeof box["message"] === "string" ? box["message"] : "";
  if ((exitCode === mismatchExit && message === wrapperWords.mismatch) || (exitCode === setupExit && message === wrapperWords.setup)) return { kind: "isolation" };
  if (exitCode === missingExit && message === wrapperWords.missing) return { kind: "failed" };
  return { kind: "result", exitCode, outputIncomplete: message !== wrapperWords.ok, message };
}

/** A Job that will create no more Pods: a `Complete` or `Failed` condition that is true. */
const jobFinished = (job: Json): boolean => list(obj(job["status"])["conditions"]).some((one) => (one["type"] === "Complete" || one["type"] === "Failed") && one["status"] === "True");

/** The quiescence barrier's rule: true only when every Job is finished and every box Pod has stopped. */
export const quiescent = (jobs: Json[], pods: Json[]): boolean => jobs.every(jobFinished) && pods.every(podStopped);

/**
 * Stops every box of a run until `until` (a `performance.now()` time) at the latest: the Job deleted in the
 * foreground, then each Pod with the run's job-name label (orphans keep it) deleted with its own UID and a one-second
 * grace. Every call carries what is left of that budget, so a slow API server cannot stretch it. Returns how many
 * objects may still exist; 0 means the Job and all its Pods are confirmed gone (404). A budget already spent sends
 * nothing and confirms nothing.
 */
export async function stopRun(api: K8sApi, runId: string, until: number): Promise<number> {
  const name = `box-${runId}`;
  const signal = deadline(until);
  let left = 1;
  while (!signal.aborted) {
    try {
      await api.deleteJob(name, signal);
      for (const pod of await api.listPods(`${jobNameLabel}=${name}`, signal)) await api.deletePod(podName(pod), podUid(pod), 1, signal);
      const [job, pods] = await Promise.all([api.getJob(name, signal), api.listPods(`${jobNameLabel}=${name}`, signal)]);
      left = pods.length + (job === undefined ? 0 : 1);
      if (left === 0) return 0;
    } catch {
      // An API error or a spent budget confirms nothing; the count stays as last seen.
    }
    await wait(Math.min(500, Math.max(0, until - performance.now())), signal);
  }
  return left;
}

const maxCancelled = 1024;
const settleBoundMs = 25_000;

/** The runs in flight on this runner and the ones the engine settled, which may never start. */
export class RunBook {
  readonly #api: K8sApi;
  readonly #cancelled = new Set<string>();
  readonly #inFlight = new Map<string, { abort: AbortController; done: Promise<unknown> }>();

  constructor(api: K8sApi) {
    this.#api = api;
  }

  /** Runs one exec, registered as in flight before any of its checks, so a settle from then on aborts it. */
  run<T>(runId: string, signal: AbortSignal | undefined, work: (abort: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    const onAbort = () => { abort.abort(); };
    if (signal?.aborted === true) abort.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = work(abort.signal);
    const entry = { abort, done: done.catch(() => undefined) };
    this.#inFlight.set(runId, entry);
    void entry.done.then(() => {
      signal?.removeEventListener("abort", onAbort);
      if (this.#inFlight.get(runId) === entry) this.#inFlight.delete(runId);
    });
    return done;
  }

  /** Checked right before `createJob`: a settled run never gets a Job. */
  cancelled(runId: string): boolean {
    return this.#cancelled.has(runId);
  }

  /** Every run in flight, for the SIGTERM drain. */
  get running(): { abort: AbortController; done: Promise<unknown> }[] {
    return [...this.#inFlight.values()];
  }

  /**
   * `POST /v1/settle`: the run can never start again, its exec (if any) is aborted and awaited, and every box of it
   * is deleted. `stopped` only once the Job and every Pod with its label are gone; else `pending` with the count.
   */
  async settle(runId: string): Promise<Settled> {
    const until = performance.now() + settleBoundMs;
    this.#cancelled.add(runId);
    if (this.#cancelled.size > maxCancelled) this.#cancelled.delete(this.#cancelled.values().next().value ?? "");
    const running = this.#inFlight.get(runId);
    if (running !== undefined) {
      running.abort.abort();
      await Promise.race([running.done, wait(Math.max(0, until - performance.now()))]);
    }
    const unconfirmed = await stopRun(this.#api, runId, until);
    return unconfirmed === 0 ? { state: "stopped", unconfirmed: 0 } : { state: "pending", unconfirmed };
  }
}
