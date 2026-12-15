import { createHash, createHmac, randomBytes } from "node:crypto";
import { posix } from "node:path";
import { boxEntrypoint } from "./fingerprint.ts";
import { type IsolationLevel, RunnerError } from "./protocol.ts";

// The one container shape the runner creates (Docker Engine API v1.45, the body of POST /containers/create): a
// disposable box for one foreground command, with no network, no privileges, a read-only root, a forced non-root
// numeric user and a fixed environment that carries no secret. Under `gvisor` the box runs on Docker's `runsc`
// runtime, and under every level its entrypoint checks the runtime from inside before the command runs
// (fingerprint.ts). buildSpec makes it and assertHardened checks it again, field by field, against the isolation level
// and against the mounts the driver confined, just before the daemon sees it.

export const ownerLabel = "agent-core.sandbox.owner";
export const conversationLabel = "agent-core.sandbox.conversation";
export const configLabel = "agent-core.sandbox.config";
/** A random id per runner process: a runner reaps another process's boxes only once they are older than any command. */
export const instanceLabel = "agent-core.sandbox.instance";

/** The whole environment a box starts with. Nothing from the runner's own environment is copied in. */
export const boxEnv: readonly string[] = [
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "HOME=/tmp", "TMPDIR=/tmp", "LANG=C.UTF-8", "LC_ALL=C.UTF-8", "TERM=dumb", "NO_COLOR=1",
];
export const boxEnvKeys: ReadonlySet<string> = new Set(boxEnv.map((entry) => entry.slice(0, entry.indexOf("="))));
// The daemon adds HOSTNAME (the container id) itself. A key with no "=" makes Docker drop that variable, whether the
// image or the daemon supplied it, so every inherited key the box must not see is listed bare.
const daemonKeys = ["HOSTNAME"];
export const envKeyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const digestPattern = /^(?:[a-z0-9][a-z0-9._/:-]*@)?sha256:[0-9a-f]{64}$/;

export interface BoxLimits {
  nanoCpus: number; memoryBytes: number; pids: number; nofile: number; fileBytes: number;
  tmpfsBytes: number; tmpfsInodes: number;
}

/** Host folders a command box mounts: this conversation's folder and, when the room's files are in reach, the room's. */
export interface ThreadMounts { thread: string; room?: string | undefined }
/** A browser box mounts one runner-staged folder read-only at /stage, and nothing of the workspace (browser.ts). */
export interface StageMount { stage: string }
export type BoxMounts = ThreadMounts | StageMount;

export interface BoxInput {
  /** A digest reference (`name@sha256:...`) or a local image id (`sha256:...`), already admitted. */
  image: string;
  imageId: string;
  /** `container` or `gvisor`; buildSpec refuses `microvm`, which has no Docker driver. */
  isolation: IsolationLevel;
  uid: number;
  gid: number;
  inheritedEnvKeys: readonly string[];
  command: string;
  cwd: string;
  /** Absent when the agent has no files in reach. */
  mounts?: BoxMounts | undefined;
  limits: BoxLimits;
  owner: string;
  instance: string;
  conversation: string;
}

interface Mount { Type: "bind"; Source: string; Target: string; ReadOnly: boolean }
interface Ulimit { Name: string; Soft: number; Hard: number }

export interface ContainerCreateSpec {
  Image: string; User: string; Hostname: string; Entrypoint: string[]; Cmd: string[]; WorkingDir: string;
  Env: string[]; Labels: Record<string, string>;
  AttachStdin: boolean; AttachStdout: false; AttachStderr: false; Tty: false; OpenStdin: boolean; StdinOnce: boolean;
  /** False only for an online box or egress container (ADR 0081), each checked by assertHardenedOnline. */
  NetworkDisabled: boolean;
  NetworkingConfig?: { EndpointsConfig: Record<string, { IPAMConfig?: { IPv4Address: string } }> };
  Healthcheck: { Test: string[] };
  HostConfig: {
    NetworkMode: string; Privileged: false; CapDrop: string[]; CapAdd: string[]; SecurityOpt: string[];
    ReadonlyRootfs: true; Init: true; IpcMode: "private"; CgroupnsMode: "private"; PidMode: ""; UsernsMode: ""; UTSMode: "";
    Mounts: Mount[]; Tmpfs: Record<string, string>;
    NanoCpus: number; Memory: number; MemorySwap: number; PidsLimit: number; Ulimits: Ulimit[];
    Devices: []; Sysctls: Record<string, string>; ExtraHosts: []; Dns: []; DnsSearch?: ["."]; PortBindings: Record<string, never>;
    PublishAllPorts: false; GroupAdd: []; AutoRemove: false; RestartPolicy: { Name: "no" };
    LogConfig: { Type: "none"; Config: Record<string, never> };
    /** Present exactly when the level is `gvisor`. */
    Runtime?: "runsc";
  };
}

