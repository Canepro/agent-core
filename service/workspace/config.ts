import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { wholeNumber } from "../config.ts";
import { schemaLimits } from "../connections/schema.ts";
import { type IoMode, parseTarget } from "../sandbox-runner/protocol.ts";
import { readSecret } from "../sandbox-runner/secret.ts";
import { canonicalEntry, engineRevision, type InternetMode, internetModes, maxCeilingHosts } from "./egress-policy.ts";

// The token host's agent workspace settings (ADR 0070): the volume each agent's
// per-room and per-thread files live on, and the limits an operator sets. Unset or
// empty, TOKEN_AGENT_WORKSPACE_ROOT leaves every workspace tool off. A bad value
// stops start-up with `setting-invalid: <NAME>` (a number out of range: the
// engine's own `<NAME> must be a whole number ...`), never the value itself. Files need the relay app, whose buttons decide
// approval cards: its update URL and id. A card's paused run lives in Mastra's
// memory, which the memory sweep deletes once its thread has been idle for the
// memory retention: an expiry longer than that would let a late click find no
// run, so start-up refuses it.

export interface WorkspaceSettings {
  /** The volume root: each room an agent works in is `<root>/<agentId>/<roomKey>/`, with `_room/` and one `<threadKey>/` per thread. */
  root: string;
  /** Hours a pending approval card stays valid. */
  expiryHours: number;
  /** The most bytes one room may hold: its `_room` folder and every thread's folder in it together. */
  maxBytes: number;
  /** The most files and folders one room may hold, counted the same way (TOKEN_AGENT_WORKSPACE_MAX_INODES). */
  maxInodes: number;
  /** Days an untouched thread's folder is kept before the hourly sweep removes it; `_room` is never swept. */
  retentionDays: number;
  /** The largest file a read takes or a search looks in, 10 MiB by default as every other source's text is held to. */
  maxReadBytes: number;
  /** How many UTF-8 bytes of a save an approval card shows; each side of an edit gets half (blocks.ts). */
  previewBytes: number;
  /** The most UTF-8 bytes a connector call's rendered arguments may take on a card; a larger call is refused, never cut (ADR 0072). */
  cardMaxBytes: number;
}

/**
 * TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES (ADR 0072 P2): 1,024 to 4,000, 3,072 by default, and never above the largest
 * argument value a connector call may carry (`schemaLimits.valueBytes`). Read whether or not files are on, so a bad
 * value stops start-up before any card could use it.
 */
export const approvalCardMaxBytes = (env: Readonly<Record<string, string | undefined>>): number =>
  wholeNumber(env, "TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES", 3072, 1024, Math.min(4000, schemaLimits.valueBytes));

/**
 * TOKEN_AGENT_APPROVAL_EXPIRY_HOURS: 1 to 720, 24 by default, and never longer than the memory retention, so no card
 * outlives the paused run it resumes. Read for files and for connector cards (ADR 0072 P3) alike.
 */
export function approvalExpiryHours(env: Readonly<Record<string, string | undefined>>, memoryRetentionDays: number): number {
  const expiryHours = wholeNumber(env, "TOKEN_AGENT_APPROVAL_EXPIRY_HOURS", 24, 1, 720);
  if (expiryHours > memoryRetentionDays * 24) throw new Error("setting-invalid: TOKEN_AGENT_APPROVAL_EXPIRY_HOURS (longer than AGENT_CORE_MEMORY_RETENTION_DAYS)");
  return expiryHours;
}

/**
 * TOKEN_AGENT_CONNECTOR_ACTIONS (ADR 0072 P3): `true` opens every listed connector tool at its live class behind the
 * approval gate; `false` or unset keeps connectors read-only. Its cards need the relay app, whose buttons decide them,
 * so `true` without TOKEN_AGENT_RELAY_UPDATE_URL and TOKEN_AGENT_RELAY_APP_ID stops start-up.
 */
export function connectorActions(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env["TOKEN_AGENT_CONNECTOR_ACTIONS"];
  if (value === undefined || value === "" || value === "false") return false;
  if (value !== "true") throw new Error("setting-invalid: TOKEN_AGENT_CONNECTOR_ACTIONS (must be true or false)");
  if ((env["TOKEN_AGENT_RELAY_UPDATE_URL"] ?? "") === "" || (env["TOKEN_AGENT_RELAY_APP_ID"] ?? "") === "") throw new Error("setting-invalid: TOKEN_AGENT_CONNECTOR_ACTIONS (needs the relay app)");
  return true;
}

/**
 * Pure workspace environment validation (no filesystem access), or undefined when TOKEN_AGENT_WORKSPACE_ROOT is unset
 * or empty. Used by self-check.ts when `--skip-mounts` is active so commandSettings and specRefusal stay accurate.
 */
