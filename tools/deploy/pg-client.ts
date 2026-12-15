import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import {
  assertKubeName,
  assertPgIdentifier,
  classifyStderr,
  PgDeployError,
  type ExitClass,
  type ReceiptPhase,
} from "./pg-backup-receipt.ts";

// PG 18.6 client resolution (--pg-client=auto|host|docker), PGPASSFILE-only Docker command
// builder, KUBECONFIG-only kubectl-exec command builder (with positional $1 PGAPPNAME),
// spawn-only bounded subprocess execution, and pg_restore --list TOC validation (ADR 0077).

export const PG_DOCKER_IMAGE =
  "postgres:18.6-alpine@sha256:898c60cb390d1085bc97bdd6a1ae968757421df394b071848b52b1c09c89d6a5";

export const REQUIRED_ENGINE_TABLES: readonly string[] = [
  "agent_core_access_ledger", "agent_core_identity", "agent_core_owner",
  "agent_core_questions", "agent_core_vote_clicks", "agent_core_votes",
  "token_agent_bindings", "token_agent_cursor", "token_agent_events",
  "token_agent_peer_state", "token_agent_retired", "token_agent_room_cursor",
  "token_agent_spend", "token_agent_usage", "token_agent_usage_totals",
  "workspace_actions", "workspace_standing_approvals",
];

export type TransportKind = "direct" | "kubectl-exec";
export type PgClientKind = "auto" | "host" | "docker";

export interface DirectConn {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly passwordFile: string;
}

export interface KubectlConn {
  readonly namespace: string;
  readonly pod: string;
  readonly database: string;
  readonly user: string;
}

export interface ResolvedPgClient {
  readonly mode: "host" | "docker";
  readonly pullNever: boolean;
}

export interface SpawnCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface SpawnBoundedResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderrClass: ExitClass;
  readonly timedOut: boolean;
}

const MAX_STDERR_BYTES = 16_384;

/** Returns a child environment with inherited `PGPASSWORD` and `PGPASSFILE` stripped. */
export function sanitizedChildEnv(extra?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "PGPASSWORD" || k === "PGPASSFILE") continue;
    if (v !== undefined) env[k] = v;
  }
  if (extra !== undefined) {
    for (const [k, v] of Object.entries(extra)) {
      if (k === "PGPASSWORD") continue;
      if (v === undefined) Reflect.deleteProperty(env, k);
      else env[k] = v;
    }
  }
  return env;
}

/** Spawns a child with `shell: false`, bounded stderr discarded after classification, and wall-clock timeout. */
export function spawnBounded(
  command: string,
  args: readonly string[],
  opts: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly stdinText?: string | undefined;
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<SpawnBoundedResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, [...args], {
      shell: false,
      env: sanitizedChildEnv(opts.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    let stderrText = "";
    let stderrBytes = 0;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let hardKillTimer: ReturnType<typeof setTimeout> | undefined;

    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        hardKillTimer = setTimeout(() => { child.kill("SIGKILL"); }, 2_000);
        hardKillTimer.unref();
      }, opts.timeoutMs);
      killTimer.unref();
    }

    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => { outChunks.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const take = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderrBytes += take.length;
      stderrText += take.toString("utf8");
    });

    if (opts.stdinText !== undefined) child.stdin.end(opts.stdinText, "utf8");
    else child.stdin.end();

    const clear = (): void => {
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (hardKillTimer !== undefined) clearTimeout(hardKillTimer);
    };
    child.on("error", () => {
      clear();
      resolvePromise({ code: null, signal: null, stdout: "", stderrClass: "pg-tool-error", timedOut });
    });
    child.on("close", (code, signal) => {
      clear();
      const stderrClass = code === 0 && signal === null ? "ok" : classifyStderr(stderrText, timedOut);
      resolvePromise({ code, signal, stdout: Buffer.concat(outChunks).toString("utf8"), stderrClass, timedOut });
    });
  });
}

