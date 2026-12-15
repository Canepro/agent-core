import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ModelRoute } from "../config.ts";
import { ConnectorRefusal } from "../connectors/refusal.ts";
import {
  credentialed, dropsFileFor, invalidationKey, opensWith, readDrops, readFingerprintKey, readRuntimeRegistry,
} from "../connectors/registry.ts";
import { readConnectorCredential } from "../connectors/secret.ts";
import { credentialFingerprint, sameFingerprint, type SecretSource } from "../consumers/connector.ts";
import { classifyError } from "../failures.ts";
import type { CatalogueRoute, RouteCatalogue } from "../model-catalogue.ts";
import { dispatches } from "../model-route.ts";
import { browserOnlineIsolationState, type RunnerDoctor, RunnerError } from "../sandbox-runner/protocol.ts";
import { rpcClient } from "../sandbox-runner/rpc-client.ts";
import { applyRead, keyRule } from "../spend/key-limit.ts";
import { type CommandSettings, verifyWorkspaceMount } from "../workspace/config.ts";
import { internetModes } from "../workspace/egress-policy.ts";
import { runnerInternetMode } from "../workspace/internet-state.ts";
import { openRouterKeyRead, readKeyLimit } from "./key-ceiling.ts";
import type { HeldKey, routePlans } from "./model-routes.ts";
import { routeProbe } from "./routes.ts";
import type { CheckResult, SandboxReadiness } from "./self-check-db.ts";

// Read-only I/O checks for `service/token-agent/self-check.ts` (Steps 5 to 8):
// unpaid model route probes and OpenRouter key ceilings, read-only connector
// credential/fingerprint auditing, mount checks (without `.tmp` deletion), and
// bounded sandbox-runner `/v1/doctor` checks.

const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_ACK_BYTES = 256;

export interface ModelProbeOptions {
  readonly catalogue: RouteCatalogue;
  readonly keys: ReadonlyMap<string, HeldKey>;
  readonly plans: ReturnType<typeof routePlans>;
  readonly hostBudget: number | undefined;
  readonly keySeconds: number | undefined;
  readonly teamName: string;
  readonly strictRoutes: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl: typeof fetch;
  readonly deadlineAt: number;
}

export interface ConnectorCheckOptions {
  readonly registryFile: string;
  readonly secrets: SecretSource;
  readonly actionsOn: boolean;
}

export interface MountCheckOptions {
  readonly workspaceRoot: string | undefined;
  readonly claimsDir: string | undefined;
}

const custodyOf = (route: CatalogueRoute): string => route.keyFile ?? "environment";

/** Step 5: unpaid provider key probes and shared-key OpenRouter ceiling checks (zero LLM calls). */
export async function checkModelProbes(options: ModelProbeOptions): Promise<CheckResult> {
  const startedAt = Date.now();
  const enabled = options.catalogue.routes.filter((route) => route.enabled);
  const modelRoutes = new Map<string, ModelRoute>();
  const healthy = new Set<string>();
  let probed = 0;

  for (const route of enabled) {
    const key = options.keys.get(route.id);
    if (key === undefined || "refusal" in key) continue;
    const modelRoute = dispatches({ model: { ...route.model, credential: key.credential } }, options.teamName).answer.route;
    modelRoutes.set(route.id, modelRoute);
    const probe = routeProbe(route.model, modelRoute, options.env, options.fetchImpl);
    if (probe === undefined) continue;
    const remainingMs = options.deadlineAt - Date.now();
    if (remainingMs <= 0) break;
    const timeoutMs = Math.max(100, Math.min(5000, remainingMs));
    probed += 1;
    try {
      const status = await probe(timeoutMs);
      if (status === 200) healthy.add(route.id);
    } catch {
      // Unhealthy route recorded by absence from `healthy`.
    }
  }

  if (options.keySeconds !== undefined) {
    const groups = new Map<string, { members: string[]; ceilingNano: bigint }>();
    for (const route of enabled) {
      const planned = options.plans.get(route.id)?.key;
      if (planned?.kind !== "poll" || !modelRoutes.has(route.id)) continue;
      const custody = custodyOf(route);
      const group = groups.get(custody) ?? { members: [], ceilingNano: 0n };
      group.members.push(route.id);
      group.ceilingNano = options.hostBudget === undefined
        ? group.ceilingNano + BigInt(planned.ceilingNano)
        : BigInt(options.hostBudget);
      groups.set(custody, group);
    }

    for (const group of groups.values()) {
      const memberId = group.members.find((id) => healthy.has(id)) ?? group.members[0];
      const memberRoute = memberId === undefined ? undefined : modelRoutes.get(memberId);
      let ok = false;
      if (memberRoute !== undefined && options.deadlineAt - Date.now() > 0) {
        const timeoutMs = Math.max(100, Math.min(5000, options.deadlineAt - Date.now()));
        const result = await readKeyLimit(openRouterKeyRead(memberRoute, options.fetchImpl), AbortSignal.timeout(timeoutMs));
        if (result.kind === "ok") {
          const rule = keyRule(result.read, group.ceilingNano);
          if (rule.kind === "daily") {
            ok = true;
          } else if (rule.kind === "total") {
            const candidate = applyRead(undefined, result.read);
            ok = !candidate.paused && candidate.remainingNano > 0n;
          }
        }
      }
      if (!ok) {
        for (const id of group.members) healthy.delete(id);
      }
    }
  }

  const counts = { enabled: enabled.length, probed, healthy: healthy.size };
  const durationMs = Date.now() - startedAt;
  if (healthy.size === 0 || (options.strictRoutes && healthy.size < enabled.length)) {
    return { name: "model-probes", status: "fail", reason: "model-route-probe-failed", durationMs, counts };
  }
  if (healthy.size < enabled.length) {
    return { name: "model-probes", status: "degraded", reason: "model-route-probe-failed", durationMs, counts };
  }
  return { name: "model-probes", status: "ok", durationMs, counts };
}

