import "../console-sink.ts";
import { lstat, mkdir, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { classifyError } from "../failures.ts";
import { writeLog } from "../log-line.ts";
import { runIdPattern } from "../sandbox-runner/protocol.ts";
import { fenceRun, readOwned, readRunRoom, retireRun, syncDir, writeNew } from "./run-dirs.ts";

// Custody of the runs' folder `<files>/_runs` (ADR 0080). Its format marker `_runs/.custody` holds exactly `1\n`.
// One classifier reads the folder, and three callers act on its answer:
// - `--startup <files>` (an init container, and the engine's own start in `pvc` mode): makes a fresh tree, then
//   fences every run directory (run-dirs.ts) and logs counts. It refuses a tree it does not know, which keeps the
//   engine not-ready.
// - `--custody-recover <files> --op <id>`: an operator's recovery Pod, engine and runner stopped. It moves an unknown
//   tree aside to `_runs.unknown-<UTC>`, which it never opens again, and makes a fresh one. Every step can be stopped
//   and run again under a new op id: a rerun finds the state the last step left and completes it, or refuses.
// - `--clear-partial-marker <files> --op <id>`: removes a marker an interrupted write left (empty, or the byte `1`).
// The tool takes an exclusive lock beside `files` first, named by the op id, holding the op and the Pod's UID. Every
// line it writes is a fixed event, outcome, reason and counts; never a path, an id or a file's content.

type CustodyState = "absent" | "runs-not-dir" | "runs-dir-foreign" | "empty-unmarked" | "unknown" | "healthy" | "newer" | "partial";

const own = (): number => process.getuid?.() ?? -1;
const marker = ".custody";
const formatOne = Buffer.from("1\n");

/** The custody state of `<files>/_runs`. The first matching check wins; `_runs` is looked at before its marker. */
export async function classifyCustody(files: string): Promise<CustodyState> {
  const runs = join(files, "_runs");
  const info = await lstat(runs).catch((error: unknown) => { if ((error as { code?: unknown }).code === "ENOENT") return undefined; throw error; });
  if (info === undefined) return "absent";
  if (!info.isDirectory()) return "runs-not-dir";
  if (info.uid !== own()) return "runs-dir-foreign";
  const entries = await readdir(runs);
  if (!entries.includes(marker)) return entries.length === 0 ? "empty-unmarked" : "unknown";
  const bytes = await readOwned(join(runs, marker), 16);
  if (bytes === undefined) return "unknown";
  if (bytes.equals(formatOne)) return "healthy";
  const text = bytes.toString("utf8");
  if (/^[1-9][0-9]{0,8}\n$/.test(text) && Number(text) > 1) return "newer";
  if ((bytes.length === 0 || text === "1") && entries.length === 1) return "partial";
  return "unknown";
}

/** A refusal with one fixed reason, for the log and the exit code. */
export class CustodyRefusal extends Error {
  readonly reason: string;
  readonly exitCode: number;
  /** The run whose record failed, for `run-record-invalid` only. */
  readonly runId: string | undefined;
  constructor(reason: string, exitCode = 1, runId?: string) {
    super(reason);
    this.reason = reason;
    this.exitCode = exitCode;
    this.runId = runId;
  }
}

const startupRefusals: Partial<Record<CustodyState, string>> = {
  "runs-not-dir": "custody-format-unknown", unknown: "custody-format-unknown", newer: "custody-format-newer", partial: "custody-marker-partial", "runs-dir-foreign": "runs-dir-foreign",
};

/** Writes the format-1 marker into an empty `_runs` of this user's, then flushes the folder. */
async function writeMarker(runs: string): Promise<void> {
  await writeNew(join(runs, marker), "1\n", 0o600);
  await syncDir(runs);
}

/** Makes `_runs` without `-p`, checks it is this user's own folder and not a link, and marks it. */
async function freshRuns(files: string): Promise<void> {
  const runs = join(files, "_runs");
  await mkdir(runs, { mode: 0o700 });
  const info = await lstat(runs);
  if (!info.isDirectory() || info.uid !== own()) throw new CustodyRefusal("runs-dir-foreign");
  await writeMarker(runs);
}

/** What the startup pass found: counts, and the runs a box had claimed (for the engine's quarantine). */
interface Fenced { fenced: string[]; claimed: string[]; foreign: number }

/** The startup pass: a fresh or healthy tree, then every run directory fenced. Refuses any other tree. */
async function startupFence(files: string): Promise<Fenced> {
  const state = await classifyCustody(files);
  const refusal = startupRefusals[state];
  if (refusal !== undefined) throw new CustodyRefusal(refusal);
  if (state === "absent") await freshRuns(files);
  if (state === "empty-unmarked") await writeMarker(join(files, "_runs"));
  const found: Fenced = { fenced: [], claimed: [], foreign: 0 };
  for (const name of await readdir(join(files, "_runs"))) {
    if (name === marker) continue;
    const fence = runIdPattern.test(name) ? await fenceRun(join(files, "_runs", name)) : "foreign";
    if (fence === "foreign") found.foreign += 1;
    else found[fence].push(name);
  }
  return found;
}

/**
 * The engine's own start in `pvc` mode: the startup pass, then every fenced run retired, and each claimed run's room
 * read from its record. A record of the engine's own with content that is not a room stops the start
 * (`run-record-invalid`); one of another owner or type made the run `foreign` already (run-dirs.ts runForeign).
 */
export async function engineStartupFence(files: string): Promise<{ runId: string; room: string }[]> {
  const found = await startupFence(files);
  writeLog({ event: "startup-fence", fenced: found.fenced.length, claimed: found.claimed.length, foreign: found.foreign, format: 1 });
  for (const runId of found.fenced) await retireRun(join(files, "_runs", runId));
  const claimed: { runId: string; room: string }[] = [];
  for (const runId of found.claimed) {
    const dir = join(files, "_runs", runId);
    // No `room`: a tombstone, retired after its stop was confirmed, or a run never sent. Its ticket is gone, so no box
    // of it can start.
    // Only a `room` that is missing means that: any other error stops the start, which a restart tries again.
    if (!await lstat(join(dir, "room")).then(() => true, (error: unknown) => { if ((error as { code?: unknown }).code === "ENOENT") return false; throw error; })) { await retireRun(dir); continue; }
    const room = await readRunRoom(dir);
    if (room === undefined) throw new CustodyRefusal("run-record-invalid", 1, runId);
    claimed.push({ runId, room });
  }
  return claimed;
}

const opPattern = /^op-([0-9]{10})-[a-z2-7]{26}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The op id's checks, before any file is touched: its form, its age (at most 900 s old and at most 60 s ahead of
 * this Pod's clock, checked once at start; not a limit on a running writer, and no defence against a clock set back)
 * and the Pod's UID. Then the lock beside `files`, exclusive: an existing one exits 123, any other failure 124.
 */
async function takeOpLock(files: string, op: string | undefined, podUid: string | undefined): Promise<void> {
  const match = opPattern.exec(op ?? "");
  if (match === null || op === undefined) throw new CustodyRefusal("op-invalid");
  const age = Date.now() / 1000 - Number(match[1]);
  if (age > 900) throw new CustodyRefusal("op-expired");
  if (age < -60) throw new CustodyRefusal("op-future");
  if (podUid === undefined || !uuidPattern.test(podUid)) throw new CustodyRefusal("pod-uid-missing");
  const root = dirname(files);
  try {
    await writeNew(join(root, `.cleanup-lock-${op}`), `op=${op}\npod=${podUid}\n`, 0o600);
    await syncDir(root);
  } catch (error) {
    throw new CustodyRefusal("op-lock-held", (error as { code?: unknown }).code === "EEXIST" ? 123 : 124);
  }
}

/** The kept trees an earlier recovery moved aside; the tool only looks at their names. */
const keptTrees = async (files: string): Promise<number> => (await readdir(files)).filter((name) => /^_runs\.(unknown|foreign)-[0-9]{8}T[0-9]{6}Z$/.test(name)).length;
const utcStamp = (ms: number): string => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

/** `--custody-recover`, after the lock: what each custody state needs to end healthy, or a fixed refusal. */
async function recoverCustody(files: string): Promise<{ outcome: "recovered" | "healthy"; renamedDirs: number }> {
  const state = await classifyCustody(files);
  if (state === "healthy") return { outcome: "healthy", renamedDirs: 0 };
  if (state === "absent") {
    if (await keptTrees(files) === 0) throw new CustodyRefusal("custody-nothing-to-recover");
    await freshRuns(files);
    return { outcome: "recovered", renamedDirs: 0 };
  }
  if (state === "empty-unmarked") {
    await writeMarker(join(files, "_runs"));
    return { outcome: "recovered", renamedDirs: 0 };
  }
  if (state !== "unknown") throw new CustodyRefusal(startupRefusals[state] ?? "custody-format-unknown");
  const target = join(files, `_runs.unknown-${utcStamp(Date.now())}`);
  // Checked first: rename(2) would replace an empty directory without a word. Nothing else writes here meanwhile.
  if (await lstat(target).then(() => true, () => false)) throw new CustodyRefusal("rename-target-exists");
  const renamedDirs = (await readdir(join(files, "_runs"))).filter((name) => name !== marker).length;
  await rename(join(files, "_runs"), target);
  await syncDir(files);
  await freshRuns(files);
  return { outcome: "recovered", renamedDirs };
}

/** `--clear-partial-marker`, after the lock: unlinks only the marker an interrupted write left, alone in `_runs`. */
async function clearPartialMarker(files: string): Promise<void> {
  const state = await classifyCustody(files);
  if (state === "healthy") throw new CustodyRefusal("custody-healthy");
  if (state === "newer") throw new CustodyRefusal("custody-format-newer");
  if (state !== "partial") throw new CustodyRefusal("custody-not-partial");
  await unlink(join(files, "_runs", marker));
  await syncDir(join(files, "_runs"));
}

/** The tool's exit code; each run writes exactly one fixed line. */
async function main(args: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<number> {
  const [mode, files] = args;
  const op = args.indexOf("--op") === 2 ? args[3] : undefined;
  if (!files?.startsWith("/")) { writeLog({ event: "run-fence", outcome: "refused", reason: "usage" }); return 2; }
  const event = mode === "--startup" ? "startup-fence" : "custody-recover";
  try {
    if (mode === "--startup") {
      const found = await startupFence(files);
      writeLog({ event, fenced: found.fenced.length, claimed: found.claimed.length, foreign: found.foreign, format: 1 });
      return 0;
    }
    if (mode !== "--custody-recover" && mode !== "--clear-partial-marker") { writeLog({ event: "run-fence", outcome: "refused", reason: "usage" }); return 2; }
    await takeOpLock(files, op, env["AGENT_CORE_POD_UID"]);
    if (mode === "--clear-partial-marker") {
      await clearPartialMarker(files);
      writeLog({ event, outcome: "cleared-partial" });
      return 0;
    }
    const done = await recoverCustody(files);
    if (done.outcome === "healthy") { writeLog({ event, outcome: "refused", reason: "custody-healthy" }); return 0; }
    writeLog({ event, outcome: "recovered", renamedDirs: done.renamedDirs });
    return 0;
  } catch (error) {
    if (error instanceof CustodyRefusal) { writeLog({ event, outcome: "refused", reason: error.reason }); return error.exitCode; }
    writeLog({ event, outcome: "failed", ...classifyError(error).log });
    return 1;
  }
}

if (process.argv[1] === import.meta.filename) {
  void main(process.argv.slice(2), process.env).then((code) => { process.exitCode = code; });
}
