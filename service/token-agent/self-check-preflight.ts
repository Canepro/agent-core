import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { adminBinding, adminLimits } from "../admin/http.ts";
import { adminMode } from "../admin/secrets.ts";
import { qualifiedModel, routeCredential, wholeNumber } from "../config.ts";
import { connectorRuntime, DEFAULT_RELIST_MINUTES } from "../connectors/runtime.ts";
import { sealedFile, sealedPrivateKey } from "../consumers/rocketchat-token.ts";
import { classifyError } from "../failures.ts";
import { type RouteCatalogue, singleRouteCatalogue } from "../model-catalogue.ts";
import { nativeProviderBase } from "../model-destinations.ts";
import { parseTarget } from "../sandbox-runner/protocol.ts";
import { readSecret as readSandboxSecret } from "../sandbox-runner/secret.ts";
import { pageReadsPerMinute } from "../seats/read-budget.ts";
import { hostCredentials } from "../secrets/registered.ts";
import { pageReportTimeoutMs } from "../seats/transport.ts";
import { refusalFields, SettingError } from "../setting-error.ts";
import { loadStartup } from "../startup.ts";
import { isToolName, requireSettings, type ToolName } from "../tools/catalogue.ts";
import {
  approvalCardMaxBytes, approvalExpiryHours, commandSettings, type CommandSettings, connectorActions, type InternetCeiling,
  parseWorkspaceSettings, type WorkspaceSettings,
} from "../workspace/config.ts";
import type { TokenConnectors } from "./connectors.ts";
import { registerHostCredentials, rocketChatUrl } from "./custody.ts";
import { keyReadGraceSeconds, keyReadSeconds } from "./key-ceiling.ts";
import { metricsBinding } from "./metrics.ts";
import { defaultRegistryTools, parseRegistry, type Registry, roomCeilingEnv, startFile } from "./model.ts";
import { admitRouteNames, healthyAtStart, type HeldKey, modelRouteSet, routePlans, RouteStartRefusal } from "./model-routes.ts";
import {
  allowedBotRoles, assertDynamicBudgets, operatorMaxAgents, operatorMaxFreeSeats, operatorMaxModelRoutes,
} from "./places.ts";
import { relayNotifyUrl } from "./relay-notify.ts";
import { missingRolesPolicy, relayRolesUrl } from "./relay-roles.ts";
import { verifiedVersions } from "./room-read.ts";
import { type CheckResult, schemaTagOf } from "./self-check-db.ts";
import { fixedRefusal, routeRefusal, type SpecSettings, specRefusal } from "./spec.ts";
import { identifier } from "./state.ts";

// Steps 1 to 3 of `service/token-agent/self-check.ts`: pure configuration and
// skills validation, read-only secret custody & scanner registration, and
// in-memory registry/route validation using a read-only `ConnectorRuntime`.

const SETTING_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const SETTING_MSG_RE = /^(?:setting-invalid|setting-missing):\s*([A-Z][A-Z0-9_]{1,63})\b/;
const quietLog = (): void => undefined;

/** True when `target` resolves inside `baseDir` (avoids sibling-prefix false matches). */
export function insideDir(baseDir: string, target: string): boolean {
  const rel = relative(resolve(baseDir), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** A setting refusal's fixed reason goes in errorCode, as the reason list is closed, with every setting it names. */
function failureFields(error: unknown): { setting?: string; settings?: string[]; errorClass?: string; errorCode?: string } {
  const raw = error instanceof SettingError ? error.settings[0] : error instanceof Error ? SETTING_MSG_RE.exec(error.message)?.[1] : undefined;
  const setting = raw !== undefined && SETTING_NAME_RE.test(raw) ? raw : undefined;
  const { errorClass, errorCode } = classifyError(error).log;
  const refusal = refusalFields(error);
  return {
    ...(setting === undefined ? {} : { setting }), ...(typeof errorClass === "string" ? { errorClass } : {}), ...(typeof errorCode === "string" ? { errorCode } : {}),
    ...(refusal === undefined ? {} : { errorCode: refusal.reason, settings: refusal.settings }),
  };
}

const reqEnv = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name];
  if (value === undefined || value === "") throw new Error(`setting-missing: ${name}`);
  return value;
};

