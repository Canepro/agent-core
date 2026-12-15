import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { isAbsolute, posix, join, sep } from "node:path";
import { SettingError } from "../setting-error.ts";
import { type InternetMode, internetModes } from "../workspace/egress-policy.ts";
import { type ExecRequest, type HostCapabilities, isFolderSegment, RunnerError } from "./protocol.ts";
import type { DockerTransport } from "./docker-http.ts";
import { type BoxLimits, type BoxMounts, type ThreadMounts, boxCwd, boxEnvKeys, digestPattern, envKeyPattern } from "./docker-spec.ts";
import { type IsolationLevel, parseIsolation } from "./isolation.ts";
import { runnerLabelDefault } from "./k8s-names.ts";

// The runner's own settings, read once at startup, and the admission of its one box image. Each bound is a setting
// with a safe default and a ceiling. A bad value fails startup with the setting's name only, never the value.

export interface RunnerConfig {
  image: string;
  isolation: IsolationLevel;
  uid: number;
  gid: number;
  owner: string;
  dockerSocket: string;
  /** Where conversation folders live; unset means boxes never get files. */
  workspaceRoot: string | undefined;
  /** Test hosts only: start without a size-bounded or quota-backed workspace mount (isolation.ts). Off by default. */
  allowUnboundedWorkspace: boolean;
  secretFile: string;
  /** `unix:/absolute/path` or `<IPv4>:<port>` on an isolated network with the engine alone; never 0.0.0.0. */
  listen: string;
  timeoutSeconds: number;
  maxOutputBytes: number;
  concurrency: number;
  reapSeconds: number;
  limits: BoxLimits;
  /**
   * The browser box (browser.ts): its image by digest, its own limits, and its own render deadline in whole seconds,
   * never longer than a command's; absent leaves the browser off.
   */
  browser?: { sessions: number; perAgent: number; idle: number; lifetime: number; image: string; limits: BoxLimits; timeoutSeconds: number; onlineIsolation: "gvisor" | "container" } | undefined;
}

export const imageSetting = "SANDBOX_RUNNER_IMAGE";
export const browserImageSetting = "SANDBOX_RUNNER_BROWSER_IMAGE", onlineIsolationSetting = "SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION";
const invalid = (name: string) => new SettingError([name], `setting-invalid: ${name}`);
const mb = 1024 * 1024;

type Env = Readonly<Record<string, string | undefined>>;

function text(env: Env, name: string, test: (value: string) => boolean, fallback?: string): string {
  const given = env[name]?.trim() ?? "";
  const value = given === "" ? fallback : given;
  if (value === undefined || !test(value)) throw invalid(name);
  return value;
}

function number(env: Env, name: string, fallback: number | undefined, min: number, max: number, integer = true): number {
  const raw = env[name]?.trim() ?? "";
  if (raw === "" && fallback !== undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+(?:\.\d+)?$/.test(raw) || (integer && !Number.isInteger(value)) || value < min || value > max) throw invalid(name);
  return value;
}

const maxImageEnvKeys = 256;

function validListen(value: string): boolean {
  if (value.startsWith("unix:")) {
    const path = value.slice("unix:".length);
    return path.startsWith("/") && path !== "/" && !path.includes("\0") && posix.normalize(path) === path;
  }
  const match = /^((?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})):([1-9]\d{0,4})$/.exec(value);
  if (match === null) return false;
  const octets = (match[1] ?? "").split(".").map(Number);
  const port = Number(match[2]);
  // Every interface at once is refused: plain TCP is only for one isolated network the runner shares with the engine.
  return match[1] !== "0.0.0.0" && octets.every((octet) => octet >= 0 && octet <= 255) && port >= 1 && port <= 65_535;
}

/** ADR 0081's runner ceiling, the one parser of it, for both drivers (Kubernetes: section 11 amendment). */
export function internetCeiling(env: Env): InternetMode {
  const name = "SANDBOX_RUNNER_INTERNET_CEILING";
  const mode = internetModes.find((one) => one === ((env[name] ?? "").trim() || "none"));
  if (mode === undefined) throw invalid(name);
  return mode;
}

