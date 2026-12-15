import { boxEnv, type BoxLimits, conversationLabel, dottedQuad, instanceLabel, ownerLabel, proxyEnv } from "./docker-spec.ts";
import { fingerprintCheck, mismatchExit } from "./fingerprint.ts";
import { type IsolationLevel, RunnerError, runIdPattern } from "./protocol.ts";

// The one Kubernetes Job shape the runner creates (batch/v1, ADR 0080): one Pod that runs one command once and never
// again. Its box container runs the pinned wrapper below; a user run's Pod first runs the claim init container, which
// takes the run's start claim on the files volume, so a second Pod of the same run stops before its command
// (deploy/engine/box-claim.mjs). buildJob makes it and assertHardenedK8s checks it again, field by field, just before
// the API server sees it; the SRE admission policy (PR 4) checks the same shape on the server.

export const boxLabel = "agent-core.canepro.github.io/sandbox-box";
/** The label the Job controller puts on every Pod of a Job, orphans included. */
export const jobNameLabel = "batch.kubernetes.io/job-name";
/** One Job's whole budget, Pending through teardown (protocol.ts k8sJobWallSeconds). */
const wallSeconds = 60;

/** The termination words the wrapper writes; only an exact word counts, so a command cannot pass for the wrapper. */
export const wrapperWords = {
  mismatch: "isolation-unavailable", setup: "box-setup-failed", missing: "script-missing", ok: "capture-ok", incomplete: "capture-incomplete",
} as const;
export const setupExit = 120;
export const missingExit = 123;

/** The box's environment, and an online box's proxy variables built from `$proxy` (the wrapper's `$5`), each quoted. */
const offlineEnv = boxEnv.join(" "), onlineEnv = proxyEnv("$proxy").map((entry) => `"${entry}"`).join(" ");

/** An online box's place (ADR 0081 section 11): its gate's Pod IP, and the member and egress labels its two policies select. */
export interface K8sPlace { proxyIp: string; member: string; labels: Record<string, string>; annotations: Record<string, string> }

/**
 * The box container's shell, byte-pinned per isolation level. Arguments: `$1` nofile, `$2` the room's headroom in
 * 512-byte blocks, `$3` the output cap plus one byte, `$4` the output files' own block limit, `$5` an online box's gate
 * address (empty offline, so one wrapper serves both and stays byte-pinned),
 * `$6` the script, `$7` and `$8` where its stdout and stderr go; anything after is the script's own arguments. Before
 * the script: the runtime check (exit 119), a script that is a regular file and not a link (exit 123), the core,
 * nofile and FIFO setup (exit 120), each with its word in the termination log. Each output stream is cut at the cap by
 * `head` and the rest drained, so a loud command neither fills the volume nor dies of SIGPIPE. Last, the capture word
 * is appended to the termination log: the probe's own line is kept before it, and a run whose log is anything but the
 * exact word `capture-ok` reports its output as possibly incomplete.
 */
