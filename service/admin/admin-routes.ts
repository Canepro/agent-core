import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { defaultModelBudget } from "../config.ts";
import { adminCatalogueRoute, type CatalogueRoute, modelIdPattern, nanoDollars } from "../model-catalogue.ts";
import { SettingRefusal } from "../setting-error.ts";
import { nanoDown } from "../spend/decimal.ts";

/** A USD figure the schema already checked, in whole nano-USD (rounded down). */
const nanoOf = (usd: string): bigint => nanoDown(usd) ?? 0n;
import type { HeldKey } from "../token-agent/model-routes.ts";
import { containsSecretShape } from "../tools/secret-shapes.ts";
import type { Admission, Refusal } from "./coordinator.ts";
import { ChangeRefused } from "./coordinator.ts";
import { type Ceilings, classify } from "./narrowing.ts";
import { adminRoutesOf, type AdminRoutes, type KeyRead, type ProviderEntry, providerIdPattern, slotIdOf } from "./providers.ts";

// The administrator's model routes (ADR 0079, "the administrator chooses the models", sections 4 and 5). A route in
// `routes.admin` names its provider entry and a model id, and takes its destination and key only from that entry: its
// id is `@<provider id>/<model id>`, which no file route can have, so the file and the administrator never share a
// route id, a day row or a cap. When the routes are joined (joinAdminRoutes), each one goes through the routes file's
// own checks (model-catalogue.ts adminCatalogueRoute) under its Mastra id `<provider kind>/<model id>`, with its
// provider's sealed key, never a file. Every admin route fails closed: a priced one has a day dollar cap, and every one
// in this slice has a day call cap too, because no provider's statement that it charges no fee beyond tokens is read
// yet; every provider request on any admin route also takes one call on the host's `_admin_calls` row, under
// TOKEN_AGENT_ADMIN_MAX_DAY_CALLS, and asks for at most `budget.reservedTokens` of output.
//
// Not in this slice, and refused rather than half done: an admin route on a provider entry with its own `url` (the
// dial-time fence, fencedClient on the model transport, is not built, so such a route would dial unfenced) is
// `route-destination-not-fenced`; the test call; prices read from the provider's list; `host.route_defaults` as a
// document (the defaults are settings read at start).

export const routeDefaultDayCapSetting = "TOKEN_AGENT_ROUTE_DEFAULT_DAY_CAP_USD";
export const routeDefaultDayCallsSetting = "TOKEN_AGENT_ROUTE_DEFAULT_DAY_CALLS";
export const adminMaxDayCallsSetting = "TOKEN_AGENT_ADMIN_MAX_DAY_CALLS";

/** The fallback for every admin route's caps and window, and the host's day bound across all of them. */
export interface AdminRouteSettings {
  readonly defaults: { readonly dailyCapUsd: string; readonly dailyCallCap: number; readonly contextTokens: number; readonly reservedTokens: number };
  /** TOKEN_AGENT_ADMIN_MAX_DAY_CALLS: calls a day across every admin route; 250 when unset. */
  readonly adminDayCalls: number;
}

const usd = /^\d{1,9}(\.\d{1,9})?$/;
const wholeCount = (env: Readonly<Record<string, string | undefined>>, name: string, fallback: number): number => {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (!/^[1-9][0-9]{0,6}$/.test(raw)) throw new Error(`setting-invalid: ${name}`);
  return Number(raw);
};

/**
 * The admin route settings: a new route's day dollar cap (TOKEN_AGENT_ROUTE_DEFAULT_DAY_CAP_USD, 1 when unset) and day
 * call cap (TOKEN_AGENT_ROUTE_DEFAULT_DAY_CALLS, 50 when unset), the engine's default budget, and the host's day bound
 * across every admin route (TOKEN_AGENT_ADMIN_MAX_DAY_CALLS, 250 when unset). A malformed value stops the start.
 */
