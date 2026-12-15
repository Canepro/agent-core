import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { K8sConfig } from "./admission.ts";
import { boxEnvKeys, egressOwnerLabel, ownerLabel, sessionOwner } from "./docker-spec.ts";
import { egressPodLabel, memberLabel, sessionLabel } from "./k8s-names.ts";
import { K8sDriver } from "./k8s-driver.ts";
import { type Json, type K8sApi, K8sError } from "./k8s-http.ts";
import { boxLabel, jobNameLabel, wrapperWords } from "./k8s-spec.ts";
import type { RunExecRequest } from "./protocol.ts";
import { startServing } from "./start.ts";
import { testConfig } from "./test/fake-docker.ts";

// The Kubernetes driver against an in-memory API server: what it checks before it takes a command, how a run's
// result is read, and that every answer but `cleanup-unconfirmed` leaves no Job or Pod behind. Synthetic data only.

const owner = "runner-synthetic";
const selfUid = "11111111-2222-3333-4444-555555555555";
const k8s = (dir: string, overrides: Partial<K8sConfig> = {}): K8sConfig => ({
  namespace: "agents", pvc: "files", storageClasses: ["local-path"], engine: { key: "app", value: "engine" }, boxNetworkPolicy: "box-deny",
  boxServiceAccount: "box", runtimeClass: undefined, dnsIp: "10.0.0.10", egressProbeTarget: "192.0.2.1:443", probeGraceSeconds: 300, admissionPolicy: "box-policy",
  admissionEnforced: true, admissionDir: dir, cniEncrypted: false, self: { node: "node-a", pod: owner, uid: selfUid },
  apiHost: "10.0.0.1", apiPort: 443, caFile: "/dev/null", tokenFile: "/dev/null", runner: { key: "app", value: "runner" }, ...overrides,
});

interface PodPlan { phase: "Pending" | "Running" | "Succeeded" | "Failed"; claim?: number; box?: { exitCode: number; message: string }; conditions?: Json[] }

const matches = (item: Json, selector: string): boolean => selector.split(",").every((pair) => {
  const [key, value] = pair.split("="); return key !== undefined && value !== undefined && ((item["metadata"] as Json)["labels"] as Json | undefined)?.[key] === value;
});
/** An API server in memory: Jobs make the Pods `plan` says; deletes remove them unless `stuck`. */
class FakeApi implements K8sApi {
  jobs = new Map<string, Json>();
  pods = new Map<string, Json>();
  creates: string[] = [];
  podDeletes: { name: string; uid: string; grace: number }[] = [];
  stuck = false;
  plan: (job: Json) => PodPlan[] = () => [{ phase: "Succeeded", claim: 0, box: { exitCode: 0, message: wrapperWords.ok } }];
  /** As an enforced admission policy does: a Job mounting a Secret is denied by the policy by name. */
  dryRun: (job: Json) => void = (job) => { if (JSON.stringify(job).includes("probe-secret")) throw new K8sError("answer", 403, true); };
  policies: Json[] = [{ metadata: { name: "box-deny" }, spec: { podSelector: { matchLabels: { [boxLabel]: "true" } }, policyTypes: ["Ingress", "Egress"] } }];
  pvc: Json | undefined = { spec: { storageClassName: "local-path" }, status: { phase: "Bound", capacity: { storage: "1Gi" } } };
  enginePods: Json[] = [];
  probeMessage = probeLine();
  /** The probe box's Pods, when set; else one that passes. */
  probePlan: PodPlan[] | undefined;
  /** How long each read and delete takes; a call's signal cuts it short with a timeout, as the real client does. */
  latency = 0;
  /** Answers the runner's delete of its own Pod, when set. */
  selfDelete: (() => Promise<void>) | undefined;
  /** Holds the policy list until it resolves, when set. */
  policiesHeld: Promise<void> | undefined;
  #uid = 0;

  #late<T>(answer: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.latency === 0) return answer();
    return new Promise((resolve, reject) => {
      const cut = () => { clearTimeout(timer); reject(new K8sError("timeout")); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", cut); answer().then(resolve, reject); }, this.latency);
      if (signal?.aborted === true) cut(); else signal?.addEventListener("abort", cut, { once: true });
    });
  }

