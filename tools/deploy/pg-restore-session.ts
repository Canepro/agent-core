import { spawn } from "node:child_process";
import pg from "pg";
import {
  assertSignedBigInt,
  assertUuid,
  classifyStderr,
  PgDeployError,
  type ReceiptPhase,
} from "./pg-backup-receipt.ts";
import {
  buildKubectlExecCmd,
  sanitizedChildEnv,
  spawnBounded,
  type DirectConn,
  type KubectlConn,
  type TransportKind,
} from "./pg-client.ts";
import { buildProbeBackendsSql, buildTerminateBackendsSql } from "./pg-restore-sql.ts";

// Dedicated PostgreSQL advisory-lock fence session, one-shot SQL execution across
// direct/kubectl-exec transports, and R4-P3-4 abort-path backend termination + re-probe.

export interface FenceHandle {
  readonly pid: number;
  readonly appName: string;
  alive(): boolean;
  release(): Promise<void>;
  forceKill(): void;
}

export interface SqlTarget {
  readonly transport: TransportKind;
  readonly direct?: DirectConn | undefined;
  readonly password?: string | undefined;
  readonly kubectl?: KubectlConn | undefined;
  readonly timeoutMs: number;
}

/** Runs a one-shot SQL script against either `--transport=direct` (`pg.Client`) or `--transport=kubectl-exec`. */
export async function runSqlScript(target: SqlTarget, appName: string, sql: string, phase: ReceiptPhase): Promise<string> {
  if (target.transport === "direct") {
    if (target.direct === undefined || target.password === undefined) throw new PgDeployError("usage", phase, "refused");
    const client = new pg.Client({
      host: target.direct.host, port: target.direct.port, database: target.direct.database,
      user: target.direct.user, password: target.password, application_name: appName,
      connectionTimeoutMillis: Math.min(target.timeoutMs, 15_000),
      query_timeout: target.timeoutMs,
    });
    await client.connect().catch((err: unknown) => {
      throw new PgDeployError(classifyStderr(err instanceof Error ? err.message : ""), phase, "failed");
    });
    try {
      const lines: string[] = [];
      for (const stmt of sql.split(/;\s*\n/).map((x) => x.trim()).filter((x) => x.length > 0)) {
        const res = await client.query(stmt);
        for (const row of res.rows as Record<string, unknown>[]) {
          const vals = Object.values(row).map((v) =>
            v === null || v === undefined ? ""
              : typeof v === "string" || typeof v === "number" || typeof v === "boolean" || typeof v === "bigint"
                ? String(v) : JSON.stringify(v),
          );
          if (vals.length > 0) lines.push(vals.join("\t"));
        }
      }
      return lines.join("\n");
    } catch (err: unknown) {
      throw new PgDeployError(classifyStderr(err instanceof Error ? err.message : ""), phase, "failed");
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  if (target.kubectl === undefined) throw new PgDeployError("usage", phase, "refused");
  const cmd = buildKubectlExecCmd(
    target.kubectl, appName,
    `exec psql -h 127.0.0.1 -XqtA -v ON_ERROR_STOP=1 -U "$2" -d "$3"`,
  );
  const res = await spawnBounded(cmd.command, cmd.args, { env: cmd.env, stdinText: sql, timeoutMs: target.timeoutMs });
  if (res.code !== 0 || res.signal !== null) throw new PgDeployError(res.stderrClass, phase, "failed");
  return res.stdout;
}

/** Opens the dedicated PostgreSQL advisory-lock fence session (`agent-core:restore-fence:<operationId>`). */
export async function openFenceSession(target: SqlTarget, operationId: string, lockKey: string): Promise<FenceHandle> {
  const op = assertUuid(operationId, "quiesce");
  const k = String(assertSignedBigInt(lockKey, "quiesce"));
  const appName = `agent-core:restore-fence:${op}`;

  if (target.transport === "direct") {
    if (target.direct === undefined || target.password === undefined) throw new PgDeployError("usage", "quiesce", "refused");
    const client = new pg.Client({
      host: target.direct.host, port: target.direct.port, database: target.direct.database,
      user: target.direct.user, password: target.password, application_name: appName,
      keepAlive: true, keepAliveInitialDelayMillis: 5_000, connectionTimeoutMillis: 15_000,
    });
    let isAlive = false;
    client.on("error", () => { isAlive = false; });
    client.on("end", () => { isAlive = false; });
    await client.connect().catch((err: unknown) => {
      throw new PgDeployError(classifyStderr(err instanceof Error ? err.message : ""), "quiesce", "failed");
    });
    isAlive = true;
    await client.query("SET idle_session_timeout = 0");
    const r = await client.query<{ pid: number; held: boolean }>(
      `SELECT pg_backend_pid() AS pid, pg_try_advisory_lock(${k}::bigint) AS held`,
    );
    const first = r.rows[0];
    if (first?.held !== true) {
      await client.end().catch(() => undefined);
      throw new PgDeployError("writer-active", "quiesce", "refused");
    }
    return {
      pid: first.pid,
      appName,
      alive: () => isAlive,
      async release() {
        if (!isAlive) return;
        isAlive = false;
        await client.query(`SELECT pg_advisory_unlock(${k}::bigint)`).catch(() => undefined);
        await client.end().catch(() => undefined);
      },
      forceKill() { isAlive = false; void client.end().catch(() => undefined); },
    };
  }

  if (target.kubectl === undefined) throw new PgDeployError("usage", "quiesce", "refused");
  const cmd = buildKubectlExecCmd(
    target.kubectl, appName,
    `exec psql -h 127.0.0.1 -XqtA -v ON_ERROR_STOP=1 -U "$2" -d "$3"`,
  );
  const child = spawn(cmd.command, [...cmd.args], { shell: false, env: sanitizedChildEnv(cmd.env), stdio: ["pipe", "pipe", "pipe"] });
  let isAlive = true;
  let outBuf = "";
  const connectTimer = setTimeout(() => { isAlive = false; child.kill("SIGTERM"); }, 15_000);
  connectTimer.unref();
  child.stdin.on("error", () => { isAlive = false; });
  child.on("close", () => { isAlive = false; clearTimeout(connectTimer); });

  let lockLine: string;
  try {
    lockLine = await new Promise<string>((resolvePromise, rejectPromise) => {
      const onClose = (): void => { rejectPromise(new PgDeployError("pg-connect-error", "quiesce", "failed")); };
      const onError = (): void => { isAlive = false; rejectPromise(new PgDeployError("pg-connect-error", "quiesce", "failed")); };
      const onData = (chunk: Buffer): void => {
        outBuf += chunk.toString("utf8");
        const idx = outBuf.indexOf("\n");
        if (idx >= 0) {
          child.stdout.off("data", onData);
          child.off("close", onClose);
          child.off("error", onError);
          resolvePromise(outBuf.slice(0, idx).trim());
        }
      };
      child.stdout.on("data", onData);
      child.once("close", onClose);
      child.once("error", onError);
      child.stdin.write(`SET idle_session_timeout = 0;\nSELECT pg_backend_pid()::text || ':' || pg_try_advisory_lock(${k}::bigint)::text;\n`);
    });
  } finally {
    clearTimeout(connectTimer);
  }
  const [pidText, heldText] = lockLine.split(":");
  const pid = Number(pidText);
  if (heldText !== "true" || !Number.isSafeInteger(pid) || pid <= 0) {
    child.stdin.end("\\q\n");
    child.kill("SIGTERM");
    throw new PgDeployError("writer-active", "quiesce", "refused");
  }
  return {
    pid,
    appName,
    alive: () => isAlive && child.exitCode === null && child.signalCode === null,
    async release() {
      isAlive = false;
      if (child.exitCode === null && child.signalCode === null) {
        if (child.stdin.writable && !child.stdin.destroyed) {
          child.stdin.end(`SELECT pg_advisory_unlock(${k}::bigint);\n\\q\n`);
        }
        await new Promise<void>((res) => {
          const grace = setTimeout(() => { child.kill("SIGTERM"); res(); }, 3_000);
          grace.unref();
          child.once("close", () => { clearTimeout(grace); res(); });
        });
      }
    },
    forceKill() { isAlive = false; child.kill("SIGTERM"); },
  };
}

/** R4-P3-4: terminates lingering restore/fence backends from a fresh session and re-probes until zero remain. */
export async function terminateAndProbeBackends(
  sqlTarget: SqlTarget,
  operationId: string,
  includeFence: boolean,
): Promise<boolean> {
  const probeApp = `agent-core:probe:${operationId}`;
  try {
    await runSqlScript(sqlTarget, probeApp, buildTerminateBackendsSql(operationId, includeFence), "restore");
    for (let i = 0; i < 6; i += 1) {
      const out = await runSqlScript(sqlTarget, probeApp, buildProbeBackendsSql(operationId, includeFence), "restore");
      if (Number(out.trim()) === 0) return true;
      await new Promise((r) => { setTimeout(r, 250); });
    }
    return false;
  } catch {
    return false;
  }
}