export function boxWrapper(isolation: IsolationLevel): string {
  const word = (text: string, code: number) => `{ printf '%s' ${text} >/dev/termination-log; exit ${String(code)}; }`;
  const writer = (path: string) => `( ulimit -f "$ofsize" || exit 120; head -c "$maxout" >"${path}"; s=$?; cat >/dev/null; exit "$s" )`;
  return [
    "exec >/dev/null 2>&1 </dev/null",
    `nofile="$1"; rfsize="$2"; maxout="$3"; ofsize="$4"; proxy="$5"; script="$6"; outp="$7"; errp="$8"; shift 8`,
    `( ${fingerprintCheck(isolation)} ) || ${word(wrapperWords.mismatch, mismatchExit)}`,
    `[ -f "$script" ] && [ ! -L "$script" ] || ${word(wrapperWords.missing, missingExit)}`,
    `{ ulimit -c 0 && ulimit -n "$nofile" && mkfifo -m 0600 /tmp/.box_out /tmp/.box_err; } || ${word(wrapperWords.setup, setupExit)}`,
    `${writer("$outp")} </tmp/.box_out & p1=$!`,
    `${writer("$errp")} </tmp/.box_err & p2=$!`,
    `( ulimit -f "$rfsize" && if [ -n "$proxy" ]; then exec env -i ${offlineEnv} ${onlineEnv} /bin/sh "$script" "$@"; else exec env -i ${offlineEnv} /bin/sh "$script" "$@"; fi ) >/tmp/.box_out 2>/tmp/.box_err`,
    `rc=$?; wait "$p1"; w1=$?; wait "$p2"; w2=$?`,
    `if [ "$w1" -eq 0 ] && [ "$w2" -eq 0 ]; then cap=${wrapperWords.ok}; else cap=${wrapperWords.incomplete}; fi`,
    `printf '%s' "$cap" >>/dev/termination-log; exit "$rc"`,
  ].join("; ");
}

/** The two path sets the wrapper may run with: a user run's files on the volume, or the probe baked into the image. */
export const userPaths = ["/run/box/cmd.sh", "/run/box/out/stdout", "/run/box/out/stderr"] as const;
export const probePaths = ["/usr/local/lib/agent-core/probe.sh", "/tmp/.probe_stdout", "/tmp/.probe_stderr"] as const;
const claimCommand = ["node", "/usr/local/lib/agent-core/claim.mjs"];

export interface K8sBoxInput {
  /** The run's id; a probe gets a fresh random one of the same form. */
  runId: string;
  image: string;
  isolation: IsolationLevel;
  runtimeClass: string | undefined;
  owner: string; instance: string;
  /** The conversation's HMAC (docker-spec.ts conversationHash), 64 hex; the label carries its first 40. */
  conversation: string;
  limits: BoxLimits; maxOutputBytes: number; fileBytes: number;
  pvc: string; serviceAccount: string;
  /** The engine Pod's label: every box is scheduled onto that Pod's node, where the files volume is. */
  engine: { key: string; value: string };
  /** A user run's folders under the volume's `files/`; undefined for the probe, which mounts no volume. */
  files?: { thread?: string | undefined; room?: string | undefined } | undefined;
  /** The probe's three reach targets (DNS, API server, off-cluster); a user run has none. */
  probeArgs?: readonly [string, string, string] | undefined;
  /** An online run's place: the proxy keys join the command's environment, and the Pod carries the member labels. */
  online?: K8sPlace | undefined;
}

export const containerSecurity = { privileged: false, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } };
const allowedContainerKeys = new Set(["name", "image", "imagePullPolicy", "command", "securityContext", "resources", "volumeMounts", "terminationMessagePath", "terminationMessagePolicy"]);
export const quantity = (bytes: number) => `${String(Math.max(1, Math.floor(bytes / (1024 * 1024))))}Mi`;

type Json = Record<string, unknown>;

