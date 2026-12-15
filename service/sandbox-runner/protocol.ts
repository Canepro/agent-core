import { createHmac, timingSafeEqual } from "node:crypto";
import { posix } from "node:path";
import { crc32 } from "node:zlib";
import { z } from "zod";
import { canonicalEntry, type EgressPolicy, maxAgentHosts, refusedPorts } from "../workspace/egress-policy.ts";

// The engine-to-runner contract, with nothing that reaches Docker: the headers, the two keys each side derives from
// the one shared secret, the exact text each signature covers, the request and answer shapes and the fixed failure
// reasons. The engine imports this file, browser-protocol.ts and rpc-client.ts only, so it never loads dockerode or the runner's driver.
// A request is signed with the request key over its nonce, method, path and body; every answer after the signature
// check is signed with the response key over that request's nonce, the status and the exact body, so an answer can be
// neither forged with the request key nor moved to another request.

export const timestampHeader = "x-sandbox-timestamp";
export const nonceHeader = "x-sandbox-nonce";
export const signatureHeader = "x-sandbox-signature";
export const renderSignatureHeader = "x-sandbox-render-signature";
export const responseSignatureHeader = "x-sandbox-response-signature";
export const doctorInternetHeader = "x-agent-internet";
export const doctorBrowserOnlineHeader = "x-agent-browser-online";
export const noncePattern = /^[A-Za-z0-9_-]{16,128}$/;

const derive = (secret: string, label: string): string => createHmac("sha256", secret).update(label).digest("hex");
/** The key requests are signed with: HMAC-SHA256(secret, "sandbox-runner:request:v1"). */
export const deriveRequestKey = (secret: string): string => derive(secret, "sandbox-runner:request:v1");
/** The key answers are signed with: HMAC-SHA256(secret, "sandbox-runner:response:v1"). */
export const deriveResponseKey = (secret: string): string => derive(secret, "sandbox-runner:response:v1");

export const requestSignedText = (method: string, path: string, nonce: string, body: string): string => `${nonce}\n${method}\n${path}\n${body}`;
// Separate from the body MAC so the runner can authenticate the declared length before accepting any page bytes.
export const renderSignedText = (nonce: string, length: number, signature: string, path = "/v1/render"): string =>
  `render\n${nonce}\nPOST\n${path}\n${String(length)}\n${signature}`;
export const responseSignedText = (nonce: string, status: number, body: string): string => `res\n${nonce}\n${String(status)}\n${body}`;

/** An answer's signature: `v1=` and the hex HMAC under the response key. */
export const signResponse = (responseKey: string, nonce: string, status: number, body: string): string =>
  `v1=${createHmac("sha256", responseKey).update(responseSignedText(nonce, status, body)).digest("hex")}`;

