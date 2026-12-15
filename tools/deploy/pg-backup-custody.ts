import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants as fsConstants, createReadStream, fchmodSync, fstatSync, fsyncSync,
  lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, realpathSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { maxSecretBytes, registerDerived } from "../../service/secrets/registered.ts";
import {
  assertHostName, assertPgIdentifier, PgDeployError, type ReceiptPhase,
} from "./pg-backup-receipt.ts";
import { safeAncestors } from "./safe-ancestors.ts";

// Ancestor validation, owner-only 0700 backup-root custody, single-fd SQLite kernel lock
// (closeSync before DatabaseSync), separate .cred-<uuid> pgpass custody, and atomic 0600 I/O.

export interface BackupLock {
  readonly path: string;
  release(): void;
}

export interface EphemeralPgpass {
  readonly credDir: string;
  readonly pgpassPath: string;
  readonly password: string;
  cleanup(): void;
}

export function currentUid(): number {
  return process.getuid ? process.getuid() : 0;
}

/**
 * Applies the shared folder rule (`safe-ancestors.ts`) to `targetPath`. `secretOwnerUid` may also own a folder
 * when a root runner reads another user's secret in place (see `readSealedSecretFile`).
 */
export function assertSafeAncestors(
  targetPath: string, phase: ReceiptPhase = "preflight", secretOwnerUid?: number,
): string {
  const real = safeAncestors(targetPath, secretOwnerUid);
  if (real === undefined) throw new PgDeployError("unsafe-path", phase, "refused");
  return real;
}

/** Validates `<backup-root>` is a non-symlink mode-0700 directory owned by current UID with safe ancestors. */
export function assertBackupRoot(backupRoot: string, phase: ReceiptPhase = "preflight"): string {
  const abs = resolve(backupRoot);
  let st;
  try { st = lstatSync(abs); }
  catch { throw new PgDeployError("unsafe-path", phase, "refused"); }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new PgDeployError("unsafe-path", phase, "refused");
  if (st.uid !== currentUid() || (st.mode & 0o777) !== 0o700) {
    throw new PgDeployError("unsafe-path", phase, "refused");
  }
  return assertSafeAncestors(abs, phase);
}

const SECRET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KUBELET_STAMP_RE = /^\.\.[A-Za-z0-9._-]+$/;

/**
 * Reads a sealed secret file with `O_NOFOLLOW | O_NONBLOCK`, ancestor validation, and folder-pinned
 * single-hop Kubelet `..data` symlink admission (matching `service/consumers/sealed-file.ts`).
 *
 * A root runner may also read a file another single user owns in place, such as the Docker Compose
 * `db_password` the engine's uid owns (ADR 0077). The file must still be owner-only, every ancestor
 * must belong to root or that same owner, and the opened descriptor must still belong to that owner,
 * so no third user can swap or read it and a swap cannot redirect root to a root-owned file.
 */
