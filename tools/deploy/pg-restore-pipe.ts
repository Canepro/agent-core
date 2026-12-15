import { spawn, type ChildProcessByStdio } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { assertSealedBundleDir, assertSealedBundleFile, sha256File, writeFileSyncAtomic0600 } from "./pg-backup-custody.ts";
import {
  classifyStderr,
  PgDeployError,
  SHA256_RE,
  type BackupManifest,
  type RestoreStrategy,
} from "./pg-backup-receipt.ts";
import {
  buildDirectToolCmd,
  buildKubectlExecCmd,
  inspectArchiveToc,
  sanitizedChildEnv,
  type DirectConn,
  type KubectlConn,
  type ResolvedPgClient,
  type TransportKind,
} from "./pg-client.ts";
import { buildFenceAssertDoSql } from "./pg-restore-sql.ts";
import type { FenceHandle } from "./pg-restore-session.ts";
import type { CapturedSafetyState } from "./pg-restore-state.ts";
import { buildRestoreTrailerSql } from "./pg-restore-trailer.ts";
import { verifyInTransactionSentinels, type InTxnVerifyResult } from "./pg-restore-verify.ts";

// Target bundle checksum/TOC verification, per-object TOC filtering, and unified host-side
// pg_restore -> single-stdin psql streaming pipeline with backpressure drain (P2-6),
// in-transaction verify-db before COMMIT (R4-P3-5), and write-ahead hook before COMMIT (R4-P3-6).

export async function verifyTargetBundle(
  bundleDir: string,
  expectedSchema: string,
  clientInfo: ResolvedPgClient,
): Promise<{ readonly manifest: BackupManifest; readonly dumpPath: string; readonly tocLines: readonly string[] }> {
  assertSealedBundleDir(bundleDir, "preflight");
  const dumpPath = join(bundleDir, "schema.dump");
  const shaPath = join(bundleDir, "schema.dump.sha256");
  const manifestPath = join(bundleDir, "manifest.json");
  assertSealedBundleFile(dumpPath, "preflight");
  assertSealedBundleFile(shaPath, "preflight");
  assertSealedBundleFile(manifestPath, "preflight");

  const rawManifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (typeof rawManifest !== "object" || rawManifest === null) {
    throw new PgDeployError("checksum-mismatch", "preflight", "refused");
  }
  const obj = rawManifest as Record<string, unknown>;
  if (obj["formatVersion"] !== 1 || obj["schema"] !== expectedSchema ||
    typeof obj["sha256"] !== "string" || !SHA256_RE.test(obj["sha256"])) {
    throw new PgDeployError("checksum-mismatch", "preflight", "refused");
  }
  const manifest = rawManifest as BackupManifest;
  const shaFileToken = readFileSync(shaPath, "utf8").trim().split(/\s+/)[0] ?? "";
  const actual = await sha256File(dumpPath);
  if (actual.sha256 !== manifest.sha256 || actual.sha256 !== shaFileToken) {
    throw new PgDeployError("checksum-mismatch", "preflight", "refused");
  }
  const { lines } = await inspectArchiveToc(clientInfo, dumpPath, "preflight");
  return { manifest, dumpPath, tocLines: lines };
}

/** Writes a mode-0600 TOC list file omitting top-level `SCHEMA` / `COMMENT ... SCHEMA` entries for `per-object`. */
export function writePerObjectTocList(tocLines: readonly string[], listPath: string): void {
  const filtered = tocLines.filter((line) => {
    if (line.trim() === "" || line.startsWith(";")) return true;
    return !/^\s*[0-9]+;\s+[0-9]+\s+[0-9]+\s+(?:SCHEMA|COMMENT\s+-\s+SCHEMA)\b/i.test(line);
  });
  writeFileSyncAtomic0600(listPath, `${filtered.join("\n")}\n`);
}

function writeChecked(stream: Writable, text: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!stream.writable || stream.destroyed) {
      rejectPromise(new PgDeployError("pg-tool-error", "restore", "failed"));
      return;
    }
    const ok = stream.write(text, "utf8", (err) => {
      if (err !== null && err !== undefined) rejectPromise(new PgDeployError("pg-tool-error", "restore", "failed"));
    });
    if (ok) resolvePromise();
    else stream.once("drain", () => { resolvePromise(); });
  });
}

function pumpWithBackpressure(src: Readable, dst: Writable): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const onData = (chunk: Buffer): void => {
      if (!dst.writable || dst.destroyed) {
        src.pause();
        rejectPromise(new PgDeployError("pg-tool-error", "restore", "failed"));
        return;
      }
      if (!dst.write(chunk)) {
        src.pause();
        dst.once("drain", () => { src.resume(); });
      }
    };
    const cleanup = (): void => {
      src.off("data", onData);
      src.off("end", onEnd);
      src.off("error", onErr);
      dst.off("error", onErr);
    };
    const onEnd = (): void => { cleanup(); resolvePromise(); };
    const onErr = (): void => { cleanup(); rejectPromise(new PgDeployError("pg-tool-error", "restore", "failed")); };
    src.on("data", onData);
    src.once("end", onEnd);
    src.once("error", onErr);
    dst.once("error", onErr);
  });
}