export function readRunnerConfig(env: Env): RunnerConfig {
  internetCeiling(env);
  const workspaceRoot = env["SANDBOX_RUNNER_WORKSPACE_ROOT"]?.trim();
  if (workspaceRoot !== undefined && workspaceRoot !== "" && !isAbsolute(workspaceRoot)) throw invalid("SANDBOX_RUNNER_WORKSPACE_ROOT");
  const config = readBoxConfig(env, workspaceRoot === "" ? undefined : workspaceRoot);
  const browserImage = env[browserImageSetting]?.trim() ?? "";
  if (browserImage === "") return config;
  // A Docker browser opens a page the runner stages under the workspace root, so it needs one. A Kubernetes session's
  // relay takes its files over its own connection into the Pod's memory (k8s-session.ts), so it needs none.
  if (config.workspaceRoot === undefined && env["SANDBOX_RUNNER_DRIVER"]?.trim() !== "k8s") throw invalid(browserImageSetting);
  const limits = {
    ...config.limits,
    memoryBytes: number(env, "SANDBOX_RUNNER_BROWSER_MEMORY_MB", 1024, 128, 65_536) * mb,
    pids: number(env, "SANDBOX_RUNNER_BROWSER_PIDS", 512, 64, 32_768),
    nofile: number(env, "SANDBOX_RUNNER_BROWSER_NOFILE", 1024, 256, 65_536),
    tmpfsBytes: number(env, "SANDBOX_RUNNER_BROWSER_TMP_MB", 256, 64, 4096) * mb,
  };
  // A page that never settles holds a box and a slot no longer than this, whatever commands are allowed.
  const timeoutSeconds = number(env, "SANDBOX_RUNNER_BROWSER_TIMEOUT_SECONDS", Math.min(20, config.timeoutSeconds), 1, config.timeoutSeconds);
  const sessions = number(env, "SANDBOX_RUNNER_BROWSER_SESSIONS", 2, 1, 8), online = (env[onlineIsolationSetting] ?? "").trim() || "gvisor";
  // An online session runs under gVisor unless the operator opts in to the plain container (ADR 0071 amendment).
  if (online !== "gvisor" && online !== "container") throw invalid(onlineIsolationSetting);
  return { ...config, browser: { sessions,
    perAgent: number(env, "SANDBOX_RUNNER_BROWSER_SESSIONS_PER_AGENT", 1, 1, sessions),
    idle: number(env, "SANDBOX_RUNNER_BROWSER_IDLE_SECONDS", 300, 30, 900),
    lifetime: number(env, "SANDBOX_RUNNER_BROWSER_SESSION_SECONDS", 900, 60, 3600),
    image: text(env, browserImageSetting, (value) => digestPattern.test(value)), limits, timeoutSeconds, onlineIsolation: online } };
}

function readBoxConfig(env: Env, workspaceRoot: string | undefined): RunnerConfig {
  return {
    image: text(env, imageSetting, (value) => digestPattern.test(value)),
    isolation: parseIsolation(env["SANDBOX_RUNNER_ISOLATION"]),
    // Zero is refused: the box never runs as root, even for an image that forgot USER or maps a name to 0.
    uid: number(env, "SANDBOX_RUNNER_UID", undefined, 1, 2 ** 31 - 1),
    gid: number(env, "SANDBOX_RUNNER_GID", undefined, 1, 2 ** 31 - 1),
    owner: text(env, "SANDBOX_RUNNER_OWNER", (value) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(value), "sandbox-runner"),
    dockerSocket: text(env, "SANDBOX_RUNNER_DOCKER_SOCKET", isAbsolute, "/var/run/docker.sock"),
    workspaceRoot,
    allowUnboundedWorkspace: text(env, "SANDBOX_RUNNER_ALLOW_UNBOUNDED_WORKSPACE", (value) => value === "true" || value === "false", "false") === "true",
    secretFile: text(env, "SANDBOX_RUNNER_SECRET_FILE", isAbsolute),
    listen: text(env, "SANDBOX_RUNNER_LISTEN", validListen),
    timeoutSeconds: number(env, "SANDBOX_RUNNER_TIMEOUT_SECONDS", 30, 1, 3600),
    maxOutputBytes: number(env, "SANDBOX_RUNNER_MAX_OUTPUT_BYTES", 65_536, 1024, 16 * mb),
    concurrency: number(env, "SANDBOX_RUNNER_CONCURRENCY", 4, 1, 256),
    reapSeconds: number(env, "SANDBOX_RUNNER_REAP_SECONDS", 60, 5, 86_400),
    limits: {
      nanoCpus: Math.round(number(env, "SANDBOX_RUNNER_CPUS", 1, 0.1, 64, false) * 1e9),
      memoryBytes: number(env, "SANDBOX_RUNNER_MEMORY_MB", 512, 32, 65_536) * mb,
      pids: number(env, "SANDBOX_RUNNER_PIDS", 128, 8, 32_768),
      nofile: number(env, "SANDBOX_RUNNER_NOFILE", 256, 16, 65_536),
      fileBytes: number(env, "SANDBOX_RUNNER_FILE_MB", 256, 1, 65_536) * mb,
      tmpfsBytes: number(env, "SANDBOX_RUNNER_TMP_MB", 64, 1, 4096) * mb,
      tmpfsInodes: number(env, "SANDBOX_RUNNER_TMP_INODES", 4096, 64, 1_048_576),
    },
  };
}

