import { boxEnv, type BoxLimits, conversationLabel, dottedQuad, egressEntrypoint, egressLimits, egressOwnerLabel, endsLabel, instanceLabel, sessionOwner } from "./docker-spec.ts";
import { fingerprintCheck, mismatchExit } from "./fingerprint.ts";
import { egressPodLabel, type onlineParamKeys, sessionLabel, sessionPort } from "./k8s-names.ts";
import { containerSecurity, type K8sPlace, quantity, wrapperWords } from "./k8s-spec.ts";
import { type IsolationLevel, RunnerError } from "./protocol.ts";

// The two other workloads the Kubernetes runner makes (ADR 0081 section 11, amendment of 14 December 2026): one egress
// gate Job per online conversation, and one bare Pod per browser session. Each has one builder and one check that the
// object is exactly what the builder makes for its inputs, plus the fields that hold no matter what the builder says.

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const podSecurity = (id: number) => ({ runAsNonRoot: true, runAsUser: id, runAsGroup: id, seccompProfile: { type: "RuntimeDefault" } });
const terminationLog = { terminationMessagePath: "/dev/termination-log", terminationMessagePolicy: "File" };
const memory = (name: string, bytes: number) => ({ name, emptyDir: { medium: "Memory", sizeLimit: quantity(bytes) } });
const forbiddenPodKeys = ["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace", "ephemeralContainers", "nodeName", "hostAliases", "hostUsers"];

/** The fields every runner-made Pod keeps whatever its builder says: no host namespaces, no token, no privilege. */
function podClosed(pod: Json, id: number): boolean {
  const containers = list(pod["containers"]).map(obj);
  return !forbiddenPodKeys.some((key) => key in pod) && pod["automountServiceAccountToken"] === false && pod["enableServiceLinks"] === false
    && pod["restartPolicy"] === "Never" && same(pod["securityContext"], podSecurity(id)) && !("initContainers" in pod) && containers.length === 1
    && containers.every((one) => same(one["securityContext"], containerSecurity))
    && list(pod["volumes"]).map(obj).every((volume) => same(Object.keys(volume), ["name", "emptyDir"]) && obj(volume["emptyDir"])["medium"] === "Memory");
}

export interface EgressJobInput {
  name: string; image: string; argument: string; resolvers: string[]; leaseSeconds: number; serviceAccount: string;
  labels: Record<string, string>; annotations: Record<string, string>;
}

/** One conversation's gate: the egress image as 65532, its one argument, DNS only to the pinned resolvers, ended at the lease. */
export function egressJob(input: EgressJobInput): Json {
  const labels = { ...input.labels, [egressPodLabel]: "true" };
  const resources = { cpu: "250m", memory: quantity(egressLimits.memoryBytes), "ephemeral-storage": "16Mi" };
  return {
    apiVersion: "batch/v1", kind: "Job",
    metadata: { name: input.name, labels, annotations: input.annotations },
    spec: {
      parallelism: 1, completions: 1, backoffLimit: 0, podReplacementPolicy: "Failed", activeDeadlineSeconds: input.leaseSeconds, ttlSecondsAfterFinished: 60,
      template: {
        metadata: { labels: { ...labels }, annotations: { ...input.annotations } },
        spec: {
          restartPolicy: "Never", terminationGracePeriodSeconds: 1, hostname: "egress", serviceAccountName: input.serviceAccount,
          automountServiceAccountToken: false, enableServiceLinks: false, dnsPolicy: "None",
          dnsConfig: { nameservers: input.resolvers.map((one) => one.slice(0, -3)) }, securityContext: podSecurity(65532),
          containers: [{ name: "gate", image: input.image, imagePullPolicy: "IfNotPresent", command: [...egressEntrypoint, input.argument],
            securityContext: containerSecurity, resources: { requests: resources, limits: resources }, volumeMounts: [{ name: "tmp", mountPath: "/tmp" }], ...terminationLog }],
          volumes: [memory("tmp", 16 * 1024 * 1024)],
        },
      },
    },
  };
}

/** Refuses (`runner-failed`) a gate Job that is not exactly `egressJob(input)`, or whose closed fields moved. */
export function assertHardenedEgressJob(job: Json, input: EgressJobInput): void {
  const spec = obj(job["spec"]);
  const pod = obj(obj(spec["template"])["spec"]);
  const checks = [
    same(job, egressJob(input)), /^egress-[0-9a-f]{16}$/.test(input.name), Buffer.byteLength(input.argument) <= 8192,
    spec["backoffLimit"] === 0 && spec["parallelism"] === 1 && spec["podReplacementPolicy"] === "Failed", podClosed(pod, 65532),
    !("runtimeClassName" in pod) && !("affinity" in pod) && typeof input.labels[egressOwnerLabel] === "string",
  ];
  if (!checks.every(Boolean)) throw new RunnerError("runner-failed");
}

export interface SessionPodInput {
  sessionId: string; image: string; isolation: IsolationLevel; runtimeClass: string | undefined; serviceAccount: string;
  owner: string; instance: string; conversation: string; ends: number; idle: number; secret: string; limits: BoxLimits;
  engine: { key: string; value: string }; online?: K8sPlace | undefined;
}

