import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, readlink, realpath, utimes } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";

// Where an agent's files live on the workspace volume (ADR 0070), and the
// path fence every workspace tool call passes first. Each room an agent
// answers in has its own folder, `<root>/<agentId>/<roomKey>/`, where the key
// is a fixed-length hash of the room id, so the volume never names a room. In
// it, `_room/` holds the room's files, which every conversation in that room
// can read, and `<threadKey>/` holds one thread's own files (a hash of the
// room and thread ids, so it never collides with `_room`). A 1:1 DM is a room
// of its own. The fence takes only relative paths: an absolute path, a leading
// `~`, a backslash, a thread-relative path whose first segment is `_room` (such
// as `_room`, `_room/...`, `./_room/...`, or `a/../_room/...`), or one that
// climbs out of the thread folder anywhere but into `../_room` is refused as
// written. The decision itself is made on the real path, every
// `..` and symlink resolved, against the real paths of the thread folder and
// the room folder: the target must land in the folder it was written for, so
// a link from the thread into `_room`, or any path into another thread, room
// or agent, is refused. LocalFilesystem's containment checks again on open.
// A thread's own `_room` (`_room` or `_room/...` written as a thread path) is
// refused too: a command box mounts the room's files there (ADR 0071), so the
// name means the room's folder everywhere and nothing of the thread's own.

import { roomFolder, roomRelative } from "./shown-path.ts";

export { roomFolder };

/** Every room and thread folder name: the 32 hex characters roomKey and threadKey make. */
export const folderKeyPattern = /^[0-9a-f]{32}$/;
/** The room's folder name: 32 lowercase hex characters of SHA-256 over the room id. */
export const roomKey = (roomId: string): string => createHash("sha256").update(roomId).digest("hex").slice(0, 32);

/** The thread's folder name: 32 lowercase hex characters of SHA-256 over the room and thread ids. */
export const threadKey = (roomId: string, threadId: string): string => createHash("sha256").update(`${roomId}\0${threadId}`).digest("hex").slice(0, 32);

/** Everything one room holds for one agent: its `_room` folder and every thread's folder. The byte limit and the lock cover it whole. */
export const roomRootDir = (root: string, agentId: string, roomId: string): string => join(root, agentId, roomKey(roomId));
export const threadDir = (root: string, agentId: string, roomId: string, threadId: string): string => join(roomRootDir(root, agentId, roomId), threadKey(roomId, threadId));
export const roomDir = (root: string, agentId: string, roomId: string): string => join(roomRootDir(root, agentId, roomId), roomFolder);

export type Classified = { scope: "thread" | "room"; relativePath: string } | { scope: "refused" };

const inside = (rel: string): boolean => !rel.startsWith("..") && !isAbsolute(rel);
const slashed = (rel: string): string => rel.split(sep).join("/");

/**
 * Where a path points as written: no absolute path, nothing starting with `~` and no backslash (Mastra reads both
 * `~/` and `~` with a backslash as the home folder, on every platform), no thread-relative path whose first segment is
 * `_room`, and out of the thread folder only into `../_room`.
 */
function lexicalTarget(raw: unknown, thread: string, room: string): Classified {
  if (typeof raw !== "string" || raw.length > 1024 || raw.includes("\0") || raw.startsWith("~") || raw.includes("\\") || isAbsolute(raw)) return { scope: "refused" };
  // A glob before a `..` (`../*/../_room/**`) makes a search walk from a folder other than the one the path names.
  const segments = raw.split("/");
  if (segments.slice(0, segments.lastIndexOf("..")).some((segment) => /[*?[\]{}]/.test(segment))) return { scope: "refused" };
  const lexical = posix.normalize(raw);
  const target = resolve(thread, raw);
  if (lexical !== ".." && !lexical.startsWith("../")) {
    const own = relative(thread, target);
    if (!inside(own)) return { scope: "refused" };
    const normalized = own === "" ? "." : slashed(own);
    // Reserve `_room` as a first segment inside the thread folder so it can never shadow `../_room` or a read-only mount.
    if (normalized === roomFolder || normalized.startsWith(`${roomFolder}/`)) return { scope: "refused" };
    return { scope: "thread", relativePath: normalized };
  }
  // Out of the thread folder only to its sibling `_room`, never into another thread, room or agent.
  if (lexical !== `../${roomFolder}` && !lexical.startsWith(`../${roomFolder}/`)) return { scope: "refused" };
  const rel = relative(room, target);
  return inside(rel) ? { scope: "room", relativePath: rel === "" ? roomFolder : `${roomFolder}/${slashed(rel)}` } : { scope: "refused" };
}

