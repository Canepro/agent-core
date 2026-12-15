import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  type DataPolicy, type DeclaredDataPolicy, defaultFirstContentSeconds, defaultModelBudget, managedModelSettings, type ModelSettings, ModelRouteRefusal,
  openRouterAddress, privateHost, qualifiedModel, refuseKeyShapedRoute, refuseOtherProviderOrigin, supportsEphemeralPromptCaching, validateRouteUrl,
} from "./config.ts";
import { ModelKeyFileError, type ModelKeyFileRefusal, type ModelKeyFileStamp, readModelKeyFile } from "./consumers/model-key-file.ts";
import { ambientBaseSettings, providerBases } from "./model-destinations.ts";
import type { Secret } from "./secrets/types.ts";
import { invalidSetting, SettingError } from "./setting-error.ts";
import { nanoDown } from "./spend/decimal.ts";
import { commonSettings } from "./usage-config.ts";
import type { Prices, UsageSettings } from "./usage.ts";

// The token engine's model routes as one catalogue (design note sections 4, 7 and 8): from
// TOKEN_AGENT_MODEL_ROUTES_FILE, which a SIGHUP or a signed POST /reload reads again, or the inline
// TOKEN_AGENT_MODEL_ROUTES, and never beside the single-route AGENT_CORE_MODEL_* settings, so a deployment has one
// source of truth. The whole document is checked before anything uses it: a strict schema, then each route by the
// rules the single route keeps in config.ts. Every route declares its class (R1): priced with its USD prices per
// million tokens and a day dollar cap (its own, or the host's day budget, which only the token host knows), unmetered
// with a day call cap and no prices, local on a literal private address with neither. Every route declares its data
// policy (ADR 0067, R6): OpenRouter's own address keeps OpenRouter's routing settings, any other destination declares
// operator-local or provider-attested. A route without its own URL must be a provider whose address is fixed in code
// (model-destinations.ts), so no route takes its address from a <PROVIDER>_BASE_URL. A key is only ever a file
// (apiKeyFile, read by consumers/model-key-file.ts), never a value in the document. A refusal names the setting and
// the route's place in the list, never a value.

export const routesFileSetting = "TOKEN_AGENT_MODEL_ROUTES_FILE";
export const routesInlineSetting = "TOKEN_AGENT_MODEL_ROUTES";
export type RoutesSetting = typeof routesFileSetting | typeof routesInlineSetting;
/** As many routes as the Agents page's report takes (fork recordContract MAX_ROUTES). */
export const maxModelRoutes = 32;

/** One route of the catalogue: its settings as the single route has them (config.ts), with no key in them. */
export interface CatalogueRoute {
  /** `<provider>/<model id>`: the usage, price and cap name of the route. */
  readonly id: `${string}/${string}`;
  readonly enabled: boolean;
  /** The route's settings without its key, which carry only the managed key marker (config.ts managedModelSettings). */
  readonly model: Readonly<Omit<ModelSettings, "credential" | "keyFile">>;
  /** The sealed key file; absent only on a single route keyed from its environment setting. */
  readonly keyFile?: string | undefined;
  /** A priced route's USD prices per million tokens. */
  readonly prices?: Prices | undefined;
  /** Whether TOKEN_AGENT_KEY_READ_SECONDS reads this OpenRouter key's limit (OpenRouter's own address only); true unless false. */
  readonly openRouterKeyCeiling?: boolean | undefined;
  /**
   * An administrator's route (`routes.admin`, admin/admin-routes.ts): its provider entry's id, and a digest of the key
   * slot it was joined with, so a new key or a moved provider changes the route and the reload rebuilds it. Its key
   * comes from that slot, never a file; every one of its provider requests also takes a call on the host's admin day
   * row (`adminDayCalls`) and asks for at most `budget.reservedTokens` of output.
   */
  readonly admin?: { readonly providerId: string; readonly keySlot: string; readonly adminDayCalls: number } | undefined;
}

export interface RouteCatalogue {
  readonly setting: RoutesSetting | "AGENT_CORE_MODEL";
  /** The document's version: a reload with a lower one is refused whole. */
  readonly version: number;
  readonly routes: readonly CatalogueRoute[];
}

/** Where the routes are read from, and a read that parses them as JSON or refuses with a fixed message. */
export interface RoutesSource { readonly setting: RoutesSetting; read(): unknown }

const text = (env: Readonly<Record<string, string | undefined>>, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
};