/** Step 6: read-only connector registry, drops, secret custody, and keyed fingerprint audit (zero disk writes). */
export function checkConnectors(options: ConnectorCheckOptions): CheckResult {
  const startedAt = Date.now();
  const done = (status: CheckResult["status"], reason?: string, counts?: Record<string, number>): CheckResult => ({
    name: "connectors",
    status,
    ...(reason === undefined ? {} : { reason }),
    durationMs: Date.now() - startedAt,
    ...(counts === undefined ? {} : { counts }),
  });

  let loaded: ReturnType<typeof readRuntimeRegistry>;
  try {
    loaded = readRuntimeRegistry(options.registryFile);
  } catch {
    return done("fail", "connector-registry-unreadable");
  }

  let drops: ReturnType<typeof readDrops>;
  try {
    drops = readDrops(dropsFileFor(options.registryFile));
  } catch {
    return done("fail", "connector-drops-unreadable");
  }

  const opens = opensWith(options.actionsOn);
  const openConnectors = loaded.registry.connectors.filter((c) => c.tools.some(opens));
  const unmigratedOpen = openConnectors.filter((c) => c.registrationId === undefined);
  if (loaded.legacy || unmigratedOpen.length > 0) {
    const unmigrated = loaded.unmigrated.length > 0
      ? loaded.unmigrated.length
      : unmigratedOpen.length > 0 ? unmigratedOpen.length : loaded.registry.connectors.length;
    return done("fail", "connector-registration-migration-required", {
      connectors: loaded.registry.connectors.length, open: openConnectors.length, unmigrated,
    });
  }

  const invalidated = new Set(drops.credentialInvalidations.map(invalidationKey));
  const credConnectors = openConnectors.filter((c) => credentialed(c));
  const baseCounts = { connectors: loaded.registry.connectors.length, open: openConnectors.length, credentialed: credConnectors.length };
  let fingerprintKey: string | undefined;

  for (const connector of credConnectors) {
    if (connector.fingerprint === undefined || connector.registrationId === undefined) {
      return done("fail", "connector-credential-unseeded", baseCounts);
    }
    const keyId = invalidationKey({
      registrationId: connector.registrationId,
      credentialGeneration: connector.credentialGeneration,
      fingerprint: connector.fingerprint,
    });
    if (invalidated.has(keyId)) {
      return done("fail", "connector-credential-invalidated", baseCounts);
    }
    let held: ReturnType<typeof readConnectorCredential>;
    try {
      held = readConnectorCredential(connector, options.secrets);
    } catch (error) {
      const code = error instanceof ConnectorRefusal ? error.code : undefined;
      return done("fail", code === "connector-secret-open" ? "connector-secret-open" : "connector-secret-unreadable", baseCounts);
    }
    if (fingerprintKey === undefined) {
      try {
        fingerprintKey = readFingerprintKey(options.registryFile, false);
      } catch {
        return done("fail", "connector-fingerprint-key-unreadable", baseCounts);
      }
    }
    const seen = credentialFingerprint(fingerprintKey, connector.registrationId, held);
    if (!sameFingerprint(seen, connector.fingerprint)) {
      return done("fail", "connector-credential-mismatch", baseCounts);
    }
  }

  return done("ok", undefined, baseCounts);
}