const readStaticRegistry = (env: NodeJS.ProcessEnv): unknown => env["TOKEN_AGENT_REGISTRY"] === undefined
  ? { agents: [{ agent: JSON.parse(readFileSync(reqEnv(env, "TOKEN_AGENT_RECORD"), "utf8")) as unknown, tokenFile: reqEnv(env, "TOKEN_AGENT_TOKEN_FILE") }] }
  : JSON.parse(readFileSync(reqEnv(env, "TOKEN_AGENT_REGISTRY"), "utf8")) as unknown;

const parseHostRegistry = (env: NodeJS.ProcessEnv, claiming: boolean, envRooms: string[] | undefined): Registry => {
  // The start's own rule for the file (model.ts startFile), but a missing file stays refused: whether a file
  // agent ever ran here is the database's to say, and this step reads none.
  if (!claiming) return startFile(() => readStaticRegistry(env), adminMode(env) !== "file-only" && env["TOKEN_AGENT_PAGE_URL"] === undefined, undefined, envRooms).registry;
  if (env["TOKEN_AGENT_REGISTRY"] !== undefined) return parseRegistry(readStaticRegistry(env), envRooms);
  if (env["TOKEN_AGENT_RECORD"] === undefined) return parseRegistry({ agents: [] }, envRooms);
  return parseRegistry(readStaticRegistry(env), envRooms);
};

const checkPortSetting = (env: NodeJS.ProcessEnv, name: string, min: number): void => {
  const raw = env[name];
  if (raw === undefined || raw === "") return;
  const n = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > 65_535) throw new Error(`setting-invalid: ${name}`);
};

export interface ConfigOutcome {
  readonly startup: Awaited<ReturnType<typeof loadStartup>>;
  readonly workspace: WorkspaceSettings | undefined;
  readonly actionsOn: boolean;
  readonly keySeconds: number | undefined;
  readonly keyGraceSetting: string | undefined;
  readonly pageUrl: string | undefined;
  readonly claimsDir: string | undefined;
  readonly claiming: boolean;
  readonly envRooms: string[] | undefined;
  readonly connectorsFile: string | undefined;
  readonly relayUpdateUrl: string | undefined;
  readonly schema: string;
  readonly schemaTag: string;
}