export function adminRouteSettings(env: Readonly<Record<string, string | undefined>>): AdminRouteSettings {
  const cap = env[routeDefaultDayCapSetting]?.trim();
  if (cap !== undefined && cap !== "" && (!usd.test(cap) || nanoOf(cap) <= 0n)) throw new Error(`setting-invalid: ${routeDefaultDayCapSetting}`);
  const contextTokens = defaultModelBudget.contextTokens;
  return {
    defaults: {
      dailyCapUsd: cap === undefined || cap === "" ? "1" : cap,
      dailyCallCap: wholeCount(env, routeDefaultDayCallsSetting, 50),
      contextTokens,
      reservedTokens: Math.min(defaultModelBudget.reservedTokens, contextTokens - 2000),
    },
    adminDayCalls: wholeCount(env, adminMaxDayCallsSetting, 250),
  };
}

/** The ceilings a chat admin's routes stay within until the operator sets them (ADR 0079 section 5). */
export const defaultMaxAdminRoutes = 8;
function ceilingsOf(ceilings: readonly Ceilings[], settings: AdminRouteSettings) {
  // The lowest of the published and committed ceilings, each field falling back to its default.
  const lowest = (pick: (one: Ceilings) => number | undefined, fallback: number): number => Math.min(fallback, ...ceilings.flatMap((one) => { const value = pick(one); return value === undefined ? [] : [value]; }));
  const has = (pick: (one: Ceilings) => number | undefined): boolean => ceilings.some((one) => pick(one) !== undefined);
  // A field the operator set replaces its default; one never set keeps the default.
  const bound = (pick: (one: Ceilings) => number | undefined, fallback: number): number => has(pick) ? lowest(pick, Number.MAX_SAFE_INTEGER) : fallback;
  return {
    maxAdminRoutes: bound((one) => one.maxAdminRoutes, defaultMaxAdminRoutes),
    maxRouteDayCapNanoUsd: bound((one) => one.maxRouteDayCapNanoUsd, Number(nanoOf(settings.defaults.dailyCapUsd))),
    maxRouteDayCalls: bound((one) => one.maxRouteDayCalls, settings.defaults.dailyCallCap),
    maxRouteContextTokens: bound((one) => one.maxRouteContextTokens, settings.defaults.contextTokens),
  };
}

const prices = z.strictObject({ input: z.string().regex(usd), cachedInput: z.string().regex(usd), output: z.string().regex(usd) });
const budget = z.strictObject({ contextTokens: z.number().int().min(1).max(10_000_000), reservedTokens: z.number().int().min(1).max(10_000_000) });

/** One admin route as `routes.admin` stores it. It names no destination and no key: those come from its provider. */
export const adminRouteSchema = z.strictObject({
  id: z.string().min(3).max(128),
  providerId: z.string().regex(providerIdPattern),
  modelId: z.string().min(1).max(200).regex(modelIdPattern),
  class: z.enum(["priced", "unmetered", "local"]),
  dailyCapUsd: z.string().regex(usd).optional(),
  dailyCallCap: z.number().int().positive().max(1_000_000).optional(),
  prices: prices.optional(),
  budget: budget.optional(),
  enabled: z.boolean(),
  // A label the form shows beside each figure; it allows nothing (narrowing.ts) and the catalogue never reads it.
  priceInfo: z.strictObject({ source: z.enum(["provider", "registry", "admin", "unknown"]), prices: prices.optional(), perCallUsd: z.string().regex(usd).optional(), extraFees: z.boolean() }),
});
export type AdminRoute = z.infer<typeof adminRouteSchema>;

/** An admin route's id: `@` and the provider id, which no file route's provider can start with, then the model id. */
export const adminRouteId = (providerId: string, modelId: string): string => `@${providerId}/${modelId}`;

/** The route as a routes file would list it: its destination from its provider entry, its id the Mastra id. */
function definitionOf(provider: ProviderEntry, route: AdminRoute): Record<string, unknown> {
  return {
    id: `${provider.provider}/${route.modelId}`, provider: provider.provider, modelId: route.modelId, class: route.class,
    ...(provider.url === undefined ? {} : { url: provider.url }), ...(provider.plainHttp === undefined ? {} : { plainHttp: provider.plainHttp }),
    ...(provider.api === undefined ? {} : { api: provider.api }), dataPolicy: provider.dataPolicy,
    ...(route.budget === undefined ? {} : { budget: route.budget }), ...(route.prices === undefined ? {} : { prices: route.prices }),
    ...(route.dailyCapUsd === undefined ? {} : { dailyCapUsd: route.dailyCapUsd }), ...(route.dailyCallCap === undefined ? {} : { dailyCallCap: route.dailyCallCap }),
    enabled: route.enabled,
  };
}

