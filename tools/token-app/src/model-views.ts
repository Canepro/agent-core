import { randomUUID } from "node:crypto";
import type { IUIKitSurfaceViewParam } from "@rocket.chat/apps-engine/definition/accessors";
import { agentProblem } from "../../../service/admin-client/agent-state.ts";
import { actions, context, homeButton, modal, modelActionId, pageSize, plain, section, type Sign } from "./admin-view.ts";

// The `/<command>-admin models` views (ADR 0079, "the administrator chooses the models", section 11).
// Every string that comes from a provider or the engine is validated, stripped of control characters and drawn as
// plain_text (emoji: false), never Markdown. No provider key ever enters a button value, actionId, private_metadata,
// initialValue, notice or view text. Step 2 (key entry) and Set Key hold only the key input with Save and Close and
// zero elements that fire a block action, so submitting that modal is the single event carrying a key.

export { modelActionId };
export const modelKindActionPrefix = "token-agent-admin-models-kind:";
export const modelSearchActionPrefix = "token-agent-admin-models-search:";
export const modelCheckActionPrefix = "token-agent-admin-models-check:";
export const modelCallbackPrefix = "model-";

export const isModelAction = (actionId: unknown): boolean =>
  typeof actionId === "string" && (
    actionId === modelActionId
    || actionId.startsWith(modelKindActionPrefix)
    || actionId.startsWith(modelSearchActionPrefix)
    || actionId.startsWith(modelCheckActionPrefix)
  );

export const isModelCallback = (callbackId: unknown): boolean =>
  typeof callbackId === "string" && callbackId.startsWith(modelCallbackPrefix);

export const providerIdPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const providerKindPattern = /^[a-z0-9-]{1,64}$/;
export const modelIdPattern = /^[A-Za-z0-9._:~-]+(?:\/[A-Za-z0-9._:~-]+)*$/;
const decimalPattern = /^\d{1,9}(?:\.\d{1,9})?$/;
const digestPattern = /^[0-9a-f]{32}$/;
const routeIdPattern = /^[^\s\p{Cc}]{3,128}$/u;
const minWindowTokens = 4_000;
const maxPage = 255;
const maxButtonValueChars = 1_800;
const maxSelectionModels = 256;
const maxFormMetaChars = 32_768;

export const fixedProviders = [
  { id: "openrouter", label: "OpenRouter" },
  { id: "openai", label: "OpenAI" },
  { id: "groq", label: "Groq" },
  { id: "anthropic", label: "Anthropic" },
] as const;

export type FixedProviderKind = (typeof fixedProviders)[number]["id"];
export type KindChoice = FixedProviderKind | "other";

export const isFixedProvider = (kind: string): kind is FixedProviderKind =>
  fixedProviders.some((item) => item.id === kind);

export interface ProviderDataPolicy {
  readonly class?: "operator-local" | "provider-attested";
  readonly dataCollection?: "deny" | "allow";
  readonly zdr?: boolean;
}

export interface ProviderEntry {
  readonly id: string;
  readonly provider: string;
  readonly url?: string;
  readonly plainHttp?: string;
  readonly api?: "chat" | "responses";
  readonly dataPolicy: ProviderDataPolicy;
}

export interface ConfiguredProviderRoute {
  readonly id: string;
  readonly modelId: string;
  readonly enabled: boolean;
}

export interface ProviderRow extends ProviderEntry {
  readonly destination: string;
  readonly key: "set" | "missing" | "unreadable";
  readonly routes?: readonly ConfiguredProviderRoute[];
}

export interface ProvidersList {
  readonly items: readonly ProviderRow[];
  readonly revision: number;
}

export interface SourcedValue<T> {
  readonly value: T;
  readonly source: "provider" | "mastra";
}

export interface ModelPrice {
  readonly input: string;
  readonly output: string;
  readonly cachedInput?: string;
}

export interface ListedModel {
  readonly id: string;
  readonly name?: string;
  readonly routable: boolean;
  readonly kind: SourcedValue<"chat" | "not-chat" | "language-model"> | { readonly value: "not-stated" };
  readonly released?: SourcedValue<string>;
  readonly retires?: SourcedValue<string> & { readonly passed: boolean };
  readonly window?: number;
  readonly price?: SourcedValue<ModelPrice>;
  readonly extraFees?: true;
  readonly capabilities: {
    readonly attachments?: boolean;
    readonly structuredOutput?: boolean;
    readonly temperature?: boolean;
    readonly reasoning?: boolean;
  };
  readonly described: boolean;
  readonly routeId?: string;
  readonly owner?: "admin" | "file";
  readonly enabled?: boolean;
  readonly unlisted?: true;
}

export type ProviderModelsList =
  | { readonly listed: false; readonly routes?: readonly ConfiguredProviderRoute[] }
  | { readonly listed: true; readonly models: readonly ListedModel[]; readonly routes?: readonly ConfiguredProviderRoute[] };

/** One enabled route returned by `GET /v1/admin/routes` (`service/admin/routes-view.ts`). */
export interface RouteRow {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly owner: "admin" | "file";
  readonly kind?: string;
  readonly dataPolicyClass?: "operator-local" | "provider-attested";
  readonly dataPolicySummary?: string;
}

export interface RoutesListing {
  readonly items: readonly RouteRow[];
}

export interface DryRunPriceInfo {
  readonly source: "provider" | "registry" | "admin" | "unknown";
  readonly prices?: ModelPrice;
  readonly perCallUsd?: string;
  readonly extraFees: boolean;
}

export interface DryRunWorstDay {
  readonly usd?: string;
  readonly calls?: number;
  readonly basis: "estimate";
}

export interface DryRunRoute {
  readonly routeId: string;
  readonly modelId: string;
  readonly class: "priced" | "unmetered" | "local";
  readonly enabled: boolean;
  readonly dailyCapUsd?: string;
  readonly dailyCallCap?: number;
  readonly budget?: { readonly contextTokens: number; readonly reservedTokens: number };
  readonly priceInfo: DryRunPriceInfo;
  readonly worstDay: DryRunWorstDay;
}

export interface StoppedAgent {
  readonly agentId: string;
  readonly routeId: string;
}

/** Exact dry-run response from `PUT /v1/admin/providers/:id/selection?dryRun=true`. */
export interface SelectionReview {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
  readonly routes: readonly DryRunRoute[];
  readonly total: { readonly usd: string; readonly routesWithoutUsd: number; readonly basis: "estimate" };
  readonly adminDayBound: { readonly calls: number; readonly usd?: string; readonly basis: "estimate" };
  readonly routeCount: { readonly count: number; readonly limit: number };
  readonly stoppedAgents: readonly StoppedAgent[];
}

export interface NotAppliedRoute {
  readonly routeId: string;
  readonly state: "held" | "not-run";
  readonly reason: string;
}

/** Exact apply response from `PUT /v1/admin/providers/:id/selection`. */
export interface SelectionOutcome {
  readonly outcome: "applied" | "partly-applied" | "not-applied";
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  readonly added: readonly string[];
  readonly notApplied: readonly NotAppliedRoute[];
  readonly stoppedAgents: readonly StoppedAgent[];
  readonly hold?: { readonly document: string; readonly revision: number; readonly reason: string; readonly stopped: boolean };
  readonly recovery: readonly ("discard-held" | "operator-resolve")[];
}

// ---- Strict safe parsing ----

export class ModelMalformed extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const cleanText = (value: unknown, max = 200): string | undefined => {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/\p{Cc}/gu, "").trim();
  return cleaned === "" ? undefined : cleaned.slice(0, max);
};

const safeInt = (value: unknown, min = 0): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : undefined;

const decimalText = (value: unknown): string | undefined =>
  typeof value === "string" && decimalPattern.test(value) ? value : undefined;

function parsePrice(value: unknown): ModelPrice | undefined {
  if (!isRecord(value)) return undefined;
  const input = decimalText(value["input"]);
  const output = decimalText(value["output"]);
  if (input === undefined || output === undefined) return undefined;
  const cachedInput = decimalText(value["cachedInput"]);
  return {
    input,
    output,
    ...(cachedInput === undefined ? {} : { cachedInput }),
  };
}

function parseDataPolicy(value: unknown): ProviderDataPolicy {
  if (!isRecord(value)) throw new ModelMalformed();
  const cls = value["class"];
  const dc = value["dataCollection"];
  const zdr = value["zdr"];
  if (cls !== undefined && cls !== "operator-local" && cls !== "provider-attested") throw new ModelMalformed();
  if (dc !== undefined && dc !== "deny" && dc !== "allow") throw new ModelMalformed();
  if (zdr !== undefined && typeof zdr !== "boolean") throw new ModelMalformed();
  return {
    ...(cls === undefined ? {} : { class: cls }),
    ...(dc === undefined ? {} : { dataCollection: dc }),
    ...(zdr === undefined ? {} : { zdr }),
  };
}

