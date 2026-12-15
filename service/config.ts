import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { SettingError, SettingRefusal, invalidSetting } from "./setting-error.ts";
import { managedKey, seal, type Secret } from "./secrets/types.ts";
import { defaultLedgerRetentionDays } from "./ledger.ts";
import { dailyCallCap, dailyCapUsd, usageSettings } from "./usage-config.ts";
import type { UsageSettings } from "./usage.ts";
import { defaultQuestionLimits, type QuestionLimits } from "./limits.ts";
import { defaultOwnership, type OwnershipSettings } from "./ownership.ts";
import { defaultGitHubMode, githubModes, type GitHubMode } from "./tools/catalogue.ts";
import { isValidWeatherContact } from "./tools/weather.ts";
import {
  BRAVE_SEARCH_ENDPOINT,
  DEFAULT_WEB_SEARCH_CACHE_TTL_SECONDS,
  DEFAULT_WEB_SEARCH_DAILY_CAP,
  isValidWebApiKey,
  MAX_WEB_SEARCH_CACHE_TTL_SECONDS,
  MAX_WEB_SEARCH_DAILY_CAP,
  TAVILY_SEARCH_ENDPOINT,
  validateSearxngEndpoint,
  validateZeroWebPriceUsd,
  type WebSearchSettings,
} from "./tools/web-search.ts";
import { privateAddress } from "./private-address.ts";
import { holdsAddressCredential } from "./model-address.ts";
import { offline, refuseOfflineDestinations, refuseOfflineRoute, refuseOfflineRoutes } from "./offline.ts";
import { containsSecretShape } from "./tools/secret-shapes.ts";
import { ModelKeyFileError, type ModelKeyFileStamp, readModelKeyFile } from "./consumers/model-key-file.ts";
import { ambientBaseSettings, nativeProviderBase, onOtherProviderOrigin, openRouterAddress, providerBases } from "./model-destinations.ts";
import { modelRoutesSource, parseModelRoutes, readRouteKey, type RouteCatalogue, type RouteKey, type RoutesSource, routesUsageSettings, singleRouteSettings } from "./model-catalogue.ts";
import { operatorMaxModelRoutes } from "./token-agent/places.ts";

// Every setting comes from the environment, which the deployment fills from
// its secret store. Nothing here has a secret default.

/** Per-agent lessons cap, idle TTL, and prompt token budget (ADR 0084). */
export const DEFAULT_LESSONS_MAX = 30;
export const DEFAULT_LESSONS_TTL_DAYS = 90;
export const DEFAULT_LESSONS_TOKEN_BUDGET = 600;
export const MIN_LESSONS_TOKEN_BUDGET = 128;
export interface LessonsSettings { readonly maxLessons: number; readonly ttlDays: number; readonly tokenBudget: number }

export interface Config {
  /** AGENT_CORE_OFFLINE, read once here (offline.ts): the start and every routes reload after it use this value. */
  offline: boolean;
  usage: UsageSettings;
  host: string;
  port: number;
  /** Postgres for Mastra memory, as a URL or as separate parts (so a password needs no URL encoding). */
  database: { connectionString: string } | { host: string; port: number; user: string; password: string; database: string };
  appSecret: string;
  /** Base URL of the Rocket.Chat app's endpoints, e.g. http://rocketchat:3000/api/apps/public/<app id>. */
  appUrl: string;
  /**
   * The model route: a Mastra provider id (default openrouter), the provider's
   * model id, its API key, and its data policy (ADR 0035, ADR 0067): on
   * OpenRouter the routing every request carries, on another provider the
   * class the operator declared. loadConfig sets it on every route it loads.
   * With url, every model request goes to that OpenAI-compatible base address
   * instead of the provider's own.
   */
  /** Loaded configurations keep the key sealed. The string slot supports the existing probe and older callers. */
  model: ModelSettings;
  /**
   * The token engine's routes when TOKEN_AGENT_MODEL_ROUTES_FILE or TOKEN_AGENT_MODEL_ROUTES is set (model-catalogue.ts):
   * the checked document, each enabled route's key or why it could not be read, and the source a reload reads again.
   * `model` is then the first route whose key was read, or, with none, the first enabled route without a key; the
   * token host refuses to start without one healthy route (token-agent-no-healthy-model-route).
   */
  /** `raw` is the routes document as it was read for `catalogue`: what the admin-change coordinator sees running at start. */
  modelRoutes?: { catalogue: RouteCatalogue; keys: ReadonlyMap<string, RouteKey>; source: RoutesSource; raw?: unknown };
  maxSteps: number;
  /** How long one question may run, including any wait for an earlier turn in its thread. */
  runDeadlineSeconds: number;
  /** The waits before each retry of a model call the provider was too busy for; one retry per wait, inside the run deadline. */
  modelRetryWaitsMs: number[];
  /**
   * How long a stop signal waits for the runs already accepted before the process exits anyway
   * (docs/operating.md#stopping). Unset, it is the 10 s admission wait plus the reply window:
   * the run deadline and the longest the final reply can take, 365 s with the default deadline (main.ts).
   */
  drainSeconds?: number;
  /** A memory thread with no new message for this many days is deleted (ADR 0036). */
  memoryRetentionDays: number;
  /** Days answer votes stay in Postgres before hourly pruning (ADR 0043, ADR 0078). */
  votesRetentionDays: number;
  /** Per-agent lessons cap, idle TTL, and prompt token budget (ADR 0084). */
  lessons: LessonsSettings;
  /** The ownership lock's check interval and the time Postgres keeps the lock of a holder it no longer hears (ADR 0050). */
  ownership: OwnershipSettings;
  /** Days the access ledger keeps a row (ADR 0047). */
  ledgerRetentionDays: number;
  /** The run slots and each person's question limits (ADR 0039). */
  limits: QuestionLimits;
  /** The skills source folder (AGENT_CORE_SKILLS_DIR, skills.ts readSource): read at start; absent or empty, no skills. */
  skillsDir: string;
  /** AGENT_CORE_SKILLS_REQUIRE_STATED_NEEDS: grey every skill that states no needs (skill-state.ts); false by default. */
  skillsRequireStatedNeeds: boolean;
  github: { mode?: GitHubMode; token?: string; credential?: Secret; tokenIgnored?: boolean; repositories: string[] };
  jira?: JiraSettings;
  /** Operator-supplied MET Norway User-Agent contact (required when weather_get is enabled; no default). */
  weather?: WeatherSettings;
  /** Operator-selected web search provider (none / off by default). */
  web?: WebSearchSettings;
  /** Exact lowercase HTTPS hostname for Rocket.Chat room permalinks (ADR 0037, ADR 0053); never called by the service. */
  rocketChatWebHost?: string;
  /** Maximum room calls per question (ADR 0053, 1..12, default 6). */
  roomCallsPerQuestion: number;
  /** Maximum messages scanned per question across all rooms (ADR 0053, 1..20000, default 6000). */
  roomMessagesPerQuestion: number;
  /** The other bots on the same workspace this bot can name to people, from AGENT_CORE_PEER_BOTS; none by default. */
  peerBots: PeerBot[];
}

/** Another bot on the same workspace: its username, its display name, what it answers in one line, and how to ask it. */
export interface PeerBot { username: string; name: string; scope: string; howToAsk: string }

/**
 * Jira Cloud, read with an API token by basic auth. The site is where issue
 * links point; the API is the site itself, or Atlassian's gateway for the
 * site's cloud id, which a service account's scoped token needs.
 */
export interface JiraSettings { siteUrl: string; apiUrl: string; email: string; apiToken: string | Secret }

/** MET Norway Locationforecast 2.0 contact setting; rehearsalUrl is demo-only and never read from environment variables. */
export interface WeatherSettings { contact: string; rehearsalUrl?: string }
export type { WebSearchSettings };

/**
 * OpenRouter's provider routing: data_collection "deny" and zdr true keep a request off providers that store or train
 * on it. class is set when the route sends to an address other than OpenRouter's own (ADR 0067): the routing fields
 * still go in every request, but only OpenRouter itself enforces them, so the destination needs its own declaration.
 */
export interface DataPolicy { dataCollection: "deny" | "allow"; zdr: boolean; class?: DataPolicyClass }

/**
 * The data-policy classes a route on another provider declares in AGENT_CORE_MODEL_DATA_POLICY (ADR 0067).
 * operator-local: AGENT_CORE_MODEL_URL is a literal loopback or private-network address, and the operator attests
 * that no third party receives what is sent there. provider-attested: the operator attests that the provider
 * account does not train on the data and keeps it no longer than the team accepts. Code checks the address of
 * the first; it cannot check either attestation.
 */
export const dataPolicyClasses = ["operator-local", "provider-attested"] as const;
type DataPolicyClass = (typeof dataPolicyClasses)[number];
export interface DeclaredDataPolicy { class: DataPolicyClass }