/** Step 7: read-only workspace root and claimed-tokens mount checks (never deletes `.tmp` files). */
export function checkMounts(options: MountCheckOptions): CheckResult {
  const startedAt = Date.now();
  const fail = (setting: string): CheckResult => ({
    name: "mounts", status: "fail", reason: "mount-unsafe", setting, durationMs: Date.now() - startedAt,
  });

  if (options.workspaceRoot !== undefined) {
    try {
      verifyWorkspaceMount(options.workspaceRoot);
    } catch {
      return fail("TOKEN_AGENT_WORKSPACE_ROOT");
    }
  }

  let claimFiles = 0;
  const hasClaimsDir = options.claimsDir !== undefined && options.claimsDir !== "";
  if (hasClaimsDir) {
    try {
      const dir = resolve(options.claimsDir);
      const stat = lstatSync(dir);
      const uid = process.getuid?.();
      if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o777) !== 0o700) {
        return fail("TOKEN_AGENT_CLAIMED_TOKENS_DIR");
      }
      for (const name of readdirSync(dir)) {
        const isToken = name.endsWith(".token");
        const isAck = name.endsWith(".ack");
        if (!isToken && !isAck) continue;
        const fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const kept = fstatSync(fd);
          const maxBytes = isToken ? MAX_TOKEN_BYTES : MAX_ACK_BYTES;
          if (!kept.isFile() || (uid !== undefined && kept.uid !== uid) || (kept.mode & 0o077) !== 0 || kept.size > maxBytes) {
            return fail("TOKEN_AGENT_CLAIMED_TOKENS_DIR");
          }
        } finally {
          closeSync(fd);
        }
        claimFiles += 1;
      }
    } catch {
      return fail("TOKEN_AGENT_CLAIMED_TOKENS_DIR");
    }
  }

  return {
    name: "mounts",
    status: "ok",
    durationMs: Date.now() - startedAt,
    counts: { workspace: options.workspaceRoot === undefined ? 0 : 1, claimsDir: hasClaimsDir ? 1 : 0, claimFiles },
  };
}

/**
 * The doctor report in Step 8's fixed fields. A field the runner does not report is left out, never set to undefined:
 * the log line would print it as "unloggable". Only fixed booleans and canonical typed modes pass through; digests,
 * identifiers, diagnosis text and non-canonical strings stay behind.
 */
function readiness(report: RunnerDoctor): SandboxReadiness {
  const internetCeiling = internetModes.find((mode) => mode === report.internetCeiling);
  const onlineMode = runnerInternetMode(report);
  const egress = report.egress === undefined ? undefined : onlineMode !== undefined && onlineMode !== "none";
  const browserIsolation = report.browser && report.browserOnlineIsolation !== undefined
    ? browserOnlineIsolationState(report)
    : undefined;
  return {
    isolation: report.isolation,
    ...(report.reason === undefined ? {} : { doctorReason: report.reason }),
    ...(report.runtimeFingerprintOk === undefined ? {} : { runtimeFingerprintOk: report.runtimeFingerprintOk }),
    ...(report.workspaceMountOk === undefined ? {} : { workspaceMountOk: report.workspaceMountOk }),
    ...(report.workspaceQuotaBacked === undefined ? {} : { workspaceQuotaBacked: report.workspaceQuotaBacked }),
    ...(internetCeiling === undefined ? {} : { internetCeiling }),
    ...(egress === undefined ? {} : { egress }),
    browser: report.browser,
    ...(browserIsolation === undefined ? {} : { browserOnlineIsolationState: browserIsolation }),
  };
}

/**
 * Step 8: bounded-timeout signed `GET /v1/doctor` check against the sibling sandbox runner (never `/v1/exec`). It also
 * answers `agent-core status doctor` inside the engine's image, which has the runner's address and keys but no workspace.
 */
export async function checkSandboxRunner(commandsSet: Pick<CommandSettings, "target" | "keys">, remainingMs: number): Promise<CheckResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(100, Math.min(remainingMs, 5000));
  try {
    const report = await rpcClient(commandsSet.target, commandsSet.keys, timeoutMs).doctor();
    const sandbox = readiness(report);
    if (!report.ready) {
      return { name: "sandbox-runner", status: "fail", reason: "sandbox-not-ready", sandbox, durationMs: Date.now() - startedAt };
    }
    return { name: "sandbox-runner", status: "ok", sandbox, durationMs: Date.now() - startedAt };
  } catch (error) {
    const { errorClass, errorCode } = classifyError(error).log;
    return {
      name: "sandbox-runner",
      status: "fail",
      reason: "sandbox-not-ready",
      ...(typeof errorClass === "string" ? { errorClass } : {}),
      ...(typeof errorCode === "string" ? { errorCode } : {}),
      sandbox: { doctorReason: error instanceof RunnerError ? error.reason : "runner-failed" },
      durationMs: Date.now() - startedAt,
    };
  }
}