export interface AdmittedImage {
  browserDriver?: boolean;
  ref: string; id: string; inheritedEnvKeys: string[];
  /** When the image was built, as the daemon said at admission. */
  created?: string | undefined;
}

/**
 * Admits the configured image from this host only: the transport has no pull. The image must resolve to an immutable
 * id, declare no volumes, and carry only well-formed environment keys. The keys (never their values) are kept so every
 * box unsets them.
 */
export async function admitImage(ref: string, docker: DockerTransport, setting = imageSetting): Promise<AdmittedImage> {
  const image = await docker.inspectImage(ref);
  if (image === undefined) throw new SettingError([setting], `image-missing: ${setting}`);
  const refused = !/^sha256:[0-9a-f]{64}$/.test(image.id)
    || (ref.startsWith("sha256:") && ref !== image.id)
    || image.volumes > 0 || image.runnerLabels === true
    || image.envKeys.length > maxImageEnvKeys
    || !image.envKeys.every((key) => envKeyPattern.test(key));
  if (refused) throw new SettingError([setting], `image-refused: ${setting}`);
  return { ref, id: image.id, ...(image.browserDriver === undefined ? {} : { browserDriver: image.browserDriver }), inheritedEnvKeys: image.envKeys.filter((key) => !boxEnvKeys.has(key)), ...(image.created === undefined ? {} : { created: image.created }) };
}

/** The Kubernetes driver's settings (`SANDBOX_RUNNER_DRIVER=k8s`, ADR 0080): what the platform team's manifests set. */
export interface K8sConfig {
  namespace: string;
  pvc: string;
  /** Storage classes the files volume may use; empty only with SANDBOX_RUNNER_ALLOW_UNBOUNDED_WORKSPACE=true. */
  storageClasses: string[];
  engine: { key: string; value: string };
  boxNetworkPolicy: string;
  boxServiceAccount: string;
  runtimeClass: string | undefined;
  /** Always set by readK8sConfig: the probe box must fail to reach it (probeAgrees), so the runner never starts without it. */
  dnsIp: string | undefined;
  egressProbeTarget: string;
  /** How long a sweep's probe box the scheduler has no room for keeps the last passing verdict; 0 never keeps it. */
  probeGraceSeconds: number;
  admissionPolicy: string;
  admissionEnforced: boolean;
  /** The policy's live parameters, mounted read-only: where previousPairOpen is read. */
  admissionDir: string;
  cniEncrypted: boolean;
  self: { node: string; pod: string; uid: string } | undefined;
  /** The runner Pod's own label: the one source the session and gate stats ports admit (k8s-names.ts). */
  runner: { key: string; value: string };
  apiHost: string; apiPort: number; caFile: string; tokenFile: string;
}

const serviceAccountDir = "/var/run/secrets/kubernetes.io/serviceaccount";
const dnsName = (value: string) => /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(value);
const ipv4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const flag = (env: Env, name: string, fallback: "true" | "false") => text(env, name, (value) => value === "true" || value === "false", fallback) === "true";

/**
 * The driver the runner uses and, for `k8s`, its settings. Kubernetes boxes run as user 1000 with a digest-pinned
 * image, `container` or `gvisor` only (no microVM fingerprint yet), and a command budget of at most 50 s inside the
 * Job's 60 s wall. An empty API host, a missing setting or a value of the wrong form refuses by name.
 */
