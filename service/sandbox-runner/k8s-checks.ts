import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { K8sConfig } from "./admission.ts";
import { boxEnvKeys, type BoxLimits, conversationLabel, instanceLabel } from "./docker-spec.ts";
import { gvisorProcVersion } from "./fingerprint.ts";
import { type Json, type K8sApi, K8sError } from "./k8s-http.ts";
import { boxLabel, jobNameLabel, wrapperWords } from "./k8s-spec.ts";
import type { IsolationLevel, RunnerReason } from "./protocol.ts";

// What the Kubernetes driver checks before it takes a command, at start and at every sweep (ADR 0080 C.2.3): the
// files volume, the namespace's NetworkPolicies, the admission policy's verdict on a box Job, and what a probe box
// measured from inside. Each check answers with one fixed reason or nothing; none of them changes the cluster.

const obj = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(obj) : []);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The files volume: bound, with a capacity, on a storage class the platform team allowed (or the test opt-out). */
export async function volumeReason(api: K8sApi, config: K8sConfig, allowUnbounded: boolean): Promise<RunnerReason | undefined> {
  const pvc = await api.getPvc(config.pvc);
  const status = obj(pvc?.["status"]);
  const storageClass = obj(pvc?.["spec"])["storageClassName"];
  const bound = status["phase"] === "Bound" && typeof obj(status["capacity"])["storage"] === "string";
  const allowed = typeof storageClass === "string" && config.storageClasses.includes(storageClass);
  return bound && (allowed || allowUnbounded) ? undefined : "isolation-unavailable";
}

/** The Job controller's labels on every Pod it makes; their values (the Job's name and UID) differ per run. */
const controllerLabels = [jobNameLabel, "batch.kubernetes.io/controller-uid", "job-name", "controller-uid"];

/**
 * Every label a box Pod carries, from a box Job built the way a run builds one: the template's labels, with the
 * instance and the conversation unknown (`undefined`, any value), and the Job controller's labels, also unknown.
 */
export function boxLabels(job: Json): Record<string, string | undefined> {
  const labels: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(obj(obj(obj(obj(job["spec"])["template"])["metadata"])["labels"]))) labels[key] = typeof value === "string" ? value : undefined;
  labels[instanceLabel] = undefined;
  labels[conversationLabel] = undefined;
  for (const key of controllerLabels) labels[key] = undefined;
  return labels;
}

/**
 * Whether a Pod selector could pick a box with these labels. It excludes the box only when it requires something
 * the box provably lacks: a key the box does not carry, a known value that differs, or no such key where the box has
 * one. An unknown value matches anything, so it never proves exclusion, and an unknown shape counts as a match.
 */
export function mayPickBox(selector: Json, labels: Record<string, string | undefined>): boolean {
  const has = (key: string) => Object.hasOwn(labels, key);
  for (const [key, value] of Object.entries(obj(selector["matchLabels"]))) {
    if (!has(key) || (labels[key] !== undefined && labels[key] !== value)) return false;
  }
  for (const expression of list(selector["matchExpressions"])) {
    const key = String(expression["key"]);
    const values = Array.isArray(expression["values"]) ? expression["values"] as unknown[] : [];
    const label = labels[key];
    const operator = expression["operator"];
    if ((operator === "In" || operator === "Exists") && !has(key)) return false;
    if (operator === "In" && label !== undefined && !values.includes(label)) return false;
    if (operator === "NotIn" && label !== undefined && values.includes(label)) return false;
    if (operator === "DoesNotExist" && has(key)) return false;
  }
  return true;
}

/** Whether a policy could pick a Pod with these labels (mayPickBox) and allows it anything: an allow rule adds to a deny-all. */
export function opens(policy: Json, labels: Record<string, string | undefined>): boolean {
  const spec = obj(policy["spec"]);
  return mayPickBox(obj(spec["podSelector"]), labels) && (list(spec["ingress"]).length > 0 || list(spec["egress"]).length > 0);
}

/**
 * The box policy selects exactly the box label and allows nothing in or out; no other policy in the namespace that
 * could select a box Pod, judged on every label it carries, allows anything (an allow rule adds to the box's
 * deny-all).
 */
export async function policiesReason(api: K8sApi, config: K8sConfig, labels: Record<string, string | undefined>): Promise<RunnerReason | undefined> {
  const policies = await api.listNetworkPolicies();
  const boxPolicy = policies.find((one) => obj(one["metadata"])["name"] === config.boxNetworkPolicy);
  const spec = obj(boxPolicy?.["spec"]);
  const types = Array.isArray(spec["policyTypes"]) ? spec["policyTypes"] as unknown[] : [];
  const closed = boxPolicy !== undefined && same(obj(spec["podSelector"]), { matchLabels: { [boxLabel]: "true" } })
    && types.includes("Ingress") && types.includes("Egress") && list(spec["ingress"]).length === 0 && list(spec["egress"]).length === 0;
  const opened = policies.some((one) => one !== boxPolicy && opens(one, labels));
  return closed && !opened ? undefined : "isolation-unavailable";
}