/** TOKEN_AGENT_MODEL_ROUTES_FILE or TOKEN_AGENT_MODEL_ROUTES, never both; undefined when neither is set. */
export function modelRoutesSource(env: Readonly<Record<string, string | undefined>>): RoutesSource | undefined {
  const file = text(env, routesFileSetting);
  const inline = text(env, routesInlineSetting);
  if (file !== undefined && inline !== undefined) throw invalidSetting(routesFileSetting, `must not be set with ${routesInlineSetting}: the routes have one source`, routesInlineSetting);
  const parse = (setting: RoutesSetting, read: () => string): unknown => {
    let raw: string;
    // Neither the path nor the text goes in the message: a configuration error names the setting only.
    try { raw = read(); } catch { throw invalidSetting(setting, "could not be read"); }
    try { return JSON.parse(raw); } catch { throw invalidSetting(setting, "must hold one JSON document"); }
  };
  if (file !== undefined) {
    if (!isAbsolute(file)) throw invalidSetting(routesFileSetting, "must be an absolute path");
    return { setting: routesFileSetting, read: () => parse(routesFileSetting, () => readFileSync(file, "utf8")) };
  }
  if (inline !== undefined) return { setting: routesInlineSetting, read: () => parse(routesInlineSetting, () => inline) };
  return undefined;
}

/** The single-route settings a routes document replaces; set beside it, the start refuses (one source of truth). */
export function singleRouteSettings(env: Readonly<Record<string, string | undefined>>): string[] {
  const ambient = ["OPENROUTER_BASE_URL", ...Object.values(ambientBaseSettings)];
  const openRouter = ["AGENT_CORE_OPENROUTER_API_KEY", "AGENT_CORE_OPENROUTER_DATA_COLLECTION", "AGENT_CORE_OPENROUTER_ZDR"];
  return Object.keys(env).filter((name) => ambient.includes(name) ? env[name] !== undefined
    : text(env, name) !== undefined && ((name.startsWith("AGENT_CORE_MODEL") && name !== "AGENT_CORE_MODEL_RETRY_WAITS_SECONDS") || openRouter.includes(name))).sort();
}