/** The conversation's name for the daemon: an HMAC under a key that never leaves the runner, so no room, user or thread id appears in a name or label. */
export function conversationHash(key: Buffer, conversation: { agentId: string; roomId: string; threadId: string }): string {
  return createHmac("sha256", key).update(JSON.stringify([conversation.agentId, conversation.roomId, conversation.threadId])).digest("hex");
}

/** A digest of everything that decides what the box is, the image's own id included; the config label carries it. */
export function configHash(spec: ContainerCreateSpec, imageId: string): string {
  const labels = Object.fromEntries(Object.entries(spec.Labels).filter(([key]) => key !== configLabel));
  return createHash("sha256").update(JSON.stringify({ imageId, spec: { ...spec, Labels: labels } })).digest("hex");
}

const positiveId = (value: number) => Number.isSafeInteger(value) && value > 0 && value < 2 ** 31;

/** The bind mounts for `mounts`: none, the staged folder read-only, the thread's folder alone, or it and the room's files read-only beneath it. */
function mountsOf(mounts: BoxMounts | undefined): Mount[] {
  if (mounts === undefined) return [];
  if ("stage" in mounts) return [{ Type: "bind", Source: mounts.stage, Target: "/stage", ReadOnly: true }];
  const thread: Mount = { Type: "bind", Source: mounts.thread, Target: "/workspace", ReadOnly: false };
  return mounts.room === undefined ? [thread] : [thread, { Type: "bind", Source: mounts.room, Target: "/workspace/_room", ReadOnly: true }];
}

export function buildSpec(input: BoxInput): ContainerCreateSpec {
  if (!positiveId(input.uid) || !positiveId(input.gid)) throw new Error("box-user-refused");
  if (input.isolation === "microvm") throw new Error("box-isolation-refused");
  const unset = [...new Set([...input.inheritedEnvKeys, ...daemonKeys])].filter((key) => !boxEnvKeys.has(key));
  const { limits } = input;
  const spec: ContainerCreateSpec = {
    Image: input.image, User: `${input.uid}:${input.gid}`, Hostname: "box",
    Entrypoint: boxEntrypoint(input.isolation), Cmd: [input.command], WorkingDir: input.cwd,
    Env: [...boxEnv, ...unset],
    Labels: { [ownerLabel]: input.owner, [instanceLabel]: input.instance, [conversationLabel]: input.conversation },
    AttachStdin: false, AttachStdout: false, AttachStderr: false, Tty: false, OpenStdin: false, StdinOnce: false,
    NetworkDisabled: true,
    Healthcheck: { Test: ["NONE"] },
    HostConfig: {
      NetworkMode: "none", Privileged: false, CapDrop: ["ALL"], CapAdd: [], SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true, Init: true, IpcMode: "private", CgroupnsMode: "private", PidMode: "", UsernsMode: "", UTSMode: "",
      Mounts: mountsOf(input.mounts),
      Tmpfs: { "/tmp": `rw,noexec,nosuid,nodev,mode=1777,size=${limits.tmpfsBytes},nr_inodes=${limits.tmpfsInodes}` },
      NanoCpus: limits.nanoCpus, Memory: limits.memoryBytes, MemorySwap: limits.memoryBytes, PidsLimit: limits.pids,
      Ulimits: [
        { Name: "nofile", Soft: limits.nofile, Hard: limits.nofile },
        { Name: "fsize", Soft: limits.fileBytes, Hard: limits.fileBytes },
        { Name: "core", Soft: 0, Hard: 0 },
      ],
      Devices: [], Sysctls: {}, ExtraHosts: [], Dns: [], PortBindings: {}, PublishAllPorts: false, GroupAdd: [],
      AutoRemove: false, RestartPolicy: { Name: "no" },
      // The runner reads output by attaching before start, so the daemon keeps no log of a box at all.
      LogConfig: { Type: "none", Config: {} },
      ...(input.isolation === "gvisor" ? { Runtime: "runsc" as const } : {}),
    },
  };
  spec.Labels[configLabel] = configHash(spec, input.imageId);
  return spec;
}