function parseConfiguredRoutes(raw: unknown): ConfiguredProviderRoute[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ModelMalformed();
  const out: ConfiguredProviderRoute[] = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item)) throw new ModelMalformed();
    const id = item["id"];
    const modelId = cleanText(item["modelId"], 200);
    const enabled = item["enabled"];
    if (typeof id !== "string" || !routeIdPattern.test(id) || modelId === undefined || modelId !== item["modelId"] || !modelIdPattern.test(modelId) || typeof enabled !== "boolean") {
      throw new ModelMalformed();
    }
    out.push({ id, modelId, enabled });
  }
  return out;
}

export function parseProvidersList(raw: unknown): ProvidersList {
  if (!isRecord(raw) || !Array.isArray(raw["items"])) throw new ModelMalformed();
  const revision = safeInt(raw["revision"], 0);
  if (revision === undefined) throw new ModelMalformed();
  const items: ProviderRow[] = [];
  for (const row of raw["items"] as unknown[]) {
    if (!isRecord(row)) throw new ModelMalformed();
    const id = row["id"];
    const provider = row["provider"];
    const destination = row["destination"];
    const key = row["key"];
    if (typeof id !== "string" || !providerIdPattern.test(id)) throw new ModelMalformed();
    if (typeof provider !== "string" || !providerKindPattern.test(provider)) throw new ModelMalformed();
    if (typeof destination !== "string" || !digestPattern.test(destination)) throw new ModelMalformed();
    if (key !== "set" && key !== "missing" && key !== "unreadable") throw new ModelMalformed();
    const url = cleanText(row["url"], 2048);
    const plainHttp = cleanText(row["plainHttp"], 2048);
    const api = row["api"];
    if (api !== undefined && api !== "chat" && api !== "responses") throw new ModelMalformed();
    const dataPolicy = parseDataPolicy(row["dataPolicy"]);
    const routes = parseConfiguredRoutes(row["routes"]);
    if (items.some((item) => item.id === id) || (routes && (routes.some((r) => r.id !== `@${id}/${r.modelId}`) || new Set(routes.map((r) => r.id)).size !== routes.length))) throw new ModelMalformed();
    items.push({
      id,
      provider,
      destination,
      key,
      dataPolicy,
      ...(url === undefined ? {} : { url }),
      ...(plainHttp === undefined ? {} : { plainHttp }),
      ...(api === undefined ? {} : { api }),
      ...(routes === undefined ? {} : { routes }),
    });
  }
  return { items, revision };
}

function parseSourcedString(raw: unknown): SourcedValue<string> | undefined {
  if (!isRecord(raw)) return undefined;
  const value = cleanText(raw["value"], 64);
  const source = raw["source"];
  if (value === undefined || (source !== "provider" && source !== "mastra")) return undefined;
  return { value, source };
}

export function parseProviderModels(raw: unknown): ProviderModelsList {
  if (!isRecord(raw) || typeof raw["listed"] !== "boolean") throw new ModelMalformed();
  const routes = parseConfiguredRoutes(raw["routes"]);
  if (!raw["listed"]) return { listed: false, ...(routes === undefined ? {} : { routes }) };
  if (!Array.isArray(raw["models"])) throw new ModelMalformed();
  const models: ListedModel[] = [];
  for (const item of raw["models"] as unknown[]) {
    if (!isRecord(item)) throw new ModelMalformed();
    const id = cleanText(item["id"], 200);
    if (id === undefined || typeof item["routable"] !== "boolean" || typeof item["described"] !== "boolean") {
      throw new ModelMalformed();
    }
    const name = cleanText(item["name"], 200);
    const routable = item["routable"];
    let kind: ListedModel["kind"] = { value: "not-stated" };
    if (isRecord(item["kind"])) {
      const kv = item["kind"]["value"];
      const ks = item["kind"]["source"];
      if ((kv === "chat" || kv === "not-chat" || kv === "language-model") && (ks === "provider" || ks === "mastra")) {
        kind = { value: kv, source: ks };
      } else if (kv !== "not-stated") {
        throw new ModelMalformed();
      }
    } else {
      throw new ModelMalformed();
    }
    const released = parseSourcedString(item["released"]);
    let retires: ListedModel["retires"];
    if (isRecord(item["retires"])) {
      const rv = cleanText(item["retires"]["value"], 64);
      const rs = item["retires"]["source"];
      if (rv !== undefined && (rs === "provider" || rs === "mastra")) {
        retires = { value: rv, source: rs, passed: item["retires"]["passed"] === true };
      }
    }
    const window = safeInt(item["window"], 1);
    let price: ListedModel["price"];
    if (isRecord(item["price"])) {
      const ps = item["price"]["source"];
      const pv = parsePrice(item["price"]["value"]);
      if (pv !== undefined && (ps === "provider" || ps === "mastra")) price = { value: pv, source: ps };
    }
    const extraFees = item["extraFees"] === true ? true : undefined;
    const rawCaps = isRecord(item["capabilities"]) ? item["capabilities"] : {};
    const capabilities: ListedModel["capabilities"] = {
      ...(typeof rawCaps["attachments"] === "boolean" ? { attachments: rawCaps["attachments"] } : {}),
      ...(typeof rawCaps["structuredOutput"] === "boolean" ? { structuredOutput: rawCaps["structuredOutput"] } : {}),
      ...(typeof rawCaps["temperature"] === "boolean" ? { temperature: rawCaps["temperature"] } : {}),
      ...(typeof rawCaps["reasoning"] === "boolean" ? { reasoning: rawCaps["reasoning"] } : {}),
    };
    const described = item["described"];
    const routeId = typeof item["routeId"] === "string" && routeIdPattern.test(item["routeId"]) ? item["routeId"] : undefined;
    const owner = item["owner"] === "admin" || item["owner"] === "file" ? item["owner"] : undefined;
    const enabled = item["enabled"];
    if (enabled !== undefined && typeof enabled !== "boolean") throw new ModelMalformed();
    models.push({
      id,
      routable,
      kind,
      capabilities,
      described,
      ...(name === undefined ? {} : { name }),
      ...(released === undefined ? {} : { released }),
      ...(retires === undefined ? {} : { retires }),
      ...(window === undefined ? {} : { window }),
      ...(price === undefined ? {} : { price }),
      ...(extraFees === undefined ? {} : { extraFees }),
      ...(routeId === undefined ? {} : { routeId }),
      ...(owner === undefined ? {} : { owner }),
      ...(enabled === undefined ? {} : { enabled }),
    });
  }
  return { listed: true, models, ...(routes === undefined ? {} : { routes }) };
}

export function parseRoutesListing(raw: unknown): RoutesListing {
  if (!isRecord(raw) || !Array.isArray(raw["items"])) throw new ModelMalformed();
  const items: RouteRow[] = [];
  for (const entry of raw["items"] as unknown[]) {
    if (!isRecord(entry)) throw new ModelMalformed();
    const id = entry["id"];
    const provider = cleanText(entry["provider"], 65);
    const model = cleanText(entry["model"], 200);
    if (typeof id !== "string" || !routeIdPattern.test(id) || provider === undefined || model === undefined) {
      throw new ModelMalformed();
    }
    const rawOwner = entry["owner"];
    let owner: "admin" | "file";
    if (rawOwner === "admin" || rawOwner === "file") {
      owner = rawOwner;
    } else if (rawOwner === undefined) {
      owner = id.startsWith("@") ? "admin" : "file";
    } else {
      throw new ModelMalformed();
    }
    const kind = cleanText(entry["kind"], 64);
    const dataPolicyClass = entry["dataPolicyClass"] === "operator-local" || entry["dataPolicyClass"] === "provider-attested"
      ? entry["dataPolicyClass"] : undefined;
    const dataPolicySummary = cleanText(entry["dataPolicySummary"], 240);
    items.push({
      id,
      provider,
      model,
      owner,
      ...(kind === undefined ? {} : { kind }),
      ...(dataPolicyClass === undefined ? {} : { dataPolicyClass }),
      ...(dataPolicySummary === undefined ? {} : { dataPolicySummary }),
    });
  }
  return { items };
}

function parseRouteIdList(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ModelMalformed();
  const out: string[] = [];
  for (const one of value as unknown[]) {
    if (typeof one !== "string" || !routeIdPattern.test(one)) throw new ModelMalformed();
    out.push(one);
  }
  return out;
}