/** The session container's shell: the runtime check (exit 119 with its word), then the relay in front of the driver. */
export const sessionWrapper = (isolation: IsolationLevel): string =>
  `( ${fingerprintCheck(isolation)} ) || { printf '%s' ${wrapperWords.mismatch} >/dev/termination-log; exit ${String(mismatchExit)}; }; exec /usr/local/bin/node /opt/agent-browser/relay.mjs "$@"`;

/** One browser session: the browser image under the box's rules, its staged files only in memory, reached on one port. */
export function sessionPod(input: SessionPodInput): Json {
  const { limits, online } = input;
  const labels = { [sessionLabel]: "true", [sessionOwner]: input.owner, [instanceLabel]: input.instance, [conversationLabel]: input.conversation.slice(0, 40),
    [endsLabel]: String(input.ends), ...online?.labels };
  const resources = { cpu: `${String(Math.max(1, Math.round(limits.nanoCpus / 1e6)))}m`, memory: quantity(limits.memoryBytes), "ephemeral-storage": "64Mi" };
  const args = [String(sessionPort), input.secret, String(input.idle), String(input.ends), ...(online === undefined ? [] : [online.proxyIp])];
  return {
    apiVersion: "v1", kind: "Pod",
    metadata: { name: `session-${input.sessionId}`, labels, annotations: { "agent-core.sandbox.conversation-full": input.conversation, ...online?.annotations } },
    spec: {
      restartPolicy: "Never", terminationGracePeriodSeconds: 1, hostname: "box", serviceAccountName: input.serviceAccount,
      automountServiceAccountToken: false, enableServiceLinks: false, dnsPolicy: "None", dnsConfig: { nameservers: ["127.0.0.1"] },
      activeDeadlineSeconds: Math.max(1, input.ends - Math.floor(Date.now() / 1000)) + 30,
      ...(input.runtimeClass === undefined ? {} : { runtimeClassName: input.runtimeClass }),
      securityContext: podSecurity(1000),
      affinity: { podAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: { matchLabels: { [input.engine.key]: input.engine.value } }, topologyKey: "kubernetes.io/hostname" }] } },
      containers: [{
        name: "browser", image: input.image, imagePullPolicy: "IfNotPresent", command: ["/bin/sh", "-c", sessionWrapper(input.isolation), "--", ...args],
        env: boxEnv.map((entry) => ({ name: entry.slice(0, entry.indexOf("=")), value: entry.slice(entry.indexOf("=") + 1) })),
        ports: [{ containerPort: sessionPort, protocol: "TCP" }], securityContext: containerSecurity, resources: { requests: resources, limits: resources },
        volumeMounts: [{ name: "tmp", mountPath: "/tmp" }, { name: "stage", mountPath: "/stage" }], ...terminationLog,
      }],
      volumes: [memory("tmp", limits.tmpfsBytes), memory("stage", 16 * 1024 * 1024)],
    },
  };
}

/** Refuses (`runner-failed`) a session Pod that is not exactly `sessionPod(input)`, or whose closed fields moved. */
export function assertHardenedSessionPod(pod: Json, input: SessionPodInput): void {
  const spec = obj(pod["spec"]);
  const expected = sessionPod(input);
  // The deadline is built from the clock: compare everything else exactly, and the deadline against the session's end.
  const deadline = spec["activeDeadlineSeconds"];
  const fixed = structuredClone(pod);
  obj(fixed["spec"])["activeDeadlineSeconds"] = obj(expected["spec"])["activeDeadlineSeconds"];
  const checks = [
    same(fixed, expected), /^[0-9a-f]{32}$/.test(input.sessionId), /^[0-9a-f]{64}$/.test(input.secret),
    typeof deadline === "number" && deadline <= input.ends - Math.floor(Date.now() / 1000) + 31, podClosed(spec, 1000),
    (input.isolation === "container") === !("runtimeClassName" in spec), obj(obj(pod["metadata"])["labels"])[sessionLabel] === "true",
    // Online needs gVisor unless the operator opted in (checked by the host); the proxy is a dotted quad either way.
    input.online === undefined || dottedQuad.test(input.online.proxyIp),
  ];
  if (!checks.every(Boolean)) throw new RunnerError("runner-failed");
}

/**
 * The keys of the namespace's admission parameters (k8s-names.ts onlineParamKeys) that the gate and session rules
 * read, from the runner's own settings: what the packaging writes beside the box rule's keys. Previous equals current
 * until an upgrade rolls.
 */
export function onlineAdmissionData(input: { browserImage: string; egressImage: string; isolation: IsolationLevel; resolvers: readonly string[] }): Record<(typeof onlineParamKeys)[number], string> {
  const wrapper = sessionWrapper(input.isolation);
  return { "browser-current": input.browserImage, "browser-previous": input.browserImage, "session-wrapper-current": wrapper, "session-wrapper-previous": wrapper,
    "egress-current": input.egressImage, "egress-previous": input.egressImage, "egress-resolvers": input.resolvers.map((one) => one.slice(0, -3)).join(",") };
}
