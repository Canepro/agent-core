// The in-process order of everything that changes one room's files (ADR
// 0070): a file call that writes, a pulled attachment and the retention sweep
// take the room's lock (`<root>/<agentId>/<roomKey>`) one at a time, so a
// size check over the whole room and the write it allows are never split by
// another write in that room, and the sweep never removes a thread's folder
// in the middle of one. A turn marks its thread's folder in use, under the
// same room lock, from its start to its end; the sweep leaves it alone.

const tails = new Map<string, Promise<void>>();
const using = new Map<string, number>();

/** Waits for the folder's lock and returns its release, which may be called more than once. */
export async function lockFolder(dir: string): Promise<() => void> {
  const before = tails.get(dir) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const tail = before.then(() => held);
  tails.set(dir, tail);
  await before;
  return () => {
    release();
    if (tails.get(dir) === tail) tails.delete(dir);
  };
}

/** Runs work while holding the folder's lock. */
export async function inFolder<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const release = await lockFolder(dir);
  try { return await work(); } finally { release(); }
}

/** Runs a turn with its thread's folder marked in use; the mark is taken under its room's lock, so a sweep sees it. */
export async function folderInUse<T>(roomRoot: string, dir: string, work: () => Promise<T>): Promise<T> {
  await inFolder(roomRoot, () => { using.set(dir, (using.get(dir) ?? 0) + 1); return Promise.resolve(); });
  try { return await work(); } finally {
    const left = (using.get(dir) ?? 1) - 1;
    if (left > 0) using.set(dir, left); else using.delete(dir);
  }
}

/** Whether a turn has the thread's folder open now; read under its room's lock. */
export const inUse = (dir: string): boolean => using.has(dir);

// Rooms paused by a command whose box may still be running (run-quarantine.ts): until the runner confirms it stopped,
// every file tool, command, attachment pull and sweep in the room is refused before it reads or writes anything.
const paused = new Map<string, Set<string>>();

/** Whether a room's files are paused by a run whose stop is unconfirmed. */
export const isQuarantined = (roomRoot: string): boolean => paused.has(roomRoot);

/** Pauses a room for one run, or releases it from that run; the room stays paused while any of its runs is held. */
export function holdRoom(roomRoot: string, runId: string, held: boolean): void {
  const runs = paused.get(roomRoot) ?? new Set<string>();
  if (held) runs.add(runId); else runs.delete(runId);
  if (runs.size > 0) paused.set(roomRoot, runs); else paused.delete(roomRoot);
}

/**
 * Takes the room's lock for a call that changes or reads its files, then checks the pause again under it: a call that
 * waited behind a command whose box may still run sees the pause that command set before it let go. Undefined, with
 * the lock given back, while the room is paused.
 */
export async function lockOpenRoom(roomRoot: string): Promise<(() => void) | undefined> {
  const release = await lockFolder(roomRoot);
  if (!paused.has(roomRoot)) return release;
  release();
  return undefined;
}

/** Runs `work` under lockOpenRoom, or `refused` when the room is paused. */
export async function inOpenRoom<T>(roomRoot: string, work: () => Promise<T>, refused: () => Promise<T>): Promise<T> {
  const release = await lockOpenRoom(roomRoot);
  if (release === undefined) return refused();
  try { return await work(); } finally { release(); }
}