function parseStoppedAgents(raw: unknown): StoppedAgent[] {
  if (!Array.isArray(raw)) throw new ModelMalformed();
  const out: StoppedAgent[] = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item)) throw new ModelMalformed();
    const agentId = cleanText(item["agentId"], 64);
    const routeId = item["routeId"];
    if (agentId === undefined || typeof routeId !== "string" || !routeIdPattern.test(routeId)) {
      throw new ModelMalformed();
    }
    out.push({ agentId, routeId });
  }
  return out;
}

function parseDryRunRoute(raw: unknown): DryRunRoute {
  if (!isRecord(raw)) throw new ModelMalformed();
  const routeId = raw["routeId"];
  const modelId = cleanText(raw["modelId"], 200);
  const cls = raw["class"];
  const enabled = raw["enabled"];
  if (typeof routeId !== "string" || !routeIdPattern.test(routeId) || modelId === undefined) throw new ModelMalformed();
  if (cls !== "priced" && cls !== "unmetered" && cls !== "local") throw new ModelMalformed();
  if (typeof enabled !== "boolean") throw new ModelMalformed();
  const dailyCapUsd = raw["dailyCapUsd"] === undefined ? undefined : decimalText(raw["dailyCapUsd"]);
  if (raw["dailyCapUsd"] !== undefined && dailyCapUsd === undefined) throw new ModelMalformed();
  const dailyCallCap = raw["dailyCallCap"] === undefined ? undefined : safeInt(raw["dailyCallCap"], 1);
  if (raw["dailyCallCap"] !== undefined && dailyCallCap === undefined) throw new ModelMalformed();
  let budget: DryRunRoute["budget"];
  if (raw["budget"] !== undefined) {
    if (!isRecord(raw["budget"])) throw new ModelMalformed();
    const contextTokens = safeInt(raw["budget"]["contextTokens"], 1);
    const reservedTokens = safeInt(raw["budget"]["reservedTokens"], 1);
    if (contextTokens === undefined || reservedTokens === undefined) throw new ModelMalformed();
    budget = { contextTokens, reservedTokens };
  }
  if (!isRecord(raw["priceInfo"])) throw new ModelMalformed();
  const pi = raw["priceInfo"];
  const piSource = pi["source"];
  if (piSource !== "provider" && piSource !== "registry" && piSource !== "admin" && piSource !== "unknown") {
    throw new ModelMalformed();
  }
  if (typeof pi["extraFees"] !== "boolean") throw new ModelMalformed();
  const piPrices = pi["prices"] === undefined ? undefined : parsePrice(pi["prices"]);
  if (pi["prices"] !== undefined && piPrices === undefined) throw new ModelMalformed();
  const perCallUsd = pi["perCallUsd"] === undefined ? undefined : decimalText(pi["perCallUsd"]);
  if (pi["perCallUsd"] !== undefined && perCallUsd === undefined) throw new ModelMalformed();
  const priceInfo: DryRunPriceInfo = {
    source: piSource,
    extraFees: pi["extraFees"],
    ...(piPrices === undefined ? {} : { prices: piPrices }),
    ...(perCallUsd === undefined ? {} : { perCallUsd }),
  };
  if (!isRecord(raw["worstDay"]) || raw["worstDay"]["basis"] !== "estimate") throw new ModelMalformed();
  const wd = raw["worstDay"];
  const wdUsd = wd["usd"] === undefined ? undefined : decimalText(wd["usd"]);
  if (wd["usd"] !== undefined && wdUsd === undefined) throw new ModelMalformed();
  const wdCalls = wd["calls"] === undefined ? undefined : safeInt(wd["calls"], 1);
  if (wd["calls"] !== undefined && wdCalls === undefined) throw new ModelMalformed();
  const worstDay: DryRunWorstDay = {
    basis: "estimate",
    ...(wdUsd === undefined ? {} : { usd: wdUsd }),
    ...(wdCalls === undefined ? {} : { calls: wdCalls }),
  };
  return {
    routeId,
    modelId,
    class: cls,
    enabled,
    priceInfo,
    worstDay,
    ...(dailyCapUsd === undefined ? {} : { dailyCapUsd }),
    ...(dailyCallCap === undefined ? {} : { dailyCallCap }),
    ...(budget === undefined ? {} : { budget }),
  };
}

export function parseSelectionReview(raw: unknown): SelectionReview {
  if (!isRecord(raw) || raw["dryRun"] !== true || !Array.isArray(raw["routes"])) throw new ModelMalformed();
  const added = parseRouteIdList(raw["added"]);
  const changed = parseRouteIdList(raw["changed"]);
  const removed = parseRouteIdList(raw["removed"]);
  const routes = (raw["routes"] as unknown[]).map(parseDryRunRoute);
  if (!isRecord(raw["total"]) || raw["total"]["basis"] !== "estimate") throw new ModelMalformed();
  const totalUsd = decimalText(raw["total"]["usd"]);
  const routesWithoutUsd = safeInt(raw["total"]["routesWithoutUsd"], 0);
  if (totalUsd === undefined || routesWithoutUsd === undefined) throw new ModelMalformed();
  if (!isRecord(raw["adminDayBound"]) || raw["adminDayBound"]["basis"] !== "estimate") throw new ModelMalformed();
  const boundCalls = safeInt(raw["adminDayBound"]["calls"], 1);
  const boundUsd = raw["adminDayBound"]["usd"] === undefined ? undefined : decimalText(raw["adminDayBound"]["usd"]);
  if (boundCalls === undefined || (raw["adminDayBound"]["usd"] !== undefined && boundUsd === undefined)) {
    throw new ModelMalformed();
  }
  if (!isRecord(raw["routeCount"])) throw new ModelMalformed();
  const count = safeInt(raw["routeCount"]["count"], 0);
  const limit = safeInt(raw["routeCount"]["limit"], 1);
  if (count === undefined || limit === undefined) throw new ModelMalformed();
  const stoppedAgents = parseStoppedAgents(raw["stoppedAgents"]);
  return {
    added,
    changed,
    removed,
    routes,
    total: { usd: totalUsd, routesWithoutUsd, basis: "estimate" },
    adminDayBound: { calls: boundCalls, ...(boundUsd === undefined ? {} : { usd: boundUsd }), basis: "estimate" },
    routeCount: { count, limit },
    stoppedAgents,
  };
}

export function parseSelectionOutcome(raw: unknown): SelectionOutcome {
  if (!isRecord(raw)) throw new ModelMalformed();
  const rawOutcome = raw["outcome"];
  if (rawOutcome !== "applied" && rawOutcome !== "partly-applied" && rawOutcome !== "not-applied") {
    throw new ModelMalformed();
  }
  const removed = parseRouteIdList(raw["removed"]);
  const changed = parseRouteIdList(raw["changed"]);
  const added = parseRouteIdList(raw["added"]);
  if (!Array.isArray(raw["notApplied"])) throw new ModelMalformed();
  const notApplied: NotAppliedRoute[] = [];
  for (const item of raw["notApplied"] as unknown[]) {
    if (!isRecord(item)) throw new ModelMalformed();
    const routeId = item["routeId"];
    const state = item["state"];
    const reason = cleanText(item["reason"], 64);
    if (typeof routeId !== "string" || !routeIdPattern.test(routeId) || (state !== "held" && state !== "not-run") || reason === undefined) {
      throw new ModelMalformed();
    }
    notApplied.push({ routeId, state, reason });
  }
  const stoppedAgents = parseStoppedAgents(raw["stoppedAgents"]);
  let hold: SelectionOutcome["hold"];
  if (raw["hold"] !== undefined) {
    if (!isRecord(raw["hold"])) throw new ModelMalformed();
    const doc = cleanText(raw["hold"]["document"], 64);
    const rev = safeInt(raw["hold"]["revision"], 0);
    const reason = cleanText(raw["hold"]["reason"], 64);
    const stopped = raw["hold"]["stopped"];
    if (doc === undefined || rev === undefined || reason === undefined || typeof stopped !== "boolean") {
      throw new ModelMalformed();
    }
    hold = { document: doc, revision: rev, reason, stopped };
  }
  let recovery: ("discard-held" | "operator-resolve")[] = [];
  if (raw["recovery"] !== undefined) {
    if (!Array.isArray(raw["recovery"])) throw new ModelMalformed();
    const parsedRecovery: ("discard-held" | "operator-resolve")[] = [];
    for (const one of raw["recovery"] as unknown[]) {
      if (one !== "discard-held" && one !== "operator-resolve") throw new ModelMalformed();
      parsedRecovery.push(one);
    }
    recovery = parsedRecovery;
  }
  return {
    outcome: rawOutcome,
    removed,
    changed,
    added,
    notApplied,
    stoppedAgents,
    recovery,
    ...(hold === undefined ? {} : { hold }),
  };
}