/**
 * How a route's spend is counted (R1): priced routes carry operator USD prices and a daily dollar cap, unmetered routes
 * a daily call cap and no prices, local routes (a literal private address, ADR 0067 operator-local) neither. Off the
 * legacy OpenRouter default (OpenRouter's own address, however the provider is set) the class must be declared.
 */
export const routeClasses = ["priced", "unmetered", "local"] as const;
export type RouteClass = (typeof routeClasses)[number];

/** Per-route prompt caching mode: off (default), provider automatic/keyed caching, or an explicit ephemeral system breakpoint on Anthropic models. */
export const promptCachingModes = ["off", "auto", "ephemeral"] as const;
export type PromptCaching = (typeof promptCachingModes)[number];

/**
 * Which provider options carry an explicit ephemeral cache breakpoint on the system prompt for a route, or undefined
 * where none can: OpenRouter's `anthropic/*` models and Anthropic's own models, each on the provider's own address (url
 * unset). Mastra's ModelRouterLanguageModel uses createOpenAICompatible whenever a custom url is set, which drops
 * message-level cacheControl; without one, `anthropic` goes through Mastra's native Anthropic client, which reads
 * `providerOptions.anthropic.cacheControl` (model-destinations.ts).
 */
export function ephemeralCacheOptions(provider: string, modelId: string, url: string | undefined): "openrouter" | "anthropic" | undefined {
  if (url !== undefined) return undefined;
  if (provider === "openrouter" && modelId.startsWith("anthropic/")) return "openrouter";
  return provider === "anthropic" ? "anthropic" : undefined;
}

/** Whether a route takes an explicit ephemeral cache breakpoint on the system prompt (ephemeralCacheOptions). */
export function supportsEphemeralPromptCaching(provider: string, modelId: string, url?: string): boolean {
  return ephemeralCacheOptions(provider, modelId, url) !== undefined;
}

export interface ModelSettings {
  provider: string; id: string; apiKey: string; credential?: Secret; url?: string; dataPolicy?: DataPolicy | DeclaredDataPolicy; budget?: ModelBudget; firstContentMs?: number;
  /** The API an operator's URL speaks (TOKEN_AGENT_MODEL_ROUTES `api`); Mastra's default when unset. */
  api?: "chat" | "responses";
  /** Per-route prompt caching opt-in; default "off" emits no prompt-caching options or breakpoints. */
  promptCaching?: PromptCaching;
  /** The declared class; undefined only on OpenRouter's own address without AGENT_CORE_MODEL_ROUTE_CLASS. */
  routeClass?: RouteClass;
  /** A priced route's own daily dollar cap: AGENT_CORE_MODEL_DAILY_CAP_USD as written and in whole nano-USD (rounded down). */
  dailyCapUsd?: string; dailyCapNanoUsd?: number;
  /** An unmetered route's daily model call cap (AGENT_CORE_MODEL_DAILY_CALL_CAP). */
  dailyCallCap?: number;
  /** The sealed file the key was read from (AGENT_CORE_MODEL_API_KEY_FILE), and which file that was. */
  keyFile?: ModelKeyFileStamp;
}

/**
 * A refusal of a model route's class, cap or address, with its fixed reason first in the message; names settings, never
 * values. A routes reload refused by one answers with its reason (token-agent/model-routes.ts).
 */
export class ModelRouteRefusal extends SettingRefusal<"model-route-class-required" | "model-route-cap-required" | "model-url-provider-mismatch" | "model-route-key-shaped"> {}

/**
 * A single route that does not state its provider and model where the engine would otherwise assume OpenRouter's: beside
 * AGENT_CORE_MODEL_API_KEY or AGENT_CORE_MODEL_API_KEY_FILE, or with an address other than OpenRouter's own. Names the
 * missing settings, never values. Its own class, so the startup log's errorClass names it and the routes reload's
 * closed reasons stay as they are.
 */
export class ModelProviderRequired extends SettingRefusal<"model-provider-required"> {
  constructor(missing: readonly string[], beside: string) {
    super("model-provider-required", missing, `${missing.join(" and ")} must be set ${beside}; a key is never sent to a provider the route does not name`);
  }
}

/**
 * A route named by a key: a provider or model id of a credential's shape, by the one shared detector the seat records
 * and tool text use (tools/secret-shapes.ts), refused when the settings are read, in the single route, a routes
 * document and a reload alike. The start line prints both (token-agent/main.ts), which also refuses one holding a
 * configured key, as the log scanner would. Names settings, never the value.
 */
export function refuseKeyShapedRoute(names: readonly string[], settings: readonly string[], where: string): void {
  if (names.some((name) => containsSecretShape(name))) {
    throw new ModelRouteRefusal("model-route-key-shaped", settings, `${where} is shaped like a key; a key never names a route`);
  }
}

/**
 * A route whose address is on another known provider's own origin (model-destinations.ts providerBases), refused in both
 * the single route and a routes document: the key would go to a provider the route does not name. One check for both.
 */
export function refuseOtherProviderOrigin(provider: string, url: string | undefined, settings: readonly string[], where: string): void {
  if (url !== undefined && onOtherProviderOrigin(provider, url)) {
    throw new ModelRouteRefusal("model-url-provider-mismatch", settings, `${where} is on the fixed address of a provider other than the one the route names`);
  }
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (value === undefined || value === "") throw invalidSetting(name, `is required`);
  return value;
}

