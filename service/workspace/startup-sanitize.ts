import "../console-sink.ts";
import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { classifyError } from "../failures.ts";
import { writeLog } from "../log-line.ts";
import { runIdPattern } from "../sandbox-runner/protocol.ts";
import { folderKeyPattern } from "./paths.ts";
import { classifyCustody } from "./run-fence.ts";
import { readRunRoom } from "./run-dirs.ts";
import { sanitizeEntryFloor, sanitizeThread } from "./sanitize.ts";

// The engine Pod's `init-sanitize` container (ADR 0080, `pvc` mode): before the engine opens the files volume, every
// thread folder a box could have written is made safe again by the same walk that runs after each command
// (sanitize.ts). It covers what that walk can miss: an engine stopped part way through a room's clean-up, a walk that
// passed its entry limit, or a volume written by an older release. A room with a run that is not retired (its `room`
// record is still there) is left exactly as found: its box may still be running, and the engine's startup fence pauses
// that room until the runner confirms the box is gone (run-quarantine.ts). A runs folder in a state the startup fence
// would refuse (run-fence.ts classifyCustody), or a run whose room cannot be read, leaves the whole volume as found,
// for that fence to refuse. It never follows a link out of a thread and logs only counts.

/** A real folder, not a link to one. */
const isDir = async (path: string): Promise<boolean> => (await lstat(path).catch(() => undefined))?.isDirectory() === true;

/** Custody states whose runs this walk can read; any other is the startup fence's to refuse. */
const readable = new Set(["absent", "empty-unmarked", "healthy"]);

/** The `<agent>/<room>` of every run whose box may still exist, or undefined when the runs cannot be read safely. */
async function heldRooms(files: string): Promise<Set<string> | undefined> {
  if (!readable.has(await classifyCustody(files))) return undefined;
  const runs = join(files, "_runs");
  const held = new Set<string>();
  if (!await isDir(runs)) return held;
  for (const runId of await readdir(runs)) {
    if (!runIdPattern.test(runId)) continue;
    const dir = join(runs, runId);
    // A retired run is its `claim/` tombstone alone; one never sent has no `room` either. Neither has a box.
    const record = await lstat(join(dir, "room")).then(() => true, (error: unknown) => ((error as { code?: unknown }).code === "ENOENT" ? false : undefined));
    if (record === undefined) return undefined;
    if (!record) continue;
    const room = await readRunRoom(dir);
    if (room === undefined) return undefined;
    held.add(room);
  }
  return held;
}

export interface StartupSanitized { rooms: number; threads: number; held: number; removed: number; fixed: number; complete: boolean }

/** Walks every thread folder under `<files>/<agent>/<room>/` that no live run holds. */
export async function startupSanitize(files: string, maxEntries: number): Promise<StartupSanitized | "run-record-invalid"> {
  const held = await heldRooms(files);
  if (held === undefined) return "run-record-invalid";
  const result: StartupSanitized = { rooms: 0, threads: 0, held: 0, removed: 0, fixed: 0, complete: true };
  for (const agent of await readdir(files)) {
    if (agent.startsWith("_") || agent.startsWith(".") || !await isDir(join(files, agent))) continue;
    for (const room of await readdir(join(files, agent))) {
      const roomRoot = join(files, agent, room);
      if (!folderKeyPattern.test(room) || !await isDir(roomRoot)) continue;
      if (held.has(`${agent}/${room}`)) { result.held += 1; continue; }
      result.rooms += 1;
      for (const thread of await readdir(roomRoot)) {
        if (!folderKeyPattern.test(thread) || !await isDir(join(roomRoot, thread))) continue;
        const safe = await sanitizeThread(join(roomRoot, thread), maxEntries);
        result.threads += 1;
        result.removed += safe.removed;
        result.fixed += safe.fixed;
        result.complete &&= safe.complete;
      }
    }
  }
  return result;
}

async function main(env: Readonly<Record<string, string | undefined>>): Promise<number> {
  const event = "workspace-startup-sanitized";
  const files = env["TOKEN_AGENT_WORKSPACE_ROOT"] ?? "";
  if (!isAbsolute(files) || !await isDir(files)) {
    writeLog({ event, outcome: "refused", reason: "setting-invalid", settings: ["TOKEN_AGENT_WORKSPACE_ROOT"] });
    return 1;
  }
  try {
    const done = await startupSanitize(files, sanitizeEntryFloor);
    if (done === "run-record-invalid") {
      writeLog({ event, outcome: "skipped", reason: "run-record-invalid" });
      return 0;
    }
    writeLog({ event, outcome: "done", ...done });
    return 0;
  } catch (error) {
    writeLog({ event, outcome: "failed", ...classifyError(error).log });
    return 1;
  }
}

if (process.argv[1] === import.meta.filename) {
  void main(process.env).then((code) => { process.exitCode = code; });
}