// ---- Fixed user-facing refusal sentences (never echo engine text or user secrets) ----

export function modelProblem(code: unknown, fallback = "The engine refused the model request."): string {
  switch (code) {
    case "not-found": return "This engine does not offer model provider management yet.";
    case "routes-unreadable": return "The engine cannot read all configured routes. Ask the operator to check the stored model settings.";
    case "providers-unavailable": return "The engine cannot manage model providers right now. Try again in a moment.";
    case "routes-unavailable": return "The engine cannot read model routes right now. Try again in a moment.";
    case "provider-not-found": return "No provider has that ID.";
    case "invalid-provider-id": return "Use a provider ID of up to 63 lowercase letters, digits and hyphens, starting with a letter or digit.";
    case "provider-destination-changed": return "This provider's address changed since you opened this view. Reopen it to set the key for the current address.";
    case "provider-destination-required": return "Reopen this view to confirm the provider's address before setting a key.";
    case "provider-destination-invalid": return "Check the provider address, plain HTTP confirmation and data policy.";
    case "route-destination-refused": return "The engine refused this provider address under its destination rules.";
    case "route-destination-from-provider": return "Routes inherit their address from their provider.";
    case "route-destination-not-fenced": return "Admin model routes on a provider with a custom URL are not supported yet.";
    case "model-route-cap-required": return "Every non-local admin model route requires a daily call cap.";
    case "offline-public-destination": return "This server is offline and allows only operator-local addresses.";
    case "route-key-file-host-only": return "Paste the provider key directly; host file or environment references are for the operator only.";
    case "model-route-key-shaped": return "That looks like an API key, not an ID. Keys go only in the key step.";
    case "sealed-secrets-disabled": return "The engine does not have sealed secret storage enabled. Ask the operator to configure TOKEN_AGENT_ADMIN_KEK_FILE.";
    case "provider-key-missing": return "Set a key for this provider before listing its models.";
    case "provider-key-destination-changed": return "This provider moved since its key was saved. Set a new key for the current address.";
    case "provider-key-unreadable": return "The engine cannot read this provider's key. Set a new key.";
    case "provider-key-refused": return "The provider refused this key. Check the key and set it again.";
    case "provider-list-unavailable": return "Could not read this provider's model list right now. Try again in a moment.";
    case "route-limit": return "This selection exceeds the engine's model route limit.";
    case "route-owned-by-file": return "That route is managed in the engine's routes file and cannot be changed here.";
    case "over-ceiling": return "This change exceeds an operator ceiling. Ask the operator to raise the limit or lower the caps.";
    case "route-window-too-small": return "One or more selected models have a context window below the engine's 4,000-token minimum.";
    case "route-id-too-long": return "A selected model route ID exceeds the 128-character limit.";
    case "admin-change-held": return "Model routes have a held change. Clear the hold or ask the operator to resolve it before adding routes.";
    case "routes-document-required": return "This host runs a single model route instead of a routes file, so admin model routes are not available.";
    case "document-locked": return "Model routes are locked by the operator on this host.";
    case "conflict":
    case "revision-conflict":
    case "stale-revision": return "Model providers or routes changed since you opened this view. Reopen and try again.";
    case "sealed-body-required": return "This engine requires sealed requests. Ask the operator to upgrade the relay app.";
    case "invalid-sealed-body": return "The agents' engine could not verify the sealed request. Check that the admin secret matches on both sides.";
    case "invalid-body-encoding": return "The agents' engine refused the request encoding.";
    case "invalid-body": return "Check the entered values and try again.";
    case "reply-invalid": return "The engine returned an invalid model provider record.";
    case "unauthorized":
    case "signin-throttled":
    case "rate-limited":
    case "operator-token-required":
    case "admin-role-required":
    case "role-lookup-unavailable":
      return agentProblem(code);
    default: return fallback;
  }
}

// ---- Signed navigation state ----

export type ModelNav =
  | { readonly v: 1; readonly screen: "providers"; readonly page: number }
  | { readonly v: 1; readonly screen: "routes"; readonly page: number; readonly providerId?: string }
  | { readonly v: 1; readonly screen: "provider-add"; readonly kind?: KindChoice }
  | { readonly v: 1; readonly screen: "provider-edit"; readonly id: string }
  | { readonly v: 1; readonly screen: "provider-key"; readonly id: string; readonly destination: string }
  | { readonly v: 1; readonly screen: "provider-remove"; readonly id: string }
  | {
    readonly v: 1;
    readonly screen: "pick";
    readonly id: string;
    readonly page: number;
    readonly search?: string;
    readonly refresh?: boolean;
    readonly add?: readonly string[];
    readonly drop?: readonly string[];
  }
  | { readonly v: 1; readonly screen: "discard-held"; readonly id: string };

export const firstProvidersPage: ModelNav = { v: 1, screen: "providers", page: 0 };

export function modelButton(text: string, state: ModelNav, sign?: Sign) {
  const raw = JSON.stringify(state);
  const value = sign === undefined ? raw : JSON.stringify({ state, tag: sign(raw) });
  return { type: "button", text: plain(text), actionId: modelActionId, value };
}

const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value)
  && value.length <= maxSelectionModels
  && value.every((one) => typeof one === "string" && one.length <= 200 && modelIdPattern.test(one));

export function modelDestination(value: unknown, sign: Sign): ModelNav {
  if (typeof value !== "string" || value.length > maxButtonValueChars) return firstProvidersPage;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return firstProvidersPage;
    const rawState = parsed["state"];
    const tag = parsed["tag"];
    if (!isRecord(rawState) || typeof tag !== "string" || tag !== sign(JSON.stringify(rawState))) return firstProvidersPage;
    if (rawState["v"] !== 1) return firstProvidersPage;
    const screen = rawState["screen"];
    if (screen === "providers") {
      const page = safeInt(rawState["page"], 0);
      return page !== undefined && page <= maxPage ? { v: 1, screen: "providers", page } : firstProvidersPage;
    }
    if (screen === "routes") {
      const page = safeInt(rawState["page"], 0);
      const pid = rawState["providerId"];
      if (page === undefined || page > maxPage) return firstProvidersPage;
      if (pid !== undefined && (typeof pid !== "string" || !providerIdPattern.test(pid))) return firstProvidersPage;
      return { v: 1, screen: "routes", page, ...(pid === undefined ? {} : { providerId: pid }) };
    }
    if (screen === "provider-add") {
      const kind = rawState["kind"];
      if (kind !== undefined && (typeof kind !== "string" || (!isFixedProvider(kind) && kind !== "other"))) return firstProvidersPage;
      return { v: 1, screen: "provider-add", ...(kind === undefined ? {} : { kind }) };
    }
    if (screen === "provider-edit" || screen === "provider-remove" || screen === "discard-held") {
      const id = rawState["id"];
      return typeof id === "string" && providerIdPattern.test(id) ? { v: 1, screen, id } : firstProvidersPage;
    }
    if (screen === "provider-key") {
      const id = rawState["id"];
      const destination = rawState["destination"];
      return typeof id === "string" && providerIdPattern.test(id) && typeof destination === "string" && digestPattern.test(destination)
        ? { v: 1, screen: "provider-key", id, destination } : firstProvidersPage;
    }
    if (screen === "pick") {
      const id = rawState["id"];
      const page = safeInt(rawState["page"], 0);
      const search = rawState["search"];
      const refresh = rawState["refresh"];
      const add = rawState["add"];
      const drop = rawState["drop"];
      if (typeof id !== "string" || !providerIdPattern.test(id) || page === undefined || page > maxPage) return firstProvidersPage;
      if (search !== undefined && (typeof search !== "string" || search.length > 100)) return firstProvidersPage;
      if (refresh !== undefined && typeof refresh !== "boolean") return firstProvidersPage;
      if (add !== undefined && !isIdList(add)) return firstProvidersPage;
      if (drop !== undefined && !isIdList(drop)) return firstProvidersPage;
      return {
        v: 1,
        screen: "pick",
        id,
        page,
        ...(search === undefined ? {} : { search }),
        ...(refresh === true ? { refresh: true } : {}),
        ...(add === undefined ? {} : { add }),
        ...(drop === undefined ? {} : { drop }),
      };
    }
  } catch {
    return firstProvidersPage;
  }
  return firstProvidersPage;
}

// ---- Signed modal form framing ----