export function parseWorkspaceSettings(env: Readonly<Record<string, string | undefined>>, memoryRetentionDays: number): WorkspaceSettings | undefined {
  const cardMaxBytes = approvalCardMaxBytes(env);
  const root = env["TOKEN_AGENT_WORKSPACE_ROOT"];
  if (root === undefined || root === "") return undefined;
  if (!isAbsolute(root)) throw new Error("setting-invalid: TOKEN_AGENT_WORKSPACE_ROOT");
  if ((env["TOKEN_AGENT_RELAY_UPDATE_URL"] ?? "") === "" || (env["TOKEN_AGENT_RELAY_APP_ID"] ?? "") === "") throw new Error("setting-invalid: TOKEN_AGENT_WORKSPACE_ROOT");
  const expiryHours = approvalExpiryHours(env, memoryRetentionDays);
  return {
    // Normalized, as Mastra resolves its base path, so the root's every spelling in a result is the same one.
    root: resolve(root),
    expiryHours,
    maxBytes: wholeNumber(env, "TOKEN_AGENT_WORKSPACE_MAX_MB", 500, 1, 10_240) * 1024 * 1024,
    maxInodes: wholeNumber(env, "TOKEN_AGENT_WORKSPACE_MAX_INODES", 10_000, 100, 1_000_000),
    retentionDays: wholeNumber(env, "TOKEN_AGENT_WORKSPACE_RETENTION_DAYS", 30, 1, 3650),
    maxReadBytes: wholeNumber(env, "TOKEN_AGENT_WORKSPACE_MAX_READ_MB", 10, 1, 100) * 1024 * 1024,
    // At most 4,000: twice that after inert()'s zero-width spaces, with the question, stays under Rocket.Chat's 10,000-character parse limit.
    previewBytes: wholeNumber(env, "TOKEN_AGENT_APPROVAL_PREVIEW_BYTES", 1500, 100, 4000),
    cardMaxBytes,
  };
}