function parsePgMajor(versionOutput: string): number {
  const m = /\b([0-9]{1,3})\.[0-9]+/.exec(versionOutput);
  return m?.[1] === undefined ? 0 : Number(m[1]);
}

/** Resolves `--pg-client=auto|host|docker` to a PG >= 18 client, setting `--pull=never` when cached. */
export async function resolvePgClient(requested: PgClientKind, phase: ReceiptPhase = "preflight"): Promise<ResolvedPgClient> {
  if (requested === "host" || requested === "auto") {
    const dumpVer = await spawnBounded("pg_dump", ["--version"], { timeoutMs: 10_000 });
    const restoreVer = await spawnBounded("pg_restore", ["--version"], { timeoutMs: 10_000 });
    const hostOk =
      dumpVer.code === 0 && restoreVer.code === 0 &&
      parsePgMajor(dumpVer.stdout) >= 18 && parsePgMajor(restoreVer.stdout) >= 18;
    if (hostOk) return { mode: "host", pullNever: false };
    if (requested === "host") throw new PgDeployError("pg-tool-error", phase, "failed");
  }
  const inspect = await spawnBounded("docker", ["image", "inspect", PG_DOCKER_IMAGE], { timeoutMs: 10_000 });
  return { mode: "docker", pullNever: inspect.code === 0 };
}

/** Builds a host or `PGPASSFILE`-only Docker command for `pg_dump`, `pg_restore`, or `psql`. */
export function buildDirectToolCmd(
  client: ResolvedPgClient,
  tool: "pg_dump" | "pg_restore" | "psql",
  toolArgs: readonly string[],
  opts: {
    readonly interactive?: boolean | undefined;
    readonly network?: "none" | "host" | undefined;
    readonly pgpassPath?: string | undefined;
    readonly appName?: string | undefined;
    readonly readOnlyMounts?: readonly { readonly hostPath: string; readonly containerPath: string }[] | undefined;
  } = {},
): SpawnCommand {
  if (client.mode === "host") {
    const env: Record<string, string> = {};
    if (opts.pgpassPath !== undefined) env["PGPASSFILE"] = opts.pgpassPath;
    if (opts.appName !== undefined) env["PGAPPNAME"] = opts.appName;
    return { command: tool, args: toolArgs, env };
  }
  const uid = process.getuid ? process.getuid() : 0;
  const gid = process.getgid ? process.getgid() : 0;
  const args: string[] = ["run", "--rm"];
  if (opts.interactive === true) args.push("-i");
  args.push("--user", `${String(uid)}:${String(gid)}`);
  if (client.pullNever) args.push("--pull=never");
  args.push(`--network=${opts.network ?? "none"}`);
  if (opts.pgpassPath !== undefined) {
    args.push("-v", `${opts.pgpassPath}:/run/pgpass:ro`, "-e", "PGPASSFILE=/run/pgpass");
  }
  if (opts.appName !== undefined) args.push("-e", `PGAPPNAME=${opts.appName}`);
  for (const mount of opts.readOnlyMounts ?? []) {
    args.push("-v", `${mount.hostPath}:${mount.containerPath}:ro`);
  }
  args.push("--entrypoint", tool, PG_DOCKER_IMAGE, ...toolArgs);
  return { command: "docker", args, env: {} };
}

/**
 * Builds a `KUBECONFIG`-only `kubectl exec -i` command passing `PGAPPNAME` as positional `$1`,
 * `user` as `$2`, and `database` as `$3`, reading `/run/secrets/runtime_password` in-pod.
 */