export function modelModal(
  title: string,
  blocks: Record<string, unknown>[],
  meta: Record<string, unknown> = firstProvidersPage,
): IUIKitSurfaceViewParam {
  return {
    ...modal(firstProvidersPage, blocks),
    title: plain(title),
    private_metadata: JSON.stringify(meta),
  };
}

export function formFrame(
  flow: string,
  title: string,
  submitText: string,
  payload: Record<string, unknown>,
  sign: Sign,
  blocks: Record<string, unknown>[] = [],
  danger = false,
  closeText = "Cancel",
): IUIKitSurfaceViewParam & { callback_id: string } {
  const callback = `${modelCallbackPrefix}${flow}-${randomUUID()}`;
  const meta = { flow, ...payload };
  return {
    ...modal(firstProvidersPage, blocks),
    title: plain(title),
    callback_id: callback,
    notifyOnClose: false,
    submit_disabled: false,
    private_metadata: JSON.stringify({ ...meta, tag: sign(JSON.stringify([callback, meta])) }),
    close: { type: "button", actionId: "cancel", text: plain(closeText) },
    submit: { type: "button", actionId: "save", text: plain(submitText), style: danger ? "danger" : "primary" },
  };
}

export function verifyFormMeta(callback: unknown, rawMeta: unknown, sign: Sign): Record<string, unknown> | undefined {
  if (typeof callback !== "string" || !isModelCallback(callback) || typeof rawMeta !== "string" || rawMeta.length > maxFormMetaChars) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(rawMeta);
    if (!isRecord(parsed)) return undefined;
    const { tag, ...rest } = parsed;
    if (typeof tag !== "string" || tag !== sign(JSON.stringify([callback, rest]))) return undefined;
    return rest;
  } catch {
    return undefined;
  }
}

export function inputActionId(callback: string, key: string): string {
  return `${callback}-${key}`;
}

const option = (value: string, label: string) => ({ value, text: plain(label) });

// ---- Display helpers (plain text only) ----

export function adminProviderIdOf(route: RouteRow): string | undefined {
  if (route.owner !== "admin") return undefined;
  if (route.id.startsWith("@")) {
    const slash = route.id.indexOf("/");
    if (slash > 1) return route.id.slice(1, slash);
  }
  if (route.provider.startsWith("@") && route.provider.length > 1) {
    return route.provider.slice(1);
  }
  return undefined;
}

export function providerLabel(provider: string): string {
  const fixed = fixedProviders.find((one) => one.id === provider);
  return fixed === undefined ? provider : fixed.label;
}

export function providerPolicyLabel(entry: ProviderEntry): string {
  if (entry.dataPolicy.class === "operator-local") return "operator-local";
  if (entry.dataPolicy.class === "provider-attested") return "provider-attested";
  const parts: string[] = [];
  if (entry.dataPolicy.zdr === true) parts.push("ZDR on");
  else if (entry.dataPolicy.zdr === false) parts.push("ZDR off");
  if (entry.dataPolicy.dataCollection !== undefined) parts.push(`data collection ${entry.dataPolicy.dataCollection}`);
  return parts.length > 0 ? parts.join(", ") : "OpenRouter default";
}

export function providerDestinationSummary(entry: ProviderEntry): string {
  if (entry.url === undefined) return `${providerLabel(entry.provider)} fixed address`;
  try {
    const parsed = new URL(entry.url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}${entry.api === undefined ? "" : ` (${entry.api})`}`;
  } catch {
    return "custom address";
  }
}

export function providerRouteCount(providerId: string, routes: readonly RouteRow[]): number {
  return routes.filter((route) => adminProviderIdOf(route) === providerId).length;
}

export function sortListedModels(models: readonly ListedModel[]): ListedModel[] {
  return [...models].sort((a, b) => {
    const ra = a.released?.value ?? "";
    const rb = b.released?.value ?? "";
    if (ra !== rb) {
      if (ra === "") return 1;
      if (rb === "") return -1;
      return rb.localeCompare(ra);
    }
    return a.id.localeCompare(b.id);
  });
}

export function formatModelLabels(model: ListedModel): string {
  const parts: string[] = [];
  if (model.kind.value === "not-stated") parts.push("kind not stated");
  else parts.push(`${model.kind.value === "not-chat" ? "not chat" : model.kind.value === "language-model" ? "language model" : "chat"} (${model.kind.source})`);

  if (model.released !== undefined) parts.push(`released ${model.released.value} (${model.released.source})`);
  if (model.retires !== undefined) {
    parts.push(`${model.retires.passed ? "retired" : "retires"} ${model.retires.value} (${model.retires.source})`);
  }

  if (model.window !== undefined) {
    if (model.window < minWindowTokens) {
      parts.push(`window of ${model.window} tokens is below the engine's 4,000 minimum`);
    } else {
      parts.push(`${model.window} tokens`);
    }
  }

  if (model.price !== undefined) {
    const p = model.price.value;
    const cached = p.cachedInput === undefined ? "" : `, cached $${p.cachedInput}`;
    parts.push(`$${p.input}/$${p.output} per 1M (${model.price.source})${cached}`);
  } else {
    parts.push("price unknown");
  }
  if (model.extraFees === true) parts.push("extra fees");

  const caps: string[] = [];
  if (model.capabilities.attachments === true) caps.push("attachments");
  if (model.capabilities.structuredOutput === true) caps.push("structured output");
  if (model.capabilities.temperature === true) caps.push("temperature");
  if (model.capabilities.reasoning === true) caps.push("reasoning");
  if (caps.length > 0) parts.push(caps.join(", "));
  if (!model.described) parts.push("not in Mastra list");
  if (!model.routable) parts.push("cannot be routed");

  if (model.unlisted === true) parts.push("not in provider list");
  if (model.owner === "admin" && model.routeId !== undefined) {
    parts.push(model.enabled === false ? `disabled admin route (${model.routeId})` : `active admin route (${model.routeId})`);
  } else if (model.owner === "file" && model.routeId !== undefined) {
    parts.push(model.enabled === false ? `disabled file route (${model.routeId})` : `file route exists (${model.routeId})`);
  }

  return parts.join(" · ");
}

export function isModelSelectable(model: ListedModel): boolean {
  return model.routable && (model.window === undefined || model.window >= minWindowTokens);
}

// ---- Screen Builders ----

export function providersView(
  providers: ProvidersList,
  routes: RoutesListing,
  page: number,
  sign: Sign,
): IUIKitSurfaceViewParam {
  const safePage = page * pageSize < providers.items.length ? page : 0;
  const from = safePage * pageSize;
  const shown = providers.items.slice(from, from + pageSize);
  const totalRoutes = routes.items.length;
  const adminCount = routes.items.filter((r) => r.owner === "admin").length;
  const fileCount = totalRoutes - adminCount;

  const blocks: Record<string, unknown>[] = [
    section(`Enabled routes: ${totalRoutes} (${adminCount} admin, ${fileCount} file).`),
  ];
  if (shown.length === 0) {
    blocks.push(context("No admin model providers configured yet."));
  } else {
    blocks.push(context(`Providers ${from + 1} to ${from + shown.length} of ${providers.items.length}.`));
    for (const item of shown) {
      const enabledCount = item.routes !== undefined
        ? item.routes.filter((r) => r.enabled).length
        : providerRouteCount(item.id, routes.items);
      const disabledCount = item.routes !== undefined
        ? item.routes.filter((r) => !r.enabled).length
        : 0;
      const routeText = disabledCount > 0
        ? `${enabledCount} ${enabledCount === 1 ? "route" : "routes"} (${disabledCount} disabled)`
        : `${enabledCount} ${enabledCount === 1 ? "route" : "routes"}`;
      blocks.push(section(`${item.id} (${providerLabel(item.provider)}) · key: ${item.key} · ${routeText}`));
      blocks.push(context(`${providerDestinationSummary(item)} · ${providerPolicyLabel(item)}`));
      blocks.push(actions(
        modelButton("Choose models", { v: 1, screen: "pick", id: item.id, page: 0 }, sign),
        modelButton("Set key", { v: 1, screen: "provider-key", id: item.id, destination: item.destination }, sign),
        modelButton("Edit", { v: 1, screen: "provider-edit", id: item.id }, sign),
        modelButton("Remove", { v: 1, screen: "provider-remove", id: item.id }, sign),
      ));
    }
  }

  const nav = [
    modelButton("Add provider", { v: 1, screen: "provider-add" }, sign),
    modelButton("View routes", { v: 1, screen: "routes", page: 0 }, sign),
    homeButton("Back"),
  ];
  if (from > 0) nav.push(modelButton("Previous", { v: 1, screen: "providers", page: safePage - 1 }, sign));
  if (from + pageSize < providers.items.length) nav.push(modelButton("Next", { v: 1, screen: "providers", page: safePage + 1 }, sign));
  blocks.push(actions(...nav));

  return modelModal("Model providers", blocks, { v: 1, screen: "providers", page: safePage });
}