/** Verifies that a configured workspace root exists as an owner-owned, non-symlink, non-group/world-writable directory. */
export function verifyWorkspaceMount(root: string): void {
  // An absolute, real directory this process owns and can write: never a symlink to somewhere else.
  let mode: number;
  try {
    const stat = lstatSync(root);
    if (!isAbsolute(root) || stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error("unsafe");
    accessSync(root, constants.R_OK | constants.W_OK | constants.X_OK);
    mode = stat.mode;
  } catch {
    throw new Error("setting-invalid: TOKEN_AGENT_WORKSPACE_ROOT");
  }
  // Never one another local user can write: they could plant an agent's or a room's folder there as a link before first use.
  if ((mode & 0o022) !== 0) throw new Error("setting-invalid: TOKEN_AGENT_WORKSPACE_ROOT (writable by group or others)");
}

/**
 * The workspace settings, or undefined when TOKEN_AGENT_WORKSPACE_ROOT is unset or empty. `memoryRetentionDays` is the
 * host's AGENT_CORE_MEMORY_RETENTION_DAYS: no card may outlive the paused run it resumes.
 */
export function workspaceSettings(env: Readonly<Record<string, string | undefined>>, memoryRetentionDays: number): WorkspaceSettings | undefined {
  const root = env["TOKEN_AGENT_WORKSPACE_ROOT"];
  if (root !== undefined && root !== "") {
    approvalCardMaxBytes(env);
    verifyWorkspaceMount(root);
  }
  return parseWorkspaceSettings(env, memoryRetentionDays);
}

/** Where the engine sends commands (ADR 0071): the runner's address, its keys and each command's limits. */
export interface CommandSettings {
  /** TOKEN_AGENT_SANDBOX_URL: `unix:/path` or `http://host[:port]`, fixed here and never chosen by a request or the model. */
  target: string;
  /** The two keys derived from TOKEN_AGENT_SANDBOX_SECRET_FILE, which the runner shares (sandbox-runner/secret.ts). */
  keys: { requestKey: string; responseKey: string };
  /** The longest a command may run, in seconds: TOKEN_AGENT_COMMAND_TIMEOUT_SECONDS, 1 to 300, 30 by default. */
  timeoutSeconds: number;
  /** The most bytes of each output stream the model sees: TOKEN_AGENT_COMMAND_MAX_OUTPUT_BYTES, 4096 to 524288. */
  maxOutputBytes: number;
  /**
   * TOKEN_AGENT_SANDBOX_IO_MODE: `bind` (the default, a Docker runner on this host) or `pvc` (a Kubernetes runner
   * sharing the files volume, where each run has its own directory under `_runs`, run-fence.ts). In `pvc` mode a
   * command runs for at most 50 seconds: one Job's 60 s budget holds its start too.
   */
  ioMode: IoMode;
  /** The most internet any agent's commands may have here, its host ceiling and both as one revision (egress-policy.ts). */
  internet: InternetCeiling;
}

export interface InternetCeiling {
  /** TOKEN_AGENT_SANDBOX_INTERNET_CEILING: `none` (the default), `allow-list` or `full`. */
  mode: InternetMode;
  /** TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE's hosts and wildcards in canonical form; undefined when unset. */
  hosts?: readonly string[] | undefined;
  revision: string;
}

/**
 * The host ceiling file: one host or `*.` wildcard a line, `#` comments and blank lines ignored, at most 1,000 entries
 * and 64 KiB. Any entry that is not a public DNS name stops start-up, naming the setting only.
 */
function readHostCeiling(path: string): string[] {
  const invalid = new Error("setting-invalid: TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE");
  if (!isAbsolute(path)) throw invalid;
  const limit = 65_536;
  const buffer = Buffer.alloc(limit + 1);
  let size = 0;
  let fd: number | undefined;
  try {
    // One open, then the descriptor: a link to a device, a FIFO or a huge file is refused, never read unbounded.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) throw invalid;
    let read: number;
    do {
      read = readSync(fd, buffer, size, limit + 1 - size, null);
      size += read;
    } while (read > 0 && size <= limit);
  } catch {
    throw invalid;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (size > limit) throw invalid;
  const text = buffer.subarray(0, size).toString("utf8");
  const entries = new Set<string>();
  for (const line of text.split("\n").map((one) => one.replace(/#.*/, "").trim()).filter((one) => one !== "")) {
    const entry = canonicalEntry(line);
    if (entry === undefined) throw invalid;
    entries.add(entry);
  }
  if (entries.size > maxCeilingHosts) throw invalid;
  return [...entries];
}

/**
 * The engine's internet ceiling (ADR 0081). The default is `none`. The
 * ceiling above `none`, or the host ceiling file, needs a runner: set without one, start-up stops.
 */
function internetCeiling(env: Readonly<Record<string, string | undefined>>, runner: boolean): InternetCeiling {
  const value = env["TOKEN_AGENT_SANDBOX_INTERNET_CEILING"] ?? "";
  const file = env["TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE"] ?? "";
  const mode = value === "" ? "none" : internetModes.find((one) => one === value);
  if (mode === undefined) throw new Error("setting-invalid: TOKEN_AGENT_SANDBOX_INTERNET_CEILING");
  if (mode !== "none" && !runner) throw new Error("setting-invalid: TOKEN_AGENT_SANDBOX_INTERNET_CEILING");
  if (!runner && file !== "") throw new Error("setting-invalid: TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE");
  const hosts = file === "" ? undefined : readHostCeiling(file);
  return { mode, hosts, revision: engineRevision(mode, hosts) };
}

/**
 * The command settings, or undefined when TOKEN_AGENT_SANDBOX_URL is unset or empty: then no command tool exists.
 * Commands run in the thread's and room's folders, so they need the workspace (`files`), and their secret file.
 */
export function commandSettings(env: Readonly<Record<string, string | undefined>>, files: WorkspaceSettings | undefined): CommandSettings | undefined {
  const target = env["TOKEN_AGENT_SANDBOX_URL"];
  if (target === undefined || target === "") {
    internetCeiling(env, false);
    return undefined;
  }
  try {
    parseTarget(target);
  } catch {
    throw new Error("setting-invalid: TOKEN_AGENT_SANDBOX_URL");
  }
  if (files === undefined) throw new Error("setting-invalid: TOKEN_AGENT_SANDBOX_URL (needs TOKEN_AGENT_WORKSPACE_ROOT)");
  const secretFile = env["TOKEN_AGENT_SANDBOX_SECRET_FILE"];
  if (secretFile === undefined || !isAbsolute(secretFile)) throw new Error("setting-invalid: TOKEN_AGENT_SANDBOX_SECRET_FILE");
  const mode = env["TOKEN_AGENT_SANDBOX_IO_MODE"] ?? "";
  if (mode !== "" && mode !== "bind" && mode !== "pvc") throw new Error("setting-invalid: TOKEN_AGENT_SANDBOX_IO_MODE");
  const ioMode: IoMode = mode === "pvc" ? "pvc" : "bind";
  return {
    target,
    keys: readSecret(secretFile, "TOKEN_AGENT_SANDBOX_SECRET_FILE"),
    ioMode,
    timeoutSeconds: wholeNumber(env, "TOKEN_AGENT_COMMAND_TIMEOUT_SECONDS", 30, 1, ioMode === "pvc" ? 50 : 300),
    maxOutputBytes: wholeNumber(env, "TOKEN_AGENT_COMMAND_MAX_OUTPUT_BYTES", 65_536, 4096, 524_288),
    internet: internetCeiling(env, true),
  };
}