function optional(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** A switch that is false unless set to true. */
function trueOrFalse(env: Env, name: string): boolean {
  const value = optional(env, name);
  if (value !== undefined && value !== "true" && value !== "false") throw invalidSetting(name, "must be true or false");
  return value === "true";
}

// Whether an address is on OpenRouter's own origin lives with the providers' fixed addresses (model-destinations.ts),
// so the unpaid probe decides by the same rule as the data policy; it is named here for its callers.
export { openRouterAddress };

/** A declared class, or a refusal that names the settings and never their values; operator-local needs a private AGENT_CORE_MODEL_URL. */
function declaredClass(declared: string | undefined, url: string | undefined, when: string, related: string): DataPolicyClass {
  const known = dataPolicyClasses.find((name) => name === declared);
  if (known === undefined) throw invalidSetting("AGENT_CORE_MODEL_DATA_POLICY", `must be ${dataPolicyClasses.join(" or ")} when ${when}`, related);
  if (known === "operator-local" && (url === undefined || !privateHost(new URL(url).hostname))) throw invalidSetting("AGENT_CORE_MODEL_DATA_POLICY", "is operator-local, so AGENT_CORE_MODEL_URL must be set to a literal loopback or private-network address, not a host name", "AGENT_CORE_MODEL_URL");
  return known;
}

/**
 * Every route's data policy, or a refusal naming the setting, never its value (ADR 0035, ADR 0067). The exemption
 * follows the destination, not the provider name. OpenRouter's two routing settings (both on by default; turning
 * either off takes an explicit value) cover a route only when it sends to OpenRouter's own origin: no
 * AGENT_CORE_MODEL_URL and no OPENROUTER_BASE_URL (which Mastra's gateway reads, raw, when the URL is unset), or one
 * of them on that origin. An OPENROUTER_BASE_URL with surrounding whitespace is refused. Any other destination, and
 * any other provider, must declare a class from dataPolicyClasses.
 */
function dataPolicy(env: Env, provider: string, url: string | undefined): DataPolicy | DeclaredDataPolicy {
  return validateRouteDataPolicy({
    provider, url, dataCollection: optional(env, "AGENT_CORE_OPENROUTER_DATA_COLLECTION"), zdr: optional(env, "AGENT_CORE_OPENROUTER_ZDR"),
    declared: optional(env, "AGENT_CORE_MODEL_DATA_POLICY"), openRouterBase: env["OPENROUTER_BASE_URL"],
  });
}

/** One route's data-policy inputs: OpenRouter's two routing settings, the declared class, and OPENROUTER_BASE_URL as written. */
export interface RouteDataPolicyInput { provider: string; url: string | undefined; dataCollection?: string | undefined; zdr?: string | undefined; declared?: string | undefined; openRouterBase?: string | undefined }

/** The data policy of one route from its inputs, or a refusal naming the setting and never its value (dataPolicy above). */
export function validateRouteDataPolicy(input: RouteDataPolicyInput): DataPolicy | DeclaredDataPolicy {
  const { provider, url, dataCollection: collection, zdr, declared } = input;
  if (provider !== "openrouter") {
    if (collection !== undefined || zdr !== undefined) throw invalidSetting("AGENT_CORE_OPENROUTER_DATA_COLLECTION", "and AGENT_CORE_OPENROUTER_ZDR apply only to AGENT_CORE_MODEL_PROVIDER openrouter", "AGENT_CORE_OPENROUTER_ZDR", "AGENT_CORE_MODEL_PROVIDER");
    return { class: declaredClass(declared, url, "AGENT_CORE_MODEL_PROVIDER is not openrouter", "AGENT_CORE_MODEL_PROVIDER") };
  }
  if (collection !== undefined && collection !== "deny" && collection !== "allow") throw invalidSetting("AGENT_CORE_OPENROUTER_DATA_COLLECTION", "must be deny or allow");
  if (zdr !== undefined && zdr !== "true" && zdr !== "false") throw invalidSetting("AGENT_CORE_OPENROUTER_ZDR", "must be true or false");
  const routing = { dataCollection: collection === "allow" ? "allow" as const : "deny" as const, zdr: zdr !== "false" };
  const setting = url === undefined ? "OPENROUTER_BASE_URL" : "AGENT_CORE_MODEL_URL";
  // Read raw, as Mastra's gateway reads it: it sends to a value as written, whitespace included. Present at all,
  // even empty, it is a destination of its own unless it is exactly OpenRouter's origin.
  const base = url === undefined ? input.openRouterBase : undefined;
  if (base !== undefined && base !== base.trim()) throw invalidSetting("OPENROUTER_BASE_URL", "must not start or end with whitespace, which Mastra's gateway would send to as written");
  const destination = url ?? base;
  if (destination === undefined || openRouterAddress(destination)) {
    if (declared !== undefined) throw invalidSetting("AGENT_CORE_MODEL_DATA_POLICY", "applies only to a provider other than openrouter, or to an AGENT_CORE_MODEL_URL or OPENROUTER_BASE_URL other than OpenRouter's own address; OpenRouter's policy is AGENT_CORE_OPENROUTER_DATA_COLLECTION and AGENT_CORE_OPENROUTER_ZDR", "AGENT_CORE_MODEL_PROVIDER");
    return routing;
  }
  return { ...routing, class: declaredClass(declared, url, `${setting} is not OpenRouter's own address`, setting) };
}

const exactWebHostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Whether `host` is an exact lower-case host name without a scheme, port, or path (ADR 0037, ADR 0053). */
export function isExactWebHost(host: string): boolean {
  return exactWebHostPattern.test(host);
}

/** Optional workspace host for Rocket.Chat room permalinks (ADR 0037, ADR 0053). Exact lowercase hostname only. */
function rocketChatWebHost(env: Env): string | undefined {
  const host = optional(env, "AGENT_CORE_ROCKETCHAT_WEB_HOST");
  if (host === undefined) return undefined;
  if (!isExactWebHost(host)) throw invalidSetting("AGENT_CORE_ROCKETCHAT_WEB_HOST", "must be a host name in lower case, such as chat.example.com, without a scheme or path");
  return host;
}

export const defaultRoomCallsPerQuestion = 6;
export const maxRoomCallsPerQuestion = 12;
export const defaultRoomMessagesPerQuestion = 6000;
export const maxRoomMessagesPerQuestion = 20_000;

/**
 * The Jira settings, or undefined without credentials. The site and cloud id
 * are checked whenever they are set, so a bad value is found before the token
 * arrives; they cannot point anywhere but an Atlassian Cloud host.
 */
function jira(env: Env): JiraSettings | undefined {
  const rawSite = optional(env, "AGENT_CORE_JIRA_URL");
  const site = rawSite?.replace(/\/+$/, "").toLowerCase();
  if (site !== undefined && !/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/.test(site)) throw invalidSetting("AGENT_CORE_JIRA_URL", "must be an Atlassian Cloud site such as https://your-company.atlassian.net");
  const cloudId = optional(env, "AGENT_CORE_JIRA_CLOUD_ID")?.toLowerCase();
  if (cloudId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(cloudId)) throw invalidSetting("AGENT_CORE_JIRA_CLOUD_ID", "must be the site's cloud id, a UUID");
  const email = optional(env, "AGENT_CORE_JIRA_EMAIL");
  const apiToken = optional(env, "AGENT_CORE_JIRA_API_TOKEN");
  if (email === undefined && apiToken === undefined) return undefined;
  if (email === undefined || apiToken === undefined) throw invalidSetting("AGENT_CORE_JIRA_EMAIL", "and AGENT_CORE_JIRA_API_TOKEN must be set together", "AGENT_CORE_JIRA_API_TOKEN");
  if (site === undefined) throw invalidSetting("AGENT_CORE_JIRA_URL", "is required when Jira credentials are set, such as https://your-company.atlassian.net", "AGENT_CORE_JIRA_EMAIL", "AGENT_CORE_JIRA_API_TOKEN");
  if (!/^[^\s:@]+@[^\s:@]+$/.test(email)) throw invalidSetting("AGENT_CORE_JIRA_EMAIL", "must be the account's email address");
  return { siteUrl: site, apiUrl: cloudId === undefined ? site : `https://api.atlassian.com/ex/jira/${cloudId}`, email, apiToken: seal(apiToken) };
}

/** A whole number from the setting or its default; digits only, since Number() would also read 1e2 and 0x1e. */
export function wholeNumber(env: Env, name: string, fallback: number, minimum: number, maximum: number): number {
  const text = optional(env, name) ?? String(fallback);
  const value = Number(text);
  if (!/^[0-9]{1,6}$/.test(text) || value < minimum || value > maximum) throw invalidSetting(name, `must be a whole number from ${String(minimum)} to ${String(maximum)}`);
  return value;
}

/** The model's context window and the part of it kept for tool definitions and the reply (#209). */
export interface ModelBudget {
  /** The resolved model's context window, in tokens. */
  contextTokens: number;
  /** Tokens kept free for the tool definitions and the reply; the rest holds instructions, history and the question. */
  reservedTokens: number;
}

/**
 * Until an operator sets the route's own window: one every model the service has used meets. Support's answered
 * runs on the test deployment averaged 17k prompt tokens a step (p50) and at most 37k over 31 runs on
 * 19 November 2026, so the default trims only threads far longer than today's.
 */
export const defaultModelBudget: ModelBudget = { contextTokens: 128_000, reservedTokens: 24_000 };

/** The tokens instructions, remembered history and the current question may take together. */
export function promptTokens(budget: ModelBudget = defaultModelBudget): number {
  return budget.contextTokens - budget.reservedTokens;
}

/** AGENT_CORE_MODEL_CONTEXT_TOKENS and AGENT_CORE_MODEL_RESERVED_TOKENS; at least 2,000 tokens must remain for the prompt. */
function modelBudget(env: Env): ModelBudget {
  const tokens = (name: string, fallback: number, minimum: number, maximum: number): number => {
    const text = optional(env, name) ?? String(fallback);
    const value = Number(text);
    if (!/^[0-9]{1,8}$/.test(text) || value < minimum || value > maximum) throw invalidSetting(name, `must be a whole number of tokens from ${String(minimum)} to ${String(maximum)}`);
    return value;
  };
  const contextTokens = tokens("AGENT_CORE_MODEL_CONTEXT_TOKENS", defaultModelBudget.contextTokens, 4000, 10_000_000);
  const reservedTokens = tokens("AGENT_CORE_MODEL_RESERVED_TOKENS", Math.min(defaultModelBudget.reservedTokens, contextTokens - 2000), 1000, contextTokens - 2000);
  return { contextTokens, reservedTokens };
}

/**
 * How long a model call may send nothing before it is given up and tried once more (#210): content counts,
 * whether text, reasoning or a tool call; response metadata and keepalives do not. Not yet calibrated on
 * measured first-content times: 90 s leaves room for the one retry inside the default 240 s run deadline.
 */
export const defaultFirstContentSeconds = 90;

/** AGENT_CORE_MODEL_FIRST_CONTENT_SECONDS in milliseconds. */
function firstContentMs(env: Env): number {
  return wholeNumber(env, "AGENT_CORE_MODEL_FIRST_CONTENT_SECONDS", defaultFirstContentSeconds, 5, 900) * 1000;
}

/** A literal loopback address, which no DNS answer can move: 127.0.0.0/8 or ::1. */
function loopback(hostname: string): boolean {
  return /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(hostname) || hostname === "[::1]";
}

/** Whether a URL's host is a literal private address by service/private-address.ts; a host name never is: its DNS answer can move. */
export function privateHost(hostname: string): boolean {
  try { privateAddress(hostname.replace(/^\[(.*)\]$/, "$1"), "AGENT_CORE_MODEL_URL"); return true; } catch { return false; }
}

/**
 * AGENT_CORE_MODEL_URL: an OpenAI-compatible base address, path prefix kept, for every model request
 * (an operator's own model address). HTTPS, or plain HTTP to a literal loopback address, or to the one address
 * AGENT_CORE_MODEL_PLAIN_HTTP names exactly. No credentials, query or fragment: the key goes in a header.
 * An error names the setting, never the value.
 */
function modelUrl(env: Env): string | undefined {
  return validateRouteUrl(optional(env, "AGENT_CORE_MODEL_URL"), optional(env, "AGENT_CORE_MODEL_PLAIN_HTTP"));
}

/** One route's base address from its URL and plain-HTTP opt-in, by the rules of modelUrl above; undefined without a URL. */
export function validateRouteUrl(text: string | undefined, plain: string | undefined): string | undefined {
  if (text === undefined) {
    if (plain !== undefined) throw invalidSetting("AGENT_CORE_MODEL_PLAIN_HTTP", "needs AGENT_CORE_MODEL_URL", "AGENT_CORE_MODEL_URL");
    return undefined;
  }
  let url: URL;
  try { url = new URL(text); } catch { throw invalidSetting("AGENT_CORE_MODEL_URL", "must be an http(s) URL"); }
  if (holdsAddressCredential(text)) throw invalidSetting("AGENT_CORE_MODEL_URL", "must hold no credentials, query or fragment; the key goes in AGENT_CORE_MODEL_API_KEY", "AGENT_CORE_MODEL_API_KEY");
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  if (url.protocol === "https:") {
    if (plain !== undefined) throw invalidSetting("AGENT_CORE_MODEL_PLAIN_HTTP", "applies only to a plain http AGENT_CORE_MODEL_URL", "AGENT_CORE_MODEL_URL");
    return base;
  }
  if (url.protocol !== "http:") throw invalidSetting("AGENT_CORE_MODEL_URL", "must be an http(s) URL");
  if (loopback(url.hostname)) {
    if (plain !== undefined) throw invalidSetting("AGENT_CORE_MODEL_PLAIN_HTTP", "is not needed for a loopback AGENT_CORE_MODEL_URL", "AGENT_CORE_MODEL_URL");
    return base;
  }
  if (plain !== base) throw invalidSetting("AGENT_CORE_MODEL_URL", "may use plain http only to a loopback address, or to the address AGENT_CORE_MODEL_PLAIN_HTTP names exactly", "AGENT_CORE_MODEL_PLAIN_HTTP");
  return base;
}

export const defaultModelRetryWaits = "2,5,10";

/** Seconds, as whole numbers or with up to three decimals, each up to 60; "none" turns the retries off. */
function modelRetryWaitsMs(env: Env): number[] {
  const name = "AGENT_CORE_MODEL_RETRY_WAITS_SECONDS";
  const text = optional(env, name) ?? defaultModelRetryWaits;
  if (text === "none") return [];
  const waits = text.split(/[\s,]+/).filter(Boolean);
  if (waits.length > 10 || waits.some((wait) => !/^[0-9]{1,2}(\.[0-9]{1,3})?$/.test(wait) || Number(wait) > 60)) throw invalidSetting(name, `must be up to 10 waits in seconds, each from 0 to 60, separated by commas, or none`);
  return waits.map((wait) => Math.round(Number(wait) * 1000));
}

/** The release eval asks 20 questions a run and a baseline takes about twenty runs, ten of them in one hour on 5 November 2026. */
export const defaultEvalUserLimits = { perHour: 300, perDay: 1500 };

function questionLimits(env: Env): QuestionLimits {
  const defaults = defaultQuestionLimits;
  const slots = wholeNumber(env, "AGENT_CORE_MAX_CONCURRENT_RUNS", defaults.slots, 1, 32);
  const running = wholeNumber(env, "AGENT_CORE_USER_MAX_RUNNING", Math.min(defaults.user.running, slots), 1, slots);
  const perHour = wholeNumber(env, "AGENT_CORE_USER_MAX_PER_HOUR", defaults.user.perHour, 0, 10_000);
  const daily = (name: string, fallback: number, hourly: number) =>
    /^0{1,6}$/.test(optional(env, name) ?? "") ? 0 : wholeNumber(env, name, Math.max(fallback, hourly), hourly, 100_000);
  const perDay = daily("AGENT_CORE_USER_MAX_PER_DAY", defaults.user.perDay, perHour);
  const evalId = optional(env, "AGENT_CORE_EVAL_USER_ID");
  const evalNames = ["AGENT_CORE_EVAL_USER_MAX_PER_HOUR", "AGENT_CORE_EVAL_USER_MAX_PER_DAY"];
  if (evalId === undefined) {
    if (evalNames.some((name) => optional(env, name) !== undefined)) throw new SettingError([...evalNames, "AGENT_CORE_EVAL_USER_ID"], `${evalNames.join(" and ")} need AGENT_CORE_EVAL_USER_ID`);
    return { slots, user: { running, perHour, perDay } };
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(evalId)) throw invalidSetting("AGENT_CORE_EVAL_USER_ID", "must be a Rocket.Chat user id");
  const evalPerHour = wholeNumber(env, "AGENT_CORE_EVAL_USER_MAX_PER_HOUR", defaultEvalUserLimits.perHour, 0, 10_000);
  const evalPerDay = daily("AGENT_CORE_EVAL_USER_MAX_PER_DAY", defaultEvalUserLimits.perDay, evalPerHour);
  return { slots, user: { running, perHour, perDay }, evalUser: { id: evalId, perHour: evalPerHour, perDay: evalPerDay } };
}

// Only for a route keyed by AGENT_CORE_OPENROUTER_API_KEY, a key named for OpenRouter, on OpenRouter's own address (singleRouteModel).
const defaultModel = "openai/gpt-6-luna";
const defaultProvider = "openrouter";
/** Default thread memory retention in days (ADR 0036). */
export const defaultMemoryRetentionDays = 30;

/** AGENT_CORE_MEMORY_RETENTION_DAYS, or the default. The help note states the same figure (service/help.ts). */
export function retentionDays(env: Env): number {
  const retention = optional(env, "AGENT_CORE_MEMORY_RETENTION_DAYS") ?? String(defaultMemoryRetentionDays);
  const days = Number(retention);
  // Digits only: Number() would also read 1e2 as 100 and 0x1e as 30.
  if (!/^[0-9]{1,3}$/.test(retention) || days < 1 || days > 365) throw invalidSetting("AGENT_CORE_MEMORY_RETENTION_DAYS", "must be a whole number of days from 1 to 365");
  return days;
}

/** The vote retention's range in days, for the setting and the admin route alike. */
export const votesRetentionRange = { min: 1, max: 3650 } as const;

/** AGENT_CORE_VOTES_RETENTION_DAYS (1..3650), defaulting to max(memoryRetentionDays, 90) so low memory retention never truncates weekly votes (ADR 0078). */
export function votesRetentionDays(env: Env, memoryDays: number): number {
  const fallback = Math.max(memoryDays, 90);
  const text = optional(env, "AGENT_CORE_VOTES_RETENTION_DAYS") ?? String(fallback);
  const days = Number(text);
  if (!/^[0-9]{1,4}$/.test(text) || days < votesRetentionRange.min || days > votesRetentionRange.max) throw invalidSetting("AGENT_CORE_VOTES_RETENTION_DAYS", "must be a whole number of days from 1 to 3650");
  return days;
}

/**
 * The ownership lock's timings (ADR 0050). The timeout must leave room for two
 * missed checks, so a holder that is cut off sees its loss before Postgres
 * frees the lock for another copy.
 */
export function ownershipSettings(env: Env): OwnershipSettings {
  const checkSeconds = wholeNumber(env, "AGENT_CORE_OWNERSHIP_CHECK_SECONDS", defaultOwnership.checkSeconds, 1, 60);
  const timeoutSeconds = wholeNumber(env, "AGENT_CORE_OWNERSHIP_TIMEOUT_SECONDS", defaultOwnership.timeoutSeconds, 3, 600);
  if (timeoutSeconds < 3 * checkSeconds) throw invalidSetting("AGENT_CORE_OWNERSHIP_TIMEOUT_SECONDS", "must be at least three times AGENT_CORE_OWNERSHIP_CHECK_SECONDS", "AGENT_CORE_OWNERSHIP_CHECK_SECONDS");
  return { checkSeconds, timeoutSeconds };
}

/** The Postgres connection: AGENT_CORE_DATABASE_URL, or its five parts. The operator CLI reads the access ledger with it (ADR 0047). */
export function databaseSettings(env: Env): Config["database"] {
  return optional(env, "AGENT_CORE_DATABASE_URL") !== undefined
    ? { connectionString: required(env, "AGENT_CORE_DATABASE_URL") }
    : { host: required(env, "AGENT_CORE_DATABASE_HOST"), port: Number(optional(env, "AGENT_CORE_DATABASE_PORT") ?? "5432"), user: required(env, "AGENT_CORE_DATABASE_USER"), password: required(env, "AGENT_CORE_DATABASE_PASSWORD"), database: required(env, "AGENT_CORE_DATABASE_NAME") };
}

const peerFields = ["username", "name", "scope", "howToAsk"] as const;

/**
 * AGENT_CORE_PEER_BOTS: a JSON list of the other bots on this workspace, each
 * {"username", "name", "scope", "howToAsk"}, so the bot can say in one line
 * what a neighbour is for and how to ask it. Empty by default. Each text is
 * one line of plain words; an error names the setting and the position,
 * never a value.
 */
export function peerBots(env: Env): PeerBot[] {
  const text = optional(env, "AGENT_CORE_PEER_BOTS");
  if (text === undefined) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw invalidSetting("AGENT_CORE_PEER_BOTS", "must be a JSON list of bots"); }
  if (!Array.isArray(parsed) || parsed.length > 20) throw invalidSetting("AGENT_CORE_PEER_BOTS", "must be a JSON list of at most 20 bots");
  const bots = parsed.map((item: unknown, index): PeerBot => {
    const where = `AGENT_CORE_PEER_BOTS at position ${String(index)} (from 0)`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new SettingError(["AGENT_CORE_PEER_BOTS"], `${where} must be an object with ${peerFields.join(", ")}`);
    const record = item as Record<string, unknown>;
    if (Object.keys(record).some((key) => !(peerFields as readonly string[]).includes(key))) throw new SettingError(["AGENT_CORE_PEER_BOTS"], `${where} has a field other than ${peerFields.join(", ")}`);
    const [username = "", name = "", scope = "", howToAsk = ""] = peerFields.map((field) => {
      const value = record[field];
      const limit = field === "username" || field === "name" ? 64 : 300;
      if (typeof value !== "string" || value.trim() === "" || value.length > limit || /[\r\n]/.test(value)) throw new SettingError(["AGENT_CORE_PEER_BOTS"], `${where} needs ${field}: one line of text, up to ${String(limit)} characters`);
      return value.trim();
    });
    if (!/^@?[A-Za-z0-9._-]{1,64}$/.test(username)) throw new SettingError(["AGENT_CORE_PEER_BOTS"], `${where} needs username: a Rocket.Chat username such as qa-agent.bot`);
    return { username: username.replace(/^@/, ""), name, scope, howToAsk };
  });
  if (new Set(bots.map((bot) => bot.username.toLowerCase())).size !== bots.length) throw invalidSetting("AGENT_CORE_PEER_BOTS", "lists a username twice");
  return bots;
}