  createJob(job: Json): Promise<Json> {
    const meta = job["metadata"] as Json, name = String(meta["name"]), labels = meta["labels"] as Json;
    this.creates.push(name);
    if (this.jobs.has(name)) return Promise.reject(new K8sError("answer", 409));
    const uid = `job-${String(++this.#uid)}`;
    const user = "initContainers" in (((job["spec"] as Json)["template"] as Json)["spec"] as Json);
    const plans = user ? this.plan(job) : this.probePlan ?? [{ phase: "Succeeded" as const, box: { exitCode: 0, message: this.probeMessage } }];
    this.jobs.set(name, { metadata: { name, uid, labels }, status: { conditions: plans.every((one) => one.phase === "Succeeded" || one.phase === "Failed") ? [{ type: "Complete", status: "True" }] : [] } });
    for (const [index, one] of plans.entries()) this.addPod(`${name}-${String(index)}`, name, uid, one, labels);
    return Promise.resolve({});
  }
  addPod(name: string, job: string, jobUid: string, one: PodPlan, labels: Json = {}): void {
    const terminated = (exitCode: number, message = "") => ({ state: { terminated: { exitCode, message } } });
    this.pods.set(name, {
      metadata: { name, uid: `uid-${name}`, labels: { ...labels, [jobNameLabel]: job, [boxLabel]: "true" }, ownerReferences: [{ uid: jobUid }] },
      status: {
        phase: one.phase,
        ...(one.conditions === undefined ? {} : { conditions: one.conditions }),
        initContainerStatuses: one.claim === undefined ? [] : [{ name: "claim", ...terminated(one.claim) }],
        containerStatuses: one.box === undefined ? [] : [{ name: "box", ...terminated(one.box.exitCode, one.box.message) }],
      },
    });
  }
  /** Moves a Job's Pods on: the box ends with `box`, the Job completes. */
  finish(job: string, box: { exitCode: number; message: string }): void {
    for (const pod of this.podsOf(job)) Object.assign(pod["status"] as Json, { phase: "Succeeded", containerStatuses: [{ name: "box", state: { terminated: box } }] });
    Object.assign(this.jobs.get(job)?.["status"] as Json, { conditions: [{ type: "Complete", status: "True" }] });
  }
  podsOf(job: string): Json[] {
    return [...this.pods.values()].filter((pod) => ((pod["metadata"] as Json)["labels"] as Json)[jobNameLabel] === job);
  }
  dryRunCreateJob(job: Json): Promise<Json> {
    return new Promise((resolve) => { this.dryRun(job); resolve({}); });
  }
  deleteJob(name: string, signal?: AbortSignal): Promise<void> {
    return this.#late(() => {
      if (this.stuck) return Promise.resolve();
      for (const pod of this.podsOf(name)) this.pods.delete(String((pod["metadata"] as Json)["name"]));
      this.jobs.delete(name);
      return Promise.resolve();
    }, signal);
  }
  getJob(name: string, signal?: AbortSignal): Promise<Json | undefined> { return this.#late(() => Promise.resolve(this.jobs.get(name)), signal); }
  listJobs(selector: string): Promise<Json[]> { return Promise.resolve([...this.jobs.values()].filter((job) => matches(job, selector))); }
  listPods(selector: string, signal?: AbortSignal): Promise<Json[]> {
    if (selector.startsWith(`${jobNameLabel}=`)) return this.#late(() => Promise.resolve(this.podsOf(selector.slice(jobNameLabel.length + 1))), signal);
    if (selector === "app=engine") return Promise.resolve(this.enginePods);
    return Promise.resolve([...this.pods.values()].filter((pod) => matches(pod, selector)));
  }
  getPod(name: string): Promise<Json | undefined> { return Promise.resolve(this.pods.get(name)); }
  deletePod(name: string, uid: string, grace: number, signal?: AbortSignal): Promise<void> {
    this.podDeletes.push({ name, uid, grace });
    if (name === owner && this.selfDelete !== undefined) return this.selfDelete();
    return this.#late(() => {
      const pod = this.pods.get(name);
      if (!this.stuck && pod !== undefined && (pod["metadata"] as Json)["uid"] === uid) this.pods.delete(name);
      return Promise.resolve();
    }, signal);
  }
  getPvc(): Promise<Json | undefined> { return Promise.resolve(this.pvc); }
  async listNetworkPolicies(_signal?: AbortSignal, selector?: string): Promise<Json[]> {
    await this.policiesHeld;
    return selector === undefined ? this.policies : this.policies.filter((one) => matches(one, selector));
  }
  // No browser image or online request in these tests: nothing makes a session Pod or a member policy.
  createPod(): Promise<Json> { return Promise.reject(new K8sError("answer", 403)); }
  dryRunCreatePod(): Promise<Json> { return Promise.reject(new K8sError("answer", 403)); }
  createNetworkPolicy(): Promise<Json> { return Promise.reject(new K8sError("answer", 403)); }
  dryRunCreateNetworkPolicy(): Promise<Json> { return Promise.reject(new K8sError("answer", 403)); }
  deleteNetworkPolicy(name: string): Promise<void> {
    this.policies = this.policies.filter((one) => (one["metadata"] as Json)["name"] !== name);
    return Promise.resolve();
  }
  dryRunDeleteNetworkPolicy(): Promise<void> { return Promise.reject(new K8sError("answer", 403)); }
}