function routeSummary(route: RouteRow): string {
  const parts: string[] = [route.owner];
  if (route.kind !== undefined) parts.push(providerLabel(route.kind));
  if (route.dataPolicySummary !== undefined) parts.push(route.dataPolicySummary);
  else if (route.dataPolicyClass !== undefined) parts.push(route.dataPolicyClass);
  return parts.join(" · ");
}

export function routesListView(
  routes: RoutesListing,
  page: number,
  sign: Sign,
  providerId?: string,
): IUIKitSurfaceViewParam {
  const filtered = providerId === undefined
    ? routes.items
    : routes.items.filter((r) => adminProviderIdOf(r) === providerId);
  const safePage = page * pageSize < filtered.length ? page : 0;
  const from = safePage * pageSize;
  const shown = filtered.slice(from, from + pageSize);
  const blocks: Record<string, unknown>[] = [
    section(providerId === undefined ? `Enabled model routes (${routes.items.length})` : `Enabled routes for ${providerId} (${filtered.length})`),
  ];
  if (shown.length === 0) {
    blocks.push(context("No enabled model routes."));
  } else {
    blocks.push(context(`Routes ${from + 1} to ${from + shown.length} of ${filtered.length}.`));
    for (const route of shown) {
      blocks.push(section(route.id));
      blocks.push(context(routeSummary(route)));
    }
  }
  const nav = [modelButton("Back to providers", firstProvidersPage, sign)];
  if (from > 0) nav.push(modelButton("Previous", { v: 1, screen: "routes", page: safePage - 1, ...(providerId === undefined ? {} : { providerId }) }, sign));
  if (from + pageSize < filtered.length) nav.push(modelButton("Next", { v: 1, screen: "routes", page: safePage + 1, ...(providerId === undefined ? {} : { providerId }) }, sign));
  blocks.push(actions(...nav));
  return modelModal("Model routes", blocks, { v: 1, screen: "routes", page: safePage, ...(providerId === undefined ? {} : { providerId }) });
}

export interface Step1Draft {
  readonly id?: string;
  readonly kind: KindChoice;
  readonly providerName?: string;
  readonly dataPolicy?: string;
  readonly url?: string;
  readonly plainHttp?: string;
  readonly api?: "chat" | "responses";
  readonly editId?: string;
  readonly revision: number;
}

export function policyKeyFromEntry(entry: ProviderEntry): string {
  if (entry.dataPolicy.class === "operator-local") return "operator-local";
  if (entry.dataPolicy.class === "provider-attested") return "provider-attested";
  if (entry.dataPolicy.dataCollection === "allow") return "allow";
  if (entry.dataPolicy.zdr === false) return "deny";
  return "zdr-deny";
}

export function providerStep1View(draft: Step1Draft, sign: Sign): IUIKitSurfaceViewParam & { callback_id: string } {
  const editId = draft.editId;
  const custom = draft.kind === "other";
  const blocks: Record<string, unknown>[] = [];
  const view = formFrame(
    "provider-step1",
    editId !== undefined ? `Edit provider ${editId}` : "Add provider",
    "Next",
    {
      ...(editId === undefined ? {} : { editId }),
      kind: draft.kind,
      revision: draft.revision,
      customFields: custom,
    },
    sign,
    blocks,
  );
  const add = (key: string, label: string, element: Record<string, unknown>, optional = true) => {
    blocks.push({
      type: "input",
      blockId: key,
      label: plain(label),
      optional,
      element: { actionId: inputActionId(view.callback_id, key), placeholder: plain(label), ...element },
    });
  };

  if (editId !== undefined) {
    blocks.push(section(`Provider ID: ${editId}`));
  } else {
    add("id", "Provider ID", {
      type: "plain_text_input",
      placeholder: plain("Lowercase letters, digits and hyphens"),
      ...(draft.id === undefined ? {} : { initialValue: draft.id }),
    }, false);
  }

  // The kind select fires a block action to update address fields in place; Step 1 has no key input so it never carries a key.
  const kindToken = editId !== undefined ? `edit:${editId}:${draft.revision}` : `add:${draft.revision}`;
  const kindAction = `${modelKindActionPrefix}${kindToken}:${sign(kindToken).slice(0, 32)}`;
  blocks.push({
    type: "input",
    blockId: "kind",
    label: plain("Provider"),
    optional: false,
    element: {
      type: "static_select",
      actionId: kindAction,
      placeholder: plain("Choose a provider"),
      initialValue: draft.kind,
      options: [
        ...fixedProviders.map((item) => option(item.id, item.label)),
        option("other", "Other (OpenAI-compatible address)"),
      ],
    },
  });

  if (custom) {
    add("provider-name", "Provider name (optional)", {
      type: "plain_text_input",
      placeholder: plain("Default: openai-compatible"),
      ...(draft.providerName === undefined ? {} : { initialValue: draft.providerName }),
    }, true);
    add("url", "Provider base URL", {
      type: "plain_text_input",
      placeholder: plain("https://example.com/v1"),
      ...(draft.url === undefined ? {} : { initialValue: draft.url }),
    }, false);
    add("plain-http", "Plain HTTP confirmation (only for an http:// address)", {
      type: "plain_text_input",
      placeholder: plain("Repeat the exact http:// URL, or leave blank for https://"),
      ...(draft.plainHttp === undefined ? {} : { initialValue: draft.plainHttp }),
    }, true);
    add("api", "API format", {
      type: "static_select",
      initialValue: draft.api ?? "chat",
      options: [option("chat", "Chat completions (chat)"), option("responses", "Responses API (responses)")],
    }, false);
  }

  const policyOptions = draft.kind === "openrouter"
    ? [
      option("zdr-deny", "Zero data retention, deny data collection (default)"),
      option("deny", "Deny data collection, ZDR off"),
      option("allow", "Allow provider data collection"),
    ]
    : custom
      ? [
        option("provider-attested", "Provider-attested data policy"),
        option("operator-local", "Operator-local (loopback or private IP only)"),
      ]
      : [option("provider-attested", "Provider-attested data policy")];

  const defaultPolicy = draft.kind === "openrouter" ? "zdr-deny" : "provider-attested";
  const initialPolicy = draft.dataPolicy !== undefined && policyOptions.some((o) => o.value === draft.dataPolicy)
    ? draft.dataPolicy : defaultPolicy;

  add("data-policy", "Data policy", {
    type: "static_select",
    initialValue: initialPolicy,
    options: policyOptions,
  }, false);

  blocks.push(context("Step 1 of 2. The API key is entered in the next step."));
  return view;
}

/**
 * Step 2 of Add/Edit provider, or Set Key alone on an existing provider.
 * Holds ONLY the key input with Save and Close and ZERO elements that fire a block action (ADR 0079 section 11.2).
 */
export function providerKeyView(
  params:
    | { readonly mode: "save-entry"; readonly entry: ProviderEntry; readonly revision: number; readonly isEdit: boolean; readonly keyOptional: boolean }
    | { readonly mode: "set-key"; readonly id: string; readonly destination: string; readonly summary: string },
  sign: Sign,
): IUIKitSurfaceViewParam & { callback_id: string } {
  const title = params.mode === "save-entry"
    ? (params.isEdit ? `Save key for ${params.entry.id}` : `Add key for ${params.entry.id}`)
    : `Set key for ${params.id}`;
  const meta = params.mode === "save-entry"
    ? { mode: "save-entry", entry: params.entry, revision: params.revision, isEdit: params.isEdit, keyOptional: params.keyOptional }
    : { mode: "set-key", id: params.id, destination: params.destination };
  const keyOptional = params.mode === "save-entry" && params.keyOptional;
  const blocks: Record<string, unknown>[] = [];
  const view = formFrame("provider-key", title, "Save", meta, sign, blocks, false, "Close");

  const summary = params.mode === "save-entry"
    ? `Provider ${params.entry.id}: ${providerDestinationSummary(params.entry)} (${providerPolicyLabel(params.entry)}).`
    : `Provider ${params.id}: ${params.summary}.`;

  blocks.push(section(summary));
  blocks.push({
    type: "input",
    blockId: "key",
    label: plain(keyOptional ? "API key (leave blank to keep the current key)" : "API key"),
    optional: keyOptional,
    element: {
      type: "plain_text_input",
      actionId: inputActionId(view.callback_id, "key"),
      placeholder: plain("Visible as you type. Sealed before leaving Rocket.Chat."),
    },
  });
  blocks.push(context("Paste the API key here, never into a message. It is sealed in transit and never shown again."));
  return view;
}