function spawnPsqlRestore(params: {
  readonly transport: TransportKind;
  readonly clientInfo: ResolvedPgClient;
  readonly direct?: DirectConn | undefined;
  readonly pgpassPath?: string | undefined;
  readonly kubectl?: KubectlConn | undefined;
  readonly appName: string;
}): ChildProcessByStdio<Writable, Readable, Readable> {
  if (params.transport === "direct") {
    if (params.direct === undefined || params.pgpassPath === undefined) {
      throw new PgDeployError("usage", "restore", "refused");
    }
    const cmd = buildDirectToolCmd(
      params.clientInfo, "psql",
      ["-h", params.direct.host, "-p", String(params.direct.port), "-XqtA", "-v", "ON_ERROR_STOP=1",
        "-U", params.direct.user, "-d", params.direct.database],
      { interactive: true, network: "host", pgpassPath: params.pgpassPath, appName: params.appName },
    );
    return spawn(cmd.command, [...cmd.args], { shell: false, env: sanitizedChildEnv(cmd.env), stdio: ["pipe", "pipe", "pipe"] });
  }
  if (params.kubectl === undefined) throw new PgDeployError("usage", "restore", "refused");
  const cmd = buildKubectlExecCmd(
    params.kubectl, params.appName,
    `exec psql -h 127.0.0.1 -XqtA -v ON_ERROR_STOP=1 -U "$2" -d "$3"`,
  );
  return spawn(cmd.command, [...cmd.args], { shell: false, env: sanitizedChildEnv(cmd.env), stdio: ["pipe", "pipe", "pipe"] });
}

/**
 * Streams host-side `pg_restore` into single-stdin `psql` inside an explicit `BEGIN; ... COMMIT;`.
 * Gates trailer on `pg_restore` `close` + full drain (`P2-6`), runs `verify-db` inside the open
 * transaction (`R4-P3-5`), calls `beforeCommit()` (`R4-P3-6`), then re-asserts fence + `COMMIT;\q`.
 */