const decimal = z.string().regex(/^\d{1,9}(\.\d{1,9})?$/);
/** A route's provider and model id as the routes document takes them; an admin provider id and a listed model id too. */
export const providerPattern = /^[a-z0-9-]{1,64}$/;
export const modelIdPattern = /^[A-Za-z0-9._:~-]+(?:\/[A-Za-z0-9._:~-]+)*$/;
export const dataPolicySchema = z.strictObject({ class: z.enum(["operator-local", "provider-attested"]).optional(), dataCollection: z.enum(["deny", "allow"]).optional(), zdr: z.boolean().optional() });
const routeSchema = z.strictObject({
  id: z.string(),
  provider: z.string().regex(providerPattern),
  modelId: z.string().max(200).regex(modelIdPattern),
  class: z.enum(["priced", "unmetered", "local"]).optional(),
  apiKeyFile: z.string().min(1).max(4096).optional(),
  url: z.string().max(2048).optional(),
  plainHttp: z.string().max(2048).optional(),
  api: z.enum(["chat", "responses"]).optional(),
  budget: z.strictObject({ contextTokens: z.number().int().min(4000).max(10_000_000), reservedTokens: z.number().int().min(1000).max(10_000_000) }).optional(),
  firstContentSeconds: z.number().int().min(5).max(900).optional(),
  prices: z.strictObject({ input: decimal, cachedInput: decimal, output: decimal }).optional(),
  dailyCapUsd: decimal.optional(),
  dailyCapNanoUsd: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  dailyCallCap: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  dataPolicy: dataPolicySchema.optional(),
  promptCaching: z.enum(["off", "auto", "ephemeral"]).optional(),
  openRouterKeyCeiling: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
const documentSchema = (routes: number) => z.strictObject({ version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), routes: z.array(z.unknown()).min(1).max(routes) });

/** A route id as the Agents page takes it: at most 128 characters, no whitespace and no control character. */
const routeIdPattern = /^[^\s\p{Cc}]{3,128}$/u;

/** Whole nano-USD as an exact dollar figure, without trailing zeros. */
export function nanoDollars(nano: number): string {
  const whole = Math.floor(nano / 1e9);
  const fraction = String(nano % 1e9).padStart(9, "0").replace(/0+$/, "");
  return fraction === "" ? String(whole) : `${String(whole)}.${fraction}`;
}

/** Where a schema issue is, as `routes[2].prices.input`: keys and indexes only, never a value. */
function place(path: readonly PropertyKey[]): string {
  return path.reduce<string>((out, key) => typeof key === "number" ? `${out}[${String(key)}]` : out === "" ? String(key) : `${out}.${String(key)}`, "");
}

/**
 * A route's destination as the routes document checks it: a provider with a fixed address or its own url, the url's
 * scheme and plain-HTTP rule, no other provider's origin, and ADR 0067's data policy. The routes file and an admin
 * provider entry (admin/providers.ts) take this one check, so the two never disagree on where a key may go.
 */
export function routeDestination(def: Pick<z.infer<typeof routeSchema>, "provider" | "url" | "plainHttp" | "dataPolicy">, setting: string, where: string): { url: string | undefined; dataPolicy: DataPolicy | DeclaredDataPolicy } {
  // P3-1: only a provider whose address is fixed in code may go without a URL; any other would take <PROVIDER>_BASE_URL.
  if (def.url === undefined && providerBases[def.provider] === undefined) throw invalidSetting(setting, `${where}.url is required for a provider other than ${Object.keys(providerBases).join(", ")}`);
  let url: string | undefined;
  try { url = validateRouteUrl(def.url, def.plainHttp); } catch { throw invalidSetting(setting, `${where}.url must be https, or plain http to a loopback address or to the exact address plainHttp names, with no credentials, query or fragment`); }
  refuseOtherProviderOrigin(def.provider, url, [setting], `${setting} ${where}.url`);
  // ADR 0067: OpenRouter's own address keeps OpenRouter's routing; any other destination declares its class.
  const declared = def.dataPolicy?.class;
  const operatorLocal = (): boolean => url !== undefined && privateHost(new URL(url).hostname);
  const declare = (): DeclaredDataPolicy["class"] => {
    if (declared === undefined) throw invalidSetting(setting, `${where}.dataPolicy.class must be operator-local or provider-attested for this provider or address (ADR 0067)`);
    if (declared === "operator-local" && !operatorLocal()) throw invalidSetting(setting, `${where}.dataPolicy.class operator-local needs a url that is a literal loopback or private-network address, not a host name`);
    return declared;
  };
  let dataPolicy: DataPolicy | DeclaredDataPolicy;
  if (def.provider !== "openrouter") {
    if (def.dataPolicy?.dataCollection !== undefined || def.dataPolicy?.zdr !== undefined) throw invalidSetting(setting, `${where}.dataPolicy.dataCollection and zdr apply only to provider openrouter`);
    dataPolicy = { class: declare() };
  } else {
    const routing = { dataCollection: def.dataPolicy?.dataCollection ?? "deny" as const, zdr: def.dataPolicy?.zdr ?? true };
    if (url === undefined || openRouterAddress(url)) {
      if (declared !== undefined) throw invalidSetting(setting, `${where}.dataPolicy.class applies only to a destination other than OpenRouter's own address`);
      dataPolicy = routing;
    } else dataPolicy = { ...routing, class: declare() };
  }
  return { url, dataPolicy };
}

function oneRoute(raw: unknown, index: number, setting: string, admin?: { readonly routeId: string }): CatalogueRoute {
  const where = `routes[${String(index)}]`;
  // A key value under any name is refused by name before the schema's generic refusal: keys come only from files.
  if (typeof raw === "object" && raw !== null && Object.keys(raw).some((name) => name.toLowerCase().endsWith("key"))) throw invalidSetting(setting, `${where} holds a key value, which is not accepted: a route's key comes only from its apiKeyFile`);
  const checked = routeSchema.safeParse(raw);
  if (!checked.success) throw invalidSetting(setting, `${where}${checked.error.issues[0] === undefined ? "" : `.${place(checked.error.issues[0].path)}`} is missing, unknown or out of range`);
  const def = checked.data;
  // The file's id is <provider>/<modelId>. An admin route is checked under its Mastra id, which always meets that rule by
  // construction; its own id (@<provider id>/<model id>) is checked by its own rule (admin/admin-routes.ts).
  const id = qualifiedModel(def.provider, def.modelId);
  if (!routeIdPattern.test(def.id) || def.id !== id) throw invalidSetting(setting, `${where}.id must be <provider>/<modelId>, at most 128 characters with no whitespace`);
  // The id is <provider>/<modelId>, so these two cover it.
  refuseKeyShapedRoute([def.provider, def.modelId], [setting], `${setting} ${where}.provider or modelId`);
  const { url, dataPolicy } = routeDestination(def, setting, where);
  // A file route's key is only ever a file; an admin route's only ever its provider's sealed slot, never a file.
  if (admin === undefined && (def.apiKeyFile === undefined || !isAbsolute(def.apiKeyFile))) throw invalidSetting(setting, `${where}.apiKeyFile must be an absolute path`);
  if (admin !== undefined && def.apiKeyFile !== undefined) throw invalidSetting(setting, `${where}.apiKeyFile is for the operator's routes file only`);
  const native = def.provider === "openrouter" && !("class" in dataPolicy && dataPolicy.class !== undefined);
  if (def.openRouterKeyCeiling !== undefined && !native) throw invalidSetting(setting, `${where}.openRouterKeyCeiling applies only to a route on OpenRouter's own address`);
  // R1: every route of the document declares its class and the cap that class needs.
  if (def.class === undefined) throw new ModelRouteRefusal("model-route-class-required", [setting], `${setting} ${where}.class must be priced, unmetered or local`);
  const stray = (names: readonly (keyof typeof def)[]): void => {
    const set = names.filter((name) => def[name] !== undefined);
    if (set.length > 0) throw invalidSetting(setting, `${set.map((name) => `${where}.${name}`).join(" and ")} must not be set for class ${def.class ?? ""}`);
  };
  let caps: Pick<ModelSettings, "dailyCapUsd" | "dailyCapNanoUsd" | "dailyCallCap"> = {};
  if (def.class === "priced") {
    if (def.prices === undefined) throw invalidSetting(setting, `${where}.prices is required for class priced`);
    if (def.dailyCapUsd !== undefined && def.dailyCapNanoUsd !== undefined) throw invalidSetting(setting, `${where}.dailyCapUsd and dailyCapNanoUsd must not both be set`);
    const nano = def.dailyCapUsd === undefined ? def.dailyCapNanoUsd : nanoDown(def.dailyCapUsd);
    if (nano !== undefined && (BigInt(nano) <= 0n || BigInt(nano) > BigInt(Number.MAX_SAFE_INTEGER))) throw invalidSetting(setting, `${where}.dailyCapUsd must be a positive number of US dollars`);
    if (nano !== undefined) caps = { dailyCapUsd: def.dailyCapUsd ?? nanoDollars(Number(nano)), dailyCapNanoUsd: Number(nano) };
    // A dollar cap counts tokens only, so a priced route may also bound its calls: a fee per request is bounded only so.
    if (def.dailyCallCap !== undefined) caps = { ...caps, dailyCallCap: def.dailyCallCap };
  } else if (def.class === "unmetered") {
    stray(["prices", "dailyCapUsd", "dailyCapNanoUsd"]);
    if (def.dailyCallCap === undefined) throw new ModelRouteRefusal("model-route-cap-required", [setting], `${setting} ${where}.dailyCallCap is required for class unmetered`);
    caps = { dailyCallCap: def.dailyCallCap };
  } else {
    stray(["prices", "dailyCapUsd", "dailyCapNanoUsd", "dailyCallCap"]);
    if (!("class" in dataPolicy) || dataPolicy.class !== "operator-local") throw invalidSetting(setting, `${where}.class local needs dataPolicy.class operator-local`);
  }
  const promptCaching = def.promptCaching ?? "off";
  if (promptCaching === "ephemeral" && !supportsEphemeralPromptCaching(def.provider, def.modelId, url)) {
    throw invalidSetting(setting, `${where}.promptCaching ephemeral is supported only for anthropic models, and openrouter anthropic/* models, without a custom url`);
  }
  const contextTokens = def.budget?.contextTokens ?? defaultModelBudget.contextTokens;
  const reservedTokens = def.budget?.reservedTokens ?? Math.min(defaultModelBudget.reservedTokens, contextTokens - 2000);
  if (reservedTokens > contextTokens - 2000) throw invalidSetting(setting, `${where}.budget.reservedTokens must leave at least 2000 of contextTokens for the prompt`);
  const model = managedModelSettings({
    provider: def.provider, id: def.modelId, ...(url === undefined ? {} : { url }), ...(def.api === undefined ? {} : { api: def.api }),
    promptCaching, dataPolicy, budget: { contextTokens, reservedTokens }, firstContentMs: (def.firstContentSeconds ?? defaultFirstContentSeconds) * 1000, routeClass: def.class, ...caps,
  });
  return { id: admin === undefined ? id : admin.routeId as CatalogueRoute["id"], enabled: def.enabled ?? true, model, ...(def.apiKeyFile === undefined ? {} : { keyFile: def.apiKeyFile }), ...(def.prices === undefined ? {} : { prices: { ...def.prices } }), ...(def.openRouterKeyCeiling === undefined ? {} : { openRouterKeyCeiling: def.openRouterKeyCeiling }) };
}

/**
 * One administrator's route (admin/admin-routes.ts) through the file's own route checks: `definition` is the route as
 * a routes file would list it, its destination copied from its provider entry and its id the Mastra id
 * `<provider kind>/<modelId>`, never a key file. The catalogue route it answers is named `routeId`
 * (`@<provider id>/<model id>`), which usage, spend rows and an agent's model choice key on; its dispatch still sends
 * to the provider kind's own address or the entry's `url`. Throws the file's own refusals.
 */
export function adminCatalogueRoute(definition: Readonly<Record<string, unknown>>, routeId: string, admin: NonNullable<CatalogueRoute["admin"]>): CatalogueRoute {
  return { ...oneRoute(definition, 0, "routes.admin", { routeId }), admin };
}

/**
 * The routes document checked whole: every route, or a refusal that names the setting and the route's place.
 * `maxRoutes` is the operator ceiling (TOKEN_AGENT_MAX_MODEL_ROUTES), 32 when unset and never above 256.
 */
export function parseModelRoutes(raw: unknown, setting: RoutesSetting, maxRoutes: number = maxModelRoutes): RouteCatalogue {
  const cap = Number.isInteger(maxRoutes) && maxRoutes >= 1 && maxRoutes <= 256 ? maxRoutes : maxModelRoutes;
  const document = documentSchema(cap).safeParse(raw);
  if (!document.success) throw invalidSetting(setting, `${place(document.error.issues[0]?.path ?? []) || "document"} must be a version (a positive whole number) and 1 to ${String(cap)} routes, and nothing else`);
  const routes = document.data.routes.map((route, index) => oneRoute(route, index, setting));
  const ids = new Set<string>();
  routes.forEach((route, index) => {
    if (ids.has(route.id)) throw invalidSetting(setting, `routes[${String(index)}].id names a route listed before it`);
    ids.add(route.id);
  });
  return { setting, version: document.data.version, routes };
}

/** Each enabled route's key read from its file, or the fixed reason it could not be (consumers/model-key-file.ts). */
export type RouteKey = { readonly credential: Secret; readonly stamp: ModelKeyFileStamp } | { readonly refusal: ModelKeyFileRefusal };

export function readRouteKey(path: string): RouteKey {
  try { return readModelKeyFile(path); } catch (error) { return { refusal: error instanceof ModelKeyFileError ? error.reason : "model-key-file-missing" }; }
}

/**
 * The usage settings with the catalogue's prices and classes (service/usage.ts): every priced route's USD prices and
 * every route's class, so an unmetered or local route counts as a known zero and never as unpriced. The prices are in
 * US dollars, so AGENT_CORE_USAGE_CURRENCY may only be USD.
 */
export function catalogueUsage(base: UsageSettings, catalogue: RouteCatalogue): UsageSettings {
  const prices: Record<string, Prices> = {};
  const routeClasses: NonNullable<UsageSettings["routeClasses"]> = {};
  for (const route of catalogue.routes) {
    if (route.prices !== undefined) prices[route.id] = route.prices;
    if (route.model.routeClass !== undefined) routeClasses[route.id] = route.model.routeClass;
  }
  if (base.currency !== undefined && base.currency !== "USD") throw new SettingError(["AGENT_CORE_USAGE_CURRENCY", catalogue.setting], `AGENT_CORE_USAGE_CURRENCY must be USD with ${catalogue.setting}: its prices and caps are in US dollars`);
  return { ...base, prices, routeClasses, currency: "USD" };
}

/** The usage settings for a routes document: the common AGENT_CORE_USAGE_* settings with the catalogue's prices and classes. */
export function routesUsageSettings(env: Readonly<Record<string, string | undefined>>, catalogue: RouteCatalogue): UsageSettings {
  const { currency, monthlyBudget, warningPercent, retentionDays } = commonSettings({ ...env });
  return catalogueUsage({ prices: {}, warningPercent, retentionDays, ...(currency === undefined ? {} : { currency }), ...(monthlyBudget === undefined ? {} : { monthlyBudget }) }, catalogue);
}

/** The one route of the single-route settings (config.ts loadConfig) as a catalogue, so the host handles both the same way. */
export function singleRouteCatalogue(model: ModelSettings, prices: Prices | undefined): RouteCatalogue {
  // The settings without the key and its file's stamp: the route set reads both from the single route's own key.
  const settings = { promptCaching: model.promptCaching ?? "off", ...Object.fromEntries(Object.entries(model).filter(([name]) => name !== "credential" && name !== "keyFile")) } as CatalogueRoute["model"];
  return { setting: "AGENT_CORE_MODEL", version: 0, routes: [{ id: qualifiedModel(model.provider, model.id), enabled: true, model: settings, keyFile: model.keyFile?.path, ...(prices === undefined ? {} : { prices }) }] };
}