/** Whether an answer's signature is the one its request's nonce, its status and its exact body make, in constant time. */
export function responseSigned(responseKey: string, nonce: string, status: number, body: string, given: string | undefined): boolean {
  if (given === undefined) return false;
  const expected = Buffer.from(signResponse(responseKey, nonce, status, body));
  const actual = Buffer.from(given);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export const isolationLevels = ["container", "gvisor", "microvm"] as const;
export type IsolationLevel = (typeof isolationLevels)[number];
export const browserOnlineIsolationLevels = ["container", "gvisor"] as const;
export type BrowserOnlineIsolation = (typeof browserOnlineIsolationLevels)[number];

/**
 * The fixed reasons every runner failure becomes before it leaves the runner; ADR 0081 section 7 adds the nine from
 * `internet-not-available`, and the Kubernetes driver (ADR 0080) the last three, each sent only before a Job exists.
 * `cleanup-unconfirmed` means a box of the run may still exist: the runner could not confirm every one of its Pods
 * gone. Every other answer the runner signs for a command run means every box of the run is gone or none was made.
 */
export const runnerReasons = [
  "timeout", "transport", "auth", "capacity", "isolation-unavailable", "runner-failed", "cleanup-unconfirmed",
  "internet-not-available", "policy-invalid", "policy-stale", "runner-restarted", "egress-busy", "internet-revoke-pending", "egress-teardown-failed",
  "egress-image-missing", "lease-too-short", "allowance-used", "box-not-admitted", "runner-node-mismatch", "k8s-token-unreadable",
] as const;
export type RunnerReason = (typeof runnerReasons)[number];

class RpcFailure<R extends string> extends Error {
  readonly reason: R;
  /**
   * The runner itself signed this failure: true only for a signed non-200 answer naming a known reason (rpc-client.ts).
   * A failure made on the engine's side (no answer, a cut or unsigned one, an unknown reason, a bad shape) is false,
   * so the engine never takes it as proof that a box stopped.
   */
  readonly verified: boolean;
  constructor(reason: R, verified = false) {
    super(reason);
    this.reason = reason;
    this.verified = verified;
  }
}

export class RunnerError extends RpcFailure<RunnerReason> {}
export const browserReasons = ["session-ended", "page-outside-site", "actions-used", "screenshots-used", "online-isolation", "visit-needed", "sessions-unsupported"] as const;
export class BrowserError extends RpcFailure<(typeof browserReasons)[number]> {}

export interface Conversation { agentId: string; roomId: string; threadId: string }

interface ExecPlace {
  conversation: Conversation;
  /**
   * The room's fixed `[agentId, roomKey]` folder segments under the workspace root and the thread's folder name, or
   * false for none. `includeRoom: false` mounts the thread's folder alone, without the room's files.
   */
  files: false | { room: readonly [string, string]; thread: string; includeRoom?: boolean | undefined };
  cwd?: string | undefined;
  timeoutSeconds?: number | undefined;
  /** The room's remaining byte headroom: a lower RLIMIT_FSIZE for this command. */
  fileBytes?: number | undefined;
  /**
   * ADR 0081: absent at `none`, so an offline request stays what an older runner accepts. With it, `incarnation` and
   * `egressEpoch` are required, `/workspace/_room` is never mounted, `staged` or `policy.files: false` mounts nothing
   * (C4 adds the staged file list), and `conversation` mounts the thread folder alone.
   */
  egress?: EgressPolicy | undefined;
  incarnation?: string | undefined;
  /** ADR 0081's per-agent policy epoch (not host.ts's in-memory approval `policyEpoch`). */
  egressEpoch?: number | undefined;
}

/** POST /v1/egress/revoke: removes one agent's online networks and proxies before answering how many. */
export interface RevokeRequest { agentId: string; incarnation: string; egressEpoch: number }
export interface RevokeResult { revoked: number }

/** A command sent as its text: the runner puts it in the box itself. */
export interface ExecRequest extends ExecPlace { command: string }

/**
 * A command the engine already wrote to `_runs/<runId>/cmd.sh` on the shared files volume (`pvc` mode): only the
 * opaque run id travels, and the box reads the command and writes its output there (workspace/run-fence.ts).
 */
export interface RunExecRequest extends ExecPlace { runId: string }

export interface ExecResult {
  exitCode: number; timedOut: boolean; stdout: string; stderr: string; truncated: boolean; durationMs: number;
  /** The box could not save all of its output, so what came back may be short. Never set on Docker. */
  outputIncomplete?: true | undefined;
}

/** What `POST /v1/settle` answers: every box of the run is gone (`stopped`), or `unconfirmed` of them may still exist. */
export interface Settled { state: "stopped" | "pending"; unconfirmed: number }

/** A run's id: 16 random bytes as 32 lowercase hex characters, never reused. */
export const runIdPattern = /^[0-9a-f]{32}$/;

/**
 * How command files reach a box: `bind` mounts host folders (Docker); `pvc` shares one files volume and hands each run
 * its own directory there.
 */
export type IoMode = "bind" | "pvc";

/** The whole Kubernetes budget of one run, pending through teardown: one Job's `activeDeadlineSeconds`. */
export const k8sJobWallSeconds = 60;

/** How long the engine waits for one exec answer: the runner's own budget for it, plus 25 s for teardown. */
export const rpcDeadlineMs = (timeoutSeconds: number, ioMode: IoMode): number => ((ioMode === "pvc" ? k8sJobWallSeconds : timeoutSeconds) + 25) * 1000;

/**
 * One offline screenshot (Stage (b) slice 1): the page's bytes, base64, staged by the runner as `page.<kind>` and opened
 * by a browser box with no network. The page cap and the viewport are protocol bounds both sides read from here.
 */
export interface RenderRequest { conversation: Conversation; kind: "html" | "svg"; page: string }
export interface RenderResult { png: string }
export const maxPageBytes = 10 * 1024 * 1024;
export const browserDriverMs = 15_000;
export const viewport = { width: 1280, height: 800 } as const;
/** The most bytes a viewport PNG can take: every RGBA pixel stored uncompressed, a filter byte per row, and headers. */
export const maxPngBytes = viewport.width * viewport.height * 4 + viewport.height + 65_536;

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The chunk types "IHDR", "IDAT" and "IEND" as their four ASCII bytes read big-endian. */
const ihdr = 0x49_48_44_52, idat = 0x49_44_41_54, iend = 0x49_45_4e_44;
/** One Chromium screenshot: the viewport header, contiguous image data and an empty end chunk. */
export function viewportPng(bytes: Buffer): boolean {
  if (bytes.length > maxPngBytes || !bytes.subarray(0, 8).equals(pngSignature)) return false;
  let dataBytes = 0;
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at), end = at + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const type = bytes.readUInt32BE(at + 4);
    if (at === 8) {
      if (type !== ihdr || length !== 13 || bytes.readUInt32BE(16) !== viewport.width || bytes.readUInt32BE(20) !== viewport.height
        || bytes[24] !== 8 || (bytes[25] !== 2 && bytes[25] !== 6) || bytes.readUIntBE(26, 3) !== 0) return false;
    } else if (type === idat) dataBytes += length;
    else return type === iend && length === 0 && dataBytes > 0 && end + 4 === bytes.length;
    at = end + 4;
  }
  return false;
}