/**
 * Operator-selected web search provider (`AGENT_CORE_WEB_PROVIDER`), off (`none`) by default.
 * The text of each search is sent to the search provider you choose.
 * This version supports free search only: a self-hosted SearXNG endpoint, or a Brave/Tavily
 * free-tier key with `AGENT_CORE_WEB_PRICE_USD` explicitly set to `"0"`. Missing or non-zero
 * price refuses start-up with `web-search-priced-not-supported`.
 */
function webSearch(env: Env): WebSearchSettings | undefined {
  const provider = optional(env, "AGENT_CORE_WEB_PROVIDER") ?? "none";
  const endpoint = optional(env, "AGENT_CORE_WEB_ENDPOINT");
  const policy = optional(env, "AGENT_CORE_WEB_DATA_POLICY");
  const braveKey = optional(env, "AGENT_CORE_WEB_BRAVE_API_KEY");
  const tavilyKey = optional(env, "AGENT_CORE_WEB_TAVILY_API_KEY");
  const priceText = optional(env, "AGENT_CORE_WEB_PRICE_USD");
  const capText = optional(env, "AGENT_CORE_WEB_DAILY_CAP");
  const cacheTtlText = optional(env, "AGENT_CORE_WEB_CACHE_TTL_SECONDS");
  const capFile = optional(env, "AGENT_CORE_WEB_CAP_FILE");
  if (provider === "none") {
    const extra = [
      ["AGENT_CORE_WEB_ENDPOINT", endpoint],
      ["AGENT_CORE_WEB_DATA_POLICY", policy],
      ["AGENT_CORE_WEB_BRAVE_API_KEY", braveKey],
      ["AGENT_CORE_WEB_TAVILY_API_KEY", tavilyKey],
      ["AGENT_CORE_WEB_PRICE_USD", priceText],
      ["AGENT_CORE_WEB_DAILY_CAP", capText],
      ["AGENT_CORE_WEB_CACHE_TTL_SECONDS", cacheTtlText],
      ["AGENT_CORE_WEB_CAP_FILE", capFile],
    ].filter(([, value]) => value !== undefined).map(([name = ""]) => name);
    if (extra.length > 0) {
      throw invalidSetting("AGENT_CORE_WEB_PROVIDER", `is none, so ${extra.join(", ")} must not be set`, ...extra);
    }
    return undefined;
  }
  if (provider !== "searxng" && provider !== "brave" && provider !== "tavily") {
    throw invalidSetting("AGENT_CORE_WEB_PROVIDER", "must be none, brave, tavily, or searxng");
  }
  if (capFile === undefined || !isAbsolute(capFile)) {
    throw invalidSetting("AGENT_CORE_WEB_CAP_FILE", "must be an absolute file path for the durable daily web search counter", "AGENT_CORE_WEB_PROVIDER");
  }
  const dailyCap = wholeNumber(env, "AGENT_CORE_WEB_DAILY_CAP", DEFAULT_WEB_SEARCH_DAILY_CAP, 1, MAX_WEB_SEARCH_DAILY_CAP);
  const cacheTtlSeconds = wholeNumber(env, "AGENT_CORE_WEB_CACHE_TTL_SECONDS", DEFAULT_WEB_SEARCH_CACHE_TTL_SECONDS, 0, MAX_WEB_SEARCH_CACHE_TTL_SECONDS);
  if (provider === "searxng") {
    if (braveKey !== undefined) throw invalidSetting("AGENT_CORE_WEB_BRAVE_API_KEY", "applies only to AGENT_CORE_WEB_PROVIDER brave", "AGENT_CORE_WEB_PROVIDER");
    if (tavilyKey !== undefined) throw invalidSetting("AGENT_CORE_WEB_TAVILY_API_KEY", "applies only to AGENT_CORE_WEB_PROVIDER tavily", "AGENT_CORE_WEB_PROVIDER");
    if (priceText !== undefined) throw invalidSetting("AGENT_CORE_WEB_PRICE_USD", "applies only to brave or tavily (must be 0)", "AGENT_CORE_WEB_PROVIDER");
    if (policy !== "operator-local" && policy !== "provider-attested") {
      throw invalidSetting("AGENT_CORE_WEB_DATA_POLICY", "must be operator-local or provider-attested for searxng", "AGENT_CORE_WEB_PROVIDER");
    }
    if (endpoint === undefined) {
      throw invalidSetting("AGENT_CORE_WEB_ENDPOINT", "is required when AGENT_CORE_WEB_PROVIDER is searxng", "AGENT_CORE_WEB_PROVIDER");
    }
    let validatedEndpoint: string;
    try {
      validatedEndpoint = validateSearxngEndpoint(endpoint, policy);
    } catch {
      throw invalidSetting("AGENT_CORE_WEB_ENDPOINT", "must be an https URL or a literal loopback or private-network http URL matching AGENT_CORE_WEB_DATA_POLICY", "AGENT_CORE_WEB_DATA_POLICY");
    }
    return { provider: "searxng", endpoint: validatedEndpoint, dataPolicy: policy, dailyCap, cacheTtlSeconds, capFile };
  }
  if (policy !== "provider-attested") {
    throw invalidSetting("AGENT_CORE_WEB_DATA_POLICY", `must be provider-attested when AGENT_CORE_WEB_PROVIDER is ${provider}`, "AGENT_CORE_WEB_PROVIDER");
  }
  if (provider === "brave") {
    if (tavilyKey !== undefined) throw invalidSetting("AGENT_CORE_WEB_TAVILY_API_KEY", "applies only to AGENT_CORE_WEB_PROVIDER tavily", "AGENT_CORE_WEB_PROVIDER");
    if (endpoint !== undefined && endpoint !== BRAVE_SEARCH_ENDPOINT) {
      throw invalidSetting("AGENT_CORE_WEB_ENDPOINT", `must be ${BRAVE_SEARCH_ENDPOINT} when set for brave`, "AGENT_CORE_WEB_PROVIDER");
    }
    if (braveKey === undefined) {
      throw invalidSetting("AGENT_CORE_WEB_BRAVE_API_KEY", "is required when AGENT_CORE_WEB_PROVIDER is brave", "AGENT_CORE_WEB_PROVIDER");
    }
    if (!isValidWebApiKey(braveKey)) {
      throw invalidSetting("AGENT_CORE_WEB_BRAVE_API_KEY", "must contain printable non-whitespace ASCII characters only");
    }
    const pricePerSearchUsd = validateZeroWebPriceUsd(priceText);
    return {
      provider: "brave",
      endpoint: BRAVE_SEARCH_ENDPOINT,
      credential: seal(braveKey),
      pricePerSearchUsd,
      dataPolicy: "provider-attested",
      dailyCap,
      cacheTtlSeconds,
      capFile,
    };
  }
  if (braveKey !== undefined) throw invalidSetting("AGENT_CORE_WEB_BRAVE_API_KEY", "applies only to AGENT_CORE_WEB_PROVIDER brave", "AGENT_CORE_WEB_PROVIDER");
  if (endpoint !== undefined && endpoint !== TAVILY_SEARCH_ENDPOINT) {
    throw invalidSetting("AGENT_CORE_WEB_ENDPOINT", `must be ${TAVILY_SEARCH_ENDPOINT} when set for tavily`, "AGENT_CORE_WEB_PROVIDER");
  }
  if (tavilyKey === undefined) {
    throw invalidSetting("AGENT_CORE_WEB_TAVILY_API_KEY", "is required when AGENT_CORE_WEB_PROVIDER is tavily", "AGENT_CORE_WEB_PROVIDER");
  }
  if (!isValidWebApiKey(tavilyKey)) {
    throw invalidSetting("AGENT_CORE_WEB_TAVILY_API_KEY", "must contain printable non-whitespace ASCII characters only");
  }
  const pricePerSearchUsd = validateZeroWebPriceUsd(priceText);
  return {
    provider: "tavily",
    endpoint: TAVILY_SEARCH_ENDPOINT,
    credential: seal(tavilyKey),
    pricePerSearchUsd,
    dataPolicy: "provider-attested",
    dailyCap,
    cacheTtlSeconds,
    capFile,
  };
}

