import "../telemetry.ts";
import "../console-sink.ts";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyError } from "../failures.ts";
import { writeLog } from "../log-line.ts";
import { effectiveMemoryRetentionDays } from "./model.ts";
import { checkAdminState } from "../admin/self-check-admin.ts";
import { checkPostgres, type CheckResult, type SelfCheckMode } from "./self-check-db.ts";
import { checkConnectors, checkModelProbes, checkMounts, checkSandboxRunner } from "./self-check-io.ts";
import { checkConfig, checkRegistryAndRoutes, checkSecrets } from "./self-check-preflight.ts";

// Read-only pre-cutover / post-restore / compose release self-check entry point.
// Executes zero LLM completions, takes zero advisory locks, writes zero DB rows
// or files, and emits one fixed-code JSON line through `writeLog`.

export interface SelfCheckArgs {
  readonly mode: SelfCheckMode;
  readonly skipMounts: boolean;
  readonly skipNetwork: boolean;
  readonly allowFreshDb: boolean;
  readonly strictRoutes: boolean;
  readonly expectRestoreFence?: string | undefined;
  readonly expectStarted: boolean;
  readonly timeoutMs: number;
}

export interface SelfCheckReport {
  readonly event: "token-agent-self-check";
  readonly ok: boolean;
  readonly mode: SelfCheckMode;
  readonly release?: string | undefined;
  readonly team?: string | undefined;
  readonly schemaTag?: string | undefined;
  readonly durationMs: number;
  readonly checks: readonly CheckResult[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Parses CLI flags strictly; throws on invalid or contradictory arguments (exit 2). */
export function parseSelfCheckArgs(argv: readonly string[]): SelfCheckArgs {
  let mode: SelfCheckMode = "compose";
  let skipMountsExplicit: boolean | undefined;
  let skipNetwork = false;
  let allowFreshDb = false;
  let strictRoutes = false;
  let expectRestoreFence: string | undefined;
  let expectStarted = false;
  let timeoutMs = 15_000;

  for (const arg of argv) {
    if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      if (value !== "pre-cutover" && value !== "post-restore" && value !== "compose") throw new Error("invalid-mode");
      mode = value;
    } else if (arg === "--skip-mounts") {
      skipMountsExplicit = true;
    } else if (arg === "--skip-network") {
      skipNetwork = true;
    } else if (arg === "--allow-fresh-db") {
      allowFreshDb = true;
    } else if (arg === "--strict-routes") {
      strictRoutes = true;
    } else if (arg.startsWith("--expect-restore-fence=")) {
      const id = arg.slice("--expect-restore-fence=".length);
      if (!UUID_RE.test(id)) throw new Error("invalid-fence-id");
      expectRestoreFence = id;
    } else if (arg === "--expect-started") {
      expectStarted = true;
    } else if (arg.startsWith("--timeout-ms=")) {
      const raw = arg.slice("--timeout-ms=".length);
      if (!/^[0-9]+$/.test(raw)) throw new Error("invalid-timeout");
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 2000 || n > 60_000) throw new Error("invalid-timeout");
      timeoutMs = n;
    } else {
      throw new Error("unknown-arg");
    }
  }
  if (expectRestoreFence !== undefined && mode !== "post-restore") throw new Error("fence-requires-post-restore");
  // A started engine has made its tables, so a fresh database cannot pass as one.
  if (expectStarted && allowFreshDb) throw new Error("started-excludes-fresh-db");
  return {
    mode,
    skipMounts: skipMountsExplicit ?? (mode === "pre-cutover"),
    skipNetwork,
    allowFreshDb,
    strictRoutes,
    ...(expectRestoreFence === undefined ? {} : { expectRestoreFence }),
    expectStarted,
    timeoutMs,
  };
}