export function buildJob(input: K8sBoxInput): Json {
  const { runId, limits } = input;
  const run = (name: string) => `files/_runs/${runId}/${name}`;
  const user = input.files !== undefined;
  const mounts: Json[] = [{ name: "tmp", mountPath: "/tmp" }];
  if (input.files !== undefined) {
    mounts.push({ name: "workspace", mountPath: "/run/box/cmd.sh", readOnly: true, subPath: run("cmd.sh") }, { name: "workspace", mountPath: "/run/box/out", subPath: run("out") });
    if (input.files.thread !== undefined) mounts.push({ name: "workspace", mountPath: "/workspace", subPath: `files/${input.files.thread}` });
    if (input.files.thread !== undefined && input.files.room !== undefined) mounts.push({ name: "workspace", mountPath: "/workspace/_room", readOnly: true, subPath: `files/${input.files.room}` });
  }
  const resources = { cpu: `${String(Math.max(1, Math.round(limits.nanoCpus / 1e6)))}m`, memory: quantity(limits.memoryBytes), "ephemeral-storage": "64Mi" };
  const outBlocks = Math.ceil((input.maxOutputBytes + 1) / 512) + 1;
  const args = [String(limits.nofile), String(Math.max(1, Math.floor(input.fileBytes / 512))), String(input.maxOutputBytes + 1), String(outBlocks), input.online?.proxyIp ?? "", ...(user ? userPaths : [...probePaths, ...(input.probeArgs ?? ["", "", ""])])];
  const box = {
    name: "box", image: input.image, imagePullPolicy: "IfNotPresent", command: ["/bin/sh", "-c", boxWrapper(input.isolation), "--", ...args],
    securityContext: containerSecurity, resources: { requests: resources, limits: resources }, volumeMounts: mounts,
    terminationMessagePath: "/dev/termination-log", terminationMessagePolicy: "File",
  };
  const claimResources = { cpu: "50m", memory: "64Mi", "ephemeral-storage": "16Mi" };
  const claim = {
    name: "claim", image: input.image, imagePullPolicy: "IfNotPresent", command: claimCommand, securityContext: containerSecurity,
    resources: { requests: claimResources, limits: claimResources }, volumeMounts: [{ name: "workspace", mountPath: "/run/claim", subPath: run("claim") }],
    terminationMessagePath: "/dev/termination-log", terminationMessagePolicy: "File",
  };
  const labels = { [ownerLabel]: input.owner, [instanceLabel]: input.instance, [conversationLabel]: input.conversation.slice(0, 40), [boxLabel]: "true", ...input.online?.labels };
  const volumes: Json[] = [{ name: "tmp", emptyDir: { medium: "Memory", sizeLimit: quantity(limits.tmpfsBytes) } }];
  if (user) volumes.push({ name: "workspace", persistentVolumeClaim: { claimName: input.pvc } });
  return {
    apiVersion: "batch/v1", kind: "Job",
    metadata: { name: `box-${runId}`, labels, annotations: { "agent-core.sandbox.conversation-full": input.conversation, ...input.online?.annotations } },
    spec: {
      parallelism: 1, completions: 1, backoffLimit: 0, activeDeadlineSeconds: wallSeconds, ttlSecondsAfterFinished: 60, podReplacementPolicy: "Failed",
      template: {
        metadata: input.online === undefined ? { labels } : { labels, annotations: input.online.annotations },
        spec: {
          restartPolicy: "Never", terminationGracePeriodSeconds: 1, hostname: "box", serviceAccountName: input.serviceAccount,
          automountServiceAccountToken: false, enableServiceLinks: false, dnsPolicy: "None", dnsConfig: { nameservers: ["127.0.0.1"] },
          ...(input.runtimeClass === undefined ? {} : { runtimeClassName: input.runtimeClass }),
          securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
          affinity: { podAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: { matchLabels: { [input.engine.key]: input.engine.value } }, topologyKey: "kubernetes.io/hostname" }] } },
          ...(user ? { initContainers: [claim] } : {}),
          containers: [box], volumes,
        },
      },
    },
  };
}

const obj = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Whether a container keeps the closed key set and the hardened securityContext; nothing in it can add privilege. */
function containerHardened(container: Json): boolean {
  const security = obj(container["securityContext"]);
  return Object.keys(container).every((key) => allowedContainerKeys.has(key)) && same(security, containerSecurity)
    && container["terminationMessagePath"] === "/dev/termination-log" && container["terminationMessagePolicy"] === "File";
}