/** Step 1: pure setting validation, startup files, and skills pin verification. */
export async function checkConfig(env: NodeJS.ProcessEnv): Promise<{ check: CheckResult; value?: ConfigOutcome }> {
  const startedAt = Date.now();
  let startupStep = "configuration";
  try {
    checkPortSetting(env, "TOKEN_AGENT_PORT", 0);
    if ((env["AGENT_CORE_DATABASE_URL"] ?? "").trim() === "") checkPortSetting(env, "AGENT_CORE_DATABASE_PORT", 1);
    metricsBinding(env);
    const keySeconds = keyReadSeconds(env["TOKEN_AGENT_KEY_READ_SECONDS"]);
    const keyGraceSetting = env["TOKEN_AGENT_KEY_READ_GRACE_SECONDS"];
    keyReadGraceSeconds(keyGraceSetting);
    rocketChatUrl(env);
    missingRolesPolicy(env["TOKEN_AGENT_MISSING_ROLES_POLICY"]);
    if (adminBinding(env, adminMode(env)) !== undefined) adminLimits(env);
    const startup = await loadStartup((name) => { startupStep = name; }, quietLog);
    const workspace = parseWorkspaceSettings(env, startup.config.memoryRetentionDays);
    const sandboxTarget = env["TOKEN_AGENT_SANDBOX_URL"];
    if (sandboxTarget !== undefined && sandboxTarget !== "") {
      try { parseTarget(sandboxTarget); } catch { throw new Error("setting-invalid: TOKEN_AGENT_SANDBOX_URL"); }
      if (workspace === undefined) throw new Error("setting-invalid: TOKEN_AGENT_SANDBOX_URL");
      const sandboxSecret = env["TOKEN_AGENT_SANDBOX_SECRET_FILE"];
      if (sandboxSecret === undefined || !isAbsolute(sandboxSecret)) throw new Error("setting-invalid: TOKEN_AGENT_SANDBOX_SECRET_FILE");
      wholeNumber(env, "TOKEN_AGENT_COMMAND_TIMEOUT_SECONDS", 30, 1, 300);
      wholeNumber(env, "TOKEN_AGENT_COMMAND_MAX_OUTPUT_BYTES", 65_536, 4096, 524_288);
    }
    const actionsOn = connectorActions(env);
    if (actionsOn) { approvalExpiryHours(env, startup.config.memoryRetentionDays); approvalCardMaxBytes(env); }
    try { verifiedVersions(env["TOKEN_AGENT_ROOM_VERIFIED_VERSIONS"]); } catch { throw new Error("setting-invalid: TOKEN_AGENT_ROOM_VERIFIED_VERSIONS"); }
    const connectorsFile = env["TOKEN_AGENT_CONNECTORS_FILE"];
    if (connectorsFile !== undefined && connectorsFile !== "") {
      const minutes = Number(env["TOKEN_AGENT_CONNECTOR_RELIST_MINUTES"] ?? String(DEFAULT_RELIST_MINUTES));
      if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error("setting-invalid: TOKEN_AGENT_CONNECTOR_RELIST_MINUTES");
    }
    const reportMs = Number(env["TOKEN_AGENT_PAGE_REPORT_MS"] ?? "30000");
    if (!Number.isSafeInteger(reportMs) || reportMs < 100) throw new Error("setting-invalid: TOKEN_AGENT_PAGE_REPORT_MS");
    const pageUrl = env["TOKEN_AGENT_PAGE_URL"];
    if (pageUrl !== undefined) {
      try { new URL(pageUrl); } catch { throw new Error("setting-invalid: TOKEN_AGENT_PAGE_URL"); }
      reqEnv(env, "TOKEN_AGENT_PAGE_ENGINE_ID");
      reqEnv(env, "TOKEN_AGENT_PAGE_WORKSPACE_ID");
      reqEnv(env, "TOKEN_AGENT_PAGE_TOKEN_FILE");
    }
    const claimsDir = env["TOKEN_AGENT_CLAIMED_TOKENS_DIR"];
    const claiming = claimsDir !== undefined && claimsDir !== "";
    if (claiming && pageUrl === undefined) throw new Error("setting-invalid: TOKEN_AGENT_CLAIMED_TOKENS_DIR");
    const envRooms = roomCeilingEnv(env);
    operatorMaxAgents(env["TOKEN_AGENT_MAX_AGENTS"], pageUrl !== undefined);
    operatorMaxFreeSeats(env["TOKEN_AGENT_MAX_FREE_SEATS"]);
    operatorMaxModelRoutes(env["TOKEN_AGENT_MAX_MODEL_ROUTES"]);
    allowedBotRoles(env["TOKEN_AGENT_ALLOWED_BOT_ROLES"]);
    pageReadsPerMinute(env["TOKEN_AGENT_PAGE_READS_PER_MINUTE"]);
    pageReportTimeoutMs(env["TOKEN_AGENT_PAGE_REPORT_TIMEOUT_MS"]);
    const schema = env["TOKEN_AGENT_SCHEMA"] ?? "agent_memory";
    try { identifier(schema); } catch { throw new Error("setting-invalid: TOKEN_AGENT_SCHEMA"); }
    const relayUpdateUrl = env["TOKEN_AGENT_RELAY_UPDATE_URL"];
    try { relayNotifyUrl(relayUpdateUrl, env["TOKEN_AGENT_RELAY_NOTIFY_URL"]); } catch { throw new Error("setting-invalid: TOKEN_AGENT_RELAY_NOTIFY_URL"); }
    try { relayRolesUrl(relayUpdateUrl, env["TOKEN_AGENT_RELAY_NOTIFY_URL"], env["TOKEN_AGENT_RELAY_ROLES_URL"]); } catch { throw new Error("setting-invalid: TOKEN_AGENT_RELAY_ROLES_URL"); }
    return {
      check: { name: "config", status: "ok", durationMs: Date.now() - startedAt },
      value: { startup, workspace, actionsOn, keySeconds, keyGraceSetting, pageUrl, claimsDir, claiming, envRooms, connectorsFile, relayUpdateUrl, schema, schemaTag: schemaTagOf(schema) },
    };
  } catch (error) {
    const reason = startupStep === "skills pin" || startupStep === "skills" ? "skills-pin-mismatch" : "setting-invalid";
    return { check: { name: "config", status: "fail", reason, ...failureFields(error), durationMs: Date.now() - startedAt } };
  }
}