/**
 * Every admin route checked as the document would be joined, or the fixed reason the first one is refused: its shape,
 * its id, a provider it names that the document holds and that has no address of its own (not fenced at dial yet), a
 * window at least 4,000 tokens, a day call cap (no provider's no-fee statement is read yet), and the routes file's own
 * route checks on its definition.
 */
export function checkAdminRoutes(doc: AdminRoutes): { readonly ok: true; readonly routes: readonly AdminRoute[] } | { readonly ok: false; readonly code: string; readonly fields: readonly string[] } {
  const providers = new Map(doc.providers.map((one) => [one.id, one]));
  const routes: AdminRoute[] = [];
  for (const [index, value] of doc.routes.entries()) {
    const raw: unknown = value;
    const field = [`routes[${String(index)}]`];
    if (typeof raw === "object" && raw !== null && ["url", "provider", "plainHttp", "api"].some((name) => name in raw)) return { ok: false, code: "route-destination-from-provider", fields: field };
    if (typeof raw === "object" && raw !== null && Object.keys(raw).some((name) => name === "apiKeyFile" || name.toLowerCase().endsWith("key"))) return { ok: false, code: "route-key-file-host-only", fields: field };
    const parsed = adminRouteSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, code: "invalid", fields: field };
    const route = parsed.data;
    const provider = providers.get(route.providerId);
    if (provider === undefined) return { ok: false, code: "provider-not-found", fields: field };
    if (containsSecretShape(route.modelId)) return { ok: false, code: "model-route-key-shaped", fields: field };
    if (route.id !== adminRouteId(route.providerId, route.modelId)) return { ok: false, code: route.id.length > 128 || adminRouteId(route.providerId, route.modelId).length > 128 ? "route-id-too-long" : "invalid", fields: field };
    if (provider.url !== undefined) return { ok: false, code: "route-destination-not-fenced", fields: field };
    if ((route.budget?.contextTokens ?? defaultModelBudget.contextTokens) < 4000) return { ok: false, code: "route-window-too-small", fields: field };
    if (route.class !== "local" && route.dailyCallCap === undefined) return { ok: false, code: "model-route-cap-required", fields: field };
    try { adminCatalogueRoute(definitionOf(provider, route), route.id, { providerId: provider.id, keySlot: "", adminDayCalls: 1 }); } catch (error) {
      return { ok: false, code: error instanceof SettingRefusal ? String(error.reason) : "invalid", fields: field };
    }
    routes.push(route);
  }
  return { ok: true, routes };
}

/**
 * The document's own admission inside the coordinator's queue (coordinator.ts DocumentSpec.admit). A widening keeps the
 * file's routes and every admin route together within TOKEN_AGENT_MAX_MODEL_ROUTES (`409 route-limit`, with the limit
 * and the count), needs a routes document to join onto (`409 routes-document-required`), and, for a relay app, stays
 * within the admin route ceilings (`403 over-ceiling`, naming them). A narrowing always passes: an administrator must
 * be able to stop a model that costs too much.
 */
