// One reader for model keys and token engine secrets: a model route's key (consumers/model-key-file.ts) and the token
// engine's relay secret, page token, claim key, person key and every agent's token (consumers/rocketchat-token.ts).
// The path is pinned to its own folder, the secret root, after every link is resolved, so a Kubernetes Secret
// volume's `name -> ..data/name -> ..<timestamp>/name` links work and a link out of the folder does not. The file is
// opened without blocking or following a last link and checked on the open descriptor: a regular file, at most
// SEALED_FILE_BYTES, that only its owner may read, or that kubelet delivered into a pod with an fsGroup
// (modeAllowed), holding a value its consumer can use. Refusals carry a fixed reason and a log-safe code, never the
// value or the path; each consumer names them with its own fixed codes.

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { maxSecretBytes } from "../secrets/registered.ts";

/**
 * The largest secret file read: a credential, not a document, and never longer than the secret scanner takes
 * (secrets/registered.ts), so a value the reader accepts can always be registered before it is used.
 */
const SEALED_FILE_BYTES = maxSecretBytes;

type SealedFileRefusal = "path" | "missing" | "outside" | "not-file" | "open" | "too-large" | "unusable";

export class SealedFileError extends Error {
  override name = "SealedFileError";
  readonly reason: SealedFileRefusal;
  /** The reason as the startup log carries it (failures.ts classifyError), such as SEALED_FILE_NOT_FILE. */
  readonly code: string;
  constructor(reason: SealedFileRefusal) { super(reason); this.reason = reason; this.code = `SEALED_FILE_${reason.replace("-", "_").toUpperCase()}`; }
}

/**
 * Whether a secret file's owner and mode may be read: owner-only (no group or other bit at all), or the one shape
 * kubelet gives a Secret item in a pod with an fsGroup, which adds group read: owned by root, its group this process's
 * own effective group, with no group write or execute and no bit for others (root:<egid> 0440). Root ownership means
 * this process did not write it. The effective group, never a supplementary one, limits what the engine accepts, not
 * who can read the file: fsGroup is a supplementary group of every container in the pod, so mount the secret volume
 * in the engine container only (docs/configuration.md).
 */
function modeAllowed(stat: { readonly mode: number; readonly uid: number; readonly gid: number }): boolean {
  if ((stat.mode & 0o077) === 0) return true;
  return stat.uid === 0 && stat.gid === process.getegid?.() && (stat.mode & 0o037) === 0;
}

/** Which file a read saw, so a later check can tell a replaced or rotated file (device, inode and modified time). */
export interface SealedFileStamp { readonly path: string; readonly dev: number; readonly ino: number; readonly mtimeMs: number }

/** The name a sealed file may have: a letter or digit, then up to 127 letters, digits, dots, underscores or hyphens. */
export const sealedFileNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The real file a configured path names, inside the configured path's own folder: directly, or one folder below it. */
function pinned(path: string): string {
  if (!isAbsolute(path) || !sealedFileNamePattern.test(basename(path))) throw new SealedFileError("path");
  let root: string, real: string;
  try { root = realpathSync(dirname(path)); real = realpathSync(path); } catch { throw new SealedFileError("missing"); }
  const inside = relative(root, real);
  const parts = inside.split(sep);
  // Kubernetes keeps the projected file one folder down (..<timestamp>/<name>); nothing deeper and nothing outside.
  if (inside === "" || isAbsolute(inside) || parts[0] === ".." || parts.length > 2 || basename(real) !== basename(path)) throw new SealedFileError("outside");
  return real;
}

/** The file's stamp now, or undefined when it cannot be read; reads no content. */
export function sealedFileStamp(path: string): SealedFileStamp | undefined {
  try {
    const stat = statSync(pinned(path));
    return { path, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs };
  } catch { return undefined; }
}

/** Whether two stamps name the same file content as far as the file system tells. */
export function sameSealedFile(a: SealedFileStamp | undefined, b: SealedFileStamp | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs;
}

/**
 * The file's trimmed UTF-8 value, with the stamp of what was read, when `usable` takes it; refuses with a
 * SealedFileError. The value is plain: the consumer seals or registers it before it leaves service/consumers/.
 */
export function readSealedFile(path: string, usable: (value: string) => boolean): { readonly value: string; readonly stamp: SealedFileStamp } {
  const real = pinned(path);
  let fd: number;
  try { fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); } catch { throw new SealedFileError("missing"); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new SealedFileError("not-file");
    if (!modeAllowed(stat)) throw new SealedFileError("open");
    if (stat.size > SEALED_FILE_BYTES) throw new SealedFileError("too-large");
    const bytes = Buffer.alloc(stat.size);
    let value: string;
    try {
      const read = stat.size === 0 ? 0 : readSync(fd, bytes, 0, stat.size, 0);
      value = bytes.subarray(0, read).toString("utf8").trim();
    } finally { bytes.fill(0); }
    if (!usable(value)) throw new SealedFileError("unusable");
    return { value, stamp: { path, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs } };
  } finally { closeSync(fd); }
}