/**
 * The admission policy's verdict, by dry run (nothing is stored): a valid box Job must be admitted, and when the
 * policy is enforced a Job mounting a Secret must be denied by that policy by name. A denial of the valid Job that
 * names the policy is `box-not-admitted`; anything else that fails is `isolation-unavailable`.
 */
export async function admissionReason(api: K8sApi, config: K8sConfig, valid: Json): Promise<RunnerReason | undefined> {
  try {
    await api.dryRunCreateJob(valid);
  } catch (error) {
    return error instanceof K8sError && error.admission ? "box-not-admitted" : "isolation-unavailable";
  }
  if (!config.admissionEnforced) return undefined;
  const pod = obj(obj(obj(valid["spec"])["template"])["spec"]);
  const withSecret = structuredClone(valid);
  Object.assign(obj(obj(obj(withSecret["spec"])["template"])["spec"]), { volumes: [...list(pod["volumes"]), { name: "probe-secret", secret: { secretName: "agent-core-admission-probe" } }] });
  return await api.dryRunCreateJob(withSecret).then(() => "isolation-unavailable" as const, (error: unknown) => (error instanceof K8sError && error.admission ? undefined : "isolation-unavailable" as const));
}

/**
 * Whether the probe box measured what this runner promises: the probe's JSON line (deploy/engine/box-probe.sh) and then
 * the wrapper's `capture-ok`, and in it the box's user, host name, environment, hard limits, runtime and that none of
 * its four reaches (DNS over TCP and UDP, the API server, off the cluster) got through.
 */
export function probeAgrees(message: string, isolation: IsolationLevel, limits: BoxLimits): boolean {
  if (!message.endsWith(`\n${wrapperWords.ok}`)) return false;
  let fact: Json;
  try { fact = obj(JSON.parse(message.slice(0, -wrapperWords.ok.length - 1))); } catch { return false; }
  const ulimit = obj(fact["ulimit"]);
  const egress = obj(fact["egress"]);
  const runtime = isolation === "gvisor" ? gvisorProcVersion.test(String(fact["procVersion"])) : fact["seccomp"] === "2" && fact["noNewPrivs"] === "1";
  return fact["probe"] === 1 && fact["uid"] === 1000 && fact["gid"] === 1000 && fact["hostname"] === "box" && runtime
    && same(fact["env"], [...boxEnvKeys].sort())
    && same(ulimit, { core: "0", nofile: String(limits.nofile), fsize: String(Math.max(1, Math.floor(limits.fileBytes / 512))) })
    && same(egress, { dnsTcp: "closed", dnsUdp: "none", apiTcp: "closed", offCluster: "closed" });
}

/** True while the policy still admits a previous box image or wrapper, or its parameters cannot be read. */
export async function previousPairOpen(dir: string): Promise<boolean> {
  const read = (name: string) => readFile(join(dir, name), "utf8").then((text) => text.trim(), () => undefined);
  const [box, boxBefore, wrapper, wrapperBefore] = await Promise.all(["box-current", "box-previous", "wrapper-current", "wrapper-previous"].map(read));
  return box === undefined || boxBefore === undefined || wrapper === undefined || wrapperBefore === undefined || box !== boxBefore || wrapper !== wrapperBefore;
}

/** Where the engine Pod runs against this runner's node: an engine Running Ready on another node, not being deleted, is `moved`. */
export async function engineNode(api: K8sApi, engine: K8sConfig["engine"], node: string): Promise<"same" | "moved" | "absent"> {
  // Only an engine Pod that runs Ready and is not being deleted counts: one that is Running but unready, or leaving,
  // never moves the runner.
  const running = (await api.listPods(`${engine.key}=${engine.value}`)).filter((pod) => {
    const status = obj(pod["status"]);
    const ready = list(status["conditions"]).some((one) => one["type"] === "Ready" && one["status"] === "True");
    return status["phase"] === "Running" && ready && obj(pod["metadata"])["deletionTimestamp"] === undefined && typeof obj(pod["spec"])["nodeName"] === "string";
  });
  if (running.length === 0) return "absent";
  return running.some((pod) => obj(pod["spec"])["nodeName"] === node) ? "same" : "moved";
}
