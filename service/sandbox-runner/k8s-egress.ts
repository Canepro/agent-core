import { randomBytes, timingSafeEqual } from "node:crypto";
import { request } from "node:http";
import { statsSignature, statsSignatureHeader } from "../sandbox-egress/gate.ts";
import type { K8sConfig } from "./admission.ts";
import { egressLabel, egressOwnerLabel } from "./docker-spec.ts";
import type { EgressPlane, ProxyRef } from "./egress-lease.ts";
import type { EgressSettings } from "./egress-network.ts";
import type { Json, K8sApi } from "./k8s-http.ts";
import { K8sError } from "./k8s-http.ts";
import { opens } from "./k8s-checks.ts";
import { admissionRules, egressNetworkPolicy, egressPodLabel, egressPolicy, foreignImage, foreignLabel, gateStatsPort, memberLabel, memberPolicies, memberPolicyPrefix, type PodLabel, sameSpec, sessionNetworkPolicy } from "./k8s-names.ts";
import { assertHardenedEgressJob, egressJob, type EgressJobInput } from "./k8s-pods.ts";
import { podName, podUid, wait } from "./k8s-runs.ts";
import { jobNameLabel, type K8sPlace } from "./k8s-spec.ts";
import { RunnerError } from "./protocol.ts";

// ADR 0081 section 11 (amendment of 14 December 2026): the Kubernetes plane under the shared egress lease core
// (egress-lease.ts). A proxy is one gate Job; a member's place is its two NetworkPolicies; bytes come from the gate's
// signed stats answer; teardown deletes members, then their policies, reads the bytes, then deletes the gate, and
// confirms every delete. The core's labels hold 64-hex values and a base64url incarnation that Kubernetes label values
// cannot carry, so labels hold 40-hex prefixes for selection and annotations hold the full values the core compares.

const isolation = () => new RunnerError("isolation-unavailable");
const obj = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const meta = (item: Json): Json => obj(item["metadata"]);
const strings = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries(obj(value)).filter((one): one is [string, string] => typeof one[1] === "string"));
// A gate whose image is on the node starts in seconds; past this the run would miss its create cutoff (k8s-driver.ts).
const startMs = 12_000, readMs = 3000, deleteMs = 15_000;
/** The core's label keys a Kubernetes object carries as labels (prefixed); the incarnation stays in annotations only. */
const labelled = [egressOwnerLabel, egressLabel.pair, egressLabel.agent, egressLabel.member, egressLabel.policy, egressLabel.generation];
const short = (value: string) => (/^[0-9a-f]{64}$/.test(value) ? value.slice(0, 40) : value);

/** The core's labels as Kubernetes labels (prefixes) and annotations (whole). */
export function k8sLabels(core: Record<string, string>): { labels: Record<string, string>; annotations: Record<string, string> } {
  return { labels: Object.fromEntries(labelled.filter((key) => key in core).map((key) => [key, short(core[key] ?? "")])), annotations: { ...core } };
}

/** The gate's signed byte counts, or undefined when they do not answer, do not parse or do not carry this gate's HMAC. */
export function readGateBytes(proxy: ProxyRef): Promise<{ out: number; in: number } | undefined> {
  const { ip, key } = proxy;
  if (ip === undefined || key === undefined) return Promise.resolve(undefined);
  const nonce = randomBytes(16).toString("hex");
  return new Promise((resolve) => {
    const req = request({ host: ip, port: gateStatsPort, path: `/bytes?nonce=${nonce}`, method: "GET", timeout: readMs, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { if (chunks.length < 4) chunks.push(chunk); });
      res.on("error", () => { resolve(undefined); });
      res.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { out?: unknown; in?: unknown };
          const bytes = { out: body.out, in: body.in };
          const given = Buffer.from(String(res.headers[statsSignatureHeader] ?? ""), "hex");
          if (res.statusCode !== 200 || !Number.isSafeInteger(bytes.out) || !Number.isSafeInteger(bytes.in)) { resolve(undefined); return; }
          const counts = bytes as { out: number; in: number };
          const expected = Buffer.from(statsSignature(key, nonce, counts), "hex");
          resolve(given.length === expected.length && timingSafeEqual(given, expected) ? counts : undefined);
        } catch { resolve(undefined); }
      });
    });
    req.on("timeout", () => { req.destroy(); }).on("error", () => { resolve(undefined); });
    req.end();
  });
}