export interface HostCapabilities {
  docker: boolean; runsc: boolean; kvm: boolean;
  /** Docker's /info names seccomp and its profile is not `unconfined`. */
  seccomp: boolean;
}

export interface DoctorReport extends HostCapabilities {
  isolation: IsolationLevel;
  ready: boolean;
  reason?: RunnerReason | undefined;
  diagnosis: string;
  /** The workspace root is its own mount, apart from `/` and Docker's data root. Absent without a workspace root. */
  workspaceMountOk?: boolean | undefined;
  /** That mount has a size bound or a quota, or the operator opted out for a test host. */
  workspaceQuotaBacked?: boolean | undefined;
  /** A probe box showed the runtime the level promises from inside (fingerprint.ts). Absent when no box could run. */
  runtimeFingerprintOk?: boolean | undefined;
  /** Present once the runner gives internet: the flag, its live egress settings' SHA-256 and its start's random id. */
  egress?: boolean | undefined;
  internetCeiling?: string | undefined;
  commandImage?: string | undefined;
  runnerRevision?: string | undefined;
  incarnation?: string | undefined;
  /** Kubernetes: the admission policy still admits a previous box image or wrapper beside the current one. */
  previousPairOpen?: boolean | undefined;
  /** Kubernetes: runs whose boxes this runner could not confirm gone; their conversations stay held. */
  unconfirmed?: number | undefined;
}

/** The days after its build at which `--doctor` and the start call a browser image old (docs/operating.md). */
export const browserImageMaxAgeDays = 30;