const config = testConfig({ SANDBOX_RUNNER_ISOLATION: "container", SANDBOX_RUNNER_CONCURRENCY: "1" });

/** What deploy/engine/box-probe.sh prints from inside a box that matches these settings, then the wrapper's word. */
function probeLine(): string {
  const fact = {
    probe: 1, uid: 1000, gid: 1000, hostname: "box", seccomp: "2", noNewPrivs: "1", env: [...boxEnvKeys].sort(),
    ulimit: { core: "0", nofile: String(config.limits.nofile), fsize: String(Math.max(1, Math.floor(config.limits.fileBytes / 512))) },
    egress: { dnsTcp: "closed", dnsUdp: "none", apiTcp: "closed", offCluster: "closed" },
  };
  return `${JSON.stringify(fact)}\n${wrapperWords.ok}`;
}

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function admissionDir() {
  const dir = mkdtempSync(join(tmpdir(), "k8s-admission-"));
  dirs.push(dir);
  for (const name of ["box-current", "box-previous", "wrapper-current", "wrapper-previous"]) writeFileSync(join(dir, name), "same\n");
  return dir;
}

async function started(setup: (api: FakeApi) => void = () => undefined, overrides: Partial<K8sConfig> = {}) {
  const dir = admissionDir();
  const api = new FakeApi();
  setup(api);
  const driver = new K8sDriver({ config, k8s: k8s(dir, overrides), api, image: `registry.invalid/box@sha256:${"a".repeat(64)}` });
  await driver.check();
  return { api, driver, dir };
}
let next = 0;
const request = (overrides: Partial<RunExecRequest> = {}): RunExecRequest => ({
  conversation: { agentId: "a", roomId: "r", threadId: "t" }, files: { room: ["agent-1", "room-1"], thread: "thread-1" },
  runId: (++next).toString(16).padStart(32, "0"), ...overrides,
});
/** The engine's Pod as the API server shows it once it runs Ready on `node`. */
const readyEngine = (node: string): Json => ({ status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] }, spec: { nodeName: node } });
const empty = (api: FakeApi) => [api.jobs.size, api.pods.size];