/** The one scheduling rule: required, on the engine Pod's node, by one label; nothing else that places or spreads it. */
function affinityClosed(affinity: Json): boolean {
  const terms = list(obj(affinity["podAffinity"])["requiredDuringSchedulingIgnoredDuringExecution"]).map(obj);
  const term = obj(terms[0]);
  const selector = obj(term["labelSelector"]);
  return same(Object.keys(affinity), ["podAffinity"]) && same(Object.keys(obj(affinity["podAffinity"])), ["requiredDuringSchedulingIgnoredDuringExecution"])
    && terms.length === 1 && same(Object.keys(term), ["labelSelector", "topologyKey"]) && term["topologyKey"] === "kubernetes.io/hostname"
    && same(Object.keys(selector), ["matchLabels"]) && Object.keys(obj(selector["matchLabels"])).length === 1;
}

/** The Pod spec's closed key set: anything else a Pod can carry (host namespaces, extra volumes, a node) is refused. */
const podKeys = ["restartPolicy", "terminationGracePeriodSeconds", "hostname", "serviceAccountName", "automountServiceAccountToken", "enableServiceLinks",
  "dnsPolicy", "dnsConfig", "securityContext", "affinity", "containers", "volumes"];

/** A folder of the files volume as a mount's subPath: under `files/`, never the run folders, no empty or `..` part. */
const folderPath = (sub: unknown): boolean => typeof sub === "string" && sub.startsWith("files/") && !sub.startsWith("files/_runs/")
  && sub.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/** The volumes and the box's mounts, exactly: the in-memory /tmp, then for a user run the run's script and out/ and the
 * thread's and room's folders, each only where it belongs. */
function mountsClosed(pod: Json, box: Json, runId: string, user: boolean): boolean {
  const volumes = list(pod["volumes"]).map(obj);
  const tmp = obj(volumes[0]);
  const memory = obj(tmp["emptyDir"]);
  const claim = obj(volumes[1]);
  const volumesOk = volumes.length === (user ? 2 : 1) && same(Object.keys(tmp), ["name", "emptyDir"]) && tmp["name"] === "tmp"
    && same(Object.keys(memory), ["medium", "sizeLimit"]) && memory["medium"] === "Memory" && typeof memory["sizeLimit"] === "string"
    && (!user || (same(Object.keys(claim), ["name", "persistentVolumeClaim"]) && claim["name"] === "workspace" && same(Object.keys(obj(claim["persistentVolumeClaim"])), ["claimName"])));
  const mounts = list(box["volumeMounts"]).map(obj);
  const fixed = [{ name: "tmp", mountPath: "/tmp" }, ...(user ? [
    { name: "workspace", mountPath: "/run/box/cmd.sh", readOnly: true, subPath: `files/_runs/${runId}/cmd.sh` },
    { name: "workspace", mountPath: "/run/box/out", subPath: `files/_runs/${runId}/out` },
  ] : [])];
  const [thread, room, ...more] = mounts.slice(fixed.length);
  const threadOk = thread === undefined || (same(Object.keys(thread), ["name", "mountPath", "subPath"]) && thread["name"] === "workspace" && thread["mountPath"] === "/workspace" && folderPath(thread["subPath"]));
  const roomOk = room === undefined || (thread !== undefined && same(Object.keys(room), ["name", "mountPath", "readOnly", "subPath"]) && room["name"] === "workspace"
    && room["mountPath"] === "/workspace/_room" && room["readOnly"] === true && folderPath(room["subPath"]));
  return volumesOk && same(mounts.slice(0, fixed.length), fixed) && more.length === 0 && (user || mounts.length === 1) && threadOk && roomOk;
}

/**
 * Refuses (`runner-failed`) any Job that is not exactly the hardened shape for `runId` at `isolation`: one Pod, never
 * retried or replaced, the closed four labels, hostname `box`, a one-second grace, the pinned wrapper with one of its
 * two argument sets, and the claim init container exactly when it is a user run. The Pod spec is closed too: its keys,
 * its volumes and the box's mounts, its DNS, its one scheduling rule, and a ServiceAccount whose token is never mounted.
 */