export function admitAdminRoutes(after: unknown, how: Admission, engine: { readonly fileRoutes: () => number | undefined; readonly maxRoutes: number; readonly settings: AdminRouteSettings }): Refusal | undefined {
  if (how.narrowing) return undefined;
  const doc = adminRoutesOf(after);
  const fileRoutes = engine.fileRoutes();
  if (fileRoutes === undefined && doc.routes.length > 0) return { status: 409, code: "routes-document-required" };
  const count = (fileRoutes ?? 0) + doc.routes.length;
  if (count > engine.maxRoutes) return { status: 409, code: "route-limit", detail: { limit: engine.maxRoutes, count } };
  if (how.caller.class !== 2) return undefined;
  const bounds = ceilingsOf(how.ceilings, engine.settings);
  const over = new Set<string>();
  if (doc.routes.length > bounds.maxAdminRoutes) over.add("maxAdminRoutes");
  for (const raw of doc.routes) {
    const route = adminRouteSchema.safeParse(raw);
    if (!route.success) { over.add("routes"); continue; }
    const cap = route.data.dailyCapUsd === undefined ? undefined : nanoOf(route.data.dailyCapUsd);
    if (cap !== undefined && cap > BigInt(bounds.maxRouteDayCapNanoUsd)) over.add("maxRouteDayCapUsd");
    if ((route.data.dailyCallCap ?? 0) > bounds.maxRouteDayCalls) over.add("maxRouteDayCalls");
    if ((route.data.budget?.contextTokens ?? engine.settings.defaults.contextTokens) > bounds.maxRouteContextTokens) over.add("maxRouteContextTokens");
  }
  return over.size === 0 ? undefined : { status: 403, code: "over-ceiling", fields: [...over].sort() };
}

/**
 * The admin routes joined onto the catalogue, each with its provider's key as the route set takes keys (model-routes.ts
 * HeldKey): `set` opens it, and a missing or unreadable slot leaves the route `key-unavailable` with a fixed reason, so
 * nothing is sent. `keySlot` names the slot and the key's fingerprint by a digest, so a new key, or a provider moved to
 * another destination, changes the route and the reload rebuilds it on the new key.
 */
export async function joinAdminRoutes(payload: unknown, readKey: (entry: ProviderEntry) => Promise<KeyRead>, adminDayCalls: number): Promise<{ readonly routes: readonly CatalogueRoute[]; readonly keys: ReadonlyMap<string, HeldKey> }> {
  const doc = adminRoutesOf(payload);
  const checked = checkAdminRoutes(doc);
  if (!checked.ok) throw new ChangeRefused(checked.code, 400);
  const providers = new Map(doc.providers.map((one) => [one.id, one]));
  const reads = new Map<string, KeyRead>();
  const routes: CatalogueRoute[] = [];
  const keys = new Map<string, HeldKey>();
  for (const route of checked.routes) {
    const provider = providers.get(route.providerId);
    if (provider === undefined) continue;
    let read = reads.get(provider.id);
    if (read === undefined) { read = await readKey(provider); reads.set(provider.id, read); }
    const held = read.state === "set" ? createHash("sha256").update(read.version).digest("hex").slice(0, 16) : read.state;
    routes.push(adminCatalogueRoute(definitionOf(provider, route), route.id, { providerId: provider.id, keySlot: `${slotIdOf(provider)}:${held}`, adminDayCalls }));
    keys.set(route.id, read.state === "set" ? { credential: read.key } : { refusal: read.state === "missing" ? "provider-key-missing" : read.reason });
  }
  return { routes, keys };
}

// ---- Selection ----

const choiceSchema = z.strictObject({
  modelId: z.string().min(1).max(200),
  class: z.enum(["priced", "unmetered", "local"]).optional(),
  dailyCapUsd: z.string().regex(usd).optional(),
  dailyCallCap: z.number().int().positive().max(1_000_000).optional(),
  prices: prices.optional(),
  budget: budget.optional(),
  enabled: z.boolean().optional(),
});
export const selectionSchema = z.strictObject({
  models: z.array(z.unknown()).max(256),
  ifRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  // The test call is not built yet: only its default is accepted.
  test: z.literal(false).optional(),
});
export type Choice = z.infer<typeof choiceSchema>;

/**
 * The models a selection names, checked before anything reads the document: a destination or a key in a model is
 * refused by name, a model id shaped like a key is refused without being echoed, and a window under the engine's 4,000
 * minimum is `route-window-too-small`. Answers each choice, or the refusal with the place it names.
 */
