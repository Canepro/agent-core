import { resolve } from "node:path";
import { assertKubeName, assertSchemaName, assertUuid } from "./pg-backup-receipt.ts";
import { spawnBounded, type DirectConn, type KubectlConn, type TransportKind } from "./pg-client.ts";

// Phase 3 post-restore self-check runner (ADR 0077, P1-1):
// - `--transport=direct`: forwards target DB connection env & schema without logging credentials.
// - `--transport=kubectl-exec`: derives and awaits a one-shot in-cluster Kubernetes Job (zero RWO PVCs,
//   labeled `app.kubernetes.io/name: agent-core-engine-self-check`) and verifies exit 0 + redacted JSON.

const DEFAULT_SELF_CHECK_SCRIPT = resolve(import.meta.dirname, "../../service/token-agent/self-check.ts");

export interface PostRestoreSelfCheckParams {
  readonly transport: TransportKind;
  readonly schema: string;
  readonly operationId: string;
  readonly skipNetwork: boolean;
  readonly skipMounts: boolean;
  readonly selfCheckScript?: string | undefined;
  readonly direct?: DirectConn | undefined;
  readonly password?: string | undefined;
  readonly kubectl?: KubectlConn | undefined;
  readonly timeoutMs: number;
}

/** Parses stdout lines for a redacted `token-agent-self-check` JSON line with `ok: true`. */
export function parseSelfCheckJsonOk(stdout: string): boolean {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line?.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      if (obj["event"] === "token-agent-self-check") return obj["ok"] === true;
    } catch { /* ignore non-JSON output */ }
  }
  return false;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** Builds a one-shot `batch/v1` Job manifest from `Deployment/agent-core-engine` without RWO PVCs. */
export function buildSelfCheckJobManifest(
  deployment: unknown,
  opts: {
    readonly namespace: string;
    readonly operationId: string;
    readonly schema: string;
    readonly skipNetwork: boolean;
    readonly activeDeadlineSeconds: number;
  },
): { readonly jobName: string; readonly manifest: Record<string, unknown> } | undefined {
  const ns = assertKubeName(opts.namespace, "self-check");
  const op = assertUuid(opts.operationId, "self-check");
  const s = assertSchemaName(opts.schema, "self-check");
  const dep = asRecord(deployment);
  const spec = asRecord(dep?.["spec"]);
  const tpl = asRecord(spec?.["template"]);
  const podSpec = asRecord(tpl?.["spec"]);
  const containers = Array.isArray(podSpec?.["containers"]) ? podSpec["containers"] : [];
  const engine = containers.map(asRecord).find((c) => c?.["name"] === "engine") ?? asRecord(containers[0]);
  const image = engine?.["image"];
  if (typeof image !== "string" || image.trim() === "") return undefined;

  const rawVolumes = Array.isArray(podSpec?.["volumes"]) ? podSpec["volumes"].map(asRecord).filter((v): v is Record<string, unknown> => v !== undefined) : [];
  const keptVolumes = rawVolumes.filter((v) => v["persistentVolumeClaim"] === undefined);
  const keptNames = new Set(keptVolumes.map((v) => v["name"]).filter((n): n is string => typeof n === "string"));
  const rawMounts = Array.isArray(engine?.["volumeMounts"]) ? engine["volumeMounts"].map(asRecord).filter((m): m is Record<string, unknown> => m !== undefined) : [];
  const keptMounts = rawMounts.filter((m) => typeof m["name"] === "string" && keptNames.has(m["name"]));

  const existingEnv = Array.isArray(engine?.["env"]) ? engine["env"].map(asRecord).filter((e): e is Record<string, unknown> => e !== undefined && e["name"] !== "TOKEN_AGENT_SCHEMA") : [];
  const env = [...existingEnv, { name: "TOKEN_AGENT_SCHEMA", value: s }];

  const podLabels = asRecord(asRecord(tpl?.["metadata"])?.["labels"]);
  const labels: Record<string, string> = {
    "app.kubernetes.io/name": "agent-core-engine-self-check",
    "app.kubernetes.io/component": "self-check",
  };
  for (const key of ["app.kubernetes.io/part-of", "environment"] as const) {
    const val = podLabels?.[key];
    if (typeof val === "string" && val.length > 0) labels[key] = val;
  }

  const flags = ["--mode=post-restore", '--expect-restore-fence="$1"', "--skip-mounts"];
  if (opts.skipNetwork) flags.push("--skip-network");
  const script = [
    "AGENT_CORE_DATABASE_PASSWORD=$(cat /run/secrets/runtime_password)",
    "AGENT_CORE_ROCKETCHAT_APP_SECRET=$(cat /run/secrets/relay_secret)",
    "export AGENT_CORE_DATABASE_PASSWORD AGENT_CORE_ROCKETCHAT_APP_SECRET",
    `exec node service/token-agent/self-check.ts ${flags.join(" ")}`,
  ].join("\n");

  const container: Record<string, unknown> = {
    name: "self-check",
    image,
    command: ["sh", "-euc", script, "_", op],
    env,
    volumeMounts: keptMounts,
  };
  for (const field of ["imagePullPolicy", "envFrom", "resources", "securityContext"] as const) {
    if (engine?.[field] !== undefined) container[field] = engine[field];
  }

  const jobPodSpec: Record<string, unknown> = {
    restartPolicy: "Never",
    automountServiceAccountToken: false,
    containers: [container],
    volumes: keptVolumes,
  };
  if (podSpec?.["securityContext"] !== undefined) jobPodSpec["securityContext"] = podSpec["securityContext"];

  const jobName = `agent-core-post-restore-${op.slice(0, 8)}`;
  return {
    jobName,
    manifest: {
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: { name: jobName, namespace: ns, labels },
      spec: {
        backoffLimit: 0,
        activeDeadlineSeconds: opts.activeDeadlineSeconds,
        ttlSecondsAfterFinished: 300,
        template: { metadata: { labels }, spec: jobPodSpec },
      },
    },
  };
}