/** Step 2: read-only secret custody checks and secret-scanner registration. */
export function checkSecrets(env: NodeJS.ProcessEnv, cfg: ConfigOutcome, skipMounts: boolean): { check: CheckResult; commandsSet?: CommandSettings | undefined } {
  const startedAt = Date.now();
  let files = 0;
  let commandsSet: CommandSettings | undefined;
  try {
    registerHostCredentials(cfg.startup.config);
    sealedFile(reqEnv(env, "TOKEN_AGENT_RELAY_SECRET_FILE"), "token-relay"); files += 1;
    const personKeyFile = env["TOKEN_AGENT_PERSON_KEY_FILE"];
    if (personKeyFile !== undefined && personKeyFile !== "") { sealedFile(personKeyFile, "token-person-key"); files += 1; }
    if (cfg.pageUrl !== undefined) {
      sealedFile(reqEnv(env, "TOKEN_AGENT_PAGE_TOKEN_FILE"), "token-agent-page"); files += 1;
      if (cfg.claiming) { sealedPrivateKey(reqEnv(env, "TOKEN_AGENT_CLAIM_PRIVATE_KEY_FILE"), "token-agent-claim-key"); files += 1; }
    }
    let staticReg: Registry | undefined;
    try { staticReg = parseHostRegistry(env, cfg.claiming, cfg.envRooms); } catch { staticReg = undefined; }
    for (const entry of staticReg?.agents ?? []) {
      if (skipMounts && cfg.claiming && cfg.claimsDir !== undefined && insideDir(cfg.claimsDir, entry.tokenFile)) continue;
      sealedFile(entry.tokenFile, `token-agent:${entry.agent.agentId}`); files += 1;
    }
    const sandboxSecretFile = env["TOKEN_AGENT_SANDBOX_SECRET_FILE"];
    // Without a runner this only checks that no internet ceiling is set, as start-up does.
    commandsSet = commandSettings(env, cfg.workspace);
    if (commandsSet !== undefined) files += 1;
    else if (sandboxSecretFile !== undefined && sandboxSecretFile !== "") { readSandboxSecret(sandboxSecretFile, "TOKEN_AGENT_SANDBOX_SECRET_FILE"); files += 1; }
    return { check: { name: "secrets", status: "ok", durationMs: Date.now() - startedAt, counts: { files } }, commandsSet };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    const reason = msg === "token-agent-secret-file-open" ? "secret-file-open" : msg === "token-agent-secret-file-missing" || msg.startsWith("setting-missing:") ? "secret-file-missing" : "secret-file-invalid";
    return { check: { name: "secrets", status: "fail", reason, ...failureFields(error), durationMs: Date.now() - startedAt } };
  }
}

export interface RegistryRoutesOutcome {
  readonly registry: Registry;
  readonly catalogue: RouteCatalogue;
  readonly keys: ReadonlyMap<string, HeldKey>;
  readonly plans: ReturnType<typeof routePlans>;
  readonly hostBudget: number | undefined;
}

