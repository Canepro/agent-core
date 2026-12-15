import "../telemetry.ts";
import "../console-sink.ts";
import { skillDocuments } from "../admin/skill-documents.ts";
import { addedSkillsDir } from "../admin/skill-files.ts";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import type { Secret } from "../secrets/types.ts";
import { relayPersonKey, relaySigner, relayVerifier, sameToken, sealedFile, sealedPrivateKey, tokenEquality } from "../consumers/rocketchat-token.ts";
import { classifyError } from "../failures.ts";
import { refusalFields } from "../setting-error.ts";
import { ledgerSweeper, postgresLedger } from "../ledger.ts";
import { lessonsSweeper } from "../lessons.ts";
import { postgresQuestionLog } from "../limits.ts";
import { writeLog } from "../log-line.ts";
import { memorySweeper, type Turns } from "../memory.ts";
import { createSeatSourceConsumer, seatSourceExecutor } from "../consumers/seat-source.ts";
import { createPageReadBudget, pageReadsPerMinute } from "../seats/read-budget.ts";
import { pageReportTimeoutMs } from "../seats/transport.ts";
import { connectorRuntime, DEFAULT_RELIST_MINUTES } from "../connectors/runtime.ts";
import { watchServiceAddresses } from "../service-addresses.ts";
import { closedConnectionFence } from "../connections/profile.ts";
import { qualifiedModel, routeCredential } from "../config.ts";
import { type CatalogueRoute, singleRouteCatalogue } from "../model-catalogue.ts";
import { readTokenUsage, settleAll } from "../usage.ts";
import { acquireOwnership } from "../ownership.ts";
import { ADMIN_TOKEN_FILE_PREFIX, adminAgents, type AdminAgents } from "../admin/agent-documents.ts";
import { agentTokens, agentTokensDir } from "../admin/agent-token.ts";
import { bootstrapAdminState } from "../admin/bootstrap.ts";
import { type FileHoldReason, fileRoomHolds, otherOwners, withAdminOwners } from "../admin/owners.ts";
import { reconcileRooms, roomCeilingSpec, roomDocument } from "../admin/room-ceiling.ts";
import { pageUpdate, roomWarnings } from "./room-warnings.ts";
import { adminCoordinator, type Coordinator, readGood } from "../admin/coordinator.ts";
import { admitAdminRoutes, adminRouteSettings, checkAdminRoutes, joinAdminRoutes } from "../admin/admin-routes.ts";
import { documentStops, importVotesRetention, ROUTES_DOCUMENT, routesDocumentSpec, routesThroughCoordinator, votesRetentionDocumentSpec, withAdminHealth } from "../admin/engine-documents.ts";
import { adminBinding, adminLimits, createAdminApp, listenAdmin } from "../admin/http.ts";
import { adminKeys, adminMode } from "../admin/secrets.ts";
import { adminRoutePrivateRanges } from "../admin/destination.ts";
import { modelLists } from "../admin/model-list.ts";
import { type KeyCustody, loadProviderKeys, readProviderKey, ROUTES_ADMIN_DOCUMENT, routesAdminDocumentSpec } from "../admin/providers.ts";
import { providerBases } from "../model-destinations.ts";
import type { ZoneSource } from "../admin/connectors-view.ts";
import type { SkillsSource } from "../admin/skills-view.ts";
import { tokenCache } from "../admin/tokens.ts";
import { readAdminAppSecret, readAdminRootToken } from "../consumers/admin-token.ts";
import { personalMaxDays, personalSweepLimits, personalTokenSweeper } from "../connectors/personal-tokens.ts";
import { hostCredentials } from "../secrets/registered.ts";
import { personalSignIn, signInSettings } from "../connectors/personal-signin.ts";
import { registeredPolicies } from "../connectors/registry.ts";
import { loadStartup } from "../startup.ts";
import { maxPngBytes, rpcDeadlineMs } from "../sandbox-runner/protocol.ts";
import { rpcClient } from "../sandbox-runner/rpc-client.ts";
import { browserRunner } from "../workspace/browser.ts";
import { internetPending } from "../workspace/command-off.ts";
import { CustodyRefusal, engineStartupFence } from "../workspace/run-fence.ts";
import { RunCustody } from "../workspace/run-quarantine.ts";
import { approvalCardMaxBytes, approvalExpiryHours, commandSettings, connectorActions, workspaceSettings } from "../workspace/config.ts";
import { approvalSweeper, workspaceSweeper } from "../workspace/sweep.ts";
import { workspaceNames } from "../workspace/workspace.ts";
import { postgresVoteLog, votesSweeper } from "../votes.ts";
import { isToolName, requireSettings, type ToolName, toolNames } from "../tools/catalogue.ts";
import { sourceCaches } from "../tools/index.ts";
import { selfToolNames } from "../tools/self.ts";
import { postgresTokenUsage, todayAggregateSpend, todaySpendRows, type RouteCalls, type SpendBook } from "./accounting.ts";
import { slots } from "./admission.ts";
import { hostAdmissions } from "./admitted-entries.ts";
import { startAgentTables, startEngineTables } from "./engine-tables.ts";
import type { TokenConnectors } from "./connectors.ts";
import { personKeySecret, registerHostCredentials, rocketChatUrl } from "./custody.ts";
import { hostHealth, type HostParts, type ReloadOutcome, tokenHost } from "./host.ts";
import { dispatchHost, entryCheckIngress, registryRequest, relayIngress, relayVersions, reloadIngress, type RoutesReloadReply, routesThenRegistry, usageIngress } from "./ingress.ts";
import { keyReadGraceSeconds, keyReadSeconds } from "./key-ceiling.ts";
import { notePersonalSweepFailures, applyPendingSnapshot, applySpendSnapshot, createEngineMetrics, liveReading, metricsBinding, metricsPendingGeneration, metricsReconcileLog, metricsSpendGeneration, releaseEngineMetrics, startMetricsReconcile, useEngineMetrics } from "./metrics.ts";
import { defaultRegistryTools, type HostEntry, parseRegistry, type Registry, roomCeilingEnv, RoomSettingError, startFile, tokenMemoryRetention } from "./model.ts";
import { admitRouteNames, healthyAtStart, type HeldKey, modelRouteSet, routeChangeReaches, RouteStartRefusal, routePlans, routesReloader } from "./model-routes.ts";
import { agentOffer, browserCeiling, commandCeiling } from "./page-report.ts";
import { type EntryCheck, pageRegistrySource } from "./page-source.ts";
import { tokenMemoryThread } from "./presence.ts";
import { relayNotifyUrl } from "./relay-notify.ts";
import { askerRoles, missingRolesPolicy, type RelayRoleLookup, relayRoleLookup, relayRolesUrl } from "./relay-roles.ts";
import { verifiedVersions } from "./room-read.ts";
import { agentIds } from "./agent-ids.ts";
import { agentState, fileTokenPaths } from "./agent-state.ts";
import { allowedBotRoles, assertDynamicBudgets, createClaimGate, DEFAULT_MAX_MODEL_ROUTES, DEFAULT_MAX_PLACES, HARD_MAX_PLACES, operatorMaxAgents, operatorMaxFreeSeats, operatorMaxModelRoutes, type PeerSnapshot, placeAdmission, selectFileEntries, selectFreeSeats, strictWhole } from "./places.ts";
import { fileRegistrySource, hostSnapshot, joinAdminAgents, type RegistrySource } from "./registry-source.ts";
import { qualityRecorder, qualitySweeper } from "./quality-store.ts";
import { tokenCapabilities } from "./runner.ts";
import { agentSpec, engineSkills, fixedRefusal, routeRefusal, type SpecSettings, specRefusal, tokenAgentTools } from "./spec.ts";
import { skillUnion } from "../team.ts";
import { identifier } from "./state.ts";
import { createStatusHandler } from "./status.ts";
import { tokenClaims } from "./token-claim.ts";