/** A path's real path, through every symlink, when it does not exist yet too: its deepest existing ancestor's, and the rest. */
async function realTarget(path: string): Promise<string | undefined> {
  const rest: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(await realpath(at), ...rest);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      // Missing is fine; a link that leads nowhere, a loop or a folder it cannot read is not.
      if ((code !== "ENOENT" && code !== "ENOTDIR") || dirname(at) === at || await lstat(at).then(() => true, () => false)) return undefined;
      rest.unshift(basename(at));
    }
  }
}

/**
 * Where a path a tool was given points: inside the thread's folder, inside the room's folder (as `_room/<path>`), or
 * refused. The scope is decided on the resolved real path, against the real thread and room folders, and must be the
 * one the path was written for. Only the workspace-relative form is ever stored or logged, never a host path.
 */
export async function classifyWorkspacePath(raw: unknown, thread: string, room: string): Promise<Classified> {
  const written = lexicalTarget(raw, thread, room);
  if (written.scope === "refused") return written;
  const [real, realThread, realRoom] = await Promise.all([realTarget(resolve(thread, String(raw))), realTarget(thread), realTarget(room)]);
  if (real === undefined || realThread === undefined || realRoom === undefined) return { scope: "refused" };
  const landed = inside(relative(realThread, real)) ? "thread" : inside(relative(realRoom, real)) ? "room" : "refused";
  return landed === written.scope ? written : { scope: "refused" };
}

/** The host path of a classified target, for the engine's own size checks; never shown or stored. */
export const hostPathOf = (target: Exclude<Classified, { scope: "refused" }>, thread: string, room: string): string =>
  target.scope === "room" ? join(room, roomRelative(target.relativePath)) : join(thread, target.relativePath);

/** The folder a classified target must stay inside when it is opened: its own scope's. */
export const scopeFolderOf = (target: Exclude<Classified, { scope: "refused" }>, thread: string, room: string): string =>
  target.scope === "room" ? room : thread;

/**
 * Where the file an open descriptor holds really is, as the kernel tracks it (`/proc/self/fd`), whatever any path
 * says now; undefined when that cannot be read (no `/proc`) or the file is gone.
 */
async function openedAt(handle: FileHandle): Promise<string | undefined> {
  const at = await readlink(`/proc/self/fd/${String(handle.fd)}`).catch(() => undefined);
  return at === undefined || !isAbsolute(at) || at.endsWith(" (deleted)") ? undefined : at;
}

/** Whether the opened file sits inside one of `folders`, each compared by its real path. */
export async function openedInside(handle: FileHandle, folders: readonly string[]): Promise<boolean> {
  const at = await openedAt(handle);
  if (at === undefined) return false;
  const roots = await Promise.all(folders.map((folder) => realpath(folder).catch(() => undefined)));
  return roots.some((root) => root !== undefined && inside(relative(root, at)));
}

/** What a host read of a workspace file found: its bytes, a folder, nothing, one too large, or anything but a regular file. */
export type HostRead = { kind: "file"; bytes: Buffer } | { kind: "directory" | "missing" | "too-large" | "refused" };

/**
 * Opens a workspace file on the host (ADR 0071 P3-8) without following a link in its own place and without waiting on
 * a pipe (O_RDONLY | O_NOFOLLOW | O_NONBLOCK), and hands `read` only a regular file. A command box writes these
 * folders, so a link, a pipe, a socket or a device in a file's place is refused, never followed or waited on. The file
 * actually opened must sit inside one of `folders`: the kernel's own record of where the descriptor's file is decides,
 * so a parent folder a box swaps for a link at any moment, before or after a path check, opens nothing outside them.
 * Where that record cannot be read, nothing is read.
 */