/** What the runner says about its browser, always: whether it renders pages now, and how old its image is. */
export interface BrowserFacts {
  /** An admitted browser image is configured and still on this host; false without one, never absent. */
  browser: boolean;
  liveSessions?: string[] | undefined;
  browserSessions?: boolean | undefined;
  browserDriver?: boolean | undefined;
  /** Effective online browser session isolation (`gvisor` by default, or `container` on explicit opt-in under container isolation). Absent on older runners, Kubernetes runners, or without a browser image. */
  browserOnlineIsolation?: BrowserOnlineIsolation | undefined;
  stoppedSessions?: number | undefined;
  sessionCleanupPending?: number | undefined;
  /** The browser image's build date (`YYYY-MM-DD`, from its `Created`), when it has one. */
  browserImageBuilt?: string | undefined;
  /** The image was built more than `browserImageMaxAgeDays` ago: Chromium's security fixes need a rebuild. */
  browserImageOld?: boolean | undefined;
}

/** The signed doctor's answer: the host's report and the browser's facts. */
export type RunnerDoctor = DoctorReport & BrowserFacts;

/**
 * Online browser isolation state from a doctor report without claiming `runsc` alone proves readiness:
 * - `unknown`: `browserOnlineIsolation` absent (older runner, Kubernetes runner, or no browser configured), or Docker unreachable;
 * - `online-isolation`: gVisor is required and Docker reports no `runsc`, so online browser opens will be refused with `online-isolation`;
 * - `container-opt-in`: explicit `SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=container` opt-in under container isolation;
 * - `gvisor`: gVisor is required and Docker lists `runsc` (listing `runsc` alone does not prove runtime readiness or egress availability).
 */
export type BrowserOnlineIsolationState = "unknown" | "online-isolation" | "container-opt-in" | "gvisor";

export function browserOnlineIsolationState(report: Pick<RunnerDoctor, "browserOnlineIsolation" | "docker" | "runsc">): BrowserOnlineIsolationState {
  if (report.browserOnlineIsolation === undefined) return "unknown";
  if (report.browserOnlineIsolation === "container") return "container-opt-in";
  // A Kubernetes runner has no daemon to list runtimes: it reports `runsc` only once its probe box proved gVisor.
  if (!report.docker && !report.runsc) return "unknown";
  return report.runsc ? "gvisor" : "online-isolation";
}

const segment = z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/);
// The room, run and browser staging folders cannot be named as agents or threads.
const nonReservedSegment = segment.refine((name) => name !== "_room" && name !== "_runs" && name !== "_browser" && name !== "_browser-sessions");
/** One folder name a request or a run's record may carry: no `.` or `..`, no `/`, and no reserved folders. */
export const isFolderSegment = (name: string): boolean => nonReservedSegment.safeParse(name).success;
const id = z.string().min(1).max(256);
const incarnation = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const egressEpoch = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const egressSchema = z.object({
  policy: z.object({
    mode: z.enum(["allow-list", "full"]),
    hosts: z.array(z.string().refine((entry) => canonicalEntry(entry) === entry)).max(maxAgentHosts),
    ports: z.array(z.number().int().min(1).max(65_535).refine((port) => !refusedPorts.has(port))).min(1).max(8),
    networkedCommandFiles: z.enum(["staged", "conversation"]),
    fullInternetCommandApproval: z.enum(["once", "conversation"]),
    files: z.boolean(),
    commandLine: z.boolean(),
    runnerRevision: sha256Hex,
    engineRevision: sha256Hex,
  }).strict(),
  policyDigest: sha256Hex,
}).strict();
const place = {
  conversation: z.object({ agentId: id, roomId: id, threadId: id }).strict(),
  files: z.union([z.literal(false), z.object({ room: z.tuple([nonReservedSegment, nonReservedSegment]), thread: nonReservedSegment, includeRoom: z.boolean().optional() }).strict()]),
  cwd: z.string().max(1024).refine((cwd) => posix.isAbsolute(cwd) && !cwd.includes("\0")).optional(),
  timeoutSeconds: z.number().int().positive().max(3600).optional(),
  fileBytes: z.number().int().positive().optional(),
  egress: egressSchema.optional(),
  incarnation: incarnation.optional(),
  egressEpoch: egressEpoch.optional(),
};
/** ADR 0081: what an online browser open carries, as an online exec does. */
export const onlineFields = { egress: egressSchema, incarnation, egressEpoch };
/** ADR 0081: an online request names its incarnation and epoch, and mounts only what its policy allows. */
const egressFits = ({ egress, files, incarnation: named, egressEpoch: epoch }: { egress?: { policy: { files: boolean; networkedCommandFiles: string } } | undefined; files: false | { includeRoom?: boolean | undefined }; incarnation?: string | undefined; egressEpoch?: number | undefined }): boolean => egress === undefined || (named !== undefined && epoch !== undefined
  && (egress.policy.files && egress.policy.networkedCommandFiles === "conversation" ? files === false || files.includeRoom === false : files === false));