/**
 * Mastra's gateway reads <PROVIDER>_BASE_URL as the provider's address for a route without a URL (model-destinations.ts).
 * Set at all, it must be exactly the address this route sends to; anything else is refused at start, as
 * OPENROUTER_BASE_URL with surrounding whitespace is. Read raw, as the gateway reads it.
 */
function ambientBase(env: Env, provider: string, url: string | undefined): void {
  const name = ambientBaseSettings[provider];
  if (name === undefined || env[name] === undefined) return;
  if (env[name] !== (url ?? providerBases[provider])) throw invalidSetting(name, `must be unset, or exactly the address the ${provider} route sends to; Mastra's gateway would send there instead`, url === undefined ? "AGENT_CORE_MODEL_PROVIDER" : "AGENT_CORE_MODEL_URL");
}

/** The route's key: AGENT_CORE_MODEL_API_KEY_FILE's sealed file (consumers/model-key-file.ts), or the key variables; one source only. */
function modelKey(env: Env, provider: string): { credential: Secret; keyFile?: ModelKeyFileStamp } {
  const file = optional(env, "AGENT_CORE_MODEL_API_KEY_FILE");
  if (file === undefined) {
    // AGENT_CORE_MODEL_API_KEY works for any provider; the OpenRouter route also accepts the existing AGENT_CORE_OPENROUTER_API_KEY.
    const name = optional(env, "AGENT_CORE_MODEL_API_KEY") !== undefined || provider !== "openrouter" ? "AGENT_CORE_MODEL_API_KEY" : "AGENT_CORE_OPENROUTER_API_KEY";
    return { credential: seal(required(env, name)) };
  }
  const others = ["AGENT_CORE_MODEL_API_KEY", "AGENT_CORE_OPENROUTER_API_KEY"].filter((name) => optional(env, name) !== undefined);
  if (others.length > 0) throw invalidSetting("AGENT_CORE_MODEL_API_KEY_FILE", `must not be set with ${others.join(" or ")}: a route has one key source`, ...others);
  try {
    const read = readModelKeyFile(file);
    return { credential: read.credential, keyFile: read.stamp };
  } catch (error) {
    throw invalidSetting("AGENT_CORE_MODEL_API_KEY_FILE", `must name a regular file in its own folder holding one key, owner-only (0400 or 0600) or root:<engine group> 0440 as kubelet delivers it with an fsGroup (${error instanceof ModelKeyFileError ? error.reason : "model-key-file-missing"})`);
  }
}