export function providerRemoveView(provider: ProviderRow, routeCount: number, revision: number, sign: Sign): IUIKitSurfaceViewParam & { callback_id: string } {
  const blocks: Record<string, unknown>[] = [
    section(`Remove provider ${provider.id} (${providerLabel(provider.provider)}).`),
    section(routeCount > 0
      ? `Its stored key and ${routeCount} ${routeCount === 1 ? "route" : "routes"} will be removed. Agents on those routes will stop answering until pointed at another route.`
      : "Its stored key will be erased."),
  ];
  return formFrame("provider-remove", `Remove provider ${provider.id}`, "Remove", { id: provider.id, revision }, sign, blocks, true);
}

function withConfiguredAdminModels(
  models: readonly ListedModel[],
  configuredRoutes: ReadonlyMap<string, ConfiguredProviderRoute>,
): ListedModel[] {
  const seen = new Set<string>();
  const out: ListedModel[] = models.map((model) => {
    seen.add(model.id);
    const configured = configuredRoutes.get(model.id);
    if (configured === undefined) return model;
    return {
      ...model,
      routeId: model.routeId ?? configured.id,
      owner: "admin" as const,
      enabled: model.enabled ?? configured.enabled,
    };
  });
  for (const route of configuredRoutes.values()) {
    if (seen.has(route.modelId)) continue;
    out.push({
      id: route.modelId,
      routable: true,
      kind: { value: "not-stated" },
      capabilities: {},
      described: false,
      routeId: route.id,
      owner: "admin",
      enabled: route.enabled,
      unlisted: true,
    });
  }
  return out;
}

export function listedModelsView(params: {
  readonly providerId: string;
  readonly models: readonly ListedModel[];
  readonly configuredRoutes?: ReadonlyMap<string, ConfiguredProviderRoute>;
  readonly selected: ReadonlySet<string>;
  readonly baseline: ReadonlySet<string>;
  readonly page: number;
  readonly search: string;
  readonly revision: number;
  readonly sign: Sign;
}): IUIKitSurfaceViewParam & { callback_id: string } {
  const allModels = params.configuredRoutes === undefined
    ? params.models
    : withConfiguredAdminModels(params.models, params.configuredRoutes);
  const sorted = sortListedModels(allModels);
  const query = params.search.trim().toLowerCase();
  const matched = query === ""
    ? sorted
    : sorted.filter((m) => m.id.toLowerCase().includes(query) || (m.name?.toLowerCase().includes(query) ?? false));
  const safePage = params.page * pageSize < matched.length ? params.page : 0;
  const from = safePage * pageSize;
  const shown = matched.slice(from, from + pageSize);
  const selectable = (model: ListedModel): boolean => isModelSelectable(model) || params.baseline.has(model.id);
  const visibleSelectableIds = shown.filter(selectable).map((m) => m.id);

  const add = [...params.selected].filter((id) => !params.baseline.has(id)).sort();
  const drop = [...params.baseline].filter((id) => !params.selected.has(id)).sort();

  const blocks: Record<string, unknown>[] = [];
  const view = formFrame(
    "pick-listed",
    `Models for ${params.providerId}`,
    "Review",
    {
      id: params.providerId,
      page: safePage,
      search: params.search,
      revision: params.revision,
      visibleIds: visibleSelectableIds,
      add,
      drop,
    },
    params.sign,
    blocks,
  );

  // Search box (dispatches on Enter when supported, and also handled on submit if changed)
  const searchToken = `${params.providerId}:${params.revision}`;
  blocks.push({
    type: "input",
    blockId: "search",
    label: plain("Search models"),
    optional: true,
    element: {
      type: "plain_text_input",
      actionId: `${modelSearchActionPrefix}${searchToken}:${params.sign(searchToken).slice(0, 32)}`,
      placeholder: plain("Filter by model ID or name"),
      dispatchActionConfig: ["on_enter_pressed"],
      ...(params.search === "" ? {} : { initialValue: params.search }),
    },
  });

  const configured = params.configuredRoutes;
  const disabledSelected = configured === undefined
    ? 0
    : [...params.selected].filter((id) => configured.get(id)?.enabled === false).length;
  const selectedNote = disabledSelected > 0
    ? `Selected: ${params.selected.size} (${disabledSelected} disabled).`
    : `Selected: ${params.selected.size}.`;
  const summary = matched.length === 0
    ? (query === "" ? "This provider returned no models." : "No models match this search.")
    : `Showing ${from + 1} to ${from + shown.length} of ${matched.length} models (newest first). ${selectedNote}`;
  blocks.push(context(summary));

  let pickIdx = 0;
  for (const model of shown) {
    const heading = model.name !== undefined && model.name !== model.id ? `${model.name} (${model.id})` : model.id;
    blocks.push(section(heading));
    blocks.push(context(formatModelLabels(model)));
    if (selectable(model)) {
      const checkToken = `${params.providerId}:${safePage}:${model.id}`;
      blocks.push({
        type: "input",
        blockId: `pick-${pickIdx}`,
        label: plain("Select model"),
        optional: true,
        element: {
          type: "checkbox",
          actionId: `${modelCheckActionPrefix}${pickIdx}:${params.sign(checkToken).slice(0, 16)}`,
          options: [option(model.id, model.id)],
          initialValue: params.selected.has(model.id) ? [model.id] : [],
        },
      });
      pickIdx += 1;
    }
  }

  // Navigation buttons carry the compact signed diff so paging preserves ticks even when block actions omit view.state.
  const navBase = {
    v: 1 as const,
    screen: "pick" as const,
    id: params.providerId,
    ...(params.search === "" ? {} : { search: params.search }),
    ...(add.length > 0 ? { add } : {}),
    ...(drop.length > 0 ? { drop } : {}),
  };
  const navigation = [modelButton("Back to providers", firstProvidersPage, params.sign)];
  if (from > 0) navigation.push(modelButton("Previous", { ...navBase, page: safePage - 1 }, params.sign));
  if (from + pageSize < matched.length) navigation.push(modelButton("Next", { ...navBase, page: safePage + 1 }, params.sign));
  if (params.search !== "") navigation.push(modelButton("Clear search", { ...navBase, page: 0, search: "" }, params.sign));
  navigation.push(modelButton("Refresh list", { ...navBase, page: safePage, refresh: true }, params.sign));
  const navButtons = navigation.filter(button => button.value.length <= maxButtonValueChars);
  if (navButtons.length !== navigation.length) {
    blocks.push(context("Review and save your current selection before opening another page."));
  }
  blocks.push(actions(...navButtons));

  return view;
}

export function typedModelsView(
  providerId: string,
  currentModelIds: readonly string[],
  revision: number,
  sign: Sign,
  disabledModelIds: readonly string[] = [],
): IUIKitSurfaceViewParam & { callback_id: string } {
  const blocks: Record<string, unknown>[] = [];
  const view = formFrame("pick-typed", `Models for ${providerId}`, "Review", { id: providerId, revision }, sign, blocks);
  blocks.push(section("This provider does not list its models."));
  blocks.push({
    type: "input",
    blockId: "models",
    label: plain("Type model ids"),
    optional: true,
    element: {
      type: "plain_text_input",
      actionId: inputActionId(view.callback_id, "models"),
      multiline: true,
      placeholder: plain("One model ID per line"),
      ...(currentModelIds.length > 0 ? { initialValue: currentModelIds.join("\n") } : {}),
    },
  });
  if (disabledModelIds.length > 0) {
    blocks.push(context(`Disabled routes kept unless removed: ${disabledModelIds.join(", ")}.`));
  }
  blocks.push(context("One model ID per line. Add a line to add a model, or delete a line to remove it. Never paste a key here."));
  blocks.push(actions(modelButton("Back to providers", firstProvidersPage, sign)));
  return view;
}

function formatDryRunRoute(route: DryRunRoute): string {
  const parts: string[] = [route.routeId, route.class];
  if (!route.enabled) parts.push("disabled");
  if (route.dailyCapUsd !== undefined) parts.push(`$${route.dailyCapUsd}/day`);
  if (route.dailyCallCap !== undefined) parts.push(`${route.dailyCallCap} calls/day`);
  if (route.budget !== undefined) {
    parts.push(`${route.budget.contextTokens} ctx / ${route.budget.reservedTokens} res`);
  }
  if (route.worstDay.usd !== undefined) {
    parts.push(`estimated worst day $${route.worstDay.usd} (${route.priceInfo.source})`);
  } else if (route.worstDay.calls !== undefined) {
    parts.push(`${route.worstDay.calls} calls a day at the provider's price`);
  } else if (route.priceInfo.source === "unknown") {
    parts.push("price unknown");
  }
  if (route.priceInfo.perCallUsd !== undefined) parts.push(`plus a fee of $${route.priceInfo.perCallUsd} a call`);
  else if (route.priceInfo.extraFees) parts.push("extra fees bounded only by call cap");
  return parts.join(" · ");
}