export function readSealedSecretFile(filePath: string, phase: ReceiptPhase = "preflight", maxBytes = 4096): string {
  const abs = resolve(filePath);
  const name = basename(abs);
  if (!SECRET_NAME_RE.test(name)) throw new PgDeployError("unsafe-path", phase, "refused");
  let linkStat;
  try { linkStat = lstatSync(abs); }
  catch { throw new PgDeployError("unsafe-path", phase, "refused"); }
  let root: string;
  let real: string;
  try {
    root = realpathSync(dirname(abs));
    real = realpathSync(abs);
  } catch {
    throw new PgDeployError("unsafe-path", phase, "refused");
  }
  const inside = relative(root, real);
  const parts = inside.split(sep);
  if (inside === "" || isAbsolute(inside) || parts[0] === ".." || parts.length > 2 || basename(real) !== name) {
    throw new PgDeployError("unsafe-path", phase, "refused");
  }
  if (linkStat.isSymbolicLink()) {
    const dirPart = parts[0] ?? "";
    if (parts.length !== 2 || !KUBELET_STAMP_RE.test(dirPart) || dirPart === "..data") {
      throw new PgDeployError("unsafe-path", phase, "refused");
    }
    try {
      if (readlinkSync(abs) !== join("..data", name)) throw new PgDeployError("unsafe-path", phase, "refused");
      if (readlinkSync(join(root, "..data")) !== dirPart) throw new PgDeployError("unsafe-path", phase, "refused");
    } catch (error) {
      if (error instanceof PgDeployError) throw error;
      throw new PgDeployError("unsafe-path", phase, "refused");
    }
  } else if (parts.length !== 1) {
    throw new PgDeployError("unsafe-path", phase, "refused");
  }
  // Root reading a non-root owner's file: that owner (and root) may own the path, nobody else.
  // The owner is chosen from the typed path, so that path must have no symlink at any level;
  // otherwise a symlinked folder could pick another user's file and have only its real folders checked.
  // Residual: after these checks an owner-controlled folder can still be swapped before the open. The
  // fstat check below then admits only a file of this same owner (possibly one outside its reach),
  // whose bytes are used only as the database password and never printed.
  let secretOwnerUid: number | undefined;
  if (currentUid() === 0 && !linkStat.isSymbolicLink() && linkStat.uid !== 0) {
    if (abs !== real) throw new PgDeployError("unsafe-path", phase, "refused");
    secretOwnerUid = linkStat.uid;
  }
  assertSafeAncestors(dirname(real), phase, secretOwnerUid);
  let fd: number;
  try { fd = openSync(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK); }
  catch { throw new PgDeployError("unsafe-path", phase, "refused"); }
  try {
    const kept = fstatSync(fd);
    const uid = currentUid();
    const egid = process.getegid?.();
    const ownerOnly = kept.uid === (secretOwnerUid ?? uid) && (kept.mode & 0o077) === 0;
    const kubeletFsGroup = secretOwnerUid === undefined && kept.uid === 0 && egid !== undefined && kept.gid === egid
      && (kept.mode & 0o237) === 0;
    if (!kept.isFile() || (!ownerOnly && !kubeletFsGroup) || kept.size > maxBytes) {
      throw new PgDeployError("unsafe-path", phase, "refused");
    }
    // The owner can still grow the file after fstat, so read at most one byte past the limit.
    const buf = Buffer.alloc(maxBytes + 1);
    try {
      let got = 0;
      for (;;) {
        const n = readSync(fd, buf, got, buf.length - got, got);
        if (n === 0) break;
        got += n;
        if (got === buf.length) break;
      }
      if (got > maxBytes) throw new PgDeployError("unsafe-path", phase, "refused");
      return buf.subarray(0, got).toString("utf8");
    } finally {
      buf.fill(0);
    }
  } finally {
    closeSync(fd);
  }
}

/** Validates a bundle directory (`<backup-root>/<backup-id>`) is a non-symlink mode-0700 dir owned by current UID. */
export function assertSealedBundleDir(dirPath: string, phase: ReceiptPhase = "preflight"): void {
  let st;
  try { st = lstatSync(dirPath); }
  catch { throw new PgDeployError("unsafe-path", phase, "refused"); }
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== currentUid() || (st.mode & 0o777) !== 0o700) {
    throw new PgDeployError("unsafe-path", phase, "refused");
  }
}

/** Validates a regular bundle file (`schema.dump`, `manifest.json`) is non-symlink, owner UID, and `(mode & 0o077) === 0`. */
export function assertSealedBundleFile(filePath: string, phase: ReceiptPhase = "preflight"): void {
  let st;
  try { st = lstatSync(filePath); }
  catch { throw new PgDeployError("unsafe-path", phase, "refused"); }
  if (st.isSymbolicLink() || !st.isFile()) throw new PgDeployError("unsafe-path", phase, "refused");
  if (st.uid !== currentUid() || (st.mode & 0o077) !== 0) {
    throw new PgDeployError("unsafe-path", phase, "refused");
  }
}

/**
 * Acquires `<backup-root>/.lock` via single-fd SQLite `BEGIN EXCLUSIVE`.
 * Closes the pre-check fd strictly before `new DatabaseSync` to preserve POSIX `fcntl` locks.
 */