describe("before any command", () => {
  it("limits Kubernetes runner connections to twice the configured concurrency", async () => {
    const dir = admissionDir();
    const secret = join(dir, "secret");
    writeFileSync(secret, "synthetic-runner-secret-0123456789abcdef", { mode: 0o600 });
    const api = vi.spyOn(await import("./k8s-http.ts"), "k8sHttp").mockResolvedValue(new FakeApi());
    try {
      const { server, driver } = await startServing({
        SANDBOX_RUNNER_DRIVER: "k8s", SANDBOX_RUNNER_CONCURRENCY: "16", SANDBOX_RUNNER_ISOLATION: "container",
        SANDBOX_RUNNER_IMAGE: `registry.invalid/box@sha256:${"a".repeat(64)}`, SANDBOX_RUNNER_UID: "1000", SANDBOX_RUNNER_GID: "1000",
        SANDBOX_RUNNER_LISTEN: `unix:${join(dir, "runner.sock")}`, SANDBOX_RUNNER_SECRET_FILE: secret,
        SANDBOX_RUNNER_K8S_NAMESPACE: "agents", SANDBOX_RUNNER_K8S_ALLOWED_STORAGE_CLASSES: "local-path",
        SANDBOX_RUNNER_K8S_ADMISSION_DIR: dir, SANDBOX_RUNNER_K8S_BOX_NETPOL: "box-deny",
        SANDBOX_RUNNER_K8S_NODE_NAME: "node-a", SANDBOX_RUNNER_K8S_POD_NAME: owner, SANDBOX_RUNNER_K8S_POD_UID: selfUid,
        SANDBOX_RUNNER_K8S_EGRESS_PROBE_TARGET: "192.0.2.1:443", SANDBOX_RUNNER_K8S_DNS_IP: "10.0.0.10", KUBERNETES_SERVICE_HOST: "10.0.0.1",
      });
      try {
        expect(server.maxConnections).toBe(32);
      } finally {
        server.close();
        await driver.drain();
      }
    } finally {
      api.mockRestore();
    }
  });

  it("removes at start the gates, member policies, loose Pods and session Pods a runner with internet and browser on left, with both now off", async () => {
    const dir = admissionDir();
    const secret = join(dir, "secret");
    writeFileSync(secret, "synthetic-runner-secret-0123456789abcdef", { mode: 0o600 });
    const fake = new FakeApi();
    // What an earlier runner under this owner left: a gate Job and its Pod, a Pod whose Job is already gone, a member policy.
    const left = { labels: { [egressOwnerLabel]: "sandbox-runner", [egressPodLabel]: "true" }, annotations: { [egressOwnerLabel]: "sandbox-runner" } };
    fake.jobs.set("egress-0123456789abcdef", { metadata: { name: "egress-0123456789abcdef", uid: "job-gate", ...left } });
    fake.pods.set("egress-0123456789abcdef-x", { metadata: { name: "egress-0123456789abcdef-x", uid: "uid-gate", labels: { ...left.labels, [jobNameLabel]: "egress-0123456789abcdef" }, annotations: left.annotations } });
    fake.pods.set("egress-fedcba9876543210-y", { metadata: { name: "egress-fedcba9876543210-y", uid: "uid-loose", labels: { ...left.labels, [jobNameLabel]: "egress-fedcba9876543210" }, annotations: left.annotations } });
    // A session's deadline ends its Pod without deleting it.
    fake.pods.set(`session-${"c".repeat(32)}`, { metadata: { name: `session-${"c".repeat(32)}`, uid: "uid-session", labels: { [sessionLabel]: "true", [sessionOwner]: "sandbox-runner" } }, status: { phase: "Failed" } });
    fake.policies.push({ metadata: { name: "ac-egress-m-0a1b2c3d-out", labels: { [egressOwnerLabel]: "sandbox-runner" }, annotations: left.annotations }, spec: { podSelector: { matchLabels: { [memberLabel]: "0a1b2c3d" } } } });
    const api = vi.spyOn(await import("./k8s-http.ts"), "k8sHttp").mockResolvedValue(fake);
    try {
      const { server, driver } = await startServing({
        SANDBOX_RUNNER_DRIVER: "k8s", SANDBOX_RUNNER_ISOLATION: "container", SANDBOX_RUNNER_INTERNET_CEILING: "none",
        SANDBOX_RUNNER_IMAGE: `registry.invalid/box@sha256:${"a".repeat(64)}`, SANDBOX_RUNNER_UID: "1000", SANDBOX_RUNNER_GID: "1000",
        SANDBOX_RUNNER_LISTEN: `unix:${join(dir, "runner.sock")}`, SANDBOX_RUNNER_SECRET_FILE: secret,
        SANDBOX_RUNNER_K8S_NAMESPACE: "agents", SANDBOX_RUNNER_K8S_ALLOWED_STORAGE_CLASSES: "local-path",
        SANDBOX_RUNNER_K8S_ADMISSION_DIR: dir, SANDBOX_RUNNER_K8S_BOX_NETPOL: "box-deny",
        SANDBOX_RUNNER_K8S_NODE_NAME: "node-a", SANDBOX_RUNNER_K8S_POD_NAME: owner, SANDBOX_RUNNER_K8S_POD_UID: selfUid,
        SANDBOX_RUNNER_K8S_EGRESS_PROBE_TARGET: "192.0.2.1:443", SANDBOX_RUNNER_K8S_DNS_IP: "10.0.0.10", KUBERNETES_SERVICE_HOST: "10.0.0.1",
      });
      try {
        expect([...fake.jobs.keys()].filter((one) => one.startsWith("egress-"))).toEqual([]);
        expect([...fake.pods.keys()].filter((one) => one.startsWith("egress-") || one.startsWith("session-"))).toEqual([]);
        expect(fake.policies.map((one) => (one["metadata"] as Json)["name"])).toEqual(["box-deny"]);
      } finally {
        server.close();
        await driver.drain();
      }
    } finally {
      api.mockRestore();
    }
  });

  it("takes commands only when the volume, the policies, admission and a probe box all agree", async () => {
    expect((await started()).driver.reason).toBeUndefined();
    const refusals: [string, (api: FakeApi) => void, string][] = [
      ["a storage class outside the allowlist", (api) => { api.pvc = { spec: { storageClassName: "fast" }, status: { phase: "Bound", capacity: { storage: "1Gi" } } }; }, "isolation-unavailable"],
      ["another policy that lets a box talk", (api) => { api.policies.push({ metadata: { name: "open" }, spec: { podSelector: {}, egress: [{}] } }); }, "isolation-unavailable"],
      ["an admission denial naming the policy", (api) => { api.dryRun = () => { throw new K8sError("answer", 403, true); }; }, "box-not-admitted"],
      ["an enforced policy that admits a Secret volume", (api) => { api.dryRun = () => undefined; }, "isolation-unavailable"],
      ["a probe box whose runtime differs", (api) => { api.probeMessage = probeLine().replace('"seccomp":"2"', '"seccomp":"0"'); }, "isolation-unavailable"],
    ];
    for (const [name, setup, reason] of refusals) {
      const { driver, api } = await started(setup);
      expect(driver.reason, name).toBe(reason);
      const before = api.creates.length;
      await expect(driver.run(request()), name).rejects.toMatchObject({ reason });
      expect(api.creates.length, name).toBe(before);
    }
  });

  it("judges every other policy on every label a box Pod carries, and lets one pass only if it provably misses a box", async () => {
    const policy = (podSelector: Json): Json => ({ metadata: { name: "other" }, spec: { podSelector, egress: [{}] } });
    const rows: [string, Json, string | undefined][] = [
      ["a Job controller label that exists", { matchExpressions: [{ key: "job-name", operator: "Exists" }] }, "isolation-unavailable"],
      ["the long Job name label that exists", { matchExpressions: [{ key: jobNameLabel, operator: "Exists" }] }, "isolation-unavailable"],
      ["a controller UID it cannot know", { matchLabels: { "controller-uid": "0b0e" } }, "isolation-unavailable"],
      ["the owner and a conversation of any value", { matchExpressions: [{ key: "agent-core.sandbox.owner", operator: "In", values: [owner] }, { key: "agent-core.sandbox.conversation", operator: "NotIn", values: ["x"] }] }, "isolation-unavailable"],
      ["an operator it does not know", { matchExpressions: [{ key: boxLabel, operator: "Gt", values: ["1"] }] }, "isolation-unavailable"],
      ["a label no box carries", { matchExpressions: [{ key: "app", operator: "Exists" }] }, undefined],
      ["another owner", { matchLabels: { "agent-core.sandbox.owner": "someone-else" } }, undefined],
      ["no Job name at all", { matchExpressions: [{ key: "job-name", operator: "DoesNotExist" }] }, undefined],
    ];
    for (const [name, selector, reason] of rows) expect((await started((api) => { api.policies.push(policy(selector)); })).driver.reason, name).toBe(reason);
  });

  it("reports whether the policy still admits a previous image or wrapper", async () => {
    const { driver, dir } = await started();
    expect((await driver.doctor()).previousPairOpen).toBe(false);
    writeFileSync(join(dir, "wrapper-previous"), "older\n");
    expect((await driver.doctor()).previousPairOpen).toBe(true);
    rmSync(join(dir, "box-previous"));
    expect((await driver.doctor()).previousPairOpen).toBe(true);
  });
});