export function readK8sConfig(env: Env, config: RunnerConfig, readText: (path: string) => string): K8sConfig | undefined {
  if (text(env, "SANDBOX_RUNNER_DRIVER", (value) => value === "docker" || value === "k8s", "docker") === "docker") return undefined;
  if (config.isolation === "microvm") throw invalid("SANDBOX_RUNNER_ISOLATION");
  if (config.uid !== 1000 || config.gid !== 1000) throw invalid(config.uid !== 1000 ? "SANDBOX_RUNNER_UID" : "SANDBOX_RUNNER_GID");
  if (config.timeoutSeconds > 50) throw invalid("SANDBOX_RUNNER_TIMEOUT_SECONDS");
  if (!/^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/.test(config.image)) throw invalid(imageSetting);
  // The cluster pulls the browser image too, so it must name its repository as well as its digest.
  if (config.browser !== undefined && !/^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/.test(config.browser.image)) throw invalid(browserImageSetting);
  const k = (name: string) => `SANDBOX_RUNNER_K8S_${name}`;
  const fromFile = (path: string) => { try { return readText(path).trim(); } catch { return undefined; } };
  const classes = (env[k("ALLOWED_STORAGE_CLASSES")] ?? "").split(",").map((one) => one.trim()).filter((one) => one !== "");
  if (!classes.every(dnsName) || (classes.length === 0 && !config.allowUnboundedWorkspace)) throw invalid(k("ALLOWED_STORAGE_CLASSES"));
  const [labelKey, labelValue] = text(env, k("ENGINE_LABEL"), (value) => /^[a-z0-9./-]{1,253}=[A-Za-z0-9._-]{1,63}$/.test(value), "app.kubernetes.io/name=agent-core-engine").split("=");
  const [runnerKey, runnerValue] = text(env, k("RUNNER_LABEL"), (value) => /^[a-z0-9./-]{1,253}=[A-Za-z0-9._-]{1,63}$/.test(value), runnerLabelDefault).split("=");
  const runtimeClass = env[k("RUNTIME_CLASS")]?.trim() ?? "";
  if ((config.isolation === "container") !== (runtimeClass === "") || (runtimeClass !== "" && !dnsName(runtimeClass))) throw invalid(k("RUNTIME_CLASS"));
  const dnsIp = env[k("DNS_IP")]?.trim() ?? "";
  if (!ipv4.test(dnsIp)) throw invalid(k("DNS_IP"));
  const cniEncrypted = flag(env, k("CNI_ENCRYPTED"), "false");
  const self = { node: env[k("NODE_NAME")]?.trim() ?? "", pod: env[k("POD_NAME")]?.trim() ?? "", uid: env[k("POD_UID")]?.trim() ?? "" };
  if (!cniEncrypted && (!dnsName(self.node) || !dnsName(self.pod) || !/^[0-9a-f-]{36}$/.test(self.uid))) throw invalid(k("POD_UID"));
  return {
    namespace: text(env, k("NAMESPACE"), dnsName, fromFile(`${serviceAccountDir}/namespace`)),
    pvc: text(env, k("PVC"), dnsName, "agent-core-engine-agent-files"),
    storageClasses: classes,
    engine: { key: labelKey ?? "", value: labelValue ?? "" },
    boxNetworkPolicy: text(env, k("BOX_NETPOL"), dnsName, "agent-core-sandbox-box"),
    boxServiceAccount: text(env, k("BOX_SA"), dnsName, "agent-core-sandbox-box"),
    runtimeClass: runtimeClass === "" ? undefined : runtimeClass,
    dnsIp,
    egressProbeTarget: text(env, k("EGRESS_PROBE_TARGET"), (value) => { const [ip, port] = value.split(":"); return ipv4.test(ip ?? "") && Number(port) >= 1 && Number(port) <= 65_535 && /^\d+$/.test(port ?? ""); }),
    probeGraceSeconds: number(env, k("PROBE_GRACE_SECONDS"), 300, 0, 3600),
    admissionPolicy: text(env, k("ADMISSION_POLICY"), dnsName, "agent-core-sandbox-box"),
    admissionEnforced: flag(env, k("ADMISSION_POLICY_ENFORCED"), "true"),
    admissionDir: text(env, k("ADMISSION_DIR"), isAbsolute, "/etc/agent-core/admission"),
    cniEncrypted,
    self: cniEncrypted ? undefined : self,
    runner: { key: runnerKey ?? "", value: runnerValue ?? "" },
    apiHost: text(env, "KUBERNETES_SERVICE_HOST", (value) => value !== "" && !/[\s/]/.test(value)),
    apiPort: number(env, "KUBERNETES_SERVICE_PORT", 443, 1, 65_535),
    caFile: text(env, k("CA_FILE"), isAbsolute, `${serviceAccountDir}/ca.crt`),
    tokenFile: text(env, k("TOKEN_FILE"), isAbsolute, `${serviceAccountDir}/token`),
  };
}