export function buildKubectlExecCmd(
  kubectl: KubectlConn,
  appName: string,
  shellBody: string,
  extraPositionalArgs: readonly string[] = [],
): SpawnCommand {
  const ns = assertKubeName(kubectl.namespace, "preflight");
  const pod = assertKubeName(kubectl.pod, "preflight");
  const user = assertPgIdentifier(kubectl.user, "preflight");
  const database = assertPgIdentifier(kubectl.database, "preflight");
  const script =
    `PGPASSWORD=$(cat /run/secrets/runtime_password); PGAPPNAME="$1"; export PGPASSWORD PGAPPNAME; ${shellBody}`;
  return {
    command: "kubectl",
    args: [
      "-n", ns, "exec", "-i", pod,
      "--", "sh", "-euc", script, "_", appName, user, database, ...extraPositionalArgs,
    ],
    env: {},
  };
}

/** Runs `pg_restore --list` (`--network=none` under Docker) and enforces 17 tables + zero BLOB TOC entries. */
export async function inspectArchiveToc(
  client: ResolvedPgClient,
  dumpPath: string,
  phase: ReceiptPhase = "verify-archive",
): Promise<{ readonly lines: readonly string[] }> {
  const containerPath = `/work/${basename(dumpPath)}`;
  const targetArg = client.mode === "docker" ? containerPath : dumpPath;
  const cmd = buildDirectToolCmd(client, "pg_restore", ["--list", targetArg], {
    network: "none",
    readOnlyMounts: client.mode === "docker" ? [{ hostPath: dumpPath, containerPath }] : undefined,
  });
  const res = await spawnBounded(cmd.command, cmd.args, { env: cmd.env, timeoutMs: 60_000 });
  if (res.code !== 0 || res.signal !== null) throw new PgDeployError(res.stderrClass, phase, "failed");
  const lines = res.stdout.split(/\r?\n/);
  const presentTables = new Set<string>();
  for (const line of lines) {
    if (line.trim() === "" || line.startsWith(";")) continue;
    if (/^\s*[0-9]+;\s+[0-9]+\s+[0-9]+\s+(?:BLOBS?|LARGE OBJECTS?)\b/i.test(line)) {
      throw new PgDeployError("pg-tool-error", phase, "refused");
    }
    const tableMatch = /^\s*[0-9]+;\s+[0-9]+\s+[0-9]+\s+TABLE\s+\S+\s+(\S+)\s/.exec(line);
    if (tableMatch?.[1] !== undefined) presentTables.add(tableMatch[1].replaceAll('"', ""));
  }
  for (const req of REQUIRED_ENGINE_TABLES) {
    if (!presentTables.has(req)) throw new PgDeployError("pg-tool-error", phase, "refused");
  }
  return { lines };
}

/**
 * Creates `pg_temp.agent_core_reparse(rel, kind, name, def)` for `buildCatalogueLinesSql(schema, true)`.
 *
 * pg_restore re-parses the text pg_dump wrote, and Postgres does not always print a re-parsed expression the
 * same way (a BETWEEN inside an AND chain loses a level of brackets; a varchar IN list becomes an array of casts).
 * So the backup records each check, column default and index as Postgres prints it after one more parse: the
 * definition is applied to a throwaway temp copy of its table, read back, and the copy dropped. That is the text
 * a restore of this dump yields, so a real change still changes it. If the copy cannot take the definition,
 * the function returns NULL and the caller keeps the original text, which can only fail a restore closed.
 * Needs a read-write transaction and the TEMPORARY privilege; callers roll the transaction back.
 */