export function selectionChoices(models: readonly unknown[]): { readonly ok: true; readonly choices: readonly Choice[] } | { readonly ok: false; readonly code: string; readonly fields: readonly string[] } {
  const choices: Choice[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of models.entries()) {
    const field = [`models[${String(index)}]`];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, code: "invalid-body", fields: field };
    if (["url", "provider", "plainHttp", "api"].some((name) => name in raw)) return { ok: false, code: "route-destination-from-provider", fields: field };
    if (Object.keys(raw).some((name) => name === "apiKeyFile" || name.toLowerCase().endsWith("key"))) return { ok: false, code: "route-key-file-host-only", fields: field };
    const modelId = (raw as Record<string, unknown>)["modelId"];
    if (typeof modelId === "string" && containsSecretShape(modelId)) return { ok: false, code: "model-route-key-shaped", fields: field };
    const parsed = choiceSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, code: "invalid-body", fields: field };
    if (!modelIdPattern.test(parsed.data.modelId) || seen.has(parsed.data.modelId)) return { ok: false, code: "invalid-body", fields: [`${field[0] ?? ""}.modelId`] };
    if (parsed.data.budget !== undefined && parsed.data.budget.contextTokens < 4000) return { ok: false, code: "route-window-too-small", fields: field };
    seen.add(parsed.data.modelId);
    choices.push(parsed.data);
  }
  return { ok: true, choices };
}

/**
 * Defaults for a Class 2 caller's new route bounded down to any lower operator ceiling that is still admitted by the
 * route schema; an impossible ceiling (such as 0 calls or a window under 4,000) keeps the valid default so admission
 * refuses it as `403 over-ceiling` rather than a schema error.
 */
function boundedDefaults(settings: AdminRouteSettings, ceilings: readonly Ceilings[]): AdminRouteSettings["defaults"] {
  const { defaults } = settings;
  const bounds = ceilingsOf(ceilings, settings);
  const dailyCapUsd = Number.isSafeInteger(bounds.maxRouteDayCapNanoUsd)
    && bounds.maxRouteDayCapNanoUsd >= 1
    && BigInt(bounds.maxRouteDayCapNanoUsd) < nanoOf(defaults.dailyCapUsd)
    ? nanoDollars(bounds.maxRouteDayCapNanoUsd)
    : defaults.dailyCapUsd;
  const dailyCallCap = Number.isSafeInteger(bounds.maxRouteDayCalls) && bounds.maxRouteDayCalls >= 1
    ? Math.min(defaults.dailyCallCap, bounds.maxRouteDayCalls)
    : defaults.dailyCallCap;
  const contextTokens = Number.isSafeInteger(bounds.maxRouteContextTokens) && bounds.maxRouteContextTokens >= 4000
    ? Math.min(defaults.contextTokens, bounds.maxRouteContextTokens)
    : defaults.contextTokens;
  return { dailyCapUsd, dailyCallCap, contextTokens, reservedTokens: Math.min(defaults.reservedTokens, contextTokens - 2000) };
}

/**
 * The route a choice becomes on `providerId`: an existing route keeps every field the choice leaves out; a new one
 * takes the defaults, bounded to any lower admitted operator ceilings for a Class 2 caller (without modifying explicit
 * values or existing routes). The class is priced when the choice gives prices, else unmetered; every route but a local
 * one carries a day call cap, and a priced one a day dollar cap.
 */
export function routeOfChoice(
  providerId: string,
  choice: Choice,
  existing: AdminRoute | undefined,
  settings: AdminRouteSettings,
  ceilings?: readonly Ceilings[],
): AdminRoute {
  const defaults = existing === undefined && ceilings !== undefined ? boundedDefaults(settings, ceilings) : settings.defaults;
  const routeClass = choice.class ?? existing?.class ?? (choice.prices === undefined ? "unmetered" : "priced");
  const contextTokens = choice.budget?.contextTokens ?? existing?.budget?.contextTokens ?? defaults.contextTokens;
  const routeBudget = choice.budget ?? existing?.budget ?? { contextTokens, reservedTokens: Math.min(defaults.reservedTokens, contextTokens - 2000) };
  const routePrices = choice.prices ?? (routeClass === "priced" ? existing?.prices : undefined);
  const priced = routeClass === "priced";
  return {
    id: adminRouteId(providerId, choice.modelId), providerId, modelId: choice.modelId, class: routeClass,
    ...(priced ? { dailyCapUsd: choice.dailyCapUsd ?? existing?.dailyCapUsd ?? defaults.dailyCapUsd } : {}),
    ...(routeClass === "local" ? {} : { dailyCallCap: choice.dailyCallCap ?? existing?.dailyCallCap ?? defaults.dailyCallCap }),
    ...(priced && routePrices !== undefined ? { prices: routePrices } : {}),
    budget: routeBudget,
    enabled: choice.enabled ?? existing?.enabled ?? true,
    priceInfo: routePrices === undefined ? (existing?.priceInfo ?? { source: "unknown", extraFees: false }) : { source: "admin", prices: routePrices, extraFees: false },
  };
}