type RouteSettings = Pick<ModelSettings, "routeClass" | "dailyCapUsd" | "dailyCapNanoUsd" | "dailyCallCap">;

/**
 * AGENT_CORE_MODEL_ROUTE_CLASS and its cap (R1), checked against the route's prices and data policy. `classed` is
 * every route but the legacy OpenRouter default on OpenRouter's own address (openRouterNative), with or without
 * AGENT_CORE_MODEL_PROVIDER openrouter; it needs the class. priced needs the route's USD prices; its daily dollar cap is
 * AGENT_CORE_MODEL_DAILY_CAP_USD or the host's day budget, which only the token host knows (token-agent/routes.ts
 * routeCap). unmetered needs AGENT_CORE_MODEL_DAILY_CALL_CAP and no prices or dollar cap; local needs an operator-local
 * data policy and no prices or cap. Sample prices are never defaults: every figure is the operator's.
 */
function routeSettings(env: Env, classed: boolean, policy: DataPolicy | DeclaredDataPolicy, usage: UsageSettings, route: string): RouteSettings {
  const declared = optional(env, "AGENT_CORE_MODEL_ROUTE_CLASS");
  const capUsd = optional(env, "AGENT_CORE_MODEL_DAILY_CAP_USD");
  const callCap = optional(env, "AGENT_CORE_MODEL_DAILY_CALL_CAP");
  const prices = "AGENT_CORE_MODEL_*_PRICE_PER_MILLION";
  const priced = usage.prices[route] !== undefined;
  if (declared === undefined) {
    if (classed) throw new ModelRouteRefusal("model-route-class-required", ["AGENT_CORE_MODEL_ROUTE_CLASS", "AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL_URL", "OPENROUTER_BASE_URL"], "AGENT_CORE_MODEL_ROUTE_CLASS must be priced, unmetered or local for any route but OpenRouter's own address (a provider other than openrouter, AGENT_CORE_MODEL_URL, or OPENROUTER_BASE_URL elsewhere)");
    const stray = capUsd !== undefined ? "AGENT_CORE_MODEL_DAILY_CAP_USD" : callCap !== undefined ? "AGENT_CORE_MODEL_DAILY_CALL_CAP" : undefined;
    if (stray !== undefined) throw invalidSetting(stray, "needs AGENT_CORE_MODEL_ROUTE_CLASS", "AGENT_CORE_MODEL_ROUTE_CLASS");
    return {};
  }
  const routeClass = routeClasses.find((name) => name === declared);
  if (routeClass === undefined) throw invalidSetting("AGENT_CORE_MODEL_ROUTE_CLASS", `must be ${routeClasses.join(", ")}`);
  if (routeClass === "priced") {
    if (!priced || usage.currency !== "USD") throw new SettingError([prices, "AGENT_CORE_USAGE_CURRENCY", "AGENT_CORE_MODEL_ROUTE_CLASS"], `AGENT_CORE_MODEL_ROUTE_CLASS priced needs ${prices} for the route and AGENT_CORE_USAGE_CURRENCY USD`);
    if (callCap !== undefined) throw invalidSetting("AGENT_CORE_MODEL_DAILY_CALL_CAP", "applies only to AGENT_CORE_MODEL_ROUTE_CLASS unmetered", "AGENT_CORE_MODEL_ROUTE_CLASS");
    if (capUsd === undefined) return { routeClass };
    return { routeClass, ...dailyCapUsd(capUsd) };
  }
  const forbidden = [...(priced ? [prices] : []), ...(capUsd === undefined ? [] : ["AGENT_CORE_MODEL_DAILY_CAP_USD"]), ...(routeClass === "local" && callCap !== undefined ? ["AGENT_CORE_MODEL_DAILY_CALL_CAP"] : [])];
  if (forbidden.length > 0) throw new SettingError([...forbidden, "AGENT_CORE_MODEL_ROUTE_CLASS"], `${forbidden.join(" and ")} must not be set for AGENT_CORE_MODEL_ROUTE_CLASS ${routeClass}`);
  if (routeClass === "local") {
    if (!("class" in policy) || policy.class !== "operator-local") throw invalidSetting("AGENT_CORE_MODEL_ROUTE_CLASS", "local needs AGENT_CORE_MODEL_DATA_POLICY operator-local", "AGENT_CORE_MODEL_DATA_POLICY");
    return { routeClass };
  }
  if (callCap === undefined) throw new ModelRouteRefusal("model-route-cap-required", ["AGENT_CORE_MODEL_DAILY_CALL_CAP", "AGENT_CORE_MODEL_ROUTE_CLASS"], "AGENT_CORE_MODEL_ROUTE_CLASS unmetered needs AGENT_CORE_MODEL_DAILY_CALL_CAP");
  return { routeClass, dailyCallCap: dailyCallCap(callCap) };
}

/**
 * The single route from AGENT_CORE_MODEL_* (and the key settings): its address, data policy, key, prices, class and
 * cap. A provider whose address is not fixed in code (model-destinations.ts providerBases) needs AGENT_CORE_MODEL_URL,
 * so no route takes its address from a <PROVIDER>_BASE_URL Mastra's gateway would read (P3-1).
 */