export const REPARSE_FUNCTION_SQL = `CREATE FUNCTION pg_temp.agent_core_reparse(rel regclass, kind text, name text, def text)
RETURNS text LANGUAGE plpgsql STRICT AS $reparse$
DECLARE
  twin CONSTANT text := 'pg_temp.agent_core_twin';
  uniq CONSTANT text := CASE WHEN kind = 'index' AND starts_with(def, 'CREATE UNIQUE INDEX ') THEN 'UNIQUE ' ELSE '' END;
  head text;
  twin_head text;
  out text;
BEGIN
  EXECUTE format('CREATE TEMP TABLE agent_core_twin (LIKE %s)', rel);
  IF kind = 'check' THEN
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s', twin, name, def);
    SELECT pg_get_constraintdef(oid) INTO out FROM pg_constraint WHERE conrelid = twin::regclass AND conname = name;
  ELSIF kind = 'default' THEN
    EXECUTE format('ALTER TABLE %s ALTER COLUMN %I SET DEFAULT %s', twin, name, def);
    SELECT pg_get_expr(d.adbin, d.adrelid) INTO out FROM pg_attrdef d
      JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = twin::regclass AND a.attname = name;
  ELSIF kind = 'index' THEN
    SELECT format('CREATE %sINDEX %I ON %I.%I USING ', uniq, name, n.nspname, c.relname) INTO head
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = rel;
    twin_head := format('CREATE %sINDEX agent_core_twin_index ON %s USING ', uniq, twin);
    IF NOT starts_with(def, head) THEN RAISE EXCEPTION 'unexpected index definition'; END IF;
    EXECUTE twin_head || substr(def, length(head) + 1);
    out := pg_get_indexdef(to_regclass('pg_temp.agent_core_twin_index'));
    IF NOT starts_with(out, twin_head) THEN RAISE EXCEPTION 'unexpected index definition'; END IF;
    out := head || substr(out, length(twin_head) + 1);
  END IF;
  EXECUTE format('DROP TABLE %s', twin);
  RETURN out;
EXCEPTION WHEN lock_not_available THEN
  RAISE;
WHEN OTHERS THEN
  RETURN NULL;
END $reparse$;`;

/**
 * SQL returning normalized schema catalogue lines matching `tools/deploy/postgres-schema.test.ts`.
 * `reparsed` prints checks, defaults and indexes as a restore will (needs `REPARSE_FUNCTION_SQL` first).
 */
export function buildCatalogueLinesSql(schema: string, reparsed = false): string {
  const s = schema.replaceAll("'", "''");
  const again = (rel: string, kind: string, name: string, def: string): string =>
    reparsed ? `coalesce(pg_temp.agent_core_reparse(${rel}, '${kind}', ${name}, ${def}), ${def})` : def;
  const conDef = reparsed
    ? `CASE WHEN c.contype = 'c' THEN ${again("t.oid::regclass", "check", "c.conname::text", "pg_get_constraintdef(c.oid)")} ELSE pg_get_constraintdef(c.oid) END`
    : "pg_get_constraintdef(c.oid)";
  const colDefault = again("format('%I.%I', table_schema, table_name)::regclass", "default", "column_name::text", "column_default::text");
  const indexDef = again("format('%I.%I', schemaname, tablename)::regclass", "index", "indexname::text", "indexdef");
  return `
    SELECT replace(line, '${s}', '<schema>') AS line FROM (
      SELECT format('column %s.%s %s %s %s %s', table_name, column_name, ordinal_position, data_type, is_nullable, coalesce(${colDefault}, '')) AS line
        FROM information_schema.columns WHERE table_schema = '${s}'
      UNION ALL SELECT format('constraint %s %s %s', t.relname, c.conname, ${conDef})
        FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = '${s}'
      UNION ALL SELECT format('index %s', ${indexDef}) FROM pg_indexes WHERE schemaname = '${s}'
      UNION ALL SELECT format('relation %s %s', c.relname, c.relkind) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${s}'
    ) sub ORDER BY replace(line, '${s}', '<schema>') COLLATE "C"`;
}

/** SQL expression hashing catalogue lines exactly as `hashCatalogueLines` does. */
export function catalogueHashSql(linesSql: string): string {
  return `encode(sha256(convert_to(coalesce((SELECT string_agg(line, E'\\n' ORDER BY line COLLATE "C") FROM (${linesSql}) t), ''), 'UTF8')), 'hex')`;
}

/** Hashes normalized catalogue lines identically across backup and restore verification. */
export function hashCatalogueLines(lines: readonly string[]): string {
  return createHash("sha256").update(lines.join("\n"), "utf8").digest("hex");
}