describe("one run", () => {
  it("returns the box's exit and words, and leaves no Job or Pod behind", async () => {
    const { api, driver } = await started();
    api.plan = () => [{ phase: "Succeeded", claim: 0, box: { exitCode: 3, message: wrapperWords.ok } }];
    const result = await driver.run(request());
    expect([result.exitCode, result.timedOut, "outputIncomplete" in result, empty(api)]).toEqual([3, false, false, [0, 0]]);
    api.plan = () => [{ phase: "Succeeded", claim: 0, box: { exitCode: 0, message: wrapperWords.incomplete } }];
    expect(await driver.run(request())).toMatchObject({ exitCode: 0, outputIncomplete: true });
    expect(api.podDeletes.every((one) => one.grace >= 1 && one.uid.startsWith("uid-"))).toBe(true);
  });

  it("never retries a create: a run whose Job exists is torn down and answers runner-failed", async () => {
    const { api, driver } = await started();
    const one = request();
    api.jobs.set(`box-${one.runId}`, { metadata: { name: `box-${one.runId}`, uid: "earlier" }, status: {} });
    await expect(driver.run(one)).rejects.toMatchObject({ reason: "runner-failed" });
    expect([api.creates.filter((name) => name === `box-${one.runId}`).length, empty(api)]).toEqual([1, [0, 0]]);
  });

  it("answers box-not-admitted when admission denies the create, which made nothing", async () => {
    const { api, driver } = await started();
    api.createJob = () => Promise.reject(new K8sError("answer", 422, true));
    await expect(driver.run(request())).rejects.toMatchObject({ reason: "box-not-admitted" });
  });

  it("answers cleanup-unconfirmed only after the 10 s wait, and holds the run as unconfirmed", async () => {
    const { api, driver } = await started();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    api.stuck = true;
    const running = driver.run(request());
    const settled = running.then(() => "answered", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(await Promise.race([settled, Promise.resolve("waiting")])).toBe("waiting");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await settled).toMatchObject({ reason: "cleanup-unconfirmed" });
    expect((await driver.doctor()).unconfirmed).toBe(1);
  });

  it("keeps every teardown inside its budget when the API server answers slowly", async () => {
    const { api, driver } = await started();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    api.plan = () => [{ phase: "Running", claim: 0 }];
    const caller = new AbortController();
    const one = request();
    const ran = driver.run(one, caller.signal).then(() => "answered", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    api.latency = 60_000;
    caller.abort();
    await vi.advanceTimersByTimeAsync(10_500);
    expect(await Promise.race([ran, Promise.resolve("waiting")])).toMatchObject({ reason: "cleanup-unconfirmed" });
    let settled: unknown = "waiting";
    void driver.settle(one.runId).then((answer) => { settled = answer; });
    await vi.advanceTimersByTimeAsync(25_500);
    expect(settled).toMatchObject({ state: "pending" });
  });

  // Regression: a settle that landed before the create still let the box start (Rev 7 res. 4 item 3).
  it("never creates a run the engine settled, and settles an orphaned Pod only once it is gone", async () => {
    const { api, driver } = await started();
    const settledFirst = request();
    expect(await driver.settle(settledFirst.runId)).toEqual({ state: "stopped", unconfirmed: 0 });
    await expect(driver.run(settledFirst)).rejects.toMatchObject({ reason: "runner-failed" });
    expect(api.creates).not.toContain(`box-${settledFirst.runId}`);
    const orphan = request();
    api.addPod("orphan", `box-${orphan.runId}`, "gone-job", { phase: "Running", claim: 0 });
    api.stuck = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    const pending = driver.settle(orphan.runId);
    await vi.advanceTimersByTimeAsync(26_000);
    expect(await pending).toEqual({ state: "pending", unconfirmed: 1 });
    api.stuck = false;
    expect(await driver.settle(orphan.runId)).toEqual({ state: "stopped", unconfirmed: 0 });
    expect(api.podDeletes.filter((one) => one.name === "orphan").every((one) => one.uid === "uid-orphan" && one.grace === 1)).toBe(true);
  });

  it("never creates a run that waited more than 15 s for a slot", async () => {
    const { api, driver } = await started();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    api.plan = () => [{ phase: "Running", claim: 0 }];
    const first = request();
    const holding = driver.run(first).catch(() => undefined);
    const waiting = request();
    const late = driver.run(waiting).then(() => "ran", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(16_000);
    api.finish(`box-${first.runId}`, { exitCode: 0, message: wrapperWords.ok });
    await vi.advanceTimersByTimeAsync(1_000);
    await holding;
    expect(await late).toMatchObject({ reason: "capacity" });
    expect(api.creates).not.toContain(`box-${waiting.runId}`);
  });

  it("allows 27 s Pending then 30 s Running, and times out past either limit", async () => {
    const { api, driver } = await started();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    const slow = request();
    api.plan = () => [{ phase: "Pending" }];
    const ran = driver.run(slow);
    await vi.advanceTimersByTimeAsync(27_000);
    for (const pod of api.podsOf(`box-${slow.runId}`)) Object.assign(pod["status"] as Json, { phase: "Running", initContainerStatuses: [{ name: "claim", state: { terminated: { exitCode: 0 } } }] });
    await vi.advanceTimersByTimeAsync(29_500);
    api.finish(`box-${slow.runId}`, { exitCode: 4, message: wrapperWords.ok });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await ran).toMatchObject({ exitCode: 4, timedOut: false });

    const never = driver.run(request());
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await never).toMatchObject({ timedOut: true });
    api.plan = () => [{ phase: "Running", claim: 0 }];
    const long = driver.run(request());
    await vi.advanceTimersByTimeAsync(31_000);
    expect([await long, empty(api)]).toEqual([expect.objectContaining({ timedOut: true }), [0, 0]]);
  });
});