function singleRoute(env: Env, { provider, modelId }: { provider: string; modelId: string }): { model: ModelSettings; usage: UsageSettings } {
  const url = modelUrl(env);
  if (url === undefined && providerBases[provider] === undefined) throw invalidSetting("AGENT_CORE_MODEL_URL", `is required for AGENT_CORE_MODEL_PROVIDER other than ${Object.keys(providerBases).join(", ")}: no other provider's address is fixed`, "AGENT_CORE_MODEL_PROVIDER");
  const at = url === undefined ? "OPENROUTER_BASE_URL" : "AGENT_CORE_MODEL_URL";
  refuseOtherProviderOrigin(provider, url ?? nativeProviderBase(provider, env), [at, "AGENT_CORE_MODEL_PROVIDER"], at);
  const policy = dataPolicy(env, provider, url);
  ambientBase(env, provider, url);
  const key = modelKey(env, provider);
  const usage = usageSettings(env, { main: qualifiedModel(provider, modelId) });
  // Only OpenRouter's own address keeps the legacy default without a class, whether or not AGENT_CORE_MODEL_PROVIDER
  // names it; any other provider, or OpenRouter at another address, needs a class and its cap (R1).
  const route = routeSettings(env, !openRouterNative({ provider, url, dataPolicy: policy }), policy, usage, qualifiedModel(provider, modelId));
  return { usage, model: { provider, id: modelId, apiKey: managedKey, credential: key.credential, ...(key.keyFile === undefined ? {} : { keyFile: key.keyFile }), ...(url === undefined ? {} : { url }), dataPolicy: policy, budget: modelBudget(env), firstContentMs: firstContentMs(env), ...route } };
}

/**
 * TOKEN_AGENT_MODEL_ROUTES_FILE or TOKEN_AGENT_MODEL_ROUTES (model-catalogue.ts), never beside a single-route setting.
 * A route whose key file cannot be read is kept, without a key, for the token host to mark unavailable; the start
 * stops here only for the document itself.
 */
function modelRoutes(env: Env): { model: ModelSettings; usage: UsageSettings; routes: NonNullable<Config["modelRoutes"]> } | undefined {
  const source = modelRoutesSource(env);
  if (source === undefined) return undefined;
  const single = singleRouteSettings(env);
  if (single.length > 0) throw new SettingError([source.setting, ...single], `${source.setting} must not be set with ${single.join(", ")}: the model routes have one source`);
  const raw = source.read();
  const catalogue = parseModelRoutes(raw, source.setting, operatorMaxModelRoutes(env["TOKEN_AGENT_MAX_MODEL_ROUTES"]));
  refuseOfflineRoutes(catalogue, offline(env));
  const keys = new Map(catalogue.routes.filter((route) => route.enabled && route.keyFile !== undefined).map((route) => [route.id, readRouteKey(route.keyFile ?? "")]));
  const keyed = catalogue.routes.find((route) => { const key = keys.get(route.id); return key !== undefined && "credential" in key; });
  const primary = keyed ?? catalogue.routes.find((route) => route.enabled) ?? catalogue.routes[0];
  if (primary === undefined) throw invalidSetting(source.setting, "must list at least one route");
  const key = keys.get(primary.id);
  const usage = routesUsageSettings(env, catalogue);
  return {
    usage, routes: { catalogue, keys, source, raw },
    model: { ...primary.model, ...(key !== undefined && "credential" in key ? { credential: key.credential, keyFile: key.stamp } : {}) },
  };
}

/** The Rocket.Chat app's address (AGENT_CORE_ROCKETCHAT_APP_URL) without trailing slashes; it must start http:// or https://. */
export function rocketChatAppUrl(env: Env): string {
  const appUrl = required(env, "AGENT_CORE_ROCKETCHAT_APP_URL").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(appUrl)) throw invalidSetting("AGENT_CORE_ROCKETCHAT_APP_URL", "must be an http(s) URL");
  return appUrl;
}

/**
 * The single route's provider and model (AGENT_CORE_MODEL_PROVIDER and AGENT_CORE_MODEL), as the engine and the image
 * CLI read them. A route keyed by AGENT_CORE_MODEL_API_KEY or AGENT_CORE_MODEL_API_KEY_FILE, which may hold any
 * provider's key, must state both, so that key never goes to OpenRouter by default. Only the OpenRouter-named
 * AGENT_CORE_OPENROUTER_API_KEY keeps the OpenRouter default, and only on OpenRouter's own address: with
 * AGENT_CORE_MODEL_URL, or OPENROUTER_BASE_URL elsewhere, it states both too.
 */
export function singleRouteModel(env: Env): { provider: string; modelId: string } {
  const missing = ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL"].filter((name) => optional(env, name) === undefined);
  if (missing.length > 0) {
    if (optional(env, "AGENT_CORE_MODEL_API_KEY") !== undefined || optional(env, "AGENT_CORE_MODEL_API_KEY_FILE") !== undefined) throw new ModelProviderRequired(missing, "beside AGENT_CORE_MODEL_API_KEY or AGENT_CORE_MODEL_API_KEY_FILE");
    // The OpenRouter default holds only on OpenRouter's own address: read raw, as the data policy reads OPENROUTER_BASE_URL.
    const ambient = env["OPENROUTER_BASE_URL"];
    if (optional(env, "AGENT_CORE_MODEL_URL") !== undefined || (ambient !== undefined && !openRouterAddress(ambient))) throw new ModelProviderRequired(missing, "with AGENT_CORE_MODEL_URL, or with OPENROUTER_BASE_URL off OpenRouter's own address");
  }
  const provider = optional(env, "AGENT_CORE_MODEL_PROVIDER") ?? defaultProvider;
  if (!/^[a-z0-9-]+$/.test(provider)) throw invalidSetting("AGENT_CORE_MODEL_PROVIDER", "must be a Mastra provider id such as openrouter");
  const modelId = optional(env, "AGENT_CORE_MODEL") ?? defaultModel;
  if (!/^[A-Za-z0-9._:~-]+(?:\/[A-Za-z0-9._:~-]+)*$/.test(modelId)) throw invalidSetting("AGENT_CORE_MODEL", `must be a model id such as ${defaultModel}`);
  refuseKeyShapedRoute([provider, modelId], ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL"], "AGENT_CORE_MODEL_PROVIDER or AGENT_CORE_MODEL");
  return { provider, modelId };
}

export function loadConfig(env: Env): Config {
  const maxSteps = Number(optional(env, "AGENT_CORE_MAX_STEPS") ?? "40");
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 200) throw invalidSetting("AGENT_CORE_MAX_STEPS", "must be an integer from 1 to 200");
  const runDeadlineSeconds = Number(optional(env, "AGENT_CORE_RUN_DEADLINE_SECONDS") ?? "240");
  if (!Number.isInteger(runDeadlineSeconds) || runDeadlineSeconds < 5 || runDeadlineSeconds > 1800) throw invalidSetting("AGENT_CORE_RUN_DEADLINE_SECONDS", "must be an integer from 5 to 1800");
  const drain = optional(env, "AGENT_CORE_DRAIN_SECONDS");
  if (drain !== undefined && (!/^\d+$/.test(drain) || Number(drain) > 3600)) throw invalidSetting("AGENT_CORE_DRAIN_SECONDS", "must be a whole number of seconds from 0 to 3600");
  const drainSeconds = drain === undefined ? undefined : Number(drain);
  const memoryRetentionDays = retentionDays(env);
  const ownership = ownershipSettings(env);
  const limits = questionLimits(env);
  const port = Number(optional(env, "AGENT_CORE_PORT") ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalidSetting("AGENT_CORE_PORT", "must be a TCP port");
  const appUrl = rocketChatAppUrl(env);
  const repositories = (optional(env, "AGENT_CORE_GITHUB_REPOSITORIES")?.split(/[\s,]+/).filter(Boolean)) ?? [];
  if (repositories.some((name) => !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name))) throw invalidSetting("AGENT_CORE_GITHUB_REPOSITORIES", "must list owner/name pairs");
  const routes = modelRoutes(env);
  const route = routes ?? singleRoute(env, singleRouteModel(env));
  const rawGitHubMode = optional(env, "AGENT_CORE_GITHUB_MODE");
  if (rawGitHubMode !== undefined && rawGitHubMode !== "token" && rawGitHubMode !== "public") {
    throw invalidSetting("AGENT_CORE_GITHUB_MODE", `must be ${githubModes.join(" or ")}`);
  }
  const githubMode: GitHubMode = rawGitHubMode ?? defaultGitHubMode;
  const token = optional(env, "AGENT_CORE_GITHUB_TOKEN");
  const jiraSettings = jira(env);
  const weatherContact = optional(env, "AGENT_CORE_WEATHER_CONTACT");
  if (weatherContact !== undefined && !isValidWeatherContact(weatherContact)) {
    throw invalidSetting("AGENT_CORE_WEATHER_CONTACT", "must be a public https URL or contact email address without spaces or parentheses");
  }
  const weatherSettings: WeatherSettings | undefined = weatherContact === undefined ? undefined : { contact: weatherContact };
  const webSettings = webSearch(env);
  // The offline profile (offline.ts): a public destination stops the start here, by its setting's name.
  refuseOfflineDestinations(env, { web: webSettings, weather: weatherSettings, jira: jiraSettings });
  if (routes === undefined) refuseOfflineRoute(route.model, { policy: "AGENT_CORE_MODEL_DATA_POLICY", url: "AGENT_CORE_MODEL_URL" }, "", offline(env));
  const rcWebHost = rocketChatWebHost(env);
  const roomCallsPerQuestion = wholeNumber(env, "AGENT_CORE_ROOM_CALLS_PER_QUESTION", defaultRoomCallsPerQuestion, 1, maxRoomCallsPerQuestion);
  const roomMessagesPerQuestion = wholeNumber(env, "AGENT_CORE_ROOM_MESSAGES_PER_QUESTION", defaultRoomMessagesPerQuestion, 1, maxRoomMessagesPerQuestion);
  return {
    offline: offline(env),
    usage: route.usage,
    host: optional(env, "AGENT_CORE_BIND_HOST") ?? "0.0.0.0",
    port,
    database: databaseSettings(env),
    appSecret: required(env, "AGENT_CORE_ROCKETCHAT_APP_SECRET"),
    appUrl,
    model: route.model,
    ...(routes === undefined ? {} : { modelRoutes: routes.routes }),
    maxSteps,
    runDeadlineSeconds,
    modelRetryWaitsMs: modelRetryWaitsMs(env),
    ...(drainSeconds === undefined ? {} : { drainSeconds }),
    memoryRetentionDays,
    votesRetentionDays: votesRetentionDays(env, memoryRetentionDays),
    lessons: {
      maxLessons: wholeNumber(env, "AGENT_CORE_LESSONS_MAX", DEFAULT_LESSONS_MAX, 1, 100),
      ttlDays: wholeNumber(env, "AGENT_CORE_LESSONS_TTL_DAYS", DEFAULT_LESSONS_TTL_DAYS, 1, 3650),
      tokenBudget: wholeNumber(env, "AGENT_CORE_LESSONS_TOKEN_BUDGET", DEFAULT_LESSONS_TOKEN_BUDGET, MIN_LESSONS_TOKEN_BUDGET, 4096),
    },
    ownership,
    // An audit trail outlives the thread memory it describes; the default is the owner's to confirm (ADR 0047).
    ledgerRetentionDays: wholeNumber(env, "AGENT_CORE_LEDGER_RETENTION_DAYS", defaultLedgerRetentionDays, 1, 3650),
    limits,
    skillsDir: optional(env, "AGENT_CORE_SKILLS_DIR") ?? ".skills",
    skillsRequireStatedNeeds: trueOrFalse(env, "AGENT_CORE_SKILLS_REQUIRE_STATED_NEEDS"),
    github: githubMode === "public"
      ? { mode: "public", repositories, ...(token === undefined ? {} : { tokenIgnored: true }) }
      : { mode: "token", repositories, ...(token === undefined ? {} : { token: managedKey, credential: seal(token) }) },
    ...(jiraSettings === undefined ? {} : { jira: jiraSettings }),
    ...(weatherSettings === undefined ? {} : { weather: weatherSettings }),
    ...(webSettings === undefined ? {} : { web: webSettings }),
    ...(rcWebHost === undefined ? {} : { rocketChatWebHost: rcWebHost }),
    roomCallsPerQuestion,
    roomMessagesPerQuestion,
    peerBots: peerBots(env),
  };
}