export function assertHardenedK8s(job: Json, runId: string, isolation: IsolationLevel, online?: K8sPlace): void {
  const meta = obj(job["metadata"]);
  const spec = obj(job["spec"]);
  const template = obj(spec["template"]);
  const pod = obj(template["spec"]);
  const security = obj(pod["securityContext"]);
  const labels = obj(meta["labels"]);
  const containers = list(pod["containers"]).map(obj);
  const inits = list(pod["initContainers"]).map(obj);
  const box = containers[0] ?? {};
  const command = list(box["command"]);
  const tail = command.slice(9);
  const user = same(tail, userPaths);
  const probe = tail.length === 6 && same(tail.slice(0, 3), probePaths);
  const mounts = [...containers, ...inits].flatMap((container) => list(container["volumeMounts"]).map(obj));
  const checks: boolean[] = [
    runIdPattern.test(runId) && meta["name"] === `box-${runId}`,
    spec["parallelism"] === 1 && spec["completions"] === 1 && spec["backoffLimit"] === 0 && spec["podReplacementPolicy"] === "Failed",
    !("podFailurePolicy" in spec) && typeof spec["activeDeadlineSeconds"] === "number" && spec["activeDeadlineSeconds"] <= wallSeconds,
    same(Object.keys(labels).sort(), [boxLabel, conversationLabel, instanceLabel, ownerLabel, ...Object.keys(online?.labels ?? {})].sort()) && labels[boxLabel] === "true",
    Object.entries(online?.labels ?? {}).every(([key, value]) => labels[key] === value) && (online === undefined || dottedQuad.test(online.proxyIp)),
    typeof labels[conversationLabel] === "string" && labels[conversationLabel].length <= 40
      && same(obj(template["metadata"]), online === undefined ? { labels } : { labels, annotations: online.annotations }),
    pod["restartPolicy"] === "Never" && pod["terminationGracePeriodSeconds"] === 1 && pod["hostname"] === "box",
    pod["automountServiceAccountToken"] === false && pod["enableServiceLinks"] === false && pod["dnsPolicy"] === "None",
    !["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace", "ephemeralContainers", "nodeName"].some((key) => key in pod),
    same(security, { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } }),
    (isolation === "container") === !("runtimeClassName" in pod),
    containers.length === 1 && box["name"] === "box" && containerHardened(box),
    same(command.slice(0, 4), ["/bin/sh", "-c", boxWrapper(isolation), "--"]) && command[8] === (online?.proxyIp ?? "") && (user || probe) && (online === undefined || user),
    // An online box never sees the room's folder (ADR 0081 section 1).
    online === undefined || !list(box["volumeMounts"]).map(obj).some((mount) => mount["mountPath"] === "/workspace/_room"),
    user ? inits.length === 1 && inits[0]?.["name"] === "claim" && containerHardened(inits[0]) && same(inits[0]["command"], claimCommand)
      && same(inits[0]["volumeMounts"], [{ name: "workspace", mountPath: "/run/claim", subPath: `files/_runs/${runId}/claim` }]) : inits.length === 0 && !("initContainers" in pod),
    mounts.every((mount) => { const sub = typeof mount["subPath"] === "string" ? mount["subPath"] : ""; return !sub.startsWith("files/_runs/") || sub.startsWith(`files/_runs/${runId}/`); }),
    !list(box["volumeMounts"]).map(obj).some((mount) => mount["mountPath"] === "/run/claim"),
    same(Object.keys(pod).sort(), [...podKeys, ...(user ? ["initContainers"] : []), ...(isolation === "container" ? [] : ["runtimeClassName"])].sort()),
    typeof pod["serviceAccountName"] === "string" && pod["serviceAccountName"] !== "" && same(pod["dnsConfig"], { nameservers: ["127.0.0.1"] }),
    affinityClosed(obj(pod["affinity"])),
    mountsClosed(pod, box, runId, user),
  ];
  if (!checks.every(Boolean)) throw new RunnerError("runner-failed");
}