const fixedHostConfig: Record<string, unknown> = {
  NetworkMode: "none", Privileged: false, CapDrop: ["ALL"], CapAdd: [], SecurityOpt: ["no-new-privileges:true"],
  ReadonlyRootfs: true, Init: true, IpcMode: "private", CgroupnsMode: "private", PidMode: "", UsernsMode: "", UTSMode: "",
  Devices: [], Sysctls: {}, ExtraHosts: [], Dns: [], PortBindings: {}, PublishAllPorts: false, GroupAdd: [],
  AutoRemove: false, RestartPolicy: { Name: "no" }, LogConfig: { Type: "none", Config: {} },
};
const specKeys = new Set([
  "Image", "User", "Hostname", "Entrypoint", "Cmd", "WorkingDir", "Env", "Labels",
  "AttachStdin", "AttachStdout", "AttachStderr", "Tty", "OpenStdin", "StdinOnce",
  "NetworkDisabled", "Healthcheck", "HostConfig",
]);
const hostConfigKeys = new Set([
  ...Object.keys(fixedHostConfig), "Mounts", "Tmpfs", "NanoCpus", "Memory", "MemorySwap", "PidsLimit", "Ulimits",
]);
const gvisorHostConfigKeys = new Set([...hostConfigKeys, "Runtime"]);
const mountKeys = ["ReadOnly", "Source", "Target", "Type"];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const exactKeys = (value: object, keys: ReadonlySet<string>) => Object.keys(value).length === keys.size && Object.keys(value).every((key) => keys.has(key));

/** The `/tmp` tmpfs options as a closed set: each of these seven tokens exactly once, and nothing else. */
function tmpfsClosed(options: string | undefined): boolean {
  const tokens = options?.split(",") ?? [];
  const fixed = ["rw", "noexec", "nosuid", "nodev", "mode=1777"];
  return tokens.length === 7 && new Set(tokens).size === 7 && fixed.every((token) => tokens.includes(token))
    && tokens.filter((token) => /^size=[1-9]\d*$/.test(token)).length === 1 && tokens.filter((token) => /^nr_inodes=[1-9]\d*$/.test(token)).length === 1;
}

/** Exactly nofile, fsize and core, once each, with core at 0 and every soft limit within its hard one. */
function ulimitsClosed(ulimits: readonly Ulimit[]): boolean {
  const names = ulimits.map((limit) => limit.Name);
  const byName = new Map(ulimits.map((limit) => [limit.Name, limit]));
  return ulimits.length === 3 && same([...names].sort(), ["core", "fsize", "nofile"])
    && ulimits.every((limit) => exactKeys(limit, new Set(["Name", "Soft", "Hard"])) && limit.Soft >= 0 && limit.Soft <= limit.Hard)
    && (byName.get("nofile")?.Hard ?? 0) > 0 && (byName.get("fsize")?.Hard ?? 0) > 0 && byName.get("core")?.Hard === 0;
}

export function boxCwd(cwd: string | undefined, files: boolean): string {
  if (cwd !== undefined && (!posix.isAbsolute(cwd) || cwd.includes("\0"))) throw new RunnerError("runner-failed");
  if (!files) {
    const target = posix.normalize(cwd ?? "/tmp").replace(/\/$/, "");
    if (target !== "/tmp") throw new RunnerError("runner-failed");
    return target;
  }
  const target = posix.normalize(cwd ?? "/workspace").replace(/\/$/, "");
  if (target !== "/workspace" && !target.startsWith("/workspace/")) throw new RunnerError("runner-failed");
  return target;
}

/** The working folder a box may start in: `/tmp` without files, else inside `/workspace`, and in `_room` only with it mounted. */
function cwdAllowed(cwd: string, mounts: BoxMounts | undefined): boolean {
  if (cwd.includes("\0") || posix.normalize(cwd) !== cwd || (cwd !== "/" && cwd.endsWith("/"))) return false;
  if (mounts === undefined || "stage" in mounts) return cwd === "/tmp";
  if (cwd !== "/workspace" && !cwd.startsWith("/workspace/")) return false;
  return mounts.room !== undefined || (cwd !== "/workspace/_room" && !cwd.startsWith("/workspace/_room/"));
}

/**
 * Throws "spec-unsafe" unless every hardening field holds, the runtime and the entrypoint's check are the ones
 * `isolation` needs, and the mounts are exactly the ones `expected` names; the driver calls it on every spec before
 * the daemon sees it.
 */