async function readRegular<T>(path: string, folders: readonly string[], read: (handle: FileHandle, size: number) => Promise<T>): Promise<T | { kind: "directory" | "missing" | "refused" }> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { kind: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "refused" };
  }
  try {
    if (!await openedInside(handle, folders)) return { kind: "refused" };
    const stat = await handle.stat({ bigint: true });
    if (stat.isDirectory()) return { kind: "directory" };
    return stat.isFile() ? await read(handle, Number(stat.size)) : { kind: "refused" };
  } catch {
    return { kind: "refused" };
  } finally {
    await handle.close();
  }
}

/** A whole workspace file read on the host: only a regular file of at most `maxBytes`, inside one of `folders`. */
export const hostRead = (path: string, folders: readonly string[], maxBytes = Infinity): Promise<HostRead> => readRegular(path, folders, async (handle, size): Promise<HostRead> => {
  if (size > maxBytes) return { kind: "too-large" };
  const bytes = await handle.readFile();
  return bytes.byteLength > maxBytes ? { kind: "too-large" } : { kind: "file", bytes };
});

/**
 * At most the first `maxBytes` of a regular file inside one of `folders`, and whether it holds more: how the engine
 * reads a box's output on the shared files volume, where the box wrote at most one byte past the cap.
 */
export const hostReadPrefix = (path: string, folders: readonly string[], maxBytes: number) => readRegular(path, folders, async (handle, size) => {
  const bytes = Buffer.alloc(Math.min(size, maxBytes));
  let filled = 0;
  for (let got = -1; got !== 0 && filled < bytes.length; filled += got) got = (await handle.read(bytes, filled, bytes.length - filled, filled)).bytesRead;
  return { kind: "file" as const, bytes: bytes.subarray(0, filled), oversize: size > maxBytes };
});

/**
 * A file's bytes as a post sends them (ADR 0072 P3): a regular file of at most `maxBytes` through hostRead, held to the
 * target's own folder, undefined for anything else, a missing file included. The card and the post read through this
 * one door, so the digest a card stores is of the bytes a post would send.
 */
export async function postableBytes(target: Exclude<Classified, { scope: "refused" }>, folders: { thread: string; room: string }, maxBytes: number): Promise<Buffer | undefined> {
  const read = await hostRead(hostPathOf(target, folders.thread, folders.room), [scopeFolderOf(target, folders.thread, folders.room)], maxBytes);
  return read.kind === "file" ? read.bytes : undefined;
}

/** A folder, made with mode 0700 the first time it is needed. */
export async function ensureDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Only a path that is gone counts as nothing; one that cannot be read throws, so no total ever leaves it out. */
const missing = (error: unknown): undefined => { if ((error as { code?: unknown }).code === "ENOENT") return undefined; throw error; };

/** What a folder holds: its bytes, entries and newest change. */
export interface FolderUse { bytes: number; inodes: number; newestMs: number }

/**
 * What a folder holds, walking it without following links; throws when part of it cannot be read. A file counts the
 * larger of its length and the blocks it takes, so a sparse file counts its length and a written one its disk; every
 * entry, the folder itself included, counts one inode.
 */
export async function folderUse(dir: string): Promise<FolderUse> {
  let bytes = 0, inodes = 0, newestMs = 0;
  const walk = async (path: string): Promise<void> => {
    const stat = await lstat(path).catch(missing);
    if (stat === undefined) return;
    inodes += 1;
    newestMs = Math.max(newestMs, stat.mtimeMs);
    if (!stat.isDirectory()) { bytes += Math.max(stat.size, stat.blocks * 512); return; }
    for (const name of await readdir(path).catch(missing) ?? []) await walk(join(path, name));
  };
  await walk(dir);
  return { bytes, inodes, newestMs };
}

/** Marks a folder as used now, so the retention sweep keeps it. */
export const touch = (dir: string): Promise<void> => utimes(dir, new Date(), new Date()).catch(() => undefined);