export const execSchema = z.union([
  z.object({ ...place, command: z.string().min(1).max(4096).refine((command) => !command.includes("\0")) }).strict().refine(egressFits),
  z.object({ ...place, runId: z.string().regex(runIdPattern) }).strict().refine(egressFits),
]);
export const revokeSchema = z.object({ agentId: id, incarnation, egressEpoch }).strict();
export const revokeResultSchema = z.object({ revoked: z.number().int().min(0) }).strict();
export const resultSchema = z.object({
  exitCode: z.number().int(), timedOut: z.boolean(), stdout: z.string(), stderr: z.string(), truncated: z.boolean(), durationMs: z.number(),
  outputIncomplete: z.literal(true).optional(),
}).strict();
export const renderSchema = z.object({
  conversation: z.object({ agentId: id, roomId: id, threadId: id }).strict(),
  kind: z.enum(["html", "svg"]),
  page: z.base64().max(Math.ceil(maxPageBytes / 3) * 4),
}).strict();
export const renderResultSchema = z.object({ png: z.base64().max(Math.ceil(maxPngBytes / 3) * 4) }).strict();
export const settleSchema = z.object({ runId: z.string().regex(runIdPattern) }).strict();
export const settledSchema = z.object({ state: z.enum(["stopped", "pending"]), unconfirmed: z.number().int().nonnegative() }).strict();
export const doctorSchema = z.object({
  isolation: z.enum(isolationLevels), docker: z.boolean(), runsc: z.boolean(), kvm: z.boolean(), seccomp: z.boolean(),
  ready: z.boolean(), reason: z.enum(runnerReasons).optional(), diagnosis: z.string(),
  workspaceMountOk: z.boolean().optional(), workspaceQuotaBacked: z.boolean().optional(), runtimeFingerprintOk: z.boolean().optional(),
  internetCeiling: z.string().optional(), commandImage: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
  egress: z.boolean().optional(), runnerRevision: sha256Hex.optional(), incarnation: incarnation.optional(),
  liveSessions: z.array(sha256Hex).max(8).optional(),
  browserDriver: z.boolean().optional(), browserSessions: z.boolean().optional(), browserOnlineIsolation: z.enum(browserOnlineIsolationLevels).optional(),
  stoppedSessions: z.int().nonnegative().optional(), sessionCleanupPending: z.int().nonnegative().optional(),
  browser: z.boolean(), browserImageBuilt: z.iso.date().optional(), browserImageOld: z.boolean().optional(),
  previousPairOpen: z.boolean().optional(), unconfirmed: z.number().int().nonnegative().optional(),
}).strict();

/** Where the engine reaches the runner: `unix:/absolute/path` or `http://host[:port]`, fixed in configuration. */
export function parseTarget(target: string): { socketPath: string } | { host: string; port: number } {
  if (target.startsWith("unix:")) {
    const path = target.slice("unix:".length);
    if (!path.startsWith("/") || path === "/" || path.includes("\0") || posix.normalize(path) !== path) throw new RunnerError("runner-failed");
    return { socketPath: path };
  }
  let url: URL;
  try { url = new URL(target); } catch { throw new RunnerError("runner-failed"); }
  if (url.protocol !== "http:" || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new RunnerError("runner-failed");
  }
  const host = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
  const port = url.port === "" ? 80 : Number(url.port);
  if (host === "" || !Number.isInteger(port) || port < 1 || port > 65_535) throw new RunnerError("runner-failed");
  return { host, port };
}
