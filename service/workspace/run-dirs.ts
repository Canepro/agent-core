import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isFolderSegment } from "../sandbox-runner/protocol.ts";

// One run's directory on the shared files volume (`pvc` mode, ADR 0080): `<files>/_runs/<runId>/`, made by the engine
// under the room's lock and handed to the Kubernetes runner by its id alone. It holds `cmd.sh` (the command, 0400),
// `out/` (the box's only writable run folder, with empty `stdout` and `stderr`), `claim/` (never mounted in the box)
// with `ticket` (0400), and last `room` (0400, `<agent>/<room>`), so a directory without `room` was never sent.
//
// A box runs only if its claim container creates `claim/started` (0600, exclusive).
// The engine's fence creates or finds `started`, so any box that starts later stops at its claim. It then unlinks
// `ticket`, which nothing reads. Once fenced, a run is either one whose box claimed first (`claimed`) or one that
// never runs (`fenced`, the engine's own 0400 `started`). Retiring a run removes everything but `claim/`, which stays
// as its tombstone, so its id is never reused. Anything under a run's directory that is not what the engine made
// is `foreign`, left alone.

type Fence = "fenced" | "claimed" | "foreign";

const own = (): number => process.getuid?.() ?? -1;
const exclusive = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
const readOnly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Creates a file that must not exist yet, writes it, flushes it. Never through a link. */
export async function writeNew(path: string, text: string, mode: number): Promise<void> {
  const handle = await open(path, exclusive, mode);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Flushes a directory's entries to disk. */
export async function syncDir(dir: string): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Reads at most `max` bytes of a regular file this process owns, without following a link or waiting on a pipe. */
export async function readOwned(path: string, max: number): Promise<Buffer | undefined> {
  const handle = await open(path, readOnly).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== own() || stat.size > max) return undefined;
    const bytes = Buffer.alloc(max + 1);
    const { bytesRead } = await handle.read(bytes, 0, max + 1, 0);
    return bytesRead > max ? undefined : bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** A run's directory: its id (16 random bytes, never reused) and its path. */
export interface RunDir { runId: string; dir: string }

/**
 * Makes one run's directory, in the order that keeps `room` last. `mkdir` without `-p` refuses an existing id. A
 * failure part way removes the directory again: it was never sent, so no runner knows its id and no box of it exists.
 */
export async function createRun(files: string, roomRelative: string, command: string): Promise<RunDir> {
  const runId = randomBytes(16).toString("hex");
  const dir = join(files, "_runs", runId);
  await mkdir(dir, { mode: 0o700 });
  try {
    await writeNew(join(dir, "cmd.sh"), command, 0o400);
    await mkdir(join(dir, "out"), { mode: 0o700 });
    await writeNew(join(dir, "out", "stdout"), "", 0o600);
    await writeNew(join(dir, "out", "stderr"), "", 0o600);
    await mkdir(join(dir, "claim"), { mode: 0o700 });
    await writeNew(join(dir, "claim", "ticket"), `${runId}\n`, 0o400);
    await writeNew(join(dir, "room"), `${roomRelative}\n`, 0o400);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { runId, dir };
}

// What each entry of a run's directory must be, by name: the engine's own file or folder. A link at `claim` or at
// `claim/started` is a box's claim (row 27), never followed; any other owner, type or name is `foreign`.
const runEntries: Readonly<Record<string, "file" | "dir">> = { "cmd.sh": "file", out: "dir", room: "file", claim: "dir" };
const claimEntries: Readonly<Record<string, "file">> = { started: "file", ticket: "file" };
// `out/` holds only the two files the engine made and the box writes through: a nested folder, a pipe, a link or
// another user's entry in it is a surprise, and the whole run is left alone.
const outEntries: Readonly<Record<string, "file">> = { stdout: "file", stderr: "file" };
/** What `lstat` and `readdir` show about a shape: a missing entry or one of another kind. Any other error is not. */
const shapeError = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(String((error as { code?: unknown }).code));

/** `lstat`, with a missing entry or one of another kind as undefined; any other error (EIO, EACCES) is thrown. */
const lstatShape = (path: string) => lstat(path).catch((error: unknown) => { if (shapeError(error)) return undefined; throw error; });

/** Whether `dir` and every entry it names are the engine's own, by `lstat` alone; nothing is followed or changed. */
async function entriesOwn(dir: string, expected: Readonly<Record<string, "file" | "dir">>, linkOk: ReadonlySet<string>): Promise<boolean> {
  for (const name of await readdir(dir)) {
    const kind = expected[name];
    if (kind === undefined) return false;
    const info = await lstatShape(join(dir, name));
    if (info === undefined) return false;
    if (info.isSymbolicLink() && linkOk.has(name)) continue;
    if (info.uid !== own() || (kind === "file" ? !info.isFile() : !info.isDirectory())) return false;
  }
  return true;
}

/**
 * The one check every pass makes before it touches a run (Rev 10 res. 4 item 4): the run directory, its `cmd.sh`,
 * `out`, `room` and `claim`, `out`'s `stdout` and `stderr`, and `claim`'s `started` and `ticket`, each this process's
 * own and of its kind. Any surprise of owner, kind or name is `foreign`: counted, left exactly as found, and never
 * `run-record-invalid`. A filesystem error that shows no surprise (EIO, EMFILE) is thrown, never read as `foreign`:
 * the caller fails toward `claimed` or leaves the run (Rev 8 res. 2).
 */
export async function runForeign(dir: string): Promise<boolean> {
  try {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.uid !== own()) return true;
    if (!await entriesOwn(dir, runEntries, new Set(["claim"]))) return true;
    if ((await lstatShape(join(dir, "out")))?.isDirectory() === true && !await entriesOwn(join(dir, "out"), outEntries, new Set())) return true;
    const claim = await lstatShape(join(dir, "claim"));
    if (claim === undefined) return true;
    return claim.isDirectory() && !await entriesOwn(join(dir, "claim"), claimEntries, new Set(["started"]));
  } catch (error) {
    if (shapeError(error)) return true;
    throw error;
  }
}

/**
 * Takes a run's start claim for the engine, then retires its ticket: create-or-find `claim/started`, flush `claim`,
 * unlink `ticket`, flush again. The mode tells who made `started`: the engine's 0400 is `fenced`, anything else (the
 * claim container's 0600, a link, an error) is `claimed`, which fails toward a quarantine. A run with anything not the
 * engine's in it (runForeign) is `foreign` and is not touched.
 */
export async function fenceRun(dir: string): Promise<Fence> {
  const claim = join(dir, "claim");
  // A check that failed with an I/O error still fences (it only creates `started` and unlinks `ticket`, never through
  // a link), so no box starts later; the run then counts as `claimed`, which pauses its room (Rev 8 res. 2).
  const foreign = await runForeign(dir).catch(() => undefined);
  if (foreign === true) return "foreign";
  if ((await lstat(claim).catch(() => undefined))?.isSymbolicLink() !== false) return "claimed";
  let fence: Fence = "claimed";
  try {
    await writeNew(join(claim, "started"), "fence\n", 0o400);
    fence = "fenced";
  } catch (error) {
    if ((error as { code?: unknown }).code === "EEXIST") {
      const handle = await open(join(claim, "started"), readOnly).catch(() => undefined);
      const stat = handle === undefined ? undefined : await handle.stat().catch(() => undefined).finally(() => handle.close());
      if (stat?.isFile() === true && stat.uid === own() && (stat.mode & 0o777) === 0o400) fence = "fenced";
    }
  }
  try {
    await syncDir(claim);
    await unlink(join(claim, "ticket")).catch((error: unknown) => { if ((error as { code?: unknown }).code !== "ENOENT") throw error; });
    await syncDir(claim);
  } catch {
    return "claimed";
  }
  return foreign === undefined ? "claimed" : fence;
}

/**
 * Retires a run: everything but `claim/`, which stays as its tombstone. Never follows a link. A run with anything not
 * the engine's in it, or one `rm` cannot finish, is left as it is: false.
 */
export async function retireRun(dir: string): Promise<boolean> {
  if (await runForeign(dir).catch(() => true)) return false;
  try {
    for (const name of ["cmd.sh", "out", "room"]) await rm(join(dir, name), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** The room a run was sent for, as `<agent>/<room>` under `files`, or undefined when its record is not the engine's. */
export async function readRunRoom(dir: string): Promise<string | undefined> {
  const text = (await readOwned(join(dir, "room"), 520))?.toString("utf8");
  const match = text === undefined ? null : /^([^/\n]+)\/([^/\n]+)\n$/.exec(text);
  return match !== null && isFolderSegment(match[1] ?? "") && isFolderSegment(match[2] ?? "") ? `${match[1] ?? ""}/${match[2] ?? ""}` : undefined;
}