export interface DriverOptions {
  config: RunnerConfig;
  image: AdmittedImage;
  /** The admitted browser image (browser.ts admitBrowser); without one every render is refused. */
  browserImage?: AdmittedImage | undefined;
  docker: DockerTransport;
  /** The host's isolation facts, asked at start and at every reaper sweep: while they fail, every command is refused. */
  probe?: (() => Promise<HostCapabilities>) | undefined;
  /** More leftovers to clear at every reaper sweep, after the boxes (browser.ts: staged pages no render holds). */
  sweep?: (() => Promise<unknown>) | undefined;
}

/** One box to run. `folder` is a thread folder only one box may hold; `cleanup` runs once the box is confirmed gone. */
export interface BoxPlan {
  image: AdmittedImage; command: string; cwd: string; mounts?: BoxMounts | undefined; limits: BoxLimits;
  deadlineMs: number; outputBytes: number; folder?: string | undefined; cleanup?: (() => Promise<void>) | undefined;
}

async function realDirectory(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() === true && (await realpath(path).catch(() => undefined)) === path;
}

/**
 * The host folders a box may mount, with fixed depth 2, no link anywhere on their path, and nothing outside the
 * workspace root. The room's files only when the request includes them.
 */
async function hostFolders(root: string, files: Exclude<ExecRequest["files"], false>, cwd: string): Promise<ThreadMounts> {
  if ((files.room as readonly string[]).length !== 2 || !files.room.every(isFolderSegment)) throw new RunnerError("runner-failed");
  if (!isFolderSegment(files.thread)) throw new RunnerError("runner-failed");
  if (!(await realDirectory(root))) throw new RunnerError("runner-failed");
  const roomRoot = join(root, ...files.room);
  const thread = join(roomRoot, files.thread);
  if (!roomRoot.startsWith(root + sep) || !thread.startsWith(roomRoot + sep) || !(await realDirectory(thread))) throw new RunnerError("runner-failed");
  const inRoom = cwd === "/workspace/_room" || cwd.startsWith("/workspace/_room/");
  if (files.includeRoom === false) {
    if (inRoom || !(await realDirectory(join(thread, cwd.slice("/workspace".length))))) throw new RunnerError("runner-failed");
    return { thread };
  }
  const room = join(roomRoot, "_room");
  // The daemon would create the `_room` mount point inside the thread folder as root; make it ours first.
  await mkdir(join(thread, "_room"), { mode: 0o700 }).catch(() => undefined);
  const inside = inRoom ? join(room, cwd.slice("/workspace/_room".length)) : join(thread, cwd.slice("/workspace".length));
  for (const folder of [room, join(thread, "_room"), inside]) if (!(await realDirectory(folder))) throw new RunnerError("runner-failed");
  return { thread, room };
}

/** A command's plan: the configured image, its folders checked on the host, and the room's byte headroom. */
export async function commandPlan({ config, image }: DriverOptions, request: ExecRequest): Promise<BoxPlan> {
  const cwd = boxCwd(request.cwd, request.files !== false);
  if (request.files !== false && config.workspaceRoot === undefined) throw new RunnerError("runner-failed");
  const mounts = request.files === false || config.workspaceRoot === undefined ? undefined : await hostFolders(config.workspaceRoot, request.files, cwd);
  const fileBytes = Math.min(config.limits.fileBytes, request.fileBytes ?? Infinity);
  return {
    image, command: request.command, cwd, mounts, limits: { ...config.limits, fileBytes }, folder: mounts?.thread,
    deadlineMs: Math.min(config.timeoutSeconds, request.timeoutSeconds ?? Infinity) * 1000, outputBytes: config.maxOutputBytes,
    // The empty mount point the room's files needed goes with the box; one a command filled stays.
    cleanup: mounts?.room === undefined ? undefined : () => rmdir(join(mounts.thread, "_room")).catch(() => undefined),
  };
}