const routesOf = (doc: AdminRoutes): AdminRoute[] => doc.routes.flatMap((raw) => { const one = adminRouteSchema.safeParse(raw); return one.success ? [one.data] : []; });

/** What a selection changes on its provider, against `current`. */
export function selectionDiff(current: unknown, providerId: string, wanted: readonly AdminRoute[]) {
  const mine = routesOf(adminRoutesOf(current)).filter((route) => route.providerId === providerId);
  const before = new Map(mine.map((route) => [route.id, route]));
  const ids = new Set(wanted.map((route) => route.id));
  return {
    added: wanted.filter((route) => !before.has(route.id)).map((route) => route.id),
    changed: wanted.filter((route) => before.has(route.id) && !isDeepStrictEqual(before.get(route.id), route)).map((route) => route.id),
    removed: mine.filter((route) => !ids.has(route.id)).map((route) => route.id),
  };
}

/**
 * The two parts of a selection (coordinator.ts changeSequence), each built inside the queue on the document as it is
 * then. The narrowing part removes the provider's routes the selection drops, applies each change that only narrows,
 * and drops each route whose change both narrows and widens, which the widening part then puts back as asked; the
 * widening part sets the provider's routes to exactly the selection. So the first only narrows and the second only
 * widens, and neither is a mixed change. Both refuse `404 provider-not-found` when the provider is gone.
 */
export function selectionParts(providerId: string, choices: readonly Choice[], settings: AdminRouteSettings, boundToCeilings = false) {
  let initialDoc: AdminRoutes | undefined;
  let prepared: AdminRoute[] | undefined;
  const wantedOn = (doc: AdminRoutes, ceilings?: readonly Ceilings[]): AdminRoute[] => {
    if (!doc.providers.some((one) => one.id === providerId)) throw new ChangeRefused("provider-not-found", 404, { audited: true });
    const existing = new Map(routesOf(doc).filter((route) => route.providerId === providerId).map((route) => [route.id, route]));
    return choices.map((choice) => routeOfChoice(providerId, choice, existing.get(adminRouteId(providerId, choice.modelId)), settings, boundToCeilings ? ceilings : undefined));
  };
  const narrowing = (current: unknown, context?: { readonly ceilings: readonly Ceilings[] }): AdminRoutes => {
    const doc = adminRoutesOf(current);
    initialDoc = doc;
    prepared = wantedOn(doc, context?.ceilings);
    const wanted = new Map(prepared.map((route) => [route.id, route]));
    const routes = doc.routes.flatMap((raw) => {
      const route = adminRouteSchema.safeParse(raw);
      if (!route.success || route.data.providerId !== providerId) return [raw];
      const next = wanted.get(route.data.id);
      if (next === undefined) return [];
      const change = classify("routes.admin", { providers: [], routes: [route.data] }, { providers: [], routes: [next] });
      return change === "narrows" ? [next] : change === "mixed" ? [] : [raw];
    });
    return { providers: doc.providers, routes };
  };
  const widening = (current: unknown, context?: { readonly ceilings: readonly Ceilings[] }): AdminRoutes => {
    const doc = adminRoutesOf(current);
    if (!doc.providers.some((one) => one.id === providerId)) throw new ChangeRefused("provider-not-found", 404, { audited: true });
    const wanted = prepared ?? wantedOn(doc, context?.ceilings);
    return { providers: doc.providers, routes: [...doc.routes.filter((raw) => raw["providerId"] !== providerId), ...wanted] };
  };
  return {
    narrowing,
    widening,
    before: (fallback: unknown): unknown => initialDoc ?? fallback,
    wanted: (current: unknown, ceilings?: readonly Ceilings[]) => prepared ?? wantedOn(adminRoutesOf(current), ceilings),
  };
}