// Token agents through their bot tokens, many in one process: the dedicated
// engine's team, model, tools, memory and checks, with each agent's presence
// in place of the app seat (host.ts). The same settings as the dedicated
// engine (service/startup.ts), plus the TOKEN_AGENT_* ones below: the agents
// from TOKEN_AGENT_REGISTRY's JSON file, or one from TOKEN_AGENT_RECORD and
// TOKEN_AGENT_TOKEN_FILE. Secrets come only from 0600 files. SIGHUP, or a
// POST /reload signed with the relay secret, reads that JSON again and
// applies it whole or not at all (host.ts); SIGTERM and SIGINT stop every
// agent, drain their answers and store their token state before the lock
// goes and the process exits, with 3 when every agent needs a new token.
// With TOKEN_AGENT_PAGE_URL set, the Agents page decides what each agent in
// that JSON is and whether it runs (page-source.ts): read whole at start and
// on a POST /reload, then as reports hint and a slow sweep comes round, at
// most TOKEN_AGENT_PAGE_READS_PER_MINUTE (6 to 180, 60) page reads a minute
// with the claim listing (seats/read-budget.ts), with the engine
// bearer from TOKEN_AGENT_PAGE_TOKEN_FILE as TOKEN_AGENT_PAGE_ENGINE_ID of
// workspace TOKEN_AGENT_PAGE_WORKSPACE_ID, and the host reports back every
// TOKEN_AGENT_PAGE_REPORT_MS (30000) and after each change the source applies,
// each report and connector definition write waiting up to
// TOKEN_AGENT_PAGE_REPORT_TIMEOUT_MS (1000 to 60000, 10000) while reads keep 2 s. The host then
// runs until it is stopped, with or without an agent running. With
// TOKEN_AGENT_CONNECTORS_FILE naming the operator's connector registry (the
// file `agent-core connector` writes), an agent may run the read-only MCP
// tools approved there (connectors.ts); their credentials are `file:`
// references in TOKEN_AGENT_CONNECTOR_SECRETS_DIR or `env:` ones under
// AGENT_CORE_CONNECTOR_SECRET_, and approved connectors are listed again every
// TOKEN_AGENT_CONNECTOR_RELIST_MINUTES (15). Unset, no connector tool runs.
// TOKEN_AGENT_CONNECTOR_ACTIONS (`false` by default; ADR 0072 P3) set to
// `true` opens every listed connector tool at its live class: `free-read`
// runs without a card, and `routine`, `ask` and `ask-once` pause on an
// approval card through the relay app (TOKEN_AGENT_RELAY_UPDATE_URL and
// TOKEN_AGENT_RELAY_APP_ID, required then), with or without a workspace
// root, its expiry TOKEN_AGENT_APPROVAL_EXPIRY_HOURS and its argument block
// at most TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES (1024 to 4000, 3072).
// With TOKEN_AGENT_WORKSPACE_ROOT (an absolute, non-symlink directory this
// user owns and only it can write, which also needs
// TOKEN_AGENT_RELAY_UPDATE_URL and TOKEN_AGENT_RELAY_APP_ID), each agent that
// ticks Files (`workspace_files`, off by default) gets per-thread files, a
// folder per room and approval cards (ADR 0070, workspace/config.ts):
// TOKEN_AGENT_APPROVAL_EXPIRY_HOURS (1 to 720, 24, and never longer than the
// memory retention), TOKEN_AGENT_WORKSPACE_MAX_MB (1 to 10240, 500, for each
// room's folder and thread files together), TOKEN_AGENT_WORKSPACE_MAX_READ_MB
// (1 to 100, 10, the most one read takes in) and
// TOKEN_AGENT_WORKSPACE_RETENTION_DAYS (1 to 3650, 30) bound them;
// TOKEN_AGENT_APPROVAL_PREVIEW_BYTES (100 to 4000, 1500) is how much of a
// save a card shows, and half that for each side of an edit;
// TOKEN_AGENT_WORKSPACE_MAX_INODES (100 to 1000000, 10000) caps the files and
// folders of each room. With a workspace root and TOKEN_AGENT_SANDBOX_URL
// (`unix:/path` or `http://host[:port]`, set by the operator only, never by a
// request) and TOKEN_AGENT_SANDBOX_SECRET_FILE, an agent whose approvalPolicy
// turns `computer` on runs commands in a box through the separate
// sandbox-runner (ADR 0071, sandbox-runner/main.ts), each for at most
// TOKEN_AGENT_COMMAND_TIMEOUT_SECONDS (1 to 300, 30), its output cut at
// TOKEN_AGENT_COMMAND_MAX_OUTPUT_BYTES (4096 to 524288, 65536) per stream.
// With TOKEN_AGENT_KEY_READ_SECONDS set, the host reads the OpenRouter key's
// own limit at start and on that timer, and no answer is held while the key
// does not qualify under the host's day budget (key-ceiling.ts). The optional
// TOKEN_AGENT_KEY_READ_GRACE_SECONDS (0 to 300, 30 by default, 0 for none)
// keeps the key open across transient /key transport or 5xx failures for
// that long after a good read, while local holds and charges keep counting;
// grace is measured from the last good read, so any non-zero grace must be at
// least twice (and in practice several times) TOKEN_AGENT_KEY_READ_SECONDS
// (or 0 to pause at once). The key read applies only to a route on OpenRouter's own address; on any other
// route (Groq, OpenAI, an operator's URL) the setting is logged as skipped (token-agent-key-ceiling-skipped) and
// the day spend in Postgres alone holds answers to their caps (routes.ts keyCeilingPlan); the grace is then only
// checked for its own form, never against the read interval it would not use. A key file
// (AGENT_CORE_MODEL_API_KEY_FILE) is read again when it changes on that timer and on each reload, whatever the
// route's state, so a replaced key is in use with no model call and no restart (route-health.ts routeKeyRefresh).
// The model route's class and cap (config.ts, R1) are checked before the lock: a priced route needs its own
// AGENT_CORE_MODEL_DAILY_CAP_USD or the host's day budget (model-route-cap-required). A model call the provider
// answers 401 (or 403 confirmed by the route's unpaid probe) makes the route unavailable until that probe answers
// 200 again (route-health.ts); /healthz shows each route's state, and so does the Agents page: a route down, or
// paused by the key ceiling, leaves its catalogue and no seat ready until it is back (page-report.ts). On an
// unmetered route each provider request takes its own call under the day call cap before it is sent (accounting.ts).
// With TOKEN_AGENT_METRICS_PORT set to a whole port from 1024 to 65535, and not the same as TOKEN_AGENT_PORT, the
// host opens a second listener for GET /metrics on TOKEN_AGENT_METRICS_HOST (127.0.0.1 when unset). Unset or empty,
// that listener stays closed and TOKEN_AGENT_PORT does not serve /metrics. A port or host that fails those checks
// stops the start at configuration with setting-invalid: TOKEN_AGENT_METRICS_PORT or TOKEN_AGENT_METRICS_HOST, and
// the log line carries no setting value.
// With TOKEN_AGENT_MODEL_ROUTES_FILE (or the inline TOKEN_AGENT_MODEL_ROUTES) instead of the AGENT_CORE_MODEL_*
// settings, the host serves every route that document lists (model-catalogue.ts, model-routes.ts), each agent on the
// one its model names and never another. A route whose key file cannot be read starts unavailable alone
// (route-key-unreadable), and the start stops only when no route can (token-agent-no-healthy-model-route); with every
// route down later the host keeps running and /healthz answers 503 until one is back. A SIGHUP or a signed POST
// /reload reads the document again, applies it whole or not at all, and rebuilds or stops only the agents of the
// routes it changed. Every key file is checked every 30 seconds with a stat, so a rotated key is in use with no
// signal. POST /v1/usage, signed like /relay, answers the model usage once queued count writes settle.
// TOKEN_AGENT_RC_URL is https unless TOKEN_AGENT_RC_PLAIN_HTTP names its exact
// origin, and the optional TOKEN_AGENT_PERSON_KEY_FILE keeps the key that
// names a person in the question log and votes apart from the relay secret
// (custody.ts).
// With TOKEN_AGENT_CLAIMED_TOKENS_DIR set as well (Option B-plus, throwaway),
// the page hands each page agent's bot token over once (token-claim.ts),
// sealed to the RSA key in TOKEN_AGENT_CLAIM_PRIVATE_KEY_FILE (0600 PKCS#8
// PEM; 3072 bits at least, 4096 recommended, as RSA-OAEP leaves a 3072-bit key one byte to spare for the largest payload):
// it rests in that directory (0700, this user's) as `<seatId>.token`,
// and the agent runs with no entry in TOKEN_AGENT_REGISTRY, which may then be
// left unset (or carry `{ "agents": [], "freeSeats": [...] }`, read once at
// startup to advertise unclaimed seats).
// An asker's roles, which a bot token's users.info leaves out, come from the
// relay's signed POST /asker-roles (relay-roles.ts): TOKEN_AGENT_RELAY_ROLES_URL
// on the update and notify URLs' origin, else beside /update or /notify. With
// no relay URL at all, TOKEN_AGENT_MISSING_ROLES_POLICY says what happens
// instead: allow-without-roles (the default, logged as a warning) or refuse.

const log = (line: Record<string, unknown>): void => { writeLog(line); };
const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`setting-missing: ${name}`);
  return value;
};
const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const readRegistry = (): unknown => process.env["TOKEN_AGENT_REGISTRY"] === undefined
  ? { agents: [{ agent: json(env("TOKEN_AGENT_RECORD")), tokenFile: env("TOKEN_AGENT_TOKEN_FILE") }] }
  : json(env("TOKEN_AGENT_REGISTRY"));
const number = (name: string, fallback: number): number => {
  const value = Number(process.env[name] ?? String(fallback));
  if (!Number.isSafeInteger(value) || value < 100) throw new Error(`setting-invalid: ${name}`);
  return value;
};
const pageUrl = process.env["TOKEN_AGENT_PAGE_URL"];
const claimsDir = process.env["TOKEN_AGENT_CLAIMED_TOKENS_DIR"];
const claiming = claimsDir !== undefined && claimsDir !== "";
const connectorsFile = process.env["TOKEN_AGENT_CONNECTORS_FILE"];
/**
 * What the start logs of a route: its provider, model id and data-policy class (ADR 0067), or on OpenRouter's own
 * address, where no class is declared, OpenRouter's own policy settings. Never its key, key file or address.
 */