export async function streamRestoreAndVerify(params: {
  readonly transport: TransportKind;
  readonly clientInfo: ResolvedPgClient;
  readonly direct?: DirectConn | undefined;
  readonly pgpassPath?: string | undefined;
  readonly kubectl?: KubectlConn | undefined;
  readonly schema: string;
  readonly operationId: string;
  readonly lockKey: string;
  readonly restoreStrategy: RestoreStrategy;
  readonly dropSql: string;
  readonly dumpPath: string;
  readonly listPath?: string | undefined;
  readonly manifest: BackupManifest;
  readonly captured: CapturedSafetyState;
  readonly preservePendingCards: boolean;
  readonly skipLedgerRowCarry: boolean;
  readonly expectedTeam?: string | undefined;
  readonly fence: FenceHandle;
  readonly timeoutMs: number;
  readonly beforeCommit: () => void;
}): Promise<InTxnVerifyResult> {
  const appName = `agent-core:restore:${params.operationId}`;
  const psql = spawnPsqlRestore({
    transport: params.transport, clientInfo: params.clientInfo,
    direct: params.direct, pgpassPath: params.pgpassPath, kubectl: params.kubectl, appName,
  });
  let psqlStderr = "";
  const stdoutLines: string[] = [];
  let stdoutBuf = "";
  let timedOut = false;
  let readyResolve: (() => void) | undefined;
  const killTimer = setTimeout(() => { timedOut = true; psql.kill("SIGTERM"); }, params.timeoutMs);
  killTimer.unref();

  psql.stdin.on("error", () => undefined); // EPIPE-ignoring handler (R2-P1-3).
  psql.stderr.on("data", (c: Buffer) => { if (psqlStderr.length < 16_384) psqlStderr += c.toString("utf8"); });
  psql.stdout.on("data", (c: Buffer) => {
    stdoutBuf += c.toString("utf8");
    for (;;) {
      const idx = stdoutBuf.indexOf("\n");
      if (idx < 0) break;
      const line = stdoutBuf.slice(0, idx).replace(/\r$/, "");
      stdoutBuf = stdoutBuf.slice(idx + 1);
      stdoutLines.push(line);
      if (line.trim() === "VERIFY_DB_READY=1") readyResolve?.();
    }
  });

  const psqlClosed = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((res) => {
    psql.on("close", (code, signal) => { clearTimeout(killTimer); res({ code, signal }); });
    psql.on("error", () => { clearTimeout(killTimer); res({ code: null, signal: null }); });
  });

  const abortPsql = async (): Promise<void> => {
    if (psql.exitCode === null && psql.signalCode === null) {
      if (psql.stdin.writable && !psql.stdin.destroyed) {
        try { psql.stdin.end("\nROLLBACK;\n\\q\n"); } catch { /* ignore */ }
      }
      await Promise.race([psqlClosed, new Promise<void>((r) => { setTimeout(() => { psql.kill("SIGTERM"); r(); }, 2_000).unref(); })]);
    }
  };

  let pgRestore: ChildProcessByStdio<null, Readable, Readable> | undefined;
  try {
    const header =
      `BEGIN;\nSET LOCAL lock_timeout = '10s';\n` +
      `${buildFenceAssertDoSql(params.lockKey, params.operationId)}\n` +
      `${params.dropSql}\n`;
    await writeChecked(psql.stdin, header);

    const dumpContainer = `/work/${basename(params.dumpPath)}`;
    const listContainer = params.listPath === undefined ? undefined : `/work/${basename(params.listPath)}`;
    const roMounts = params.clientInfo.mode === "docker"
      ? [
        { hostPath: params.dumpPath, containerPath: dumpContainer },
        ...(params.listPath !== undefined && listContainer !== undefined
          ? [{ hostPath: params.listPath, containerPath: listContainer }] : []),
      ]
      : undefined;
    const restoreArgs = ["--no-owner", "--no-privileges", "--format=c", "-f", "-"];
    if (params.listPath !== undefined) {
      restoreArgs.push("--use-list", params.clientInfo.mode === "docker" && listContainer !== undefined ? listContainer : params.listPath);
    }
    restoreArgs.push(params.clientInfo.mode === "docker" ? dumpContainer : params.dumpPath);
    const restoreCmd = buildDirectToolCmd(params.clientInfo, "pg_restore", restoreArgs, { network: "none", readOnlyMounts: roMounts });
    pgRestore = spawn(restoreCmd.command, [...restoreCmd.args], {
      shell: false, env: sanitizedChildEnv(restoreCmd.env), stdio: ["ignore", "pipe", "pipe"],
    });
    let restoreStderr = "";
    pgRestore.stderr.on("data", (c: Buffer) => { if (restoreStderr.length < 16_384) restoreStderr += c.toString("utf8"); });

    const restoreClosed = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((res) => {
      pgRestore?.on("close", (code, signal) => { res({ code, signal }); });
      pgRestore?.on("error", () => { res({ code: null, signal: null }); });
    });

    // P2-6: gate trailer strictly on BOTH full stdout drain EOF AND pg_restore `close` event.
    const [pumpRes, closeRes] = await Promise.allSettled([pumpWithBackpressure(pgRestore.stdout, psql.stdin), restoreClosed]);
    if (pumpRes.status === "rejected" || closeRes.status === "rejected" ||
      closeRes.value.code !== 0 || closeRes.value.signal !== null) {
      throw new PgDeployError(classifyStderr(restoreStderr || psqlStderr, timedOut), "restore", "failed");
    }
    if (psql.exitCode !== null || psql.signalCode !== null || !psql.stdin.writable || psql.stdin.destroyed || !params.fence.alive()) {
      throw new PgDeployError(classifyStderr(psqlStderr, timedOut), "restore", "failed");
    }

    // R4-P3-5: write trailer + in-transaction verify-db checks BEFORE COMMIT, then wait for sentinel.
    const trailerSql = buildRestoreTrailerSql({
      schema: params.schema, captured: params.captured, sequenceFloors: params.manifest.sequences,
      preservePendingCards: params.preservePendingCards, skipLedgerRowCarry: params.skipLedgerRowCarry,
    });
    const waitForReady = new Promise<void>((res, rej) => {
      readyResolve = res;
      if (stdoutLines.some((l) => l.trim() === "VERIFY_DB_READY=1")) { res(); return; }
      void psqlClosed.then(() => {
        const cls = classifyStderr(psqlStderr, timedOut);
        rej(new PgDeployError(cls, cls === "verify-db-failed" ? "verify-db" : "restore", "failed"));
      });
    });
    await writeChecked(psql.stdin, `\n${trailerSql}`);
    await waitForReady;

    const verify = verifyInTransactionSentinels({
      lines: stdoutLines, manifest: params.manifest, captured: params.captured, expectedTeam: params.expectedTeam,
    });
    if (!params.fence.alive()) throw new PgDeployError("writer-active", "restore", "failed");

    // R4-P3-6: persist write-ahead `unknown` generation and mark commitSent before COMMIT.
    params.beforeCommit();
    await writeChecked(psql.stdin, `${buildFenceAssertDoSql(params.lockKey, params.operationId)}\nCOMMIT;\n\\q\n`);
    psql.stdin.end();

    const finalPsql = await psqlClosed;
    if (finalPsql.code !== 0 || finalPsql.signal !== null) {
      throw new PgDeployError(classifyStderr(psqlStderr, timedOut), "restore", "failed");
    }
    return verify;
  } catch (error) {
    pgRestore?.kill("SIGTERM");
    await abortPsql();
    throw error;
  }
}