export function assertHardened(spec: ContainerCreateSpec, imageId: string, expected?: BoxMounts, isolation: IsolationLevel = "container"): void {
  const top = spec as unknown as Record<string, unknown>;
  const host = spec.HostConfig as unknown as Record<string, unknown>;
  const mounts = spec.HostConfig.Mounts;
  const checks = [
    isolation !== "microvm",
    exactKeys(top, specKeys), exactKeys(host, isolation === "gvisor" ? gvisorHostConfigKeys : hostConfigKeys),
    isolation === "gvisor" ? spec.HostConfig.Runtime === "runsc" : !("Runtime" in host),
    digestPattern.test(spec.Image),
    /^[1-9]\d*:[1-9]\d*$/.test(spec.User),
    spec.Hostname === "box", same(spec.Entrypoint, boxEntrypoint(isolation)), spec.Cmd.length === 1 && typeof spec.Cmd[0] === "string",
    cwdAllowed(spec.WorkingDir, expected),
    spec.NetworkDisabled, !spec.Tty, !spec.OpenStdin, !spec.AttachStdin, !spec.AttachStdout, !spec.AttachStderr, !spec.StdinOnce,
    same(spec.Healthcheck, { Test: ["NONE"] }),
    spec.Env.every((entry) => boxEnv.includes(entry) || (envKeyPattern.test(entry) && !boxEnvKeys.has(entry))),
    boxEnv.every((entry) => spec.Env.includes(entry)),
    Object.entries(fixedHostConfig).every(([key, value]) => same(host[key], value)),
    Object.keys(spec.HostConfig.Tmpfs).length === 1 && tmpfsClosed(spec.HostConfig.Tmpfs["/tmp"]),
    spec.HostConfig.Memory > 0 && spec.HostConfig.MemorySwap === spec.HostConfig.Memory,
    spec.HostConfig.NanoCpus > 0 && spec.HostConfig.PidsLimit > 0,
    ulimitsClosed(spec.HostConfig.Ulimits),
    mounts.every((mount) => same(Object.keys(mount).sort(), mountKeys)) && same(mounts, mountsOf(expected)),
    spec.Labels[ownerLabel] !== undefined && spec.Labels[instanceLabel] !== undefined && spec.Labels[configLabel] === configHash(spec, imageId),
  ];
  if (!checks.every(Boolean)) throw new Error("spec-unsafe");
}

export const sessionOwner = "agent-core.sandbox.session-owner", endsLabel = "agent-core.sandbox.ends";
/** `place`: an online session (ADR 0071 amendment) on its member network, with no files; its proxy is its last argument. */
export interface SessionPlan extends Omit<BoxInput, "command" | "mounts" | "cwd"> {
  stage: string; idle: number; ends: number; lifetime: number; place?: OnlinePlace | undefined;
}

export function sessionSpec(plan: SessionPlan): ContainerCreateSpec {
  const { place } = plan, command = `exec node /opt/agent-browser/drive.mjs ${plan.idle} ${plan.ends}${place ? " " + place.proxyIp : ""}`;
  const spec = buildSpec({ ...plan, command, mounts: place ? undefined : { stage: plan.stage }, cwd: "/tmp" });
  spec.OpenStdin = spec.AttachStdin = spec.StdinOnce = true;
  Reflect.deleteProperty(spec.Labels, ownerLabel);
  spec.Labels[sessionOwner] = plan.owner;
  spec.Labels[endsLabel] = String(plan.ends);
  if (place) {
    Object.assign(spec, { NetworkDisabled: false, NetworkingConfig: onlineEndpoint(place.network, place.memberIp) });
    Object.assign(spec.HostConfig, { NetworkMode: place.network, Sysctls: { ...ipv6Off }, DnsSearch: ["."] });
    Object.assign(spec.Labels, place.labels);
  }
  spec.Labels[configLabel] = configHash(spec, plan.imageId);
  return spec;
}