export function selectionReviewView(params: {
  readonly providerId: string;
  readonly models: readonly string[];
  readonly review: SelectionReview;
  readonly revision: number;
  readonly typed: boolean;
  readonly add?: readonly string[];
  readonly drop?: readonly string[];
  readonly sign: Sign;
}): IUIKitSurfaceViewParam & { callback_id: string } {
  const { providerId, models, review, revision, typed, add, drop, sign } = params;
  const blocks: Record<string, unknown>[] = [];
  const view = formFrame(
    "selection-apply",
    `Review models for ${providerId}`,
    "Save",
    { id: providerId, models, revision, typed },
    sign,
    blocks,
  );

  const byId = new Map(review.routes.map((route) => [route.routeId, route]));
  if (review.added.length === 0 && review.removed.length === 0 && review.changed.length === 0) {
    blocks.push(section("No model route changes."));
  } else {
    if (review.added.length > 0) {
      blocks.push(section(`Routes to add (${review.added.length}):`));
      for (const routeId of review.added) {
        const detail = byId.get(routeId);
        blocks.push(context(detail === undefined ? routeId : formatDryRunRoute(detail)));
      }
    }
    if (review.changed.length > 0) {
      blocks.push(section(`Routes to update (${review.changed.length}):`));
      for (const routeId of review.changed) {
        const detail = byId.get(routeId);
        blocks.push(context(detail === undefined ? routeId : formatDryRunRoute(detail)));
      }
    }
    if (review.removed.length > 0) {
      blocks.push(section(`Routes to remove (${review.removed.length}):`));
      for (const routeId of review.removed) blocks.push(context(routeId));
    }
  }
  const keptDisabled = review.routes.filter(
    (route) => !route.enabled && !review.added.includes(route.routeId) && !review.changed.includes(route.routeId),
  );
  if (keptDisabled.length > 0) {
    blocks.push(context(`Disabled routes preserved (${keptDisabled.length}): ${keptDisabled.map((r) => r.routeId).join(", ")}.`));
  }

  const { usd: totalUsd, routesWithoutUsd } = review.total;
  if (routesWithoutUsd > 0 && totalUsd === "0") {
    blocks.push(section(`Estimated worst day: price unknown for ${routesWithoutUsd} ${routesWithoutUsd === 1 ? "route" : "routes"}.`));
  } else {
    const excluded = routesWithoutUsd > 0
      ? ` (excludes ${routesWithoutUsd} unpriced ${routesWithoutUsd === 1 ? "route" : "routes"})` : "";
    blocks.push(section(`Estimated worst day total: $${totalUsd}${excluded}.`));
  }

  const bound = review.adminDayBound;
  const boundText = bound.usd !== undefined
    ? `Admin day-calls bound: ${bound.calls} calls/day (estimated up to $${bound.usd}, shared across admin routes).`
    : `Admin day-calls bound: ${bound.calls} calls/day (bounded in calls only, shared across admin routes).`;
  blocks.push(section(boundText));

  blocks.push(context(`Routes after save: ${review.routeCount.count} of ${review.routeCount.limit}.`));
  if (review.routeCount.limit > 32) {
    blocks.push(context("The Agents page shows up to 32 routes."));
  }

  if (review.stoppedAgents.length > 0) {
    const lines = review.stoppedAgents.map((a) => `${a.agentId} (${a.routeId})`).join(", ");
    blocks.push(section(`Agents stopped by removals: ${lines}.`));
  }

  const backAdd = !typed && (add?.length ?? 0) > 0 ? add : undefined;
  const backDrop = !typed && (drop?.length ?? 0) > 0 ? drop : undefined;
  const backTarget: ModelNav = {
    v: 1,
    screen: "pick",
    id: providerId,
    page: 0,
    ...(backAdd === undefined ? {} : { add: backAdd }),
    ...(backDrop === undefined ? {} : { drop: backDrop }),
  };
  const backBtn = modelButton("Back to models", backTarget, sign);
  blocks.push(actions(
    backBtn.value.length <= maxButtonValueChars ? backBtn : modelButton("Back to models", { v: 1, screen: "pick", id: providerId, page: 0 }, sign),
    modelButton("Providers", firstProvidersPage, sign),
  ));

  return view;
}

export function selectionResultView(params: {
  readonly providerId: string;
  readonly result: SelectionOutcome;
  readonly publishedRoutes?: readonly RouteRow[];
  readonly configuredRoutes?: readonly ConfiguredProviderRoute[];
  readonly sign: Sign;
}): IUIKitSurfaceViewParam {
  const { providerId, result, publishedRoutes, configuredRoutes, sign } = params;
  const liveForProvider = publishedRoutes?.filter((r) => adminProviderIdOf(r) === providerId);
  const disabledForProvider = configuredRoutes?.filter((r) => !r.enabled) ?? [];
  const blocks: Record<string, unknown>[] = [];

  if (result.outcome === "applied") {
    blocks.push(section(`Saved model routes for ${providerId}.`));
    if (liveForProvider === undefined) {
      blocks.push(context("Could not re-read live routes right now. Open View routes to confirm."));
    } else if (liveForProvider.length === 0) {
      blocks.push(context("No admin routes are currently live for this provider."));
    } else {
      blocks.push(context(`Live routes for ${providerId} (${liveForProvider.length}):`));
      for (const route of liveForProvider) {
        blocks.push(context(`${route.id} · ${routeSummary(route)}`));
      }
    }
    if (disabledForProvider.length > 0) {
      blocks.push(context(`Disabled routes configured for ${providerId} (${disabledForProvider.length}): ${disabledForProvider.map((r) => r.id).join(", ")}.`));
    }
    if (result.stoppedAgents.length > 0) {
      blocks.push(section(`Stopped agents: ${result.stoppedAgents.map((a) => `${a.agentId} (${a.routeId})`).join(", ")}.`));
    }
    blocks.push(actions(
      modelButton("Back to providers", firstProvidersPage, sign),
      modelButton("View routes", { v: 1, screen: "routes", page: 0, providerId }, sign),
    ));
    return modelModal(`Models for ${providerId}`, blocks);
  }

  blocks.push(section(result.outcome === "partly-applied" ? `Selection partly applied for ${providerId}.` : `Selection not applied for ${providerId}.`));
  if (result.hold?.stopped === true) {
    blocks.push(section("Admin model routes are stopped until an operator resolves the hold."));
  }
  if (result.removed.length > 0) blocks.push(context(`Live removals: ${result.removed.join(", ")}.`));
  if (result.changed.length > 0) blocks.push(context(`Live changes: ${result.changed.join(", ")}.`));
  if (result.added.length > 0) blocks.push(context(`Live additions: ${result.added.join(", ")}.`));
  if (liveForProvider === undefined) {
    blocks.push(context("Could not re-read live routes right now."));
  } else {
    blocks.push(context(liveForProvider.length > 0
      ? `Published routes live now: ${liveForProvider.map((r) => r.id).join(", ")}.`
      : "No admin routes for this provider are live now."));
  }
  if (disabledForProvider.length > 0) {
    blocks.push(context(`Disabled routes kept: ${disabledForProvider.map((r) => r.id).join(", ")}.`));
  }

  if (result.notApplied.length > 0) {
    blocks.push(section("Additions not applied:"));
    for (const item of result.notApplied) {
      blocks.push(context(`${item.routeId}: ${item.state} (${item.reason})`));
    }
  }

  if (result.stoppedAgents.length > 0) {
    blocks.push(section(`Stopped agents: ${result.stoppedAgents.map((a) => `${a.agentId} on ${a.routeId}`).join(", ")}.`));
  }

  if (result.recovery.includes("operator-resolve")) {
    blocks.push(section("Ask the operator to retry or keep the last good model routes."));
  }

  const nav = [
    ...(result.recovery.includes("discard-held") ? [modelButton("Keep what is live", { v: 1, screen: "discard-held", id: providerId }, sign)] : []),
    modelButton("Back to providers", firstProvidersPage, sign),
  ];
  blocks.push(actions(...nav));
  return modelModal(`Models for ${providerId}`, blocks);
}
