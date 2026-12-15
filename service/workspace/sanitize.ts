import { chmod, lstat, readdir, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

// After a command ran with this thread's folder writable (ADR 0071 P3-8), what the box left there is made safe for
// the engine's own file tools and for the next box: every folder and file is the owner's to read and write again
// (u+rwX), no set-user or set-group bit is kept, and anything but a folder, a regular file or a link that stays inside
// the thread's folder is removed (a pipe, a socket, a device, a link that leads out or nowhere). It runs under the room's
// lock after the runner removed the box, so the room's read-only mount point is gone or empty, and a top-level `_room`
// the box made itself is walked like any folder. The walk never follows a link; once it passes `maxEntries`, it marks
// `complete: false`, skips non-directories, and keeps repairing and descending directories so locked folders cannot
// wedge later reads or sweeps.

/** The fewest entries a whole-room walk may visit: below it a crowded thread would be left part-walked. */
export const sanitizeEntryFloor = 100_000;

export interface Sanitized { removed: number; fixed: number; complete: boolean }

const inside = (root: string, path: string): boolean => { const rel = relative(root, path); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); };

export async function sanitizeThread(thread: string, maxEntries: number): Promise<Sanitized> {
  const root = await realpath(thread).catch(() => undefined);
  if (root === undefined) return { removed: 0, fixed: 0, complete: true };
  const result: Sanitized = { removed: 0, fixed: 0, complete: true };
  const fix = async (path: string, mode: number, wanted: number): Promise<void> => {
    const next = (mode | wanted) & 0o1777 & ~0o6000;
    if ((mode & 0o7777) === next) return;
    await chmod(path, next);
    result.fixed += 1;
  };
  const remove = async (path: string): Promise<void> => { await unlink(path).catch(() => undefined); result.removed += 1; };
  const top = await lstat(root);
  await fix(root, top.mode, 0o700);
  const folders = [root];
  let seen = 0;
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      seen += 1;
      const over = seen > maxEntries;
      if (over) {
        result.complete = false;
        if (!entry.isDirectory() && (entry.isFile() || entry.isSymbolicLink() || entry.isFIFO() || entry.isSocket() || entry.isBlockDevice() || entry.isCharacterDevice())) continue;
      }
      const path = join(folder, entry.name);
      const info = await lstat(path).catch(() => undefined);
      if (info === undefined) continue;
      if (info.isDirectory()) {
        await fix(path, info.mode, 0o700);
        folders.push(path);
      } else if (over) continue;
      else if (info.isFile()) await fix(path, info.mode, 0o600);
      else if (info.isSymbolicLink()) {
        const target = await realpath(path).catch(() => undefined);
        if (target === undefined || !inside(root, target)) await remove(path);
      } else await remove(path);
    }
  }
  return result;
}