describe("the runner's own lifecycle", () => {
  it("keeps taking commands without checking the engine node when the CNI is encrypted", async () => {
    const { api, driver } = await started(undefined, { cniEncrypted: true, self: undefined });
    api.enginePods = [readyEngine("node-b")];
    const lists = vi.spyOn(api, "listPods");
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    await driver.start();
    const initialProbes = api.creates.length;
    await vi.advanceTimersByTimeAsync(60_500);
    expect(api.creates).toHaveLength(initialProbes + 2);
    expect(driver.reason).toBeUndefined();
    expect(lists).not.toHaveBeenCalledWith("app=engine");
    await expect(driver.run(request())).resolves.toMatchObject({ exitCode: 0 });
    await driver.drain();
  });

  // Regression: an engine Pod that was Running on another node counted as moved even while it was not Ready or was
  // being deleted, so an unhealthy or leaving replacement closed the runner, drained it and deleted it.
  it("deletes its own Pod by UID after the engine runs Ready on another node at two sweeps; a Pending, unready or terminating engine changes nothing", async () => {
    const { api, driver } = await started();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    await driver.start();
    const others: [string, Json][] = [
      ["Pending", { status: { phase: "Pending" }, spec: {} }],
      ["Running, not Ready", { status: { phase: "Running", conditions: [{ type: "Ready", status: "False" }] }, spec: { nodeName: "node-b" } }],
      ["Ready, terminating", { metadata: { deletionTimestamp: "2026-01-01T00:00:00Z" }, status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] }, spec: { nodeName: "node-b" } }],
    ];
    for (const [name, pod] of others) {
      api.enginePods = [pod];
      await vi.advanceTimersByTimeAsync(60_000);
      expect([driver.reason, api.podDeletes.filter((one) => one.name === owner)], name).toEqual([undefined, []]);
    }
    api.enginePods = [readyEngine("node-b")];
    await vi.advanceTimersByTimeAsync(30_500);
    expect([driver.reason, api.podDeletes.filter((one) => one.name === owner)]).toEqual(["runner-node-mismatch", []]);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(api.podDeletes.filter((one) => one.name === owner)).toEqual([{ name: owner, uid: selfUid, grace: 1 }]);
    await driver.drain();
  });

  it("stays closed from the first sweep that finds the engine moved, drains its run, then deletes itself, held or failed", async () => {
    const answers: [string, () => Promise<void>][] = [["held", () => new Promise<void>(() => undefined)], ["failed", () => Promise.reject(new K8sError("answer", 500))]];
    for (const [name, answer] of answers) {
      const { api, driver } = await started();
      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
      await driver.start();
      let jobsAtSelfDelete = -1;
      api.selfDelete = () => { jobsAtSelfDelete = api.jobs.size; return answer(); };
      api.plan = () => [{ phase: "Pending" }];
      await vi.advanceTimersByTimeAsync(25_000);
      const active = request();
      const ran = driver.run(active).then(() => "ran", (error: unknown) => error);
      api.enginePods = [readyEngine("node-b")];
      await vi.advanceTimersByTimeAsync(5_500);
      expect([driver.reason, api.jobs.has(`box-${active.runId}`)], name).toEqual(["runner-node-mismatch", true]);
      await vi.advanceTimersByTimeAsync(10_000);
      for (const pod of api.podsOf(`box-${active.runId}`)) Object.assign(pod["status"] as Json, { phase: "Running", initContainerStatuses: [{ name: "claim", state: { terminated: { exitCode: 0 } } }] });
      await vi.advanceTimersByTimeAsync(20_000);
      const late = driver.run(request()).then(() => "ran", (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(15_000);
      expect([await ran, await late, jobsAtSelfDelete, driver.reason, empty(api)], name).toEqual([
        expect.objectContaining({ reason: "timeout" }), expect.objectContaining({ reason: "runner-node-mismatch" }), 0, "runner-node-mismatch", [0, 0],
      ]);
      vi.useRealTimers();
    }
  });

  it("keeps the last verdict while the scheduler has no room for the probe box, and only then", async () => {
    const { api, driver } = await started();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    await driver.start();
    const full = { type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/3 nodes are available: 1 Insufficient cpu." };
    // A node busy with sessions: the probe waits out its Pending limit, and the runner still takes commands.
    api.probePlan = [{ phase: "Pending", conditions: [full] }];
    await vi.advanceTimersByTimeAsync(30_000 + 31_000);
    expect(driver.reason).toBeUndefined();
    // Pending for any other cause (here: never scheduled, no word why) proves nothing good: commands stop.
    api.probePlan = [{ phase: "Pending" }];
    await vi.advanceTimersByTimeAsync(30_000 + 31_000);
    expect(driver.reason).toBe("isolation-unavailable");
    // And no room afterwards keeps that failure, rather than reopening.
    api.probePlan = [{ phase: "Pending", conditions: [full] }];
    await vi.advanceTimersByTimeAsync(30_000 + 31_000);
    expect(driver.reason).toBe("isolation-unavailable");
  });

  it("never reopens on a full node after a box tripped, nor once the grace since the last passing probe ran out", async () => {
    const { api, driver } = await started();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    await driver.start();
    const full = { type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/3 nodes are available: 1 Insufficient memory." };
    // A box that finds the wrong runtime closes the runner; a full node at the next sweeps proves nothing, so it stays closed.
    api.plan = () => [{ phase: "Succeeded", claim: 0, box: { exitCode: 119, message: wrapperWords.mismatch } }];
    await expect(driver.run(request())).rejects.toMatchObject({ reason: "isolation-unavailable" });
    api.probePlan = [{ phase: "Pending", conditions: [full] }];
    await vi.advanceTimersByTimeAsync(2 * (30_000 + 31_000));
    expect(driver.reason).toBe("isolation-unavailable");
    // A probe that runs again reopens it; then a node full for longer than the 300 s grace closes it.
    api.probePlan = undefined;
    await vi.advanceTimersByTimeAsync(30_000 + 31_000);
    expect(driver.reason).toBeUndefined();
    api.probePlan = [{ phase: "Pending", conditions: [full] }];
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(driver.reason).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(driver.reason).toBe("isolation-unavailable");
  });

  it("never lets a sweep that began earlier reopen what a run found while it ran", async () => {
    const { api, driver } = await started();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    await driver.start();
    const opens: (() => void)[] = [];
    api.policiesHeld = new Promise<void>((resolve) => { opens.push(resolve); });
    await vi.advanceTimersByTimeAsync(30_500);
    api.plan = () => [{ phase: "Succeeded", claim: 0, box: { exitCode: 119, message: wrapperWords.mismatch } }];
    await expect(driver.run(request())).rejects.toMatchObject({ reason: "isolation-unavailable" });
    api.policiesHeld = undefined;
    for (const open of opens) open();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(driver.reason).toBe("isolation-unavailable");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(driver.reason).toBeUndefined();
  });

  it("on SIGTERM aborts the run in flight and holds until no Job or Pod of it is live", async () => {
    const { api, driver } = await started();
    api.plan = () => [{ phase: "Running", claim: 0 }];
    const run = driver.run(request()).then(() => "ran", (error: unknown) => error);
    await vi.waitFor(() => { expect(api.jobs.size).toBe(1); });
    expect(await driver.drain()).toBe(1);
    expect([await run, empty(api)]).toEqual([expect.objectContaining({ reason: "timeout" }), [0, 0]]);
    await expect(driver.run(request())).rejects.toMatchObject({ reason: "isolation-unavailable" });
  });

  // Regression: without self, two incarnations shared owner "sandbox-runner", so drain waited on the other's live box.
  it("drains without waiting on another incarnation's live box when self is absent", async () => {
    const { api, driver: first, dir } = await started(undefined, { cniEncrypted: true, self: undefined });
    const second = new K8sDriver({ config, k8s: k8s(dir, { cniEncrypted: true, self: undefined }), api, image: `registry.invalid/box@sha256:${"a".repeat(64)}` });
    await second.check();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "performance"] });
    api.plan = () => [{ phase: "Running", claim: 0 }];
    const active = second.run(request()).then(() => "ran", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const drained = first.drain().then(() => "drained");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.race([drained, Promise.resolve("waiting")])).toBe("drained");
    expect(((api.jobs.values().next().value?.["metadata"] as Json | undefined)?.["labels"] as Json | undefined)?.[ownerLabel]).toMatch(/^sandbox-runner-[0-9a-f]{24}$/);
    expect(await second.drain()).toBe(1);
    expect([await active, empty(api)]).toEqual([expect.objectContaining({ reason: "timeout" }), [0, 0]]);
  });
});