async function runKubectlSelfCheckJob(params: PostRestoreSelfCheckParams): Promise<boolean> {
  if (params.kubectl === undefined) return false;
  const ns = assertKubeName(params.kubectl.namespace, "self-check");
  const budgetMs = Math.min(params.timeoutMs, 120_000);
  const deadline = Date.now() + budgetMs;

  const depRes = await spawnBounded("kubectl", ["-n", ns, "get", "deployment/agent-core-engine", "-o", "json"], {
    timeoutMs: Math.min(budgetMs, 15_000),
  });
  if (depRes.code !== 0 || depRes.signal !== null) return false;

  let depJson: unknown;
  try { depJson = JSON.parse(depRes.stdout); } catch { return false; }
  const built = buildSelfCheckJobManifest(depJson, {
    namespace: ns,
    operationId: params.operationId,
    schema: params.schema,
    skipNetwork: params.skipNetwork,
    activeDeadlineSeconds: Math.max(30, Math.min(180, Math.ceil(budgetMs / 1000))),
  });
  if (built === undefined) return false;

  const createRes = await spawnBounded("kubectl", ["-n", ns, "create", "-f", "-"], {
    stdinText: JSON.stringify(built.manifest),
    timeoutMs: Math.min(budgetMs, 15_000),
  });
  if (createRes.code !== 0 || createRes.signal !== null) return false;

  try {
    let succeeded = false;
    while (Date.now() < deadline) {
      const statusRes = await spawnBounded("kubectl", ["-n", ns, "get", `job/${built.jobName}`, "-o", "json"], {
        timeoutMs: Math.min(10_000, Math.max(1_000, deadline - Date.now())),
      });
      if (statusRes.code === 0 && statusRes.signal === null) {
        try {
          const job = asRecord(JSON.parse(statusRes.stdout));
          const status = asRecord(job?.["status"]);
          const conds = Array.isArray(status?.["conditions"])
            ? status["conditions"].map(asRecord).filter((c): c is Record<string, unknown> => c !== undefined)
            : [];
          const failed = (typeof status?.["failed"] === "number" && status["failed"] >= 1)
            || conds.some((c) => c["type"] === "Failed" && c["status"] === "True");
          const complete = (typeof status?.["succeeded"] === "number" && status["succeeded"] >= 1)
            || conds.some((c) => c["type"] === "Complete" && c["status"] === "True");
          if (failed) return false;
          if (complete) { succeeded = true; break; }
        } catch { /* retry next poll */ }
      }
      await new Promise((r) => { setTimeout(r, 250).unref(); });
    }
    if (!succeeded) return false;
    const logsRes = await spawnBounded("kubectl", ["-n", ns, "logs", `job/${built.jobName}`], {
      timeoutMs: Math.min(15_000, Math.max(2_000, deadline - Date.now())),
    });
    return logsRes.code === 0 && logsRes.signal === null && parseSelfCheckJsonOk(logsRes.stdout);
  } finally {
    await spawnBounded("kubectl", ["-n", ns, "delete", `job/${built.jobName}`, "--ignore-not-found=true", "--wait=false"], {
      timeoutMs: 15_000,
    }).catch(() => undefined);
  }
}

/** Runs Phase 3 post-restore `self-check.ts` locally (direct) or via a one-shot Kubernetes Job (`kubectl-exec`). */
export async function runPostRestoreSelfCheck(params: PostRestoreSelfCheckParams): Promise<boolean> {
  if (params.transport === "kubectl-exec" && params.selfCheckScript === undefined) {
    return runKubectlSelfCheckJob(params);
  }
  const op = assertUuid(params.operationId, "self-check");
  const s = assertSchemaName(params.schema, "self-check");
  const script = params.selfCheckScript ?? DEFAULT_SELF_CHECK_SCRIPT;
  const args = [script, "--mode=post-restore", `--expect-restore-fence=${op}`];
  if (params.skipNetwork) args.push("--skip-network");
  if (params.skipMounts) args.push("--skip-mounts");

  const env: Record<string, string | undefined> = { TOKEN_AGENT_SCHEMA: s };
  if (params.direct !== undefined && params.password !== undefined) {
    env["AGENT_CORE_DATABASE_URL"] = undefined;
    env["AGENT_CORE_DATABASE_HOST"] = params.direct.host;
    env["AGENT_CORE_DATABASE_PORT"] = String(params.direct.port);
    env["AGENT_CORE_DATABASE_NAME"] = params.direct.database;
    env["AGENT_CORE_DATABASE_USER"] = params.direct.user;
    env["AGENT_CORE_DATABASE_PASSWORD"] = params.password;
  }

  const res = await spawnBounded(process.execPath, args, {
    env,
    timeoutMs: Math.min(params.timeoutMs, 60_000),
  });
  if (res.code !== 0 || res.signal !== null) return false;
  return parseSelfCheckJsonOk(res.stdout);
}