/** Step 3: in-memory registry, read-only connector admission, and route/spec refusal parity. */
export function checkRegistryAndRoutes(env: NodeJS.ProcessEnv, cfg: ConfigOutcome, strictRoutes: boolean, internet?: InternetCeiling): { check: CheckResult; value?: RegistryRoutesOutcome } {
  const startedAt = Date.now();
  const { config, team } = cfg.startup;
  const githubMode = config.github.mode ?? "token";
  const secretsDir = env["TOKEN_AGENT_CONNECTOR_SECRETS_DIR"];
  try {
    const connectors: TokenConnectors | undefined = cfg.connectorsFile === undefined || cfg.connectorsFile === "" ? undefined : {
      runtime: connectorRuntime({
        registryFile: cfg.connectorsFile, secrets: { dir: secretsDir === "" ? undefined : secretsDir, env },
        agents: [], log: quietLog, githubMode, actions: cfg.actionsOn, readOnly: true,
      }),
      installationId: `token-${team.name}`, agents: [], retentionDays: config.memoryRetentionDays, githubMode,
    };
    const routesDocument = config.modelRoutes;
    const multi = routesDocument !== undefined;
    const singleId = qualifiedModel(config.model.provider, config.model.id);
    const catalogue = routesDocument?.catalogue ?? singleRouteCatalogue(config.model, config.usage.prices[singleId]);
    const keys: ReadonlyMap<string, HeldKey> = routesDocument?.keys ?? new Map([[singleId, { credential: routeCredential(config.model), stamp: config.model.keyFile }]]);
    const registry = parseHostRegistry(env, cfg.claiming, cfg.envRooms);
    if (registry.agents.some((entry) => entry.agent.behaviour.team !== team.name)) throw new Error("token-agent-team-mismatch");
    const listedTools = [...new Set(registry.agents.flatMap((entry) =>
      (entry.profile?.tools ?? defaultRegistryTools).filter((tool): tool is ToolName => isToolName(tool) && team.tools.includes(tool)),
    ))];
    requireSettings(listedTools, config);
    if (cfg.claiming) {
      assertDynamicBudgets(registry.host);
    }
    const hostBudget = registry.host.dailyBudgetNanoUsd;
    const plans = routePlans(catalogue, hostBudget, cfg.keySeconds);
    const keyPolled = [...plans.values()].some((p) => p.key.kind === "poll");
    const keyGraceSeconds = keyPolled ? keyReadGraceSeconds(cfg.keyGraceSetting, cfg.keySeconds) : 0;
    // The start's admission: no route's provider or model id holds a key read above or one of the host's credentials.
    const hostValues = hostCredentials(config);
    admitRouteNames(catalogue, keys.values(), hostValues);
    const readyRoutes = healthyAtStart(catalogue, keys, quietLog);
    if (readyRoutes === 0) throw new RouteStartRefusal("token-agent-no-healthy-model-route");
    for (const route of catalogue.routes) {
      if (route.enabled && (route.model.url ?? nativeProviderBase(route.model.provider, env)) === undefined) throw new Error("model-destination-refused");
    }
    const routes = modelRouteSet({
      team: team.name, usage: config.usage, catalogue, keys, hostCredentials: hostValues, hostBudget, keySeconds: cfg.keySeconds, keyGraceSeconds, env,
      fetch, log: quietLog, book: () => { throw new Error("spend-unavailable"); }, changed: () => undefined,
    });
    try {
      const budgeted = cfg.pageUrl !== undefined || registry.host.dailyBudgetNanoUsd !== undefined
        || registry.host.maxAgentDailyBudgetNanoUsd !== undefined || registry.agents.some((e) => e.dailyBudgetNanoUsd !== undefined);
      if (budgeted && !multi && !routes.priced(undefined)) throw new Error("token-agent-spend-unpriced");
      const filesEnabled = cfg.workspace !== undefined && cfg.relayUpdateUrl !== undefined && cfg.relayUpdateUrl !== "" && env["TOKEN_AGENT_RELAY_APP_ID"] !== undefined;
      const specSettings: SpecSettings = { team, config, priced: (choice) => !budgeted || routes.priced(choice), connectors, routes, filesEnabled, internet };
      let runnableAgents = 0;
      let routeRefusedAgents = 0;
      if (cfg.pageUrl !== undefined) {
        for (const entry of registry.agents) if (entry.agent.status === "active") runnableAgents += 1;
      } else if (!multi) {
        for (const entry of registry.agents) {
          if (specRefusal(entry, specSettings) !== undefined) throw new Error("token-agent-spec-refused");
          if (entry.agent.status === "active") runnableAgents += 1;
        }
      } else {
        for (const entry of registry.agents) {
          if (fixedRefusal(entry, specSettings) !== undefined) throw new Error("token-agent-spec-refused");
          if (entry.agent.status === "active") {
            if (routeRefusal(entry, specSettings) !== undefined) routeRefusedAgents += 1;
            else runnableAgents += 1;
          }
        }
      }
      const counts = { routes: catalogue.routes.length, ready: readyRoutes, agents: registry.agents.length, runnableAgents, routeRefusedAgents };
      const value: RegistryRoutesOutcome = { registry, catalogue, keys, plans, hostBudget };
      if (routeRefusedAgents > 0) {
        const failRoute = strictRoutes || runnableAgents === 0;
        return {
          check: { name: "registry-and-routes", status: failRoute ? "fail" : "degraded", reason: "agent-route-unavailable", durationMs: Date.now() - startedAt, counts },
          ...(failRoute ? {} : { value }),
        };
      }
      return { check: { name: "registry-and-routes", status: "ok", durationMs: Date.now() - startedAt, counts }, value };
    } finally {
      routes.stop();
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    const reason = msg === "token-agent-spend-unpriced" ? "token-agent-spend-unpriced"
      : msg === "token-agent-team-mismatch" ? "team-mismatch"
      : msg === "token-agent-spec-refused" ? "agent-spec-refused"
      : msg === "token-agent-no-healthy-model-route" ? "no-healthy-model-route"
      : "setting-invalid";
    return { check: { name: "registry-and-routes", status: "fail", reason, ...failureFields(error), durationMs: Date.now() - startedAt } };
  }
}