const routeStart = ({ model }: CatalogueRoute): Record<string, unknown> => {
  const policy = model.dataPolicy;
  return {
    provider: model.provider, model: model.id,
    ...(policy === undefined ? { dataPolicy: "none" }
      : policy.class !== undefined || !("zdr" in policy) ? { dataPolicy: policy.class ?? "none" }
      : { dataPolicy: "openrouter", dataCollection: policy.dataCollection, zdr: policy.zdr }),
  };
};
const relistMinutes = (): number => {
  const value = Number(process.env["TOKEN_AGENT_CONNECTOR_RELIST_MINUTES"] ?? String(DEFAULT_RELIST_MINUTES));
  if (!Number.isSafeInteger(value) || value < 1 || value > 1440) throw new Error("setting-invalid: TOKEN_AGENT_CONNECTOR_RELIST_MINUTES");
  return value;
};
let step = "configuration";
let stopReconcile: (() => void) | undefined;
let closeMetrics: (() => Promise<void>) | undefined;
let closeHttp: (() => Promise<void>) | undefined;
let closeAdmin: (() => Promise<void>) | undefined;
let stopAdminTokens: (() => void) | undefined;
/** The admin-change coordinator, in an admin mode once it has started (below); the admin listener's /state routes use it. */
let coordinator: Coordinator | undefined;
/** The relay's live role lookup and each agent's bot user id, for the admin listener once the engine knows them. */
let actorRoles: RelayRoleLookup | undefined;
let botUserIds: () => ReadonlyMap<string, string> = () => new Map();
/** What this host offers an agent now (page-report.ts agentOffer), for the admin listener once the host has its agents. */
let skillsNow: (() => SkillsSource) | undefined;
let offerNow: (() => ReturnType<typeof agentOffer>) | undefined;
try {
  const metricsBind = metricsBinding(process.env);
  const metrics = metricsBind === undefined ? undefined : createEngineMetrics();
  if (metrics !== undefined) useEngineMetrics(metrics);
  const envRooms = roomCeilingEnv(process.env);
  const file = fileRegistrySource(readRegistry, { envRooms });
  const keySeconds = keyReadSeconds(process.env["TOKEN_AGENT_KEY_READ_SECONDS"]);
  // Its form now; its tie to the read interval only once the route is known to read OpenRouter's key (keyPlan below).
  const keyGraceSetting = process.env["TOKEN_AGENT_KEY_READ_GRACE_SECONDS"];
  keyReadGraceSeconds(keyGraceSetting);
  const rcUrl = rocketChatUrl(process.env);
  const rolesPolicy = missingRolesPolicy(process.env["TOKEN_AGENT_MISSING_ROLES_POLICY"]);
  const { config, team, skills, release, changelog, teamPinned } = await loadStartup((name) => { step = name; }, log);
  // ADR 0079: undefined in file-only mode; otherwise the KEK and the credential fingerprint key, never the bearer token.
  step = "configuration";
  const admin = adminKeys(process.env, connectorsFile);
  // The admin listener (admin/http.ts): off unless an admin mode and TOKEN_AGENT_ADMIN_PORT are both set. Its root
  // token is required then; the relay app's admin secret is optional, and without it Class 2 is refused.
  const adminBind = adminBinding(process.env, adminMode(process.env));
  const appSecretFile = process.env["TOKEN_AGENT_ADMIN_APP_SECRET_FILE"] ?? "";
  // The model providers an administrator adds: their addresses fenced with the operator's private ranges, their keys
  // sealed only, so a host without a KEK refuses every key write (admin/providers.ts).
  const adminRanges = admin === undefined ? [] : adminRoutePrivateRanges(process.env);
  const providerCustody: KeyCustody | undefined = admin?.keyring === undefined ? undefined
    : { schema: process.env["TOKEN_AGENT_SCHEMA"] ?? "agent_memory", ring: admin.keyring, fingerprint: admin.fingerprint.key };
  // The administrator's routes on those providers (admin/admin-routes.ts): their default caps and the host's day bound
  // across all of them; a malformed setting stops the start here.
  const adminRouteSet = admin === undefined ? undefined : adminRouteSettings(process.env);
  const maxModelRoutes = operatorMaxModelRoutes(process.env["TOKEN_AGENT_MAX_MODEL_ROUTES"]);
  // The coordinator the admin routes are read from once it exists, before it publishes anything at start.
  let adminDocuments: Coordinator | undefined;
  const adminCredentials = adminBind === undefined ? undefined
    : { rootDigest: readAdminRootToken(env("TOKEN_AGENT_ADMIN_TOKEN_FILE")), appKey: appSecretFile === "" ? undefined : readAdminAppSecret(appSecretFile), limits: adminLimits(process.env) };
  // The admin app secret must not be the relay secret: the relay app holds both, and one leaked value would then sign
  // both doors. Checked by digest before the listener opens.
  if (adminCredentials?.appKey?.sameAs(sealedFile(env("TOKEN_AGENT_RELAY_SECRET_FILE"), "token-relay")) === true) throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_APP_SECRET_FILE");
  const workspace = workspaceSettings(process.env, config.memoryRetentionDays);
  // Commands in a box (ADR 0071): off unless the runner is set, and only with a workspace root (config.ts).
  const commandsSet = commandSettings(process.env, workspace);
  const commandsClient = commandsSet && rpcClient(commandsSet.target, commandsSet.keys, rpcDeadlineMs(commandsSet.timeoutSeconds, commandsSet.ioMode), 12 * commandsSet.maxOutputBytes + 4096);
  // `pvc` mode (ADR 0080): the runs in flight and the rooms paused until their box is confirmed stopped.
  const custody = commandsSet !== undefined && commandsClient !== undefined && workspace !== undefined && commandsSet.ioMode === "pvc" ? new RunCustody(commandsClient, workspace, log) : undefined;
  const commands = commandsSet && commandsClient && { settings: commandsSet, client: commandsClient, custody };
  if (custody !== undefined && workspace !== undefined) {
    // Before anything is served: the runs' folder checked, every run fenced, and each room a box had claimed paused
    // again until the runner settles it. A tree it does not know stops the start (run-fence.ts).
    step = "run custody";
    custody.resume(workspace.root, await engineStartupFence(workspace.root));
  }
  // The offline browser (ADR 0071 section 5) rides the same runner, its answers sized for one base64 viewport PNG, and
  // is listed only while the runner's signed doctor says it renders pages.
  const browser = commandsSet && workspace ? browserRunner(rpcClient(commandsSet.target, commandsSet.keys, (commandsSet.timeoutSeconds + 25) * 1000, Math.ceil(maxPngBytes / 3) * 4 + 4096), log) : undefined;
  // Connector cards (ADR 0072 P3): off by default; on, the card expiry is read whether or not files are on.
  const actionsOn = connectorActions(process.env);
  // The personal-token sweep's breaker (personal-tokens.ts): an invalid value stops startup here.
  const sweepLimits = personalSweepLimits(process.env);
  const maxDays = personalMaxDays(process.env);
  const shareMinutes = strictWhole(process.env["TOKEN_AGENT_PERSONAL_SHARE_MINUTES"], "TOKEN_AGENT_PERSONAL_SHARE_MINUTES", 0, 1440, 60);
  // Personal sign-in (personal-signin.ts): on with TOKEN_AGENT_OAUTH_REDIRECT_URL, which needs the admin keyring to seal
  // its states and tokens, the connector registry, and the relay app for the confirm page and the card's changes.
  const signInSet = signInSettings(process.env);
  const connectorCards = actionsOn ? { expiryHours: approvalExpiryHours(process.env, config.memoryRetentionDays), cardMaxBytes: approvalCardMaxBytes(process.env) } : undefined;
  const cardHours = workspace?.expiryHours ?? connectorCards?.expiryHours ?? 24;
  if (signInSet !== undefined && (admin?.keyring === undefined || connectorsFile === undefined || connectorsFile === "" || (process.env["TOKEN_AGENT_RELAY_UPDATE_URL"] ?? "") === "" || (process.env["TOKEN_AGENT_RELAY_APP_ID"] ?? "") === ""))
    throw new Error("setting-invalid: TOKEN_AGENT_OAUTH_REDIRECT_URL");
  step = "model routes";
  // The routes document, or the single route as one (model-catalogue.ts); a route whose key could not be read is
  // logged and kept unavailable, and the start stops only when no route has a key.
  const routesDocument = config.modelRoutes;
  const multi = routesDocument !== undefined;
  const singleId = qualifiedModel(config.model.provider, config.model.id);
  const catalogue = routesDocument?.catalogue ?? singleRouteCatalogue(config.model, config.usage.prices[singleId]);
  const keys: ReadonlyMap<string, HeldKey> = routesDocument?.keys ?? new Map([[singleId, { credential: routeCredential(config.model), stamp: config.model.keyFile }]]);
  step = "secrets";
  registerHostCredentials(config);
  // No route's provider or model id may hold a key read above, any route's: refused before any line names a route.
  step = "model routes";
  const hostValues = hostCredentials(config);
  admitRouteNames(catalogue, keys.values(), hostValues);
  if (healthyAtStart(catalogue, keys, log) === 0) throw new RouteStartRefusal("token-agent-no-healthy-model-route");
  step = "capabilities";
  const capabilities = tokenCapabilities(team);
  // Page agents always carry a day budget; a file's agents only when it sets one. A budgeted model needs a price.
  let budgeted = pageUrl !== undefined;
  step = "connectors";
  // The agents the connectors are open to; each agent adds itself as it is built (connectors.ts).
  const connectorAgents: string[] = [];
  const githubMode = config.github.mode ?? "token";
  const secretsDir = process.env["TOKEN_AGENT_CONNECTOR_SECRETS_DIR"];
  // The engine's own services, refused inside any range a connector opens; resolved before the first connector call
  // and again at each attempt. A name that does not resolve is logged, closes those ranges and never stops the start.
  if (connectorsFile !== undefined && connectorsFile !== "") await watchServiceAddresses(process.env, log);
  const connectors: TokenConnectors | undefined = connectorsFile === undefined || connectorsFile === "" ? undefined : {
    runtime: connectorRuntime({ registryFile: connectorsFile, secrets: { dir: secretsDir === "" ? undefined : secretsDir, env: process.env }, agents: connectorAgents, log, githubMode, actions: actionsOn }),
    installationId: `token-${team.name}`, agents: connectorAgents, retentionDays: config.memoryRetentionDays, githubMode,
  };
  const relistEvery = connectors === undefined ? undefined : relistMinutes();
  if (claiming && pageUrl === undefined) throw new Error("setting-invalid: TOKEN_AGENT_CLAIMED_TOKENS_DIR");
  // Claimed agents need no file entry: with neither file setting, the file binds none and gives the host's defaults;
  // with TOKEN_AGENT_REGISTRY set alongside claims, parse it directly so `{ agents: [], freeSeats, roomCeiling }` works.
  let bindings = pageUrl === undefined ? undefined
    : claiming && process.env["TOKEN_AGENT_REGISTRY"] !== undefined ? parseRegistry(readRegistry(), envRooms)
    : claiming && process.env["TOKEN_AGENT_RECORD"] === undefined ? parseRegistry({ agents: [] }, envRooms)
    : await file.initial();
  // The file's host settings, before the lock. Who actually runs is chosen again after the place tables exist.
  // With admin agents on, it may list none, or be missing at a stock install's first start (model.ts startFile).
  const atStart = bindings === undefined ? startFile(readRegistry, admin !== undefined, process.env["TOKEN_AGENT_REGISTRY"], envRooms) : undefined;
  const earlyStatic = atStart?.registry;
  // Only check settings for tools that listed agents actually use, not unused tools in the team ceiling.
  step = "tool credentials";
  const listedTools = [...new Set(((bindings ?? earlyStatic)?.agents ?? []).flatMap((entry) =>
    (entry.profile?.tools ?? defaultRegistryTools).filter((tool): tool is ToolName => isToolName(tool) && team.tools.includes(tool)),
  ))];
  requireSettings(listedTools, config);
  step = "connectors";
  const hostBudget = (bindings ?? earlyStatic)?.host.dailyBudgetNanoUsd;
  // Every route's cap and key-read plan, before the lock: a priced route without its own day cap or the host's stops
  // here (model-route-cap-required), as does an OpenRouter key read with no ceiling.
  const plans = routePlans(catalogue, hostBudget, keySeconds);
  const keyPolled = [...plans.values()].some((plan) => plan.key.kind === "poll");
  // Grace is measured from the last good read of OpenRouter's key, so only a route that reads it needs grace to span two reads.
  const keyGraceSeconds = keyPolled ? keyReadGraceSeconds(keyGraceSetting, keySeconds) : 0;
  // The key's own limit, only on OpenRouter's own address and under a day cap it is checked against; any other route skips it.
  if (keySeconds !== undefined && !keyPolled) log({ event: "token-agent-key-ceiling-skipped", reason: "no-openrouter-route" });
  // The day spend in Postgres, set once the host holds its lock; nothing holds or sends before then.
  const spending: { book?: SpendBook & RouteCalls } = {};
  // Set once the host runs: a route whose state changed rebuilds, stops or starts only its own agents.
  let routesChanged: (affected: ReadonlySet<string>) => void = () => undefined;
  // Set once by a stop or a lost lock, never cleared: from then on no route reload reaches the agents.
  let closing = false;
  // Read through a call: a stop can land during any await, which narrowing cannot see.
  const isClosing = (): boolean => closing;
  const routes = modelRouteSet({
    team: team.name, usage: config.usage, catalogue, keys, hostCredentials: hostValues, hostBudget, keySeconds, keyGraceSeconds, env: process.env, fetch, log,
    book: () => { if (spending.book === undefined) throw new Error("spend-unavailable"); return spending.book; },
    changed: (affected) => { routesChanged(affected); },
  });
  step = "connectors";
  // Agent files need the workspace volume and the relay app, whose buttons decide their cards, as host.ts builds them:
  // only then may an agent tick Files (spec.ts), and only then does the Agents page offer it (page-report.ts).
  const relayUpdateUrl = process.env["TOKEN_AGENT_RELAY_UPDATE_URL"];
  const relayAppId = process.env["TOKEN_AGENT_RELAY_APP_ID"];
  const filesEnabled = workspace !== undefined && relayUpdateUrl !== undefined && relayUpdateUrl !== "" && relayAppId !== undefined;
  // Commands need a sandbox runner too, read once here: the page offers them only then (ADR 0082).
  const commandsEnabled = filesEnabled && commands !== undefined;
  const settings: SpecSettings = { team, config, priced: (choice) => !budgeted || routes.priced(choice), connectors, routes, filesEnabled, internet: commandsSet?.internet, commandsEnabled, browserRunner: browser };
  // What the engine admitted of each entry (admitted-entries.ts): every check of an entry asks it, the page source's
  // own for the version it read, the host's for the entry it runs.
  const admissions = hostAdmissions(connectors?.runtime);
  const refusal = (entry: HostEntry) => specRefusal(entry, settings, admissions.for(entry));
  const page = pageUrl === undefined ? undefined : { workspaceUrl: pageUrl, boundWorkspaceOrigin: new URL(pageUrl).origin, engineId: env("TOKEN_AGENT_PAGE_ENGINE_ID"), token: sealedFile(env("TOKEN_AGENT_PAGE_TOKEN_FILE"), "token-agent-page") };
  // One budget for every page read: the heads, their records and the claim listing pause together on a 429.
  const reads = createPageReadBudget({ readsPerMinute: pageReadsPerMinute(process.env["TOKEN_AGENT_PAGE_READS_PER_MINUTE"]), log });
  // Reads stay at 2 s; the page report and connector definition writes wait this long (10 s unless set).
  const reportTimeoutMs = pageReportTimeoutMs(process.env["TOKEN_AGENT_PAGE_REPORT_TIMEOUT_MS"]);
  // The lock, the pool and the place tables come before the first claim or report. A second fence after
  // host.build covers the per-agent tables created there. Static config was already checked above.
  step = "ownership";
  const schema = process.env["TOKEN_AGENT_SCHEMA"] ?? "agent_memory";
  identifier(schema);
  let ownerLockHeld = false;
  const owner = await acquireOwnership({ database: config.database, team: team.name, schema, settings: config.ownership, log });
  ownerLockHeld = true;
  step = "database";
  const pool = new pg.Pool({ ...config.database, max: 10, idleTimeoutMillis: 30_000, options: owner.sessionOptions("service") });
  pool.on("error", (error) => { log({ event: "database-client-error", ...classifyError(error).log }); });
  const storage = new PostgresStore({ id: "agent-core-token", pool, schemaName: schema });
  await storage.init();
  // The engine's tables the registry and admin layer need, made or upgraded before the fence (engine-tables.ts).
  const { store, actions, shares, places, adminStore, qualityStore, taint, lessonsStore } = await startEngineTables(pool, schema, config.lessons);
  // The id ledger, on in every mode (ADR 0079 section 3): an agent id is used once, across restarts. Its table is made
  // with the place tables in startEngineTables.
  // A file agent's own token inside the claim folder is neither a page claim's mark nor swept (agent-state.ts, token-claim.ts).
  const fileTokens = fileTokenPaths(bindings?.agents ?? []);
  const ids = agentIds(pool, schema, agentState(pool, schema, { root: workspace?.root, claimsDir: claimsDir === undefined || claimsDir === "" ? undefined : resolve(claimsDir), fileTokens }));
  // No registry file: refused once a file agent ran here, whose agents a missing file would otherwise retire. The
  // ledger needs the lock and its tables, so this is the first point it can be read: before the admin layer loads,
  // its state is bootstrapped or its listener opens.
  step = "agent ids";
  if (atStart?.missing !== undefined && !await ids.fileless()) throw atStart.missing;
  step = "database";
  // Admin agents (ADR 0079 amendment): in an admin mode, the agent documents, joined into the registry the host runs
  // through the one owner resolver (admin/owners.ts). Every token the host reads is kept as an equality value, so an
  // agent's retirement waits as `token-shared` while another live or held entry holds the same credential.
  const equalities = new Map<string, Buffer>();
  let fileHeld: () => ReadonlyMap<string, { reason: FileHoldReason; entry: HostEntry }> = () => new Map();
  let hostEntries: () => readonly HostEntry[] = () => [];
  let zoneSource: () => ZoneSource | undefined = () => undefined;
  // A refused PUT can leave a newer row. Only the last good limit may scope the first presences.
  let limit = (bindings ?? earlyStatic)?.roomCeiling ?? (admin === undefined ? undefined
    : roomDocument((await readGood(pool, schema, "host", "room_ceiling"))?.payload).rooms);
  // A successful file swap takes effect before new agents start, even while the admin lock is being written.
  let liveFile: (() => Registry) | undefined;
  const configuredRooms = () => liveFile?.().roomCeiling;
  const roomCeiling = () => configuredRooms() ?? limit;
  const warningsFor = roomWarnings(connectors?.runtime, log);
  const roomAdvice = () => warningsFor({ agents: [...hostEntries()], freeSeats: bindings?.freeSeats ?? host.registry().freeSeats }, roomCeiling());
  const warnings = () => [...roomAdvice(), ...(source.pageUpdateRequired?.() ? [pageUpdate] : [])];
  const applyRooms = (rooms: readonly string[] | undefined) => {
    limit = rooms;
    if (coordinator !== undefined || admin === undefined) warnings();
  };
  const reloadRooms = async (rooms: readonly string[] | undefined) => {
    if (coordinator !== undefined) return reconcileRooms(coordinator, rooms);
    applyRooms(rooms);
    return true;
  };
  const sharesToken = (agentId: string): boolean => {
    const mine = equalities.get(agentId);
    if (mine === undefined) return false;
    const others = hostEntries().filter((entry) => entry.agent.agentId !== agentId).map((entry) => equalities.get(entry.agent.agentId));
    for (const { entry } of fileHeld().values()) { try { others.push(tokenEquality(sealedFile(entry.tokenFile, `token-agent:${entry.agent.agentId}`))); } catch { /* unreadable: holds nothing */ } }
    return others.some((one) => one !== undefined && sameToken(one, mine));
  };
  // The operator's file as last read, whole: its entries and free seats own their ids and bots whether they run or not.
  let lastFile: Registry | undefined;
  const declaredFile = (): Registry | undefined => {
    try { lastFile = parseRegistry(readRegistry(), envRooms); } catch { /* unset or mid-edit: the last good read stands */ }
    return lastFile;
  };
  const skillsDir = process.env["AGENT_CORE_SKILLS_DIR"];
  const adminSecretDirs = ["TOKEN_AGENT_ADMIN_TOKEN_FILE", "TOKEN_AGENT_ADMIN_KEK_FILE"].map((name) => process.env[name]).filter((file): file is string => file !== undefined && file !== "").map((file) => dirname(resolve(file)));
  const addedDir = admin === undefined ? undefined : addedSkillsDir(process.env["TOKEN_AGENT_SKILLS_ADDED_DIR"], workspace?.root,
    [config.skillsDir, claimsDir, secretsDir, ...adminSecretDirs]);
  const packages = admin === undefined ? undefined : skillDocuments(addedDir, skillUnion(team.skills), config.skillsRequireStatedNeeds);
  const skillSpecs = await packages?.load(pool, schema) ?? [];
  settings.packages = packages;
  const agentTokenDir = admin === undefined ? undefined : agentTokensDir(process.env, [claimsDir, secretsDir, ...adminSecretDirs, workspace?.root, skillsDir, addedDir]);
  // One owner of admission under the operator's ceiling, shared by admin creates and page claims (places.ts).
  const admission = placeAdmission(operatorMaxAgents(process.env["TOKEN_AGENT_MAX_AGENTS"], pageUrl !== undefined) ?? HARD_MAX_PLACES);
  const fromFile = (entry: HostEntry): boolean => bindings === undefined || bindings.agents.some((one) => one.agent.agentId === entry.agent.agentId);
  const browserEnabled = (): boolean => source.browserEnabled?.() ?? browserCeiling({ bindings: host.registry(), commandsEnabled }) === "allow";
  const commandsAllowed = (): boolean => source.commandsAllowed?.() ?? commandCeiling({ bindings: host.registry(), commandsEnabled }) !== "off";
  const agentsAdmin: AdminAgents | undefined = admin === undefined ? undefined : adminAgents({
    db: pool, store: adminStore, settings, admissions, ids, places, log, sharesToken,
    tokens: agentTokens({ schema, keys: admin, rcUrl, fetch, allowedBotRoles: allowedBotRoles(process.env["TOKEN_AGENT_ALLOWED_BOT_ROLES"]),
      dir: agentTokenDir }),
    owners: () => {
      return otherOwners({ declared: declaredFile(), running: hostEntries().filter((entry) => !entry.tokenFile.startsWith(ADMIN_TOKEN_FILE_PREFIX)), held: fileHeld(), fromFile });
    },
    admission, roomCeiling, freeSeats: () => declaredFile()?.freeSeats ?? [],
    offer: () => offerNow?.(), browserEnabled, commandsAllowed,
  });
  await agentsAdmin?.load();
  const ownedIds = agentsAdmin === undefined ? ids : withAdminOwners(ids, agentsAdmin.reservations, agentsAdmin.auditHold);
  const fileRooms = (entry: HostEntry) => {
    if (entry.tokenFile.startsWith(ADMIN_TOKEN_FILE_PREFIX)) return undefined;
    return source.fileRooms === undefined ? entry.agent.roomScope.roomIds : source.fileRooms(entry.agent.agentId);
  };
  const roomHolds = fileRoomHolds(fileRooms, (agentId, held) => {
    agentsAdmin?.auditHold(agentId, held ? "room-not-allowed" : undefined);
    if (held) log({ event: "token-agent-file-entry-held", agentId, reason: "room-not-allowed" });
  });
  fileHeld = () => new Map([...("heldNow" in ownedIds ? ownedIds.heldNow() : []), ...roomHolds.current()]);
  // A page snapshot carries no file settings. A file-only reload without a list removes the limit.
  const scopeFile = (registry: Registry) => roomHolds.prepare(registry,
    registry.roomCeiling ?? (admin !== undefined || bindings !== undefined ? limit : undefined));
  await owner.fence();
  const quality = qualityRecorder(qualityStore, log);
  if (admin !== undefined) {
    step = "admin state";
    await bootstrapAdminState(adminStore, admin, { dir: secretsDir === "" ? undefined : secretsDir, env: process.env }, agentTokenDir);
    // The admin listener opens here, after the owner lock, the fence and the admin state's bootstrap, and so after the
    // model-route and room-limit checks above, not before them as ADR 0079 first planned. Every route it serves
    // reads or writes the admin tables through the fenced store, which exists only once this process owns the schema;
    // opening earlier would answer from a process that may not own it, or that a failed start is about to stop. No
    // admin route can mend a failed start today: the one that could, a first model key set through the API (design
    // choice B), is a later slice, and it moves the model-route check when it lands.
    if (adminBind !== undefined && adminCredentials !== undefined) {
      step = "admin listener";
      const tokens = tokenCache(adminStore, pool, { log });
      await tokens.refresh();
      stopAdminTokens = tokens.start(log);
      const listener = await listenAdmin(createAdminApp({ mode: admin.mode, ...adminCredentials, tokens, store: adminStore, db: pool, log, coordinator: () => coordinator, actorRoles: () => actorRoles, botUserIds: () => botUserIds(),
        routes: () => routes.catalogue(), skills: () => skillsNow?.(), skillPackages: packages, offer: () => offerNow?.(), connectors: () => connectors?.runtime, zoneSource: () => zoneSource(),
        engineId: page?.engineId, roomWarnings: warnings, configuredRooms, heldByRooms: () => [...roomHolds.current().keys()],
        agents: () => coordinator === undefined ? undefined : agentsAdmin,
        lessons: lessonsStore,
        providers: {
          custody: providerCustody,
          routes: adminRouteSet === undefined ? undefined : {
            settings: adminRouteSet, maxRoutes: maxModelRoutes,
            fileRoutes: () => routesDocument === undefined ? undefined : routes.catalogue().routes.filter((route) => route.admin === undefined).length,
            // Each agent whose own model names a route, and whether that route serves it now (model-routes.ts refusal).
            agents: () => hostEntries().flatMap((entry) => {
              const model = entry.profile?.model;
              return model === undefined ? [] : [{ agentId: entry.agent.agentId, routeId: `${model.provider}/${model.id}`, live: routes.refusal(model) === undefined }];
            }),
            rejoin: async () => { if (adminDocuments !== undefined) await routeReloads.reloadAdmin(adminDocuments.current(ROUTES_ADMIN_DOCUMENT)); },
          },
          // The connector profile's denied ranges, read from the live connector fence at each check; none without connectors.
          fence: { privateRanges: adminRanges, get denyRanges() { return connectors?.runtime.policy.fence().denyRanges ?? closedConnectionFence.denyRanges; }, env: process.env, log },
          lists: modelLists({ bases: providerBases, log, key: (entry) => providerCustody === undefined ? Promise.resolve({ state: "missing" }) : readProviderKey(pool, providerCustody, entry) }),
        } }), adminBind, log);
      closeAdmin = () => listener.close();
    }
    step = "database";
  }
  // Filled once, from what ran before the ledger existed, under the lock and before any claim is read or agent listens.
  step = "agent ids";
  const fileAtStart = bindings ?? earlyStatic;
  await ids.backfill({
    fileAgents: (fileAtStart?.agents ?? []).map((entry) => ({ agentId: entry.agent.agentId, botUserId: entry.agent.userId })),
    freeSeats: fileAtStart?.freeSeats ?? [], pageHost: page !== undefined,
  });
  step = "database";
  if (bindings !== undefined) {
    const bound = await places.boundIds();
    const cap = operatorMaxAgents(process.env["TOKEN_AGENT_MAX_AGENTS"], true) ?? HARD_MAX_PLACES;
    const agents = selectFileEntries(bindings.agents, cap, bound);
    const free = selectFreeSeats(bindings.freeSeats ?? [], operatorMaxFreeSeats(process.env["TOKEN_AGENT_MAX_FREE_SEATS"]));
    if (agents.refused.length > 0 || free.refused > 0) log({ event: "token-agent-over-capacity", activePlaces: bindings.agents.length, maxPlaces: cap, source: "operator" });
    bindings = { ...bindings, agents: agents.kept, freeSeats: free.kept };
  }
  const pageOrigin = page === undefined ? undefined : new URL(page.workspaceUrl).origin;
  let peer: PeerSnapshot | undefined;
  if (page !== undefined && pageOrigin !== undefined) {
    try {
      const read = await places.readPeer(page.engineId, pageOrigin);
      if (read === "invalid") {
        log({ event: "page-report-peer-state-failed" });
        peer = undefined;
      } else peer = read;
    } catch {
      log({ event: "page-report-peer-state-failed" });
      peer = undefined;
    }
  }
  const operatorPlaces = operatorMaxAgents(process.env["TOKEN_AGENT_MAX_AGENTS"], page !== undefined);
  const operatorRoutes = operatorMaxModelRoutes(process.env["TOKEN_AGENT_MAX_MODEL_ROUTES"]);
  const peerRouteCap = { value: peer?.maxModelRoutes ?? DEFAULT_MAX_MODEL_ROUTES };
  const gate = page === undefined ? undefined : createClaimGate(places, ids, admission);
  if (claiming && bindings !== undefined) {
    const maxAgentDailyBudgetNanoUsd = assertDynamicBudgets(bindings.host);
    if (bindings.host.maxAgentDailyBudgetNanoUsd === undefined) bindings = { ...bindings, host: { ...bindings.host, maxAgentDailyBudgetNanoUsd } };
  }
  const claims = page === undefined || bindings === undefined || !claiming ? undefined : tokenClaims({
    ...page, execute: seatSourceExecutor(page), key: sealedPrivateKey(env("TOKEN_AGENT_CLAIM_PRIVATE_KEY_FILE"), "token-agent-claim-key"),
    rcUrl, fetch, dir: claimsDir, fileTokens, team: team.name, rooms: bindings.roomCeiling ?? [], host: bindings.host, reads, log,
    ...(gate === undefined ? {} : { gate }), allowedRoles: allowedBotRoles(process.env["TOKEN_AGENT_ALLOWED_BOT_ROLES"]),
    remember: (agentId) => places.remember(agentId).then(() => undefined), retired: (agentId) => places.isRetired(agentId), ids,
  });
  // A file missing at start reads as listing none for the start's own read only: a reload of a missing file is refused.
  let startRead = atStart?.missing === undefined ? undefined : { agents: [] };
  const runningFile = fileRegistrySource(() => { const raw = startRead ?? readRegistry(); startRead = undefined; return raw; }, {
    envRooms, reconcileRooms: reloadRooms, maxAgents: operatorMaxAgents(process.env["TOKEN_AGENT_MAX_AGENTS"], false) ?? DEFAULT_MAX_PLACES,
    maxFreeSeats: operatorMaxFreeSeats(process.env["TOKEN_AGENT_MAX_FREE_SEATS"]),
    boundIds: () => places.boundIds(), log, ids: ownedIds, allowEmpty: agentsAdmin !== undefined,
  });
  // Whether the runner's browser renders pages now, by its doctor's last answer; the page report and the offer both read it.
  const browserAvailable = browser === undefined ? undefined : () => browser.answered() !== false;
  const source: RegistrySource & { request(): Promise<ReloadOutcome> | undefined; reloadFromSignal?: () => Promise<ReloadOutcome> | undefined; reevaluate?: () => Promise<ReloadOutcome>; offer?: () => ReturnType<typeof agentOffer>; browserEnabled?: () => boolean; commandsAllowed?: () => boolean; pageUpdateRequired?: () => boolean; checkEntry?: (agentId: string, record: unknown, engineId: string) => Promise<EntryCheck>; pageStatus?: ReturnType<typeof pageRegistrySource>["pageStatus"] } = page === undefined || bindings === undefined ? runningFile : pageRegistrySource({
    bindings, client: createSeatSourceConsumer({ ...page, reportTimeoutMs, maxReportBytes: 1024 * 1024 }),
    warnings: roomAdvice, engineId: page.engineId, workspaceId: env("TOKEN_AGENT_PAGE_WORKSPACE_ID"), team, githubMode, connectors, connectorActions: actionsOn, filesEnabled, commandsEnabled, internet: commandsSet?.internet,
    ...(browserAvailable === undefined ? {} : { browserAvailable, browserRunner: browser }),
    modelRoutes: routes.ids, modelRouteStatus: routes.status, modelRouteSetup: routes.setup, seatRoute: (entry) => routes.routeIdOf(entry.profile?.model),
    refusal: (entry, admitted) => specRefusal(entry, settings, admitted), admissions, log, reads, claims,
    places, ids: ownedIds, ...(gate === undefined ? {} : { gate }), ...(peer === undefined ? {} : { peer }), pageOrigin,
    ...(agentsAdmin === undefined ? {} : { adminBots: () => new Map(agentsAdmin.reservations().filter((one) => !one.released).map((one) => [one.agentId, one.botUserId] as const)), adminNames: agentsAdmin.names }),
    operatorMaxPlaces: operatorPlaces, operatorMaxRoutes: operatorRoutes, dynamicPlaces: claiming, envRooms, roomCeiling, reconcileRooms: reloadRooms, admission,
    ...(process.env["TOKEN_AGENT_REGISTRY"] !== undefined ? { readBindings: readRegistry } : {}),
    ...(claimsDir === undefined || claimsDir === "" ? {} : { tokenFile: (seatId: string) => join(resolve(claimsDir), `${seatId}.token`) }),
    onPeerRoutes: (cap) => { peerRouteCap.value = cap; },
  });
  const joined = agentsAdmin === undefined ? undefined : joinAdminAgents(source, agentsAdmin);
  const initial = scopeFile(await (joined ?? source).initial());
  const registry = initial.registry;
  initial.applied();
  for (const entry of registry.agents) if (!entry.tokenFile.startsWith(ADMIN_TOKEN_FILE_PREFIX)) await places.remember(entry.agent.agentId);
  if ([...registry.agents, ...(registry.retiring ?? [])].some((entry) => entry.agent.behaviour.team !== team.name)) throw new Error("token-agent-team-mismatch");
  // Each skill the skills source serves, judged against what this engine reaches now (skill-state.ts): what loaded, at a glance.
  const skillStates = engineSkills({ ...settings,
    browserEnabled: source.browserEnabled?.() ?? browserCeiling({ bindings: registry, commandsEnabled }) === "allow",
    commandsAllowed: source.commandsAllowed?.() ?? commandCeiling({ bindings: registry, commandsEnabled }) !== "off" }, skillUnion(team.skills))
    .map((one) => ({ skill: one.skill, state: one.state }));
  log({ event: "token-agent-capabilities", agents: registry.agents.length, tools: capabilities.tools, skills: capabilities.skills.length, skillsCommit: team.skills?.commit ?? "", skillStates, routes: catalogue.routes.filter((route) => route.enabled).map(routeStart), ...(page !== undefined && { pageReadsPerMinute: reads.readsPerMinute }) });
  budgeted ||= registry.host.dailyBudgetNanoUsd !== undefined || registry.host.maxAgentDailyBudgetNanoUsd !== undefined || registry.agents.some((entry) => entry.dailyBudgetNanoUsd !== undefined);
  // Every route of a routes document is counted (priced, or charging nothing); the single route needs its price.
  if (budgeted && !multi && !routes.priced(undefined)) throw new Error("token-agent-spend-unpriced");
  step = "secrets";
  const sealToken = (entry: HostEntry): Secret => {
    const token = agentsAdmin?.token(entry.tokenFile, entry.agent.agentId, entry.agent.userId) ?? (entry.tokenFile.startsWith(ADMIN_TOKEN_FILE_PREFIX) ? undefined : sealedFile(entry.tokenFile, `token-agent:${entry.agent.agentId}`));
    if (token === undefined) throw new Error("token-agent-token-unreadable");
    equalities.set(entry.agent.agentId, tokenEquality(token));
    return token;
  };
  // Read after the lock and the place tables: a bad token file still stops the start, and each file is used once.
  const sealed = new Map([...registry.agents, ...(registry.retiring ?? [])].map((entry) => [entry.agent.agentId, sealToken(entry)]));
  const relaySecret = sealedFile(env("TOKEN_AGENT_RELAY_SECRET_FILE"), "token-relay");
  const personSecret = personKeySecret(process.env, relaySecret);
  // The relay's POST /notify: TOKEN_AGENT_RELAY_NOTIFY_URL on the update URL's origin, else beside /update, else none.
  const relayNotifyTarget = relayNotifyUrl(relayUpdateUrl, process.env["TOKEN_AGENT_RELAY_NOTIFY_URL"]);
  // The relay's POST /asker-roles: set, it is the only role source beyond users.info, and the policy never bypasses it.
  const relayRolesTarget = relayRolesUrl(relayUpdateUrl, process.env["TOKEN_AGENT_RELAY_NOTIFY_URL"], process.env["TOKEN_AGENT_RELAY_ROLES_URL"]);
  // Set once the page source can report: a role lookup that starts or stops failing is shown on the Agents page at once.
  let reportNow = (): void => undefined;
  actorRoles = relayRolesTarget === undefined ? undefined : relayRoleLookup({ url: relayRolesTarget, sign: relaySigner(relaySecret), fetch });
  const roles = askerRoles({
    lookup: actorRoles,
    policy: rolesPolicy, log, changed: () => { reportNow(); },
  });
  // The tables every agent writes, made or upgraded before the final fence and before any agent is built (engine-tables.ts).
  step = "database";
  // The vote retention every vote log and sweeper reads at each use: the setting, until an admin mode's stored one is
  // published (admin/engine-documents.ts votesRetentionDocumentSpec).
  const votesRetention = { days: config.votesRetentionDays };
  const votesRetentionDays = (): number => votesRetention.days;
  const { hostLedger, hostVotes: sweepVoteLog, spendBook } = await startAgentTables(pool, storage.db, schema, {
    ledgerRetentionDays: config.ledgerRetentionDays, votesRetentionDays, usageRetentionDays: config.usage.retentionDays,
    hostBudgetNanoUsd: registry.host.dailyBudgetNanoUsd, agentId: registry.agents[0]?.agent.agentId ?? "token-agent",
  });
  spending.book = spendBook;
  if (metrics !== undefined) {
    const day = new Date().toISOString().slice(0, 10);
    const spendGen = metricsSpendGeneration();
    applySpendSnapshot(await todayAggregateSpend(pool, schema, day), day, spendGen);
  }
  step = "key";
  // Each OpenRouter key's limit read once (one ceiling per key file), then each key file checked on its timer.
  await routes.start();
  step = "agent";
  const keyring = admin?.keyring;
  const signIn = signInSet === undefined || keyring === undefined || connectorsFile === undefined || relayAppId === undefined ? undefined : personalSignIn({
    pool, custody: { schema, keyring, workspace: rcUrl }, registryFile: connectorsFile, secrets: { dir: secretsDir === "" ? undefined : secretsDir, env: process.env },
    settings: signInSet, maxDays, log, appId: relayAppId, updateCard: (agentId, card) => host.updateCard(agentId, card),
  });
  const turns: Turns = new Map();
  const caches = sourceCaches(fetch);
  let notifyAdmitted = (): void => undefined;
  // A stopped routes document (below) refuses new questions on every agent until the operator resolves it.
  const stops = documentStops();
  const parts: HostParts = {
    team, storage, workspace: "workspace" in skills ? skills.workspace : undefined, skillOptions: "options" in skills ? skills.options : undefined, store, lost: owner.lost,
    files: workspace && { settings: workspace, actions, commands, browser }, browserEnabled, commandsAllowed,
    approvals: connectorCards ? { ...connectorCards, actions } : (signInSet ?? connectors) && { actions, expiryHours: cardHours, cardMaxBytes: approvalCardMaxBytes(process.env) },
    spec: (entry) => agentSpec(entry, settings, admissions.for(entry)), admissions,
    // With a routes document, an agent whose route is missing, off or unkeyed stays stopped alone; a single route refuses as before.
    refusal: multi ? (entry) => fixedRefusal(entry, settings, admissions.for(entry)) : refusal, routeRefusal: multi ? (entry) => routeRefusal(entry, settings) : undefined,
    settingsHeld: stops.refusing,
    retiring: (agentId, check) => ({ shared: () => sharesToken(agentId), ...(agentsAdmin?.reservations().some((one) => one.agentId === agentId) === true ? { provenDead: check } : {}) }),
    engine: slots(registry.host.maxInFlight), host: registry.host, limits: config.limits,
    rcUrl, fetch, socket: (url) => new WebSocket(url), relayAppId,
    // Unset, every answer is plain text through the bot's token; set, answers update live in place through the relay.
    relayUpdate: relayUpdateUrl === undefined || relayUpdateUrl === "" ? undefined : { url: relayUpdateUrl, sign: relaySigner(relaySecret) },
    relayNotify: relayNotifyTarget === undefined ? undefined : { url: relayNotifyTarget, sign: relaySigner(relaySecret) },
    personKey: relayPersonKey(personSecret), maxSteps: config.maxSteps, deadlineMs: config.runDeadlineSeconds * 1000,
    names: { ...toolNames, ...selfToolNames, ...workspaceNames, ...team.persona.names }, modelRetryWaitsMs: config.modelRetryWaitsMs,
    partition: async (agentId) => ({
      ledger: await postgresLedger(storage.db, schema, config.ledgerRetentionDays, agentId),
      usage: await postgresTokenUsage(pool, schema, config.usage.retentionDays, agentId),
      questions: await postgresQuestionLog(storage.db, schema, agentId),
      votes: await postgresVoteLog(storage.db, schema, votesRetentionDays, agentId),
    }),
    // Each hold and charge on its own route's cap, key ceiling and auth gate (model-routes.ts).
    spend: routes.spend, routeOf: routes.capOf, routeOfCall: (call) => routes.capOfModel(call.model),
    // An unmetered or local route's calls cost nothing in dollars; its tokens and calls are still recorded.
    cost: (call) => routes.cost(call),
    model: (usage, choice) => routes.modelParts(usage, choice),
    tools: tokenAgentTools(team, config, fetch, caches),
    // Every agent's about_me: this release's versions and changelog, read once at the start (service/startup.ts).
    about: { versions: release, changelog, config },
    log, turns, connectors, roles, roomCeiling, allowedBotRoles: allowedBotRoles(process.env["TOKEN_AGENT_ALLOWED_BOT_ROLES"]), webHost: config.rocketChatWebHost, verifiedVersions: verifiedVersions(process.env["TOKEN_AGENT_ROOM_VERIFIED_VERSIONS"]),
    onAdmittedQuestion: () => { notifyAdmitted(); },
    quality, signIn, shares, shareMinutes, taint,
    lessons: { store: lessonsStore, settings: config.lessons },
  };
  const host = tokenHost(parts, registry, (entry) => {
    const early = sealed.get(entry.agent.agentId);
    sealed.delete(entry.agent.agentId);
    return early ?? sealToken(entry);
  });
  botUserIds = () => new Map(host.entries().map((entry) => [entry.agent.agentId, entry.agent.userId]));
  // The page source's own bindings when the Agents page runs, so the offer is the one its report sends; else the file's.
  offerNow = source.offer ?? (() => agentOffer({ bindings: host.registry(), team, githubMode, connectors, filesEnabled, commandsEnabled, internet: settings.internet,
    ...(browserAvailable === undefined ? {} : { browserAvailable, browserRunner: browser }) }));
  hostEntries = host.entries;
  if (bindings === undefined) liveFile = host.registry;
  // A seat bound by a handed-over token the workspace confirmed runs on it, whatever a refused one stored (token-claim.ts).
  await claims?.restore(host.tokenState);
  await host.build();
  await owner.fence();
  // Before the relay route serves a click or any agent listens: approved cards the last run never finished are closed.
  await host.recoverInterrupted();
  if (metrics !== undefined) {
    const pendingGen = metricsPendingGeneration();
    applyPendingSnapshot(await actions.pendingCounts(cardHours), pendingGen);
  }
  // Every approved connector is listed once before its tools open, then again on the timer (connectors/runtime.ts).
  const stopRelist = relistEvery === undefined ? undefined : connectors?.runtime.startRelist(relistEvery);
  step = "server";
  const verify = relayVerifier(relaySecret);
  const statusHandler = createStatusHandler({
    personKey: parts.personKey,
    agentUsers: host.agentUsers,
    roles,
    routes,
    hostMemoryRetentionDays: config.memoryRetentionDays,
    defaultUserLimits: config.limits.user,
    hostDailyBudgetNanoUsd: () => host.registry().host.dailyBudgetNanoUsd,
    serviceVersion: release.version,
    metricsBind,
    statusAgent: (entry) => host.statusAgent(entry),
    todaySpendRows: (day, rowIds) => todaySpendRows(pool, schema, day, rowIds),
    log,
  });
  const relay = relayVersions(release.appVersion, metrics);
  const ingress = relayIngress({ verify, observeVersion: relay.observe, presences: host.presences, entries: host.entries, vote: host.vote, lessonUndo: host.lessonUndo, approve: host.approve, status: statusHandler, signIn, log });
  /**
   * A route change applied to the agents: those on changed or deleted routes build again, and the registry is judged again. Never
   * once the host is closing: a stop or a lost lock is the end of this host, and no agent starts after it.
   */
  const applyRoutes = async (affected: ReadonlySet<string>): Promise<void> => {
    if (closing) return;
    if (affected.size > 0) {
      // A deleted route resolves to no id: its agents are rebuilt too, to no generation, never left on the route.
      const on = routeChangeReaches(routes.routeIdOf, affected);
      if (source.reevaluate === undefined) await host.reapply(on);
      else { host.rebuild(on); await source.reevaluate(); }
    }
    if (!isClosing()) reportNow();
  };
  routesChanged = (affected) => { if (!closing) void applyRoutes(affected).catch(() => undefined); };
  /**
   * A SIGHUP or a signed POST /reload, one at a time (model-routes.ts routesReloader): the routes document read again
   * and applied whole or refused whole, or, on a single route, its key file read again if it changed, a down route
   * probed and its key's limit read, at once. POST /reload answers a refused routes document as refused, with the
   * registry left as it is (ingress.ts routesThenRegistry), and a stop after the routes were published as the host's
   * own `stopping`, never read from the source (ingress.ts registryRequest).
   */
  const routeReloads = routesReloader({
    routes, source: routesDocument?.source, maxRoutes: maxModelRoutes,
    peerRouteCap: () => peerRouteCap.value, offline: config.offline, apply: applyRoutes, closing: () => closing, log,
    // The administrator's routes joined after the file's on every reload, each with its provider's sealed key.
    admin: adminRouteSet === undefined ? undefined : {
      current: () => adminDocuments?.current(ROUTES_ADMIN_DOCUMENT),
      file: () => adminDocuments?.current(ROUTES_DOCUMENT) ?? routesDocument?.raw,
      join: (payload) => joinAdminRoutes(payload, (entry) => providerCustody === undefined ? Promise.resolve({ state: "missing" as const }) : readProviderKey(pool, providerCustody, entry), adminRouteSet.adminDayCalls),
    },
  });
  // The admin-change coordinator (admin/coordinator.ts, decision 602). In an admin mode every settings change the engine
  // makes while it runs goes through it; today that is the routes document, on SIGHUP and on POST /reload
  // (admin/engine-documents.ts says why nothing else has a document yet). It starts before the relay listens: each
  // document's last good revision is loaded, a committed narrowing change kept and any other newer row held, and then
  // the routes file is reconciled. A held document is reported on /healthz; the routes running before a refused or
  // failed publish keep serving, since the routes reload applies a document whole or not at all. When even the good
  // revision cannot be published again the document stops: /healthz answers 503 and every agent refuses new questions
  // `settings-held` until POST /v1/admin/state/resolve or a reconcile that publishes (decision 612; S6 narrows this to
  // the agents a document covers). In file-only mode nothing here changes.
  let routesVia: ReturnType<typeof routesThroughCoordinator> | undefined;
  if (admin !== undefined) {
    step = "admin coordinator";
    const routesSource = routesDocument?.source;
    const adminRoutesEngine = adminRouteSet === undefined ? {} : {
      check: checkAdminRoutes,
      admit: (after: unknown, how: Parameters<typeof admitAdminRoutes>[1]) => admitAdminRoutes(after, how, {
        fileRoutes: () => routesSource === undefined ? undefined : routes.catalogue().routes.filter((route) => route.admin === undefined).length,
        maxRoutes: maxModelRoutes, settings: adminRouteSet,
      }),
      // A publish joins the routes to the catalogue: applied whole or refused whole, so a refusal holds the document.
      publish: async (snapshot: { readonly payload: unknown; readonly restoresGood: boolean }) => {
        const outcome = await routeReloads.reloadAdmin(snapshot.payload, { olderVersion: snapshot.restoresGood });
        return outcome.outcome === "refused" ? { outcome: "refused" as const, code: outcome.reason } : { outcome: "applied" as const };
      },
    };
    // The routes document, then the administrator's routes on it, both before the agents (ADR 0079 section 4).
    const started = adminCoordinator({ store: adminStore, db: pool, log, onStop: stops.onStop, onResume: stops.onResume, documents: [
      ...routesSource === undefined ? [] : [routesDocumentSpec(routeReloads, routesDocument?.raw)],
      routesAdminDocumentSpec(adminRoutesEngine),
      roomCeilingSpec(applyRooms, joined === undefined ? undefined : () => joined.rejoin()),
      votesRetentionDocumentSpec((days) => { votesRetention.days = days; }),
      ...skillSpecs,
      ...agentsAdmin?.specs() ?? [],
    ] });
    adminDocuments = started;
    if (agentsAdmin !== undefined && joined !== undefined) agentsAdmin.connect({
      coordinator: started, rejoin: (restart) => joined.rejoin(restart),
      runtime: { entries: host.entries, presences: host.presences, fromFile, pageStatus: source.pageStatus, routeStateOf: routes.routeStateOf, browserState: host.browserState, connectorAccess: host.connectorAccess,
        internetDoctor: browser?.doctor, internetPending: (id) => internetPending(actions, id) },
    });
    await started.start();
    if (!await reconcileRooms(started, (bindings ?? registry).roomCeiling)) throw new Error("room-ceiling-reconcile-failed");
    // Every stored provider key is opened once and registered with the scanner before any agent runs.
    if (providerCustody !== undefined) await loadProviderKeys(pool, providerCustody, started.current(ROUTES_ADMIN_DOCUMENT));
    await importVotesRetention(started, config.votesRetentionDays);
    if (routesSource !== undefined) {
      routesVia = routesThroughCoordinator(started, () => routesSource.read(), routeReloads);
      await routesVia.reload("signal", "routes-reconcile-start");
    }
    coordinator = started;
    step = "server";
  }
  warnings();
  /** Held agents and pending admin retirements on /healthz: admin ones, and file entries the owner resolver holds. */
  const agentsHealth = () => {
    const now = agentsAdmin?.health();
    return { held: [...now?.held ?? [], ...[...fileHeld()].map(([agentId, one]) => ({ agentId, reason: one.reason,
      ...(one.reason === "room-not-allowed" && { advice: "Remove the outside rooms from the registry or ask an administrator or the operator to allow them." }) }))], retiring: now?.retiring ?? [] };
  };
  const reloadRoutes = (via: "signal" | "request"): Promise<RoutesReloadReply> => routesVia?.reload(via) ?? routeReloads.reload(via);
  const reloadDoor = reloadIngress({ verify, reload: () => routesThenRegistry(() => reloadRoutes("request"), registryRequest({ closing: isClosing, host, source })), log });
  // Settled usage for `agent-core usage`: every agent's queued count writes waited for (2 s at most), then read with
  // every route's prices and class now.
  const usageDoor = usageIngress({ verify, log, usage: async () => {
    const consistency = await settleAll(host.built().map((agent) => agent.usage));
    return { ...await readTokenUsage(storage.db, schema, routes.usage()), consistency };
  } });
  // The Agents page's check before a Save (page-source.ts checkEntry): only where the page is the registry source.
  const checkEntry = source.checkEntry;
  const entryCheckDoor = checkEntry === undefined ? undefined : entryCheckIngress({ verify, log, check: checkEntry });
  if (metrics !== undefined) metrics.setLiveReader(() => liveReading({
    ownerLockHeld,
    entries: host.entries(),
    presences: host.presences,
    withheld: (agentId) => host.toolHealth(agentId)?.withheld.length ?? 0,
    routes: routes.metrics(),
    roleLookupFailing: roles.health().roleLookup?.state === "failing",
    hostDailyBudgetNanoUsd: host.registry().host.dailyBudgetNanoUsd,
    keyBalances: routes.keyMetrics(),
  }));
  const health = () => {
    const agents = agentsHealth();
    // With admin agents on and no page, an up host that runs no agent and holds none waits for its first (host.ts hostHealth)
    // once every admin agent it had is released: a retirement in flight, or pending, keeps a token that may still be live.
    const noAgentYet = agentsAdmin !== undefined && pageUrl === undefined && !isClosing() && host.empty() && agents.held.length === 0 && agentsAdmin.reservations().every((one) => one.released);
    return withAdminHealth(hostHealth(host.presences, roles, routes.status(), host.toolHealth, host.filesReach, actionsOn, host.browserState, noAgentYet), coordinator?.health(), routesVia?.refusals(), agents);
  };
  zoneSource = () => ({ connectors, offlineHeld: team.offlineHeld, admissions, entries: host.entries().filter((entry) => {
    const presence = host.presences.get(entry.agent.agentId);
    return presence !== undefined && !presence.state.stopped && presence.current().status === "active";
  }) });
  skillsNow = () => ({ settings: { ...settings, internetPending: (id) => internetPending(actions, id), browserEnabled: browserEnabled(), commandsAllowed: commandsAllowed() }, entries: host.entries(), host, admissions, healthy: health().status === 200, teamPinned });
  const httpServer = serve({ hostname: process.env["TOKEN_AGENT_HOST"] ?? "0.0.0.0", port: Number(process.env["TOKEN_AGENT_PORT"] ?? "8090"), fetch: (request) => dispatchHost(request, {
    ingress: (one) => ingress(one), reload: (one) => reloadDoor(one), usage: (one) => usageDoor(one),
    ...(entryCheckDoor === undefined ? {} : { entryCheck: (one: Request) => entryCheckDoor(one) }),
    health: () => {
      const now = health(), shadowed = packages?.list().filter((doc) => packages.shadowed(doc.name)).map((doc) => doc.name);
      return Response.json({ ...now.body, ...relay.health(), warnings: warnings(), ...(shadowed?.length && { "shadowed-by-source": shadowed }) }, { status: now.status });
    },
  }) });
  closeHttp = () => new Promise((resolve) => { httpServer.close(() => { resolve(); }); });
  if (metrics !== undefined && metricsBind !== undefined) {
    const listener = await metrics.listen(metricsBind, log);
    closeMetrics = () => listener.close();
    stopReconcile = startMetricsReconcile(async () => {
      try {
        const day = new Date().toISOString().slice(0, 10);
        const spendGen = metricsSpendGeneration();
        const pendingGen = metricsPendingGeneration();
        const [spend, pending] = await Promise.all([todayAggregateSpend(pool, schema, day), actions.pendingCounts(cardHours)]);
        applySpendSnapshot(spend, day, spendGen);
        applyPendingSnapshot(pending, pendingGen);
      } catch (error) { const failure: Record<string, unknown> = { ...metricsReconcileLog(error) }; log(failure); }
    });
  }
  const watching = new AbortController();
  // The page source reports after each change it applies (page-source.ts); this timer only keeps the page current.
  // Each report also looks at every agent's withheld connector tools, so each change is logged within a report interval.
  const snapshot = () => hostSnapshot(host.presences, roles, host.toolHealth);
  const report = (): void => { void source.report?.(snapshot); };
  notifyAdmitted = report;
  const hangup = (): void => {
    if (closing) return;
    void reloadRoutes("signal").catch(() => undefined).then(() => (closing ? undefined : source.reloadFromSignal?.()?.catch(() => undefined)));
  };
  // Closing first, before anything waits: a reload already running checks it after each step and applies nothing.
  // A command in flight on the files volume is aborted at once and settled within one 20 s budget (run-quarantine.ts).
  let settling: Promise<number> | undefined;
  const stop = (): void => { ownerLockHeld = false; closing = true; settling ??= custody?.shutdown(); watching.abort(); roles.stop(); routes.stop(); process.off("SIGHUP", hangup); host.stop("signal"); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  step = "presence";
  await host.start();
  // After the agents' start: without the relay, an owner read may have shown whether users.info carries roles here.
  roles.announce();
  reportNow = report;
  // The page admits a browser tick by what the runner's doctor last answered (ADR 0082): each change judges again.
  const browserChanged = (): void => { if (!isClosing() && source.reevaluate !== undefined) void source.reevaluate().then(() => { if (!isClosing()) reportNow(); }, () => undefined); };
  browser?.onAnswered(browserChanged);
  if (browser?.answered() === false) browserChanged();
  void owner.lost.then(stop, stop);
  // A SIGHUP or signed POST /reload also reads the routes again: a changed key file, a probe of a down route and the key's limit at once.
  process.on("SIGHUP", hangup);
  const watched = (joined ?? source).watch(async (next, { via, retire, settled, pause }) => {
    const scoped = next === undefined ? undefined : scopeFile(next);
    const outcome = await host.reload(scoped?.registry, via, retire, settled, pause);
    if (outcome.outcome === "applied") {
      scoped?.applied();
      warnings();
    }
    return outcome;
  }, watching.signal);
  // Admin retirements pending from before this start are tried again now, and at every later apply.
  void joined?.rejoin().catch(() => undefined);
  report();
  const reportTimer = setInterval(report, number("TOKEN_AGENT_PAGE_REPORT_MS", 30_000));
  reportTimer.unref();
  // Each agent's memory threads (token-<agentId>-rc-...) idle past the retention period go now and every hour;
  // a thread an answer is running in is skipped through the shared turns (presence.ts).
  // A thread whose run waits on an approval card keeps its memory and snapshot until the card is decided or expires;
  // a card past its expiry protects nothing, swept or not. With neither files nor connector cards on, no card is
  // posted, and one left from an earlier run counts for the default expiry.
  const memory = memorySweeper({ storage, sql: storage.db, schema, retentionDays: config.memoryRetentionDays, turns, log,
    retentionForThread: (threadId) => tokenMemoryRetention(threadId, host.entries(), config.memoryRetentionDays),
    protectedThreads: async () => new Set((await actions.pendingThreads(cardHours)).map((one) => tokenMemoryThread(one.agentId, one.threadId))) });
  // Access ledger rows past their retention go now and every hour, for every agent at once (ADR 0047).
  // Approval cards past their expiry, and thread folders untouched past their retention, go now and every hour (ADR 0070).
  const skillSweep = packages?.root && setInterval(() => { void packages.sweep(); }, 3_600_000).unref();
  const filesSweep = workspace && workspaceSweeper({ settings: workspace, actions, taint, log });
  // Connector cards need no workspace root (ADR 0072 P3): with Files off, their expiry runs on its own hourly timer.
  const cardsSweep = workspace === undefined && connectorCards !== undefined ? approvalSweeper({ actions, expiryHours: connectorCards.expiryHours, log }) : undefined;
  const ledgerSweep = ledgerSweeper({ ledger: hostLedger, retentionDays: config.ledgerRetentionDays, log });
  // Votes past AGENT_CORE_VOTES_RETENTION_DAYS, hourly vote clicks, 400-day quality rollups, and expired triage rows go now and every hour.
  const votesSweep = votesSweeper({ votes: sweepVoteLog, retentionDays: votesRetentionDays, log });
  const shareSweep = shares.dailyCleanup(log);
  const qualitySweep = qualitySweeper({ store: qualityStore, triageRetentionDays: () => votesRetentionDays() + 7, log });
  const lessonsSweep = lessonsSweeper({ store: lessonsStore, ttlDays: config.lessons.ttlDays, log });
  // Personal connector tokens of a person proved gone or deactivated go now and every hour. Each account is read with
  // the first listening agent whose token works that answers; when none does, the account keeps its rows (personal-tokens.ts).
  // First, the tokens of a connector the operator's registry no longer holds go too; none while it cannot be read.
  const personalSweep = personalTokenSweeper({ db: pool, schema, log, failed: notePersonalSweepFailures, limits: sweepLimits, erased: signIn?.erased,
    ...(connectorsFile !== undefined && connectorsFile !== "" && { policies: () => registeredPolicies(connectorsFile) }), account: () => {
    const readers = host.built().filter((one) => { const state = one.presence.state; return state.listening && !state.stopped && state.tokenState !== "needs-token"; });
    if (readers.length === 0) return undefined;
    return async (userId, signal) => {
      for (const reader of readers) {
        signal.throwIfAborted();
        try { return await reader.accountStatus(userId, signal); } catch { /* the next agent may read it */ }
      }
      throw new Error("account-unread");
    };
  } });
  // The host runs while any agent does; one revoked, disabled or removed agent ends alone. On the Agents page, with
  // admin agents, and with a routes document, it runs until it is stopped: a page or admin agent may be created at any
  // time, the first included, and an agent stopped while its route is down starts again once the route is back.
  if (pageUrl === undefined && agentsAdmin === undefined && !multi) await host.finished();
  else await watched;
  watching.abort();
  await watched;
  // A routes reload still running when the stop came ends refused; it is waited for before the last cleanup.
  await routeReloads.idle();
  await host.finished();
  clearInterval(reportTimer);
  roles.stop();
  routes.stop();
  process.off("SIGHUP", hangup);
  stopRelist?.();
  await memory.stop();
  await ledgerSweep.stop();
  if (skillSweep) clearInterval(skillSweep);
  await filesSweep?.stop();
  const unsettled = await (settling ?? custody?.shutdown());
  if (unsettled !== undefined && unsettled > 0) log({ event: "workspace-command-unsettled", runs: unsettled });
  await cardsSweep?.stop();
  await votesSweep.stop();
  await shareSweep.stop();
  await qualitySweep.stop();
  await lessonsSweep.stop();
  await personalSweep.stop();
  await Promise.all(host.built().map((agent) => agent.usage.flush().catch(() => undefined)));
  await quality.flush().catch(() => undefined);
  // The scrape socket closes before the lock, so an in-flight scrape cannot outlive the shutdown.
  stopReconcile?.();
  await closeMetrics?.().catch(() => undefined);
  stopAdminTokens?.();
  await closeAdmin?.().catch(() => undefined);
  releaseEngineMetrics();
  ownerLockHeld = false;
  // Every presence has drained and stored its token state by now (lifecycle.ts): only then does the lock go.
  await owner.release().catch(() => undefined);
  await storage.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  const left = [...host.presences.values()];
  process.exit(left.length > 0 && left.every((presence) => presence.state.tokenState === "needs-token") ? 3 : 0);
} catch (error) {
  stopReconcile?.();
  await closeMetrics?.().catch(() => undefined);
  await closeHttp?.().catch(() => undefined);
  stopAdminTokens?.();
  await closeAdmin?.().catch(() => undefined);
  releaseEngineMetrics();
  // A setting refusal names its fixed reason and the settings to add or fix, never a value (setting-error.ts).
  log({ event: "token-agent-startup-failed", step, ...(error instanceof RouteStartRefusal ? { reason: error.reason } : error instanceof CustodyRefusal ? { reason: error.reason, ...(error.runId === undefined ? {} : { runId: error.runId }) } : { ...classifyError(error).log, ...refusalFields(error), ...(error instanceof RoomSettingError && { advice: error.advice }) }) });
  process.exit(1);
}