/** One IPv4 address in dotted form: the only shape a proxy address may take in a box command or environment. */
export const dottedQuad = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
/** `containerOnline`: the operator's opt-in to run online sessions without gVisor (SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION). */
export function assertHardenedSession(spec: ContainerCreateSpec, plan: SessionPlan, containerOnline = false): void {
  const now = Math.floor(Date.now() / 1000), { place } = plan;
  if (!Number.isSafeInteger(plan.ends) || plan.ends <= now || plan.ends > now + plan.lifetime || !Number.isSafeInteger(plan.idle) || !same(spec, sessionSpec(plan))
    || (place && (!dottedQuad.test(place.proxyIp) || (plan.isolation !== "gvisor" && !containerOnline)))) throw new Error("spec-unsafe");
  // Normalize only the verified session differences for the shared independent hardening checks.
  const labels: Record<string, string> = { ...spec.Labels, [ownerLabel]: plan.owner };
  Reflect.deleteProperty(labels, sessionOwner);
  Reflect.deleteProperty(labels, endsLabel);
  const base = { ...structuredClone(spec), Labels: labels, OpenStdin: false, AttachStdin: false, StdinOnce: false, NetworkDisabled: true };
  Reflect.deleteProperty(base, "NetworkingConfig");
  Reflect.deleteProperty(base.HostConfig, "DnsSearch");
  Object.assign(base.HostConfig, { NetworkMode: "none", Sysctls: {} });
  labels[configLabel] = configHash(base, plan.imageId);
  assertHardened(base, plan.imageId, place ? undefined : { stage: plan.stage }, plan.isolation);
}

// ADR 0081: an online box and its conversation's egress container. Exactly four things differ from an offline box
// (its own two-member network, the proxy keys, no room folder, IPv6 off), and the box starts on a hold: its command
// reaches it on stdin only after the runner has seen its network hold exactly the proxy and the box. The egress
// container runs the gate (service/sandbox-egress/) as 65532 with the box hardening, and never restarts.

export const egressOwnerLabel = "agent-core.sandbox.egress-owner";
export const egressLabel = { pair: "agent-core.sandbox.egress-pair", agent: "agent-core.sandbox.egress-agent", member: "agent-core.sandbox.egress-member",
  policy: "agent-core.sandbox.egress-policy", incarnation: "agent-core.sandbox.egress-incarnation", generation: "agent-core.sandbox.egress-generation" } as const;