/** Executes Steps 1 through 8 and returns the exit code (`0` | `1` | `2`) and structured report. */
export async function runSelfCheck(args: SelfCheckArgs): Promise<{ exitCode: 0 | 1 | 2; report: SelfCheckReport }> {
  const startedAt = Date.now();
  const deadlineAt = startedAt + args.timeoutMs;
  const env = process.env;
  const checks: CheckResult[] = [];
  const meta: { release?: string | undefined; team?: string | undefined; schemaTag?: string | undefined } = {};

  const finish = (exitCode: 0 | 1 | 2): { exitCode: 0 | 1 | 2; report: SelfCheckReport } => ({
    exitCode,
    report: {
      event: "token-agent-self-check",
      ok: exitCode === 0,
      mode: args.mode,
      ...(meta.release === undefined ? {} : { release: meta.release }),
      ...(meta.team === undefined ? {} : { team: meta.team }),
      ...(meta.schemaTag === undefined ? {} : { schemaTag: meta.schemaTag }),
      durationMs: Date.now() - startedAt,
      checks,
    },
  });

  // Step 1: config
  const step1 = await checkConfig(env);
  checks.push(step1.check);
  if (step1.value === undefined) return finish(2);
  const cfg = step1.value;
  meta.release = cfg.startup.release.version;
  meta.team = cfg.startup.team.name;
  meta.schemaTag = cfg.schemaTag;

  // Step 2: secrets
  const step2 = checkSecrets(env, cfg, args.skipMounts);
  checks.push(step2.check);
  if (step2.check.status === "fail") return finish(2);

  // Step 3: registry-and-routes
  const step3 = checkRegistryAndRoutes(env, cfg, args.strictRoutes, step2.commandsSet?.internet);
  checks.push(step3.check);
  if (step3.value === undefined) return finish(2);
  const { registry, catalogue, keys, plans, hostBudget } = step3.value;

  // Step 4: postgres
  const allAgentsZeroRetention = registry.agents.length > 0
    && registry.agents.every((e) => effectiveMemoryRetentionDays(e, cfg.startup.config.memoryRetentionDays) === 0);
  checks.push(await checkPostgres({
    database: cfg.startup.config.database, schema: cfg.schema, team: cfg.startup.team.name, mode: args.mode,
    allowFreshDb: args.allowFreshDb, expectRestoreFence: args.expectRestoreFence, expectStarted: args.expectStarted, allAgentsZeroRetention, deadlineAt,
  }));
  // Step 4b: admin-state (ADR 0079), lock-free; skipped in file-only mode, and under --skip-mounts only when its one
  // key is a `<registry>.key` on the workspace or claimed-token volume.
  const secretsDir = env["TOKEN_AGENT_CONNECTOR_SECRETS_DIR"];
  checks.push(await checkAdminState({
    env, database: cfg.startup.config.database, schema: cfg.schema, mode: args.mode, registryFile: cfg.connectorsFile,
    secrets: { dir: secretsDir === "" ? undefined : secretsDir, env }, skipMounts: args.skipMounts, mountDirs: [cfg.workspace?.root, cfg.claimsDir], deadlineAt,
  }));

  // Step 5: model-probes
  checks.push(args.skipNetwork
    ? { name: "model-probes", status: "skipped", reason: "skip-network", durationMs: 0 }
    : await checkModelProbes({
      catalogue, keys, plans, hostBudget, keySeconds: cfg.keySeconds, teamName: cfg.startup.team.name,
      strictRoutes: args.strictRoutes, env, fetchImpl: fetch, deadlineAt,
    }));

  // Step 6: connectors
  checks.push(cfg.connectorsFile === undefined || cfg.connectorsFile === ""
    ? { name: "connectors", status: "skipped", reason: "not-configured", durationMs: 0 }
    : checkConnectors({ registryFile: cfg.connectorsFile, secrets: { dir: secretsDir === "" ? undefined : secretsDir, env }, actionsOn: cfg.actionsOn }));

  // Step 7: mounts
  const rawWorkspaceRoot = env["TOKEN_AGENT_WORKSPACE_ROOT"];
  checks.push(args.skipMounts
    ? { name: "mounts", status: "skipped", reason: "skip-mounts", durationMs: 0 }
    : cfg.workspace === undefined && !cfg.claiming
      ? { name: "mounts", status: "skipped", reason: "not-configured", durationMs: 0 }
      : checkMounts({ workspaceRoot: cfg.workspace === undefined ? undefined : (rawWorkspaceRoot ?? cfg.workspace.root), claimsDir: cfg.claimsDir }));

  // Step 8: sandbox-runner. Before cutover the runner that answers is the release being replaced, or none on a first
  // install: on Kubernetes the runner rolls after the engine and listens only once its own checks pass (ADR 0080).
  checks.push(step2.commandsSet === undefined
    ? { name: "sandbox-runner", status: "skipped", reason: "not-configured", durationMs: 0 }
    : args.mode === "pre-cutover"
      ? { name: "sandbox-runner", status: "skipped", reason: "pre-cutover", durationMs: 0 }
      : args.skipNetwork
        ? { name: "sandbox-runner", status: "skipped", reason: "skip-network", durationMs: 0 }
        : await checkSandboxRunner(step2.commandsSet, deadlineAt - Date.now()));

  return finish(checks.some((check) => check.status === "fail") ? 1 : 0);
}

/** CLI entry: parses flags, runs self-check, logs one redacted JSON summary, returns exit code. */
export async function runSelfCheckCli(argv: readonly string[]): Promise<0 | 1 | 2> {
  let args: SelfCheckArgs;
  try {
    args = parseSelfCheckArgs(argv);
  } catch {
    writeLog({ event: "token-agent-self-check", ok: false, mode: "compose", durationMs: 0, checks: [{ name: "cli", status: "fail", reason: "invalid-arguments", durationMs: 0 }] });
    return 2;
  }
  const startedAt = Date.now();
  try {
    const { exitCode, report } = await runSelfCheck(args);
    writeLog(report as unknown as Record<string, unknown>);
    return exitCode;
  } catch (error) {
    const { errorClass, errorCode } = classifyError(error).log;
    writeLog({
      event: "token-agent-self-check",
      ok: false,
      mode: args.mode,
      durationMs: Date.now() - startedAt,
      ...(typeof errorClass === "string" ? { errorClass } : {}),
      ...(typeof errorCode === "string" ? { errorCode } : {}),
      checks: [],
    });
    return 1;
  }
}

const isEntry = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  process.exitCode = await runSelfCheckCli(process.argv.slice(2));
}