/**
 * OpenRouter's app attribution headers, so its usage pages name this product
 * instead of "Unknown". Nothing from a request or internal team path goes in
 * them (ADR 0035).
 */
export function openRouterHeaders(): Record<string, string> {
  return { "HTTP-Referer": "https://github.com/Canepro/agent-core", "X-OpenRouter-Title": "Agent Core" };
}

/** The attribution headers on an OpenRouter route; undefined on another provider, which gets no OpenRouter headers. */
export function openRouterAttribution(route: { readonly provider: string }): Record<string, string> | undefined {
  return route.provider === "openrouter" ? openRouterHeaders() : undefined;
}

/**
 * Whether a route sends to OpenRouter's own address: no URL, or a URL on OpenRouter's own origin (openRouterAddress,
 * as the data policy and the routes document decide it), and no OPENROUTER_BASE_URL elsewhere, which the data policy
 * then marks with a declared class. Only such a route has an OpenRouter key whose limit OpenRouter's GET /api/v1/key
 * reads (token-agent/key-ceiling.ts).
 */
export function openRouterNative(route: Pick<ModelSettings, "provider" | "url" | "dataPolicy">): boolean {
  return route.provider === "openrouter" && (route.url === undefined || openRouterAddress(route.url)) && !(route.dataPolicy !== undefined && "class" in route.dataPolicy && route.dataPolicy.class !== undefined);
}

/** The exact sentence an admin reads for a provider-attested route (R6): who makes the statement, and what it states. */
export const providerAttestedSummary = "The workspace operator, not Rocket.Chat or agent-core, attests that this provider account's contract and settings meet the organization's retention and training rules.";
const operatorLocalSummary = "Operator-local private endpoint (no third-party traffic)";

/** A route's data policy in one fixed line for the Agents page (R6, ADR 0067); built from settings, never from a request. */
export function dataPolicySummary(policy: DataPolicy | DeclaredDataPolicy): string {
  const declared = (name: DataPolicyClass) => name === "provider-attested" ? providerAttestedSummary : operatorLocalSummary;
  if (!("dataCollection" in policy)) return declared(policy.class);
  const routing = policy.dataCollection === "deny" && policy.zdr ? "OpenRouter zero-data-retention (zdr=true, data_collection=deny)" : `OpenRouter routing (zdr=${String(policy.zdr)}, data_collection=${policy.dataCollection})`;
  return policy.class === undefined ? routing : `${routing}. ${declared(policy.class)}`;
}

export interface ModelRoute { id: `${string}/${string}`; apiKey: string; credential?: Secret; api?: "chat" | "responses"; url?: string; headers?: Record<string, string> }

/** A route's settings with the managed key marker in place of a key (consumers/model.ts); its key travels apart, sealed. */
export function managedModelSettings(settings: Omit<ModelSettings, "apiKey" | "credential" | "keyFile">): Omit<ModelSettings, "credential" | "keyFile"> {
  return { ...settings, apiKey: managedKey };
}

/** A route's sealed key: the one it was read with, else its setting's value sealed. */
export function routeCredential(model: Pick<ModelSettings, "credential" | "apiKey">): Secret {
  return model.credential ?? seal(model.apiKey);
}

/** The one name for a model in a route id, in usage rows and in the price table: `<provider>/<model id>`. */
export function qualifiedModel(provider: string, id: string): `${string}/${string}` {
  return `${provider}/${id}`;
}

/**
 * The Mastra model config for the configured route and the team that runs it; the agent uses nothing else.
 * The one place a route's address, key and headers are put together: the planning and reproduction routes
 * are this route with another model id.
 */
export function modelConfig(config: Pick<Config, "model">): ModelRoute {
  const headers = openRouterAttribution(config.model);
  return { id: qualifiedModel(config.model.provider, config.model.id), apiKey: managedKey, credential: routeCredential(config.model), ...(config.model.url === undefined ? {} : { url: config.model.url }), ...(config.model.api === undefined ? {} : { api: config.model.api }), ...(headers === undefined ? {} : { headers }) };
}

/**
 * OpenRouter's provider routing fields for the configured policy, as they go
 * in a request body: a field turned off is left out, so OpenRouter's account
 * default applies to it. Undefined when nothing applies.
 */
export function providerRouting(route: { readonly provider: string; readonly dataPolicy?: DataPolicy | DeclaredDataPolicy | undefined }): { data_collection?: "deny"; zdr?: true } | undefined {
  const policy = route.dataPolicy;
  if (route.provider !== "openrouter" || policy === undefined || !("dataCollection" in policy) || (policy.dataCollection === "allow" && !policy.zdr)) return undefined;
  return { ...(policy.dataCollection === "deny" ? { data_collection: "deny" as const } : {}), ...(policy.zdr ? { zdr: true as const } : {}) };
}

export interface ModelProviderOptions {
  openrouter?: { provider: Record<string, string | boolean> };
}

/** Stable non-PII prompt cache key scoped strictly to (team, routeId, agentId); never contains user or room ids. */
export function promptCacheKey(team: string, routeId: string, agentId: string): string {
  const digest = createHash("sha256").update(JSON.stringify([team, routeId, agentId])).digest("hex").slice(0, 32);
  return `agent-core-${digest}`;
}

/**
 * The provider options the agent passes on every model call of a route: OpenRouter routes keep their ADR 0067
 * provider routing fields untouched.
 */
export function modelProviderOptions(
  route: { readonly provider: string; readonly dataPolicy?: DataPolicy | DeclaredDataPolicy | undefined },
): ModelProviderOptions | undefined {
  const provider = providerRouting(route);
  return provider === undefined ? undefined : { openrouter: { provider: { ...provider } } };
}