export const ipv6Off: Readonly<Record<string, string>> = { "net.ipv6.conf.all.disable_ipv6": "1", "net.ipv6.conf.default.disable_ipv6": "1" };
/** The online box's whole command: it runs the command in one stdin frame (holdFrame: token, newline, command, token) only if all of it arrived. */
export const holdScript = `IFS= read -r t && [ \${#t} -eq 32 ] || exit 125; c=$(cat) || exit 125; case $c in *"$t") ;; *) exit 125;; esac; c=\${c%"$t"}; [ -n "$c" ] || exit 125; exec /bin/sh -c "$c" </dev/null`;
export const holdFrame = (command: string): string => { const token = randomBytes(16).toString("hex"); return `${token}\n${command}${token}`; };
/** What the egress container runs: the gate's own entry point in the egress image (deploy/engine/egress.Dockerfile). */
export const egressEntrypoint: readonly string[] = ["/nodejs/bin/node", "--no-warnings", "/app/service/sandbox-egress/main.ts"];
const proxyKeys = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NODE_USE_ENV_PROXY", "NO_PROXY"];
export const proxyEnv = (proxyIp: string): string[] => proxyKeys.map((key) => `${key}=${key === "NODE_USE_ENV_PROXY" ? "1" : key === "NO_PROXY" ? "" : `http://${proxyIp}:3128`}`);

/** Where an online member sits: its network's name, the proxy's and its own fixed address, and its egress labels. */
export interface OnlinePlace { network: string; proxyIp: string; memberIp: string; labels: Record<string, string> }

const onlineEndpoint = (network: string, ip?: string) => ({ EndpointsConfig: { [network]: ip === undefined ? {} : { IPAMConfig: { IPv4Address: ip } } } });

/** An offline box's spec (buildSpec) moved onto its member network, holding until its command arrives on stdin. */
export function onlineBoxSpec(offline: ContainerCreateSpec, imageId: string, place: OnlinePlace): ContainerCreateSpec {
  const spec = structuredClone(offline);
  spec.Cmd = [holdScript];
  spec.OpenStdin = spec.AttachStdin = spec.StdinOnce = true;
  spec.NetworkDisabled = false;
  spec.Env = [...spec.Env.filter((entry) => !proxyKeys.includes(entry)), ...proxyEnv(place.proxyIp)];
  spec.NetworkingConfig = onlineEndpoint(place.network, place.memberIp);
  spec.HostConfig.NetworkMode = place.network;
  spec.HostConfig.Sysctls = { ...ipv6Off };
  Object.assign(spec.Labels, place.labels);
  spec.Labels[configLabel] = configHash(spec, imageId);
  return spec;
}

export interface EgressPlan {
  image: string; imageId: string; inheritedEnvKeys: readonly string[]; upstream: string; argument: string;
  owner: string; instance: string; limits: BoxLimits; labels: Record<string, string>;
}

/** The gate's tunnel cap. Its container's nofile covers four sockets a tunnel plus C3's 2 × tunnels unopened ones. */
export const gateTunnels = 16;
export const egressLimits = { memoryBytes: 256 * 1024 * 1024, pids: 128, nofile: 6 * gateTunnels + 64 };

export function egressSpec(plan: EgressPlan): ContainerCreateSpec {
  // The image's NODE_OPTIONS (`--no-warnings`, the gate's second guard on printing nothing) is kept, not unset.
  const inheritedEnvKeys = plan.inheritedEnvKeys.filter((key) => key !== "NODE_OPTIONS");
  const spec = buildSpec({ ...plan, limits: { ...plan.limits, ...egressLimits }, inheritedEnvKeys, isolation: "container", uid: 65532, gid: 65532, command: plan.argument, cwd: "/tmp", conversation: "" });
  spec.Entrypoint = [...egressEntrypoint];
  spec.Hostname = "egress";
  spec.NetworkDisabled = false;
  spec.NetworkingConfig = onlineEndpoint(plan.upstream);
  spec.HostConfig.NetworkMode = plan.upstream;
  spec.HostConfig.Sysctls = { ...ipv6Off, "net.ipv4.ip_forward": "0" };
  spec.HostConfig.DnsSearch = ["."]; // No host search domain turns a bare name into a host's private one.
  // Not a box: the box reaper (driver.ts) never sees it, and only the egress sweep removes it.
  Reflect.deleteProperty(spec.Labels, ownerLabel);
  Reflect.deleteProperty(spec.Labels, conversationLabel);
  Object.assign(spec.Labels, { [egressOwnerLabel]: plan.owner }, plan.labels);
  spec.Labels[configLabel] = configHash(spec, plan.imageId);
  return spec;
}

export type OnlineExpected =
  | { kind: "box"; imageId: string; mounts: BoxMounts | undefined; isolation: IsolationLevel; place: OnlinePlace }
  | { kind: "egress"; plan: EgressPlan };

/** Throws "spec-unsafe" unless `spec` is the online box or egress container `expected` names and nothing else. */
export function assertHardenedOnline(spec: ContainerCreateSpec, expected: OnlineExpected): void {
  const host = spec.HostConfig as unknown as Record<string, unknown>;
  if (expected.kind === "egress") {
    const fixed = Object.entries(fixedHostConfig).filter(([key]) => key !== "NetworkMode" && key !== "Sysctls");
    if (!same(spec, egressSpec(expected.plan)) || !fixed.every(([key, value]) => same(host[key], value)) || spec.User !== "65532:65532" || spec.HostConfig.Mounts.length > 0
      || !same(spec.HostConfig.DnsSearch, ["."]) || !same([spec.HostConfig.Memory, spec.HostConfig.PidsLimit, spec.HostConfig.Ulimits.find((one) => one.Name === "nofile")?.Hard],
        [egressLimits.memoryBytes, egressLimits.pids, egressLimits.nofile])) throw new Error("spec-unsafe");
    return;
  }
  const { place, mounts } = expected;
  const added = spec.Env.filter((entry) => entry.includes("=") && !boxEnv.includes(entry));
  const checks = [
    spec.Labels[configLabel] === configHash(spec, expected.imageId), same(spec.Cmd, [holdScript]), spec.OpenStdin && spec.AttachStdin && spec.StdinOnce,
    !spec.NetworkDisabled, spec.HostConfig.NetworkMode === place.network, same(spec.NetworkingConfig, onlineEndpoint(place.network, place.memberIp)),
    same(spec.HostConfig.Sysctls, ipv6Off), same(added, proxyEnv(place.proxyIp)), Object.entries(place.labels).every(([key, value]) => spec.Labels[key] === value),
    mounts === undefined || "stage" in mounts || mounts.room === undefined,
  ];
  if (!checks.every(Boolean)) throw new Error("spec-unsafe");
  // The same box offline, for the shared checks.
  const base = structuredClone(spec);
  Reflect.deleteProperty(base, "NetworkingConfig");
  Object.assign(base, { NetworkDisabled: true, OpenStdin: false, AttachStdin: false, StdinOnce: false, Env: spec.Env.filter((entry) => !added.includes(entry)) });
  Object.assign(base.HostConfig, { NetworkMode: "none", Sysctls: {} });
  base.Labels[configLabel] = configHash(base, expected.imageId);
  assertHardened(base, expected.imageId, mounts, expected.isolation);
}