export function acquireBackupLock(backupRoot: string, phase: ReceiptPhase = "preflight"): BackupLock {
  const lockPath = join(backupRoot, ".lock");
  let fd: number;
  try { fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW, 0o600); }
  catch { throw new PgDeployError("unsafe-path", phase, "refused"); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== currentUid()) throw new PgDeployError("unsafe-path", phase, "refused");
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(lockPath);
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN EXCLUSIVE");
  } catch {
    db?.close();
    throw new PgDeployError("lock-busy", phase, "refused");
  }
  let released = false;
  return {
    path: lockPath,
    release() {
      if (released) return;
      released = true;
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
    },
  };
}

/** Sweeps stale `.tmp-*` and `.cred-*` directories left by a prior crashed runner (called under `.lock`). */
export function sweepStaleDirs(backupRoot: string): number {
  let removed = 0;
  for (const name of readdirSync(backupRoot)) {
    if (!name.startsWith(".tmp-") && !name.startsWith(".cred-")) continue;
    const full = join(backupRoot, name);
    try {
      const st = lstatSync(full);
      if (st.isDirectory() && !st.isSymbolicLink() && st.uid === currentUid()) {
        rmSync(full, { recursive: true, force: true });
        removed += 1;
      }
    } catch { /* ignore */ }
  }
  return removed;
}

function escapePgpassField(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll(":", "\\:");
}

/**
 * Reads `--password-file`, registers it with the secret scanner, and writes an ephemeral mode-0600
 * `pgpass` inside a separate `<backup-root>/.cred-<uuid>/` directory (never inside `.tmp-<uuid>/`).
 */
export function preparePgpass(
  backupRoot: string,
  passwordFile: string,
  conn: { readonly host: string; readonly port: number; readonly database: string; readonly user: string },
  phase: ReceiptPhase = "preflight",
): EphemeralPgpass {
  assertHostName(conn.host, phase);
  assertPgIdentifier(conn.database, phase);
  assertPgIdentifier(conn.user, phase);
  const password = readSealedSecretFile(passwordFile, phase, 4096).replace(/\r?\n$/, "");
  if (password.length === 0 || /[\r\n]/.test(password)) throw new PgDeployError("unsafe-path", phase, "refused");
  const byteLen = Buffer.byteLength(password, "utf8");
  if (byteLen >= 12 && byteLen <= maxSecretBytes) registerDerived("pg-deploy-runtime", password);
  const credDir = join(backupRoot, `.cred-${randomUUID()}`);
  mkdirSync(credDir, { mode: 0o700 });
  const pgpassPath = join(credDir, "pgpass");
  const line = `${escapePgpassField(conn.host)}:${String(conn.port)}:${escapePgpassField(conn.database)}:${escapePgpassField(conn.user)}:${escapePgpassField(password)}\n`;
  const fd = openSync(pgpassPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, line, "utf8");
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(credDir, { recursive: true, force: true });
    throw error;
  }
  closeSync(fd);
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    process.off("exit", cleanup);
    try { unlinkSync(pgpassPath); } catch { /* ignore */ }
    try { rmSync(credDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  process.on("exit", cleanup);
  return { credDir, pgpassPath, password, cleanup };
}

/** Computes streaming SHA-256 and byte length for a regular file. */
export function sha256File(filePath: string): Promise<{ readonly sha256: string; readonly bytes: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    let bytes = 0;
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buf.length;
      hash.update(buf);
    });
    stream.on("error", rejectPromise);
    stream.on("end", () => { resolvePromise({ sha256: hash.digest("hex"), bytes }); });
  });
}

/** Writes `content` to a mode-0600 file atomically with fsync on file and parent directory. */
export function writeFileSyncAtomic0600(filePath: string, content: string): void {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `.atomic-${randomUUID()}.tmp`);
  const fd = openSync(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, content, "utf8");
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw error;
  }
  closeSync(fd);
  renameSync(tmpPath, filePath);
  const dirFd = openSync(dir, fsConstants.O_RDONLY);
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
}