/** A member as join made it: its id, its pair (from the core, never read back from a live label) and its two policies. */
interface Member { member: string; pair: string; labels: Record<string, string>; names: [string, string] }

/** `owner`: the runner's configured owner, stable across its restarts, so a new runner's sweep finds an old one's objects. */
export function k8sEgressPlane(api: K8sApi, k8s: K8sConfig, settings: EgressSettings, runner: PodLabel, owner: string): EgressPlane<K8sPlace, Member> {
  /** Under this owner and matching the selector's whole value (the annotation), not only its label prefix. */
  const ours = (item: Json, selector: string): boolean => {
    const [key = "", value = ""] = selector.split("=");
    const notes = strings(meta(item)["annotations"]);
    return notes[egressOwnerLabel] === owner && notes[key] === value;
  };
  const selectorOf = (selector: string): string => {
    const [key = "", value = ""] = selector.split("=");
    return key === egressOwnerLabel ? `${key}=${short(value)}` : `${key}=${short(value)},${egressOwnerLabel}=${owner}`;
  };
  /** Waits for every listed object to read as gone; false when the budget ends first. */
  const gone = async (check: () => Promise<boolean>): Promise<boolean> => {
    const until = performance.now() + deleteMs;
    while (performance.now() < until) {
      if (await check().catch(() => false)) return true;
      await wait(250);
    }
    return false;
  };
  const deleteJob = async (name: string): Promise<boolean> => {
    await api.deleteJob(name).catch(() => undefined);
    for (const pod of await api.listPods(`${jobNameLabel}=${name}`).catch(() => [])) await api.deletePod(podName(pod), podUid(pod), 1).catch(() => undefined);
    return gone(async () => (await api.getJob(name)) === undefined && (await api.listPods(`${jobNameLabel}=${name}`)).length === 0);
  };
  const deletePolicies = async (names: string[]): Promise<boolean> => {
    for (const name of names) await api.deleteNetworkPolicy(name).catch(() => undefined);
    return gone(async () => { const left = new Set((await api.listNetworkPolicies()).map((one) => meta(one)["name"])); return names.every((name) => !left.has(name)); });
  };
  const deniedBy = async (create: () => Promise<unknown>, rule: string): Promise<boolean> =>
    create().then(() => false, (error: unknown) => error instanceof K8sError && error.deniedBy === rule);
  /** A gate Job built as startProxy builds one, with every label a real one carries (the core's probe labels). */
  const sampleJob = (core: Record<string, string>): EgressJobInput => ({ name: `egress-${"0".repeat(16)}`, image: settings.image ?? "", argument: "{}", resolvers: settings.resolvers,
    leaseSeconds: 60, serviceAccount: k8s.boxServiceAccount, ...k8sLabels({ ...core, [egressLabel.pair]: "0".repeat(64), [egressLabel.generation]: "0".repeat(16) }) });
  /** Static policies and per-member pairs are judged on their own; any other policy that could pick these labels must allow nothing. */
  const othersOpen = (policies: Json[], labels: Record<string, string | undefined>, own: (name: string) => boolean) =>
    policies.some((one) => !own(String(meta(one)["name"])) && opens(one, labels));

  return {
    /**
     * Online is possible only while the static egress policy is exactly what these settings build, a valid gate Job and
     * member policy are admitted, and both admission rules deny a known-bad one by name (an allow-all policy under the
     * member prefix, a gate Job on the host network). Without the rules the runner's own account could open the cluster.
     */
    probe: async (core) => {
      const policies = await api.listNetworkPolicies();
      const live = policies.find((one) => meta(one)["name"] === egressNetworkPolicy);
      const job = egressJob(sampleJob(core));
      const gateLabels: Record<string, string | undefined> = { ...obj(obj(obj(obj(job["spec"])["template"])["metadata"])["labels"]) as Record<string, string> };
      for (const key of labelled) if (key in gateLabels && key !== egressOwnerLabel) gateLabels[key] = undefined;
      const [out] = memberPolicies("00000000", "0".repeat(40), k8sLabels({ [egressOwnerLabel]: "probe" }));
      // The known-bad requests, each of which only its rule stands between and the cluster: an allow-all policy under
      // the member prefix, and one under any other name with no labels; removing the static egress policy; a gate on
      // the host network; and a gate Pod without the egress label, which no static policy would select.
      const open = structuredClone(out);
      Object.assign(obj(open["spec"]), { podSelector: {}, egress: [{ to: [{ ipBlock: { cidr: "0.0.0.0/0" } }] }] });
      const anyName = { ...structuredClone(open), metadata: { name: "agent-core-sandbox-probe-open" } };
      const hostJob = structuredClone(job);
      Object.assign(obj(obj(obj(hostJob["spec"])["template"])["spec"]), { hostNetwork: true });
      // Rules that pin the shape, not only the label: a gate wearing another workload's label, or on another image.
      const foreign = structuredClone(job);
      Object.assign(obj(obj(obj(foreign["spec"])["template"])["metadata"])["labels"] as Json, { [foreignLabel]: "true" });
      const otherImage = structuredClone(job);
      Object.assign(obj(list(obj(obj(obj(otherImage["spec"])["template"])["spec"])["containers"])[0]), { image: foreignImage });
      const unlabelled = structuredClone(job);
      Reflect.deleteProperty(obj(obj(obj(obj(unlabelled["spec"])["template"])["metadata"])["labels"]), egressPodLabel);
      const checks = [
        sameSpec(live, egressPolicy(runner, settings)),
        !othersOpen(policies, gateLabels, (name) => name === egressNetworkPolicy || name.startsWith(memberPolicyPrefix)),
        await api.dryRunCreateJob(job).then(() => true, () => false),
        await api.dryRunCreateNetworkPolicy(out).then(() => true, () => false),
        await deniedBy(() => api.dryRunCreateNetworkPolicy(open), admissionRules.memberPolicy),
        await deniedBy(() => api.dryRunCreateNetworkPolicy(anyName), admissionRules.memberPolicy),
        await deniedBy(() => api.dryRunDeleteNetworkPolicy(egressNetworkPolicy), admissionRules.memberPolicy),
        await deniedBy(() => api.dryRunCreateJob(hostJob), admissionRules.egressJob),
        await deniedBy(() => api.dryRunCreateJob(unlabelled), admissionRules.egressJob),
        await deniedBy(() => api.dryRunCreateJob(foreign), admissionRules.egressJob),
        await deniedBy(() => api.dryRunCreateJob(otherImage), admissionRules.egressJob),
      ];
      return { isolated: checks.every(Boolean), pools: [] };
    },
    // NetworkPolicy decides who reaches the gate's 3128 on Kubernetes; no client arrives from 0.0.0.0.
    upstreamSubnet: () => Promise.resolve("0.0.0.0/32"),
    startProxy: async ({ argument, image, labels, leaseSeconds }) => {
      const key = randomBytes(32).toString("hex");
      const generation = labels[egressLabel.generation] ?? "";
      const input: EgressJobInput = { name: `egress-${generation}`, image: image.ref, argument: JSON.stringify({ ...argument, stats: { port: gateStatsPort, key } }),
        resolvers: settings.resolvers, leaseSeconds, serviceAccount: k8s.boxServiceAccount, ...k8sLabels(labels) };
      const job = egressJob(input);
      assertHardenedEgressJob(job, input);
      await api.createJob(job);
      // Up once its Pod runs with an address and the gate answers its own signed count.
      const until = performance.now() + startMs;
      while (performance.now() < until) {
        const pod = (await api.listPods(`${jobNameLabel}=${input.name}`).catch(() => []))[0];
        const status = obj(pod?.["status"]);
        if (status["phase"] === "Failed" || status["phase"] === "Succeeded") break;
        const ip = typeof status["podIP"] === "string" ? status["podIP"] : undefined;
        const ref = { id: input.name, ...(ip === undefined ? {} : { ip }), key };
        if (status["phase"] === "Running" && ip !== undefined && await readGateBytes(ref) !== undefined) return ref;
        await wait(250);
      }
      throw isolation();
    },
    bytes: readGateBytes,
    join: async (proxy, core) => {
      // One member id everywhere: the policy names, the member label the box carries and the label admit lists by.
      const member = core[egressLabel.member] ?? "";
      if (!/^[0-9a-f]{8,32}$/.test(member)) throw isolation();
      const tags = k8sLabels(core);
      const pair = tags.labels[egressLabel.pair] ?? "";
      const policies = memberPolicies(member, pair, tags);
      for (const one of policies) await api.createNetworkPolicy(one);
      const names = policies.map((one) => String(meta(one)["name"])) as [string, string];
      if (proxy.ip === undefined) throw isolation();
      const labels = { ...tags.labels, [memberLabel]: member };
      return { place: { proxyIp: proxy.ip, member, labels, annotations: tags.annotations }, member: { member, pair, labels, names } };
    },
    /**
     * The member's place is exactly its two policies as built for the pair join recorded, and no other policy in the
     * namespace could pick the member and allow it anything (the static policies are checked on their own).
     */
    admit: async ({ member, pair, labels, names }) => {
      const found = await api.listNetworkPolicies();
      const [out, inn] = names.map((name) => found.find((one) => meta(one)["name"] === name));
      const [wantOut, wantIn] = memberPolicies(member, pair, { labels: {}, annotations: {} });
      const own = (name: string) => names.includes(name) || name === egressNetworkPolicy || name === sessionNetworkPolicy;
      if (!sameSpec(out, wantOut) || !sameSpec(inn, wantIn) || othersOpen(found, labels, own)) throw isolation();
    },
    leave: ({ names }) => deletePolicies(names),
    teardown: async (selector, keep, beforeProxies) => {
      const labels = selectorOf(selector);
      const mine = (item: Json) => ours(item, selector) && keep?.(strings(meta(item)["annotations"])) !== true;
      const [jobs, pods, policies] = await Promise.all([api.listJobs(labels), api.listPods(labels), api.listNetworkPolicies(undefined, labels)]);
      const proxies = jobs.filter(mine).filter((one) => obj(meta(one)["labels"])[egressPodLabel] === "true");
      const boxes = jobs.filter(mine).filter((one) => !proxies.includes(one));
      // A Job's Pods go with their Job. Every other Pod of ours goes on its own: a session Pod (a member with no Job), and
      // a Pod whose Job is already gone, which a sweep would otherwise find again forever.
      const jobNames = new Set(jobs.map((one) => String(meta(one)["name"])));
      const jobOf = (one: Json) => { const name = obj(meta(one)["labels"])[jobNameLabel]; return typeof name === "string" ? name : ""; };
      const loose = pods.filter(mine).filter((one) => !jobNames.has(jobOf(one)));
      let confirmed = true;
      for (const job of boxes) confirmed = await deleteJob(String(meta(job)["name"])) && confirmed;
      for (const pod of loose) {
        await api.deletePod(podName(pod), podUid(pod), 1).catch(() => undefined);
        confirmed = await gone(async () => (await api.getPod(podName(pod)).then((one) => one === undefined || podUid(one) !== podUid(pod)))) && confirmed;
      }
      confirmed = await deletePolicies(policies.filter(mine).map((one) => String(meta(one)["name"]))) && confirmed;
      await beforeProxies?.();
      for (const job of proxies) confirmed = await deleteJob(String(meta(job)["name"])) && confirmed;
      return confirmed;
    },
    listed: async (by) => {
      const selector = `${egressOwnerLabel}=${by}`;
      const [jobs, pods, policies] = await Promise.all([api.listJobs(selector), api.listPods(selector), api.listNetworkPolicies(undefined, selector)]);
      return [...jobs, ...pods, ...policies].map((one) => ({ id: String(meta(one)["name"]), labels: strings(meta(one)["annotations"]) }));
    },
  };
}