// ---- The worst day ----

/** One price per million tokens in whole nano-USD. */
const nanoPerMillion = (price: string): bigint => nanoOf(price);
/** The largest single call a route allows, in nano-USD: `contextTokens` at the input price and `reservedTokens` at the output price, rounded up. */
function largestCall(route: AdminRoute, settings: AdminRouteSettings): bigint | undefined {
  const routePrices = route.class === "priced" ? route.prices : route.priceInfo.prices;
  if (routePrices === undefined) return undefined;
  const window = route.budget ?? { contextTokens: settings.defaults.contextTokens, reservedTokens: settings.defaults.reservedTokens };
  const up = (tokens: number, price: string): bigint => (BigInt(tokens) * nanoPerMillion(price) + 999_999n) / 1_000_000n;
  const fee = route.priceInfo.perCallUsd === undefined ? 0n : nanoOf(route.priceInfo.perCallUsd);
  return up(window.contextTokens, routePrices.input) + up(window.reservedTokens, routePrices.output) + fee;
}

/**
 * The estimated worst day one admin route allows (ADR 0079 section 5): priced, its day cap plus one largest call;
 * unmetered, its day call cap times one largest call, in dollars only when a price is known; local, nothing. The input
 * bound behind the largest call is Mastra's estimate, not the provider's tokenizer, so the figure is an estimate.
 */
export function worstDay(route: AdminRoute, settings: AdminRouteSettings): { readonly usd?: string; readonly calls?: number; readonly basis: "estimate" } {
  if (route.class === "local") return { usd: "0", basis: "estimate" };
  const largest = largestCall(route, settings);
  const calls = route.dailyCallCap;
  if (route.class === "priced") {
    const cap = nanoOf(route.dailyCapUsd ?? settings.defaults.dailyCapUsd) + (largest ?? 0n);
    const byCalls = calls === undefined || largest === undefined ? undefined : BigInt(calls) * largest;
    const nano = byCalls !== undefined && byCalls < cap ? byCalls : cap;
    return { usd: nanoDollars(Number(nano)), ...(calls === undefined ? {} : { calls }), basis: "estimate" };
  }
  return { ...(largest === undefined || calls === undefined ? {} : { usd: nanoDollars(Number(BigInt(calls) * largest)) }), ...(calls === undefined ? {} : { calls }), basis: "estimate" };
}

/** The dry run's figures for a whole selection: each route's worst day, their total, and the host's admin day bound. */
export function selectionFigures(routes: readonly AdminRoute[], settings: AdminRouteSettings) {
  const rows = routes.map((route) => ({
    routeId: route.id, modelId: route.modelId, class: route.class, enabled: route.enabled,
    ...(route.dailyCapUsd === undefined ? {} : { dailyCapUsd: route.dailyCapUsd }), ...(route.dailyCallCap === undefined ? {} : { dailyCallCap: route.dailyCallCap }),
    ...(route.budget === undefined ? {} : { budget: route.budget }), priceInfo: route.priceInfo, worstDay: worstDay(route, settings),
  }));
  const live = rows.filter((row) => row.enabled);
  const total = live.reduce((sum, row) => sum + (row.worstDay.usd === undefined ? 0n : nanoOf(row.worstDay.usd)), 0n);
  const dearest = routes.filter((route) => route.enabled).reduce<bigint | undefined>((most, route) => {
    const one = largestCall(route, settings);
    return one === undefined ? most : most === undefined || one > most ? one : most;
  }, undefined);
  return {
    routes: rows,
    total: { usd: nanoDollars(Number(total)), routesWithoutUsd: live.filter((row) => row.worstDay.usd === undefined).length, basis: "estimate" as const },
    adminDayBound: { calls: settings.adminDayCalls, ...(dearest === undefined ? {} : { usd: nanoDollars(Number(BigInt(settings.adminDayCalls) * dearest)) }), basis: "estimate" as const },
  };
}
