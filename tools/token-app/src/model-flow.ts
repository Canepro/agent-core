import type { IHttp, IRead, IUIKitSurfaceViewParam } from "@rocket.chat/apps-engine/definition/accessors";
import type { IUIKitSurface } from "@rocket.chat/apps-engine/definition/uikit";
import type { IUIKitBlockIncomingInteraction } from "@rocket.chat/apps-engine/definition/uikit/UIKitIncomingInteractionTypes";
import { adminSealedBodyVersion } from "../../../service/token-agent/wire.ts";
import { adminProblem, adminRequest, navigationSigner, type AdminCall } from "./admin-request.ts";
import { actions, context, problemView, section, type Sign } from "./admin-view.ts";
import {
  adminProviderIdOf,
  firstProvidersPage,
  inputActionId,
  isFixedProvider,
  listedModelsView,
  modelActionId,
  modelButton,
  modelCheckActionPrefix,
  modelDestination,
  modelIdPattern,
  modelKindActionPrefix,
  ModelMalformed,
  modelModal,
  modelProblem,
  modelSearchActionPrefix,
  parseProviderModels,
  parseProvidersList,
  parseRoutesListing,
  parseSelectionOutcome,
  parseSelectionReview,
  policyKeyFromEntry,
  providerDestinationSummary,
  providerIdPattern,
  providerKeyView,
  providerKindPattern,
  providerRemoveView,
  providerRouteCount,
  providerStep1View,
  providersView,
  routesListView,
  selectionResultView,
  selectionReviewView,
  typedModelsView,
  verifyFormMeta,
  type ConfiguredProviderRoute,
  type KindChoice,
  type ProviderDataPolicy,
  type ProviderEntry,
  type ProviderModelsList,
  type ProviderRow,
  type RouteRow,
  type Step1Draft,
} from "./model-views.ts";

// Orchestration for `/<command>-admin models` (ADR 0079, "the administrator chooses the models", section 11).
// Every request is signed for the acting administrator (admin-request.ts). Sensitive inputs (provider API keys and
// typed model IDs that could contain an accidentally pasted key) are never sent unsealed, never stored in UI metadata,
// never logged and never echoed in results or errors. Older engines without provider routes or sealed-body support
// fail closed with fixed plain-language messages while keeping existing admin views working.

const unavailable = "The agents' engine is not available right now. Try again in a moment.";
const upgradeForKeys = "This engine must be upgraded before provider keys can be sent from chat.";
const upgradeForTyped = "This engine must be upgraded before typed model IDs can be sent from chat.";
const maxSelectionModels = 256;

type View = IUIKitSurfaceViewParam;
export type ModelSubmitted = View | { readonly errors: Record<string, string> };

type ApiResult =
  | { readonly ok: true; readonly status: number; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string; readonly body: Record<string, unknown> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function apiCall(read: IRead, http: IHttp, actor: string, call: AdminCall, fallback?: string): Promise<ApiResult> {
  const answer = await adminRequest(read, http, actor, call);
  if (typeof answer === "string") {
    return { ok: false, status: 0, code: answer, message: adminProblem(answer) ?? unavailable, body: {} };
  }
  if (answer.status >= 200 && answer.status < 300) {
    return { ok: true, status: answer.status, body: answer.body };
  }
  const rawCode = answer.body["error"];
  const code = typeof rawCode === "string" ? rawCode : "failed";
  const message = code === "unauthorized" || code === "signin-throttled"
    ? adminProblem(answer) ?? modelProblem(code, fallback)
    : modelProblem(code, fallback);
  return { ok: false, status: answer.status, code, message, body: answer.body };
}

/** True only when the engine explicitly advertises `aes-256-gcm-v1` sealed bodies on GET /agents/offer. */
async function supportsSealedBodies(read: IRead, http: IHttp, actor: string): Promise<boolean> {
  const res = await apiCall(read, http, actor, { method: "GET", path: "/agents/offer" });
  if (!res.ok) return false;
  const sealed = res.body["sealedBody"];
  return Array.isArray(sealed) && sealed.includes(adminSealedBodyVersion);
}

function modelNoticeView(title: string, lines: readonly string[], sign: Sign, extraButtons: ReturnType<typeof modelButton>[] = []): View {
  return modelModal(title, [
    ...lines.map((line, i) => (i === 0 ? section(line) : context(line))),
    actions(...extraButtons, modelButton("Back to providers", firstProvidersPage, sign)),
  ]);
}

function liveModelsForProvider(providerId: string, routes: readonly RouteRow[]): string[] {
  const prefix = `@${providerId}/`;
  const ids: string[] = [];
  for (const route of routes) {
    if (adminProviderIdOf(route) === providerId) {
      const modelId = route.id.startsWith(prefix) ? route.id.slice(prefix.length) : route.model;
      if (modelId !== "" && !ids.includes(modelId)) ids.push(modelId);
    }
  }
  return ids;
}

function configuredAdminRoutes(
  providerId: string,
  routes: readonly RouteRow[],
  provider?: ProviderRow,
  modelsList?: ProviderModelsList,
): Map<string, ConfiguredProviderRoute> {
  const byModel = new Map<string, ConfiguredProviderRoute>();
  const authoritative = modelsList?.routes ?? provider?.routes;
  if (authoritative !== undefined) {
    for (const route of authoritative) {
      byModel.set(route.modelId, route);
    }
    return byModel;
  }
  for (const modelId of liveModelsForProvider(providerId, routes)) {
    byModel.set(modelId, { id: `@${providerId}/${modelId}`, modelId, enabled: true });
  }
  if (modelsList?.listed === true) {
    for (const model of modelsList.models) {
      if (model.owner === "admin") {
        byModel.set(model.id, {
          id: model.routeId ?? `@${providerId}/${model.id}`,
          modelId: model.id,
          enabled: model.enabled ?? byModel.get(model.id)?.enabled ?? true,
        });
      }
    }
  }
  return byModel;
}

function findActionId(view: IUIKitSurface, blockId: string, callback: string): string {
  const blocks: unknown = view.blocks;
  if (Array.isArray(blocks)) {
    for (const block of blocks as unknown[]) {
      if (!isRecord(block) || block["blockId"] !== blockId) continue;
      const el = block["element"];
      if (isRecord(el) && typeof el["actionId"] === "string" && el["actionId"] !== "") return el["actionId"];
    }
  }
  return inputActionId(callback, blockId);
}

function readBlockValue(state: unknown, blockId: string, actionId?: string): unknown {
  if (!isRecord(state)) return undefined;
  const block = state[blockId];
  if (!isRecord(block)) return undefined;
  if (actionId !== undefined && actionId in block) return block[actionId];
  const entries = Object.values(block);
  return entries.length === 1 ? entries[0] : undefined;
}

function readSingle(view: IUIKitSurface, callback: string, blockId: string): string | undefined {
  const value = readBlockValue(view.state, blockId, findActionId(view, blockId, callback));
  return typeof value === "string" ? value : undefined;
}

const knownCeilings = new Set(["maxAdminRoutes", "maxRouteDayCapUsd", "maxRouteDayCalls", "maxRouteContextTokens"]);

function overCeilingMessage(body: Record<string, unknown>): string {
  const raw = body["fields"];
  if (!Array.isArray(raw)) return modelProblem("over-ceiling");
  const names = (raw as unknown[]).filter((one): one is string => typeof one === "string" && knownCeilings.has(one));
  return names.length > 0
    ? `This change exceeds an operator ceiling (${names.join(", ")}). Ask the operator to raise the limit or lower the caps.`
    : modelProblem("over-ceiling");
}

/** Maps engine `fields: ["models[i]"]` (or `"models[i].modelId"`) back to the user's 1-based line number. */
function refusedLineNumber(body: Record<string, unknown>, lineNumbers?: readonly number[]): number | undefined {
  const fields = body["fields"];
  if (!Array.isArray(fields)) return undefined;
  for (const field of fields as unknown[]) {
    if (typeof field !== "string") continue;
    const match = /^models\[(\d+)\](?:\.|$)/.exec(field);
    if (match !== null) {
      const idx = Number(match[1]);
      const mapped = lineNumbers?.[idx];
      if (mapped !== undefined) return mapped;
      if (Number.isSafeInteger(idx)) return idx + 1;
    }
  }
  return undefined;
}

function fieldError(view: IUIKitSurface, callback: string, blockId: string, message: string): { readonly errors: Record<string, string> } {
  return { errors: { [findActionId(view, blockId, callback)]: message } };
}

function dataPolicyFromChoice(kind: KindChoice, choice: string): ProviderDataPolicy | undefined {
  if (kind === "openrouter") {
    if (choice === "zdr-deny") return { dataCollection: "deny", zdr: true };
    if (choice === "deny") return { dataCollection: "deny", zdr: false };
    if (choice === "allow") return { dataCollection: "allow", zdr: false };
    return undefined;
  }
  if (choice === "provider-attested") return { class: "provider-attested" };
  if (kind === "other" && choice === "operator-local") return { class: "operator-local" };
  return undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? (value as unknown[]).filter((item): item is string => typeof item === "string") : [];
}

function pickListedMeta(view: IUIKitSurface | undefined, providerId: string, sign: Sign): Record<string, unknown> | undefined {
  if (view === undefined) return undefined;
  const meta = verifyFormMeta(view.callback_id, view.private_metadata, sign);
  if (meta === undefined) return undefined;
  return meta["flow"] === "pick-listed" && meta["id"] === providerId ? meta : undefined;
}

/** Merge current-page checkbox ticks from `view.state` into the signed add/drop diff for a provider. */
function foldVisibleTicks(
  baseline: ReadonlySet<string>,
  meta: Record<string, unknown>,
  state: unknown,
): { readonly selected: Set<string>; readonly add: string[]; readonly drop: string[] } {
  const selected = new Set<string>(baseline);
  for (const id of stringArray(meta["add"])) selected.add(id);
  for (const id of stringArray(meta["drop"])) selected.delete(id);
  const visible = stringArray(meta["visibleIds"]);
  if (isRecord(state) && visible.length > 0) {
    visible.forEach((modelId, idx) => {
      const blockKey = `pick-${idx}`;
      if (!(blockKey in state)) return;
      const val = readBlockValue(state, blockKey);
      if (val === undefined) return;
      const checked = Array.isArray(val) ? val.includes(modelId) : val === modelId;
      if (checked) selected.add(modelId);
      else selected.delete(modelId);
    });
  }
  const add = [...selected].filter((id) => !baseline.has(id)).sort();
  const drop = [...baseline].filter((id) => !selected.has(id)).sort();
  return { selected, add, drop };
}

type LoadedPickState =
  | {
    readonly ok: true;
    readonly modelsList: ProviderModelsList;
    readonly revision: number;
    readonly baseline: Set<string>;
    readonly configuredRoutes: ReadonlyMap<string, ConfiguredProviderRoute>;
  }
  | { readonly ok: false; readonly view: View | string };

const keyErrorCodes = new Set([
  "provider-key-missing",
  "provider-key-unreadable",
  "provider-key-destination-changed",
  "provider-key-refused",
]);

/** Reads a provider's model list, enabled routes and revision together, failing closed on any missing read. */
async function loadPickState(
  read: IRead,
  http: IHttp,
  actor: string,
  providerId: string,
  sign: Sign,
  refresh = false,
): Promise<LoadedPickState> {
  const [modelsRes, routesRes, providersRes] = await Promise.all([
    apiCall(read, http, actor, {
      method: "GET",
      path: `/providers/${providerId}/models`,
      ...(refresh ? { query: { refresh: "true" } } : {}),
    }),
    apiCall(read, http, actor, { method: "GET", path: "/routes" }),
    apiCall(read, http, actor, { method: "GET", path: "/providers" }),
  ]);
  if (!modelsRes.ok) {
    const extra: ReturnType<typeof modelButton>[] = [];
    if (providersRes.ok && keyErrorCodes.has(modelsRes.code)) {
      try {
        const provider = parseProvidersList(providersRes.body).items.find((one) => one.id === providerId);
        if (provider !== undefined) {
          extra.push(modelButton("Set key", { v: 1, screen: "provider-key", id: provider.id, destination: provider.destination }, sign));
        }
      } catch (error) {
        if (!(error instanceof ModelMalformed)) throw error;
      }
    }
    return { ok: false, view: modelNoticeView(`Models for ${providerId}`, [modelsRes.message], sign, extra) };
  }
  if (!routesRes.ok) return { ok: false, view: routesRes.message };
  if (!providersRes.ok) return { ok: false, view: providersRes.message };
  try {
    const modelsList = parseProviderModels(modelsRes.body);
    const routes = parseRoutesListing(routesRes.body);
    const providers = parseProvidersList(providersRes.body);
    const provider = providers.items.find((one) => one.id === providerId);
    const configuredRoutes = configuredAdminRoutes(providerId, routes.items, provider, modelsList);
    const baseline = new Set<string>(configuredRoutes.keys());
    return { ok: true, modelsList, revision: providers.revision, baseline, configuredRoutes };
  } catch (error) {
    if (error instanceof ModelMalformed) return { ok: false, view: modelProblem("reply-invalid") };
    throw error;
  }
}

async function renderProviders(read: IRead, http: IHttp, actor: string, sign: Sign, page: number): Promise<View | string> {
  const [providersRes, routesRes] = await Promise.all([
    apiCall(read, http, actor, { method: "GET", path: "/providers" }),
    apiCall(read, http, actor, { method: "GET", path: "/routes" }),
  ]);
  if (!providersRes.ok) return providersRes.message;
  if (!routesRes.ok) return routesRes.message;
  try {
    return providersView(parseProvidersList(providersRes.body), parseRoutesListing(routesRes.body), page, sign);
  } catch (error) {
    if (error instanceof ModelMalformed) return modelProblem("reply-invalid");
    throw error;
  }
}

async function renderRoutes(read: IRead, http: IHttp, actor: string, sign: Sign, page: number, providerId?: string): Promise<View | string> {
  const res = await apiCall(read, http, actor, { method: "GET", path: "/routes" });
  if (!res.ok) return res.message;
  try {
    return routesListView(parseRoutesListing(res.body), page, sign, providerId);
  } catch (error) {
    if (error instanceof ModelMalformed) return modelProblem("reply-invalid");
    throw error;
  }
}

function buildPickView(
  loaded: Extract<LoadedPickState, { ok: true }>,
  opts: {
    readonly id: string;
    readonly page: number;
    readonly search: string;
    readonly revision?: number;
    readonly add?: readonly string[];
    readonly drop?: readonly string[];
  },
  sign: Sign,
): View {
  const revision = opts.revision ?? loaded.revision;
  if (!loaded.modelsList.listed) {
    const disabledIds = [...loaded.configuredRoutes.values()].filter((route) => !route.enabled).map((route) => route.modelId).sort();
    return typedModelsView(opts.id, [...loaded.baseline].sort(), revision, sign, disabledIds);
  }
  const selected = new Set<string>(loaded.baseline);
  for (const id of opts.add ?? []) selected.add(id);
  for (const id of opts.drop ?? []) selected.delete(id);
  return listedModelsView({
    providerId: opts.id,
    models: loaded.modelsList.models,
    configuredRoutes: loaded.configuredRoutes,
    selected,
    baseline: loaded.baseline,
    page: opts.page,
    search: opts.search,
    revision,
    sign,
  });
}

/** Opens `/<command>-admin models` (providers list). */
export async function openModels(read: IRead, http: IHttp, actor: string): Promise<View | string> {
  const sign = await navigationSigner(read, actor);
  if (sign === undefined) return adminProblem("off") ?? unavailable;
  return renderProviders(read, http, actor, sign, 0);
}

/** Handles block actions (buttons, kind select, search Enter, checkbox toggle) inside `/<command>-admin models` views. */
export async function modelsAction(data: IUIKitBlockIncomingInteraction, read: IRead, http: IHttp, actor: string): Promise<View | string> {
  const sign = await navigationSigner(read, actor);
  if (sign === undefined) return adminProblem("off") ?? unavailable;

  const maybeView = (data as { view?: IUIKitSurface }).view;

  // 1. Kind select on Step 1: update view in place to show/hide url, plain-http and api, carrying already-typed inputs.
  if (data.actionId.startsWith(modelKindActionPrefix)) {
    const suffix = data.actionId.slice(modelKindActionPrefix.length);
    const lastColon = suffix.lastIndexOf(":");
    if (lastColon <= 0) return renderProviders(read, http, actor, sign, 0);
    const token = suffix.slice(0, lastColon);
    const sig = suffix.slice(lastColon + 1);
    if (sig !== sign(token).slice(0, 32)) return renderProviders(read, http, actor, sign, 0);
    const parts = token.split(":");
    const isEdit = parts[0] === "edit" && parts.length === 3;
    const editId = isEdit ? parts[1] : undefined;
    const revision = Number(isEdit ? parts[2] : parts[1]);
    if (!Number.isSafeInteger(revision) || revision < 0 || (editId !== undefined && !providerIdPattern.test(editId))) {
      return renderProviders(read, http, actor, sign, 0);
    }
    const rawKind = data.value;
    const kind: KindChoice = typeof rawKind === "string" && (isFixedProvider(rawKind) || rawKind === "other") ? rawKind : "openrouter";
    const state = maybeView?.state;
    const typedStr = (key: string): string | undefined => {
      const val = readBlockValue(state, key);
      return typeof val === "string" && val !== "" ? val : undefined;
    };
    const apiVal = typedStr("api");
    const typedId = typedStr("id");
    const typedProvider = typedStr("provider-name");
    const typedPolicy = typedStr("data-policy");
    const typedUrl = typedStr("url");
    const typedPlain = typedStr("plain-http");
    const draft: Step1Draft = {
      kind,
      revision,
      ...(editId === undefined ? {} : { editId }),
      ...(editId === undefined && typedId !== undefined ? { id: typedId } : {}),
      ...(typedProvider !== undefined ? { providerName: typedProvider } : {}),
      ...(typedPolicy !== undefined ? { dataPolicy: typedPolicy } : {}),
      ...(typedUrl !== undefined ? { url: typedUrl } : {}),
      ...(typedPlain !== undefined ? { plainHttp: typedPlain } : {}),
      ...(apiVal === "chat" || apiVal === "responses" ? { api: apiVal } : {}),
    };
    return providerStep1View(draft, sign);
  }

  // 2. Search input Enter dispatch on Listed Models.
  if (data.actionId.startsWith(modelSearchActionPrefix)) {
    const suffix = data.actionId.slice(modelSearchActionPrefix.length);
    const lastColon = suffix.lastIndexOf(":");
    if (lastColon <= 0) return renderProviders(read, http, actor, sign, 0);
    const token = suffix.slice(0, lastColon);
    const sig = suffix.slice(lastColon + 1);
    if (sig !== sign(token).slice(0, 32)) return renderProviders(read, http, actor, sign, 0);
    const [providerId = ""] = token.split(":");
    if (!providerIdPattern.test(providerId)) return renderProviders(read, http, actor, sign, 0);
    const search = typeof data.value === "string" ? data.value.trim().slice(0, 100) : "";
    const loaded = await loadPickState(read, http, actor, providerId, sign);
    if (!loaded.ok) return loaded.view;
    let add: string[] | undefined;
    let drop: string[] | undefined;
    const meta = pickListedMeta(maybeView, providerId, sign);
    if (meta !== undefined) {
      const folded = foldVisibleTicks(loaded.baseline, meta, maybeView?.state);
      add = folded.add;
      drop = folded.drop;
    }
    return buildPickView(loaded, { id: providerId, page: 0, search, ...(add === undefined ? {} : { add }), ...(drop === undefined ? {} : { drop }) }, sign);
  }

  // 3. Checkbox toggle block action on Listed Models: keeps page state updated in place.
  if (data.actionId.startsWith(modelCheckActionPrefix)) {
    const meta = maybeView === undefined ? undefined : verifyFormMeta(maybeView.callback_id, maybeView.private_metadata, sign);
    if (meta === undefined) return renderProviders(read, http, actor, sign, 0);
    if (meta["flow"] !== "pick-listed" || typeof meta["id"] !== "string" || !providerIdPattern.test(meta["id"])) {
      return renderProviders(read, http, actor, sign, 0);
    }
    const providerId = meta["id"];
    const page = typeof meta["page"] === "number" && Number.isSafeInteger(meta["page"]) && meta["page"] >= 0 ? meta["page"] : 0;
    const search = typeof meta["search"] === "string" ? meta["search"] : "";
    const visible = stringArray(meta["visibleIds"]);
    const suffix = data.actionId.slice(modelCheckActionPrefix.length);
    const [idxStr = "", sig = ""] = suffix.split(":");
    const idx = /^\d+$/.test(idxStr) ? Number(idxStr) : -1;
    const targetModel = idx >= 0 ? visible[idx] : undefined;
    if (targetModel === undefined || sig !== sign(`${providerId}:${page}:${targetModel}`).slice(0, 16)) {
      return renderProviders(read, http, actor, sign, 0);
    }
    const loaded = await loadPickState(read, http, actor, providerId, sign);
    if (!loaded.ok) return loaded.view;
    const folded = foldVisibleTicks(loaded.baseline, meta, maybeView?.state);
    const rawState = maybeView?.state;
    if (!isRecord(rawState) || !(`pick-${idx}` in rawState)) {
      const rawVal: unknown = data.value;
      const checked = Array.isArray(rawVal) ? rawVal.includes(targetModel) : rawVal === targetModel;
      if (checked) folded.selected.add(targetModel);
      else folded.selected.delete(targetModel);
    }
    const add = [...folded.selected].filter((id) => !loaded.baseline.has(id)).sort();
    const drop = [...loaded.baseline].filter((id) => !folded.selected.has(id)).sort();
    return buildPickView(loaded, { id: providerId, page, search, add, drop }, sign);
  }

  // 4. Signed navigation buttons.
  if (data.actionId !== modelActionId) return renderProviders(read, http, actor, sign, 0);
  const nav = modelDestination(data.value, sign);
  switch (nav.screen) {
    case "providers":
      return renderProviders(read, http, actor, sign, nav.page);

    case "routes":
      return renderRoutes(read, http, actor, sign, nav.page, nav.providerId);

    case "provider-add": {
      const [canSeal, providersRes] = await Promise.all([
        supportsSealedBodies(read, http, actor),
        apiCall(read, http, actor, { method: "GET", path: "/providers" }),
      ]);
      if (!canSeal) return problemView(upgradeForKeys);
      if (!providersRes.ok) return providersRes.message;
      try {
        const { revision } = parseProvidersList(providersRes.body);
        return providerStep1View({ kind: nav.kind ?? "openrouter", revision }, sign);
      } catch (error) {
        if (error instanceof ModelMalformed) return modelProblem("reply-invalid");
        throw error;
      }
    }

    case "provider-edit": {
      const providersRes = await apiCall(read, http, actor, { method: "GET", path: "/providers" });
      if (!providersRes.ok) return providersRes.message;
      try {
        const list = parseProvidersList(providersRes.body);
        const found = list.items.find((one) => one.id === nav.id);
        if (found === undefined) return modelNoticeView("Model providers", [modelProblem("provider-not-found")], sign);
        const isFixed = isFixedProvider(found.provider) && found.url === undefined;
        return providerStep1View({
          editId: found.id,
          kind: isFixed ? found.provider : "other",
          ...(isFixed ? {} : { providerName: found.provider }),
          dataPolicy: policyKeyFromEntry(found),
          ...(found.url === undefined ? {} : { url: found.url }),
          ...(found.plainHttp === undefined ? {} : { plainHttp: found.plainHttp }),
          ...(found.api === undefined ? {} : { api: found.api }),
          revision: list.revision,
        }, sign);
      } catch (error) {
        if (error instanceof ModelMalformed) return modelProblem("reply-invalid");
        throw error;
      }
    }

    case "provider-key": {
      const [canSeal, providersRes] = await Promise.all([
        supportsSealedBodies(read, http, actor),
        apiCall(read, http, actor, { method: "GET", path: "/providers" }),
      ]);
      if (!canSeal) return problemView(upgradeForKeys);
      if (!providersRes.ok) return providersRes.message;
      try {
        const found = parseProvidersList(providersRes.body).items.find((one) => one.id === nav.id);
        if (found === undefined) return modelNoticeView("Model providers", [modelProblem("provider-not-found")], sign);
        return providerKeyView({
          mode: "set-key",
          id: found.id,
          destination: nav.destination,
          summary: providerDestinationSummary(found),
        }, sign);
      } catch (error) {
        if (error instanceof ModelMalformed) return modelProblem("reply-invalid");
        throw error;
      }
    }

    case "provider-remove": {
      const [providersRes, routesRes] = await Promise.all([
        apiCall(read, http, actor, { method: "GET", path: "/providers" }),
        apiCall(read, http, actor, { method: "GET", path: "/routes" }),
      ]);
      if (!providersRes.ok) return providersRes.message;
      if (!routesRes.ok) return routesRes.message;
      try {
        const list = parseProvidersList(providersRes.body);
        const routes = parseRoutesListing(routesRes.body);
        const found = list.items.find((one) => one.id === nav.id);
        if (found === undefined) return modelNoticeView("Model providers", [modelProblem("provider-not-found")], sign);
        const count = found.routes !== undefined ? found.routes.length : providerRouteCount(found.id, routes.items);
        return providerRemoveView(found, count, list.revision, sign);
      } catch (error) {
        if (error instanceof ModelMalformed) return modelProblem("reply-invalid");
        throw error;
      }
    }

    case "pick": {
      const loaded = await loadPickState(read, http, actor, nav.id, sign, nav.refresh === true);
      if (!loaded.ok) return loaded.view;
      let add = nav.add;
      let drop = nav.drop;
      const meta = pickListedMeta(maybeView, nav.id, sign);
      if (meta !== undefined && maybeView?.state !== undefined) {
        const folded = foldVisibleTicks(loaded.baseline, meta, maybeView.state);
        add = folded.add;
        drop = folded.drop;
      }
      return buildPickView(loaded, {
        id: nav.id,
        page: nav.page,
        search: nav.search ?? "",
        ...(add === undefined ? {} : { add }),
        ...(drop === undefined ? {} : { drop }),
      }, sign);
    }

    case "discard-held": {
      const [canSeal, providersRes] = await Promise.all([
        supportsSealedBodies(read, http, actor),
        apiCall(read, http, actor, { method: "GET", path: "/providers" }),
      ]);
      if (!providersRes.ok) return providersRes.message;
      try {
        const providers = parseProvidersList(providersRes.body);
        const provider = providers.items.find((one) => one.id === nav.id);
        if (provider === undefined) return modelNoticeView(`Models for ${nav.id}`, [modelProblem("provider-not-found")], sign);
        if (provider.routes === undefined) return modelProblem("reply-invalid");
        const liveIds = provider.routes.map((route) => route.modelId).sort();
        const writeRes = await apiCall(read, http, actor, {
          method: "PUT",
          path: `/providers/${nav.id}/selection`,
          surface: "rc-modal",
          sealBody: canSeal,
          body: JSON.stringify({ ifRevision: providers.revision, models: liveIds.map((modelId) => ({ modelId })) }),
        }, "Could not clear the held selection.");
        if (!writeRes.ok) return modelNoticeView(`Models for ${nav.id}`, [writeRes.message], sign);
        return await renderPostSelectionResult(read, http, actor, sign, nav.id, parseSelectionOutcome(writeRes.body));
      } catch (error) {
        if (error instanceof ModelMalformed) return modelProblem("reply-invalid");
        throw error;
      }
    }
  }
}

async function renderPostSelectionResult(
  read: IRead,
  http: IHttp,
  actor: string,
  sign: Sign,
  providerId: string,
  outcome: ReturnType<typeof parseSelectionOutcome>,
): Promise<View> {
  // Always re-read published state after Save (ADR 0079 section 11.6), never trusting the submitted form.
  const [modelsRes, routesRes, providersRes] = await Promise.all([
    apiCall(read, http, actor, { method: "GET", path: `/providers/${providerId}/models` }),
    apiCall(read, http, actor, { method: "GET", path: "/routes" }),
    apiCall(read, http, actor, { method: "GET", path: "/providers" }),
  ]);
  let publishedRoutes: readonly RouteRow[] | undefined;
  if (routesRes.ok) {
    try { publishedRoutes = parseRoutesListing(routesRes.body).items; } catch { publishedRoutes = undefined; }
  }
  let configuredRoutes: readonly ConfiguredProviderRoute[] | undefined;
  if (modelsRes.ok) {
    try { configuredRoutes = parseProviderModels(modelsRes.body).routes; } catch { configuredRoutes = undefined; }
  }
  if (configuredRoutes === undefined && providersRes.ok) {
    try { configuredRoutes = parseProvidersList(providersRes.body).items.find((one) => one.id === providerId)?.routes; } catch { configuredRoutes = undefined; }
  }
  return selectionResultView({
    providerId,
    result: outcome,
    ...(publishedRoutes === undefined ? {} : { publishedRoutes }),
    ...(configuredRoutes === undefined ? {} : { configuredRoutes }),
    sign,
  });
}

async function runSelectionDryRun(
  read: IRead,
  http: IHttp,
  actor: string,
  sign: Sign,
  view: IUIKitSurface,
  callback: string,
  providerId: string,
  models: readonly string[],
  revision: number,
  typed: boolean,
  extra: {
    readonly lineNumbers?: readonly number[];
    readonly add?: readonly string[];
    readonly drop?: readonly string[];
  } = {},
): Promise<ModelSubmitted> {
  const canSeal = await supportsSealedBodies(read, http, actor);
  if (typed && !canSeal) {
    return modelNoticeView(`Models for ${providerId}`, [upgradeForTyped], sign);
  }
  const res = await apiCall(read, http, actor, {
    method: "PUT",
    path: `/providers/${providerId}/selection`,
    query: { dryRun: "true" },
    surface: "rc-modal",
    sealBody: canSeal,
    body: JSON.stringify({ models: models.map((modelId) => ({ modelId })), ifRevision: revision }),
  }, "The engine could not review this model selection.");
  if (!res.ok) {
    if (res.code === "not-found") {
      return modelNoticeView(`Models for ${providerId}`, ["This engine does not offer model selection yet."], sign);
    }
    if (res.code === "over-ceiling") {
      const msg = overCeilingMessage(res.body);
      return typed ? fieldError(view, callback, "models", msg) : modelNoticeView(`Models for ${providerId}`, [msg], sign, [
        modelButton("Back to models", { v: 1, screen: "pick", id: providerId, page: 0 }, sign),
      ]);
    }
    if (res.code === "route-limit") {
      const limit = res.body["limit"];
      const count = res.body["count"];
      const msg = typeof count === "number" && typeof limit === "number"
        ? `This selection exceeds the engine's model route limit (${count} of ${limit}).`
        : modelProblem("route-limit");
      return typed ? fieldError(view, callback, "models", msg) : modelNoticeView(`Models for ${providerId}`, [msg], sign, [
        modelButton("Back to models", { v: 1, screen: "pick", id: providerId, page: 0 }, sign),
      ]);
    }
    if (typed) {
      // Never echo any refused line (it may be an accidentally pasted API key).
      const line = refusedLineNumber(res.body, extra.lineNumbers);
      const lineNote = line !== undefined ? ` (line ${line})` : "";
      const msg = res.code === "model-route-key-shaped"
        ? `A line looks like an API key, not a model ID${lineNote}. Keys go only in the key step.`
        : res.code === "route-window-too-small"
          ? `${modelProblem("route-window-too-small")}${lineNote}`
          : res.code === "invalid-body"
            ? `One or more model IDs are not valid${lineNote}. Use one model ID per line.`
            : res.message;
      return fieldError(view, callback, "models", msg);
    }
    return modelNoticeView(`Models for ${providerId}`, [res.message], sign, [
      modelButton("Back to models", { v: 1, screen: "pick", id: providerId, page: 0 }, sign),
    ]);
  }
  try {
    const review = parseSelectionReview(res.body);
    return selectionReviewView({
      providerId,
      models,
      review,
      revision,
      typed,
      ...(extra.add === undefined ? {} : { add: extra.add }),
      ...(extra.drop === undefined ? {} : { drop: extra.drop }),
      sign,
    });
  } catch (error) {
    if (error instanceof ModelMalformed) return modelNoticeView(`Models for ${providerId}`, [modelProblem("reply-invalid")], sign);
    throw error;
  }
}

/** Handles modal form submissions inside `/<command>-admin models`. */
export async function submitModelForm(
  read: IRead,
  http: IHttp,
  actor: string,
  sign: Sign,
  view: IUIKitSurface,
): Promise<ModelSubmitted | undefined> {
  const callback = view.callback_id;
  if (typeof callback !== "string") return undefined;
  const meta = verifyFormMeta(callback, view.private_metadata, sign);
  if (meta === undefined) return undefined;

  const flow = meta["flow"];

  if (flow === "provider-step1") {
    const editId = typeof meta["editId"] === "string" && providerIdPattern.test(meta["editId"]) ? meta["editId"] : undefined;
    const revision = typeof meta["revision"] === "number" && Number.isSafeInteger(meta["revision"]) && meta["revision"] >= 0 ? meta["revision"] : 0;
    const rawKind = readSingle(view, callback, "kind") ?? (typeof meta["kind"] === "string" ? meta["kind"] : "openrouter");
    const kind: KindChoice = isFixedProvider(rawKind) || rawKind === "other" ? rawKind : "openrouter";
    const customFieldsShown = meta["customFields"] === true;

    // Fallback when Rocket.Chat did not fire an in-place block action on the kind select (ADR 0079 section 11.2).
    if (kind === "other" && !customFieldsShown) {
      const typedId = readSingle(view, callback, "id")?.trim();
      const typedPolicy = readSingle(view, callback, "data-policy");
      return providerStep1View({
        kind: "other",
        revision,
        ...(editId === undefined ? {} : { editId }),
        ...(editId === undefined && typedId !== undefined && typedId !== "" ? { id: typedId } : {}),
        ...(typedPolicy === undefined ? {} : { dataPolicy: typedPolicy }),
      }, sign);
    }

    const id = editId ?? (readSingle(view, callback, "id")?.trim() ?? "");
    if (!providerIdPattern.test(id)) {
      return fieldError(view, callback, "id", modelProblem("invalid-provider-id"));
    }

    const policyChoice = readSingle(view, callback, "data-policy") ?? (kind === "openrouter" ? "zdr-deny" : "provider-attested");
    const dataPolicy = dataPolicyFromChoice(kind, policyChoice);
    if (dataPolicy === undefined) {
      return fieldError(view, callback, "data-policy", "Choose a valid data policy for this provider.");
    }

    let provider: string = kind;
    let url: string | undefined;
    let plainHttp: string | undefined;
    let api: "chat" | "responses" | undefined;

    if (kind === "other") {
      const customProvider = readSingle(view, callback, "provider-name")?.trim() ?? "";
      provider = customProvider === "" ? "openai-compatible" : customProvider;
      if (!providerKindPattern.test(provider)) {
        return fieldError(view, callback, "provider-name", "Use lowercase letters, digits and hyphens (up to 64 characters).");
      }
      const rawUrl = readSingle(view, callback, "url")?.trim() ?? "";
      if (rawUrl === "") {
        return fieldError(view, callback, "url", "Enter the provider's base URL.");
      }
      const rawPlain = readSingle(view, callback, "plain-http")?.trim() ?? "";
      if (rawUrl.toLowerCase().startsWith("http://")) {
        if (rawPlain !== rawUrl) {
          return fieldError(view, callback, "plain-http", "Must exactly match the http:// address above.");
        }
        plainHttp = rawPlain;
      } else if (rawPlain !== "") {
        return fieldError(view, callback, "plain-http", "Leave this blank unless the address starts with http://.");
      }
      url = rawUrl;
      const rawApi = readSingle(view, callback, "api") ?? "chat";
      api = rawApi === "responses" ? "responses" : "chat";
    }

    const entry: ProviderEntry = {
      id,
      provider,
      dataPolicy,
      ...(url === undefined ? {} : { url }),
      ...(plainHttp === undefined ? {} : { plainHttp }),
      ...(api === undefined ? {} : { api }),
    };

    let keyOptional = false;
    let canSeal: boolean;
    if (editId !== undefined) {
      const [sealedOk, providersRes] = await Promise.all([
        supportsSealedBodies(read, http, actor),
        apiCall(read, http, actor, { method: "GET", path: "/providers" }),
      ]);
      canSeal = sealedOk;
      if (!providersRes.ok) {
        return modelNoticeView("Model providers", [providersRes.message], sign);
      }
      try {
        const existing = parseProvidersList(providersRes.body).items.find((one) => one.id === editId);
        if (existing === undefined) {
          return modelNoticeView("Model providers", [modelProblem("provider-not-found")], sign);
        }
        if (existing.key === "set"
          && existing.provider === entry.provider
          && existing.url === entry.url
          && existing.plainHttp === entry.plainHttp
          && existing.api === entry.api) {
          keyOptional = true;
        }
      } catch (error) {
        if (error instanceof ModelMalformed) return modelNoticeView("Model providers", [modelProblem("reply-invalid")], sign);
        throw error;
      }
    } else {
      canSeal = await supportsSealedBodies(read, http, actor);
    }

    if (!keyOptional && !canSeal) {
      return modelNoticeView("Model providers", [upgradeForKeys], sign);
    }

    return providerKeyView({
      mode: "save-entry",
      entry,
      revision,
      isEdit: editId !== undefined,
      keyOptional,
    }, sign);
  }

  if (flow === "provider-key") {
    const rawKey = (readSingle(view, callback, "key") ?? "").trim();
    const canSeal = await supportsSealedBodies(read, http, actor);
    if (rawKey !== "" && !canSeal) {
      return modelNoticeView("Model providers", [upgradeForKeys], sign);
    }
    if (rawKey !== "") {
      if (/^(?:file|env):/.test(rawKey)) {
        return fieldError(view, callback, "key", modelProblem("route-key-file-host-only"));
      }
      if (!/^[\x21-\x7e]{1,4096}$/.test(rawKey)) {
        return fieldError(view, callback, "key", "Paste a valid API key with no spaces or control characters.");
      }
    }

    if (meta["mode"] === "set-key") {
      const id = typeof meta["id"] === "string" && providerIdPattern.test(meta["id"]) ? meta["id"] : undefined;
      const destination = typeof meta["destination"] === "string" ? meta["destination"] : undefined;
      if (id === undefined || destination === undefined) return undefined;
      if (rawKey === "") return fieldError(view, callback, "key", "Paste the provider's API key.");

      const res = await apiCall(read, http, actor, {
        method: "PUT",
        path: `/providers/${id}/key`,
        surface: "rc-modal",
        sealBody: true,
        body: JSON.stringify({ key: rawKey, destination }),
      });
      if (!res.ok) {
        const safeMsg = res.message.includes(rawKey) ? "The engine refused the provider key." : res.message;
        return modelNoticeView(`Set key for ${id}`, [safeMsg], sign);
      }
      const done = modelNoticeView(`Set key for ${id}`, [`Saved key for ${id}.`], sign, [
        modelButton("Choose models", { v: 1, screen: "pick", id, page: 0 }, sign),
      ]);
      return JSON.stringify(done).includes(rawKey) ? modelNoticeView("Model providers", [modelProblem("reply-invalid")], sign) : done;
    }

    if (meta["mode"] === "save-entry") {
      const rawEntry = meta["entry"];
      if (!isRecord(rawEntry) || typeof rawEntry["id"] !== "string" || !providerIdPattern.test(rawEntry["id"]) || typeof rawEntry["provider"] !== "string") {
        return undefined;
      }
      const id = rawEntry["id"];
      const revision = typeof meta["revision"] === "number" && Number.isSafeInteger(meta["revision"]) && meta["revision"] >= 0 ? meta["revision"] : 0;
      const keyOptional = meta["keyOptional"] === true;
      const isEdit = meta["isEdit"] === true;
      if (rawKey === "" && !keyOptional) {
        return fieldError(view, callback, "key", "Paste the provider's API key.");
      }

      const body: Record<string, unknown> = {
        provider: rawEntry["provider"],
        dataPolicy: rawEntry["dataPolicy"],
        ...(typeof rawEntry["url"] === "string" ? { url: rawEntry["url"] } : {}),
        ...(typeof rawEntry["plainHttp"] === "string" ? { plainHttp: rawEntry["plainHttp"] } : {}),
        ...(rawEntry["api"] === "chat" || rawEntry["api"] === "responses" ? { api: rawEntry["api"] } : {}),
        ...(rawKey !== "" ? { key: rawKey } : {}),
      };

      const res = await apiCall(read, http, actor, {
        method: "PUT",
        path: `/providers/${id}`,
        ifMatch: `"rev-${revision}"`,
        surface: "rc-modal",
        sealBody: rawKey !== "" ? true : canSeal,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const safeMsg = rawKey !== "" && res.message.includes(rawKey) ? "The engine refused the provider change." : res.message;
        const reopen = isEdit
          ? { v: 1 as const, screen: "provider-edit" as const, id }
          : { v: 1 as const, screen: "provider-add" as const };
        return modelNoticeView(`Provider ${id}`, [safeMsg], sign, [modelButton("Reopen", reopen, sign)]);
      }
      const lines = [
        isEdit ? `Saved provider ${id}.` : `Added provider ${id}.`,
        ...(rawKey !== "" ? ["API key sealed and saved."] : []),
      ];
      const done = modelNoticeView(`Provider ${id}`, lines, sign, [
        modelButton("Choose models", { v: 1, screen: "pick", id, page: 0 }, sign),
      ]);
      return rawKey !== "" && JSON.stringify(done).includes(rawKey)
        ? modelNoticeView("Model providers", [modelProblem("reply-invalid")], sign)
        : done;
    }
    return undefined;
  }

  if (flow === "provider-remove") {
    const id = typeof meta["id"] === "string" && providerIdPattern.test(meta["id"]) ? meta["id"] : undefined;
    const revision = typeof meta["revision"] === "number" && Number.isSafeInteger(meta["revision"]) && meta["revision"] >= 0 ? meta["revision"] : 0;
    if (id === undefined) return undefined;
    const res = await apiCall(read, http, actor, {
      method: "DELETE",
      path: `/providers/${id}`,
      ...(revision > 0 ? { ifMatch: `"rev-${revision}"` } : {}),
      surface: "rc-modal",
    });
    if (!res.ok) return modelNoticeView(`Remove provider ${id}`, [res.message], sign);
    return modelNoticeView("Model providers", [`Removed provider ${id}.`], sign);
  }

  if (flow === "pick-listed") {
    const id = typeof meta["id"] === "string" && providerIdPattern.test(meta["id"]) ? meta["id"] : undefined;
    const revision = typeof meta["revision"] === "number" && Number.isSafeInteger(meta["revision"]) && meta["revision"] >= 0 ? meta["revision"] : undefined;
    const prevSearch = typeof meta["search"] === "string" ? meta["search"] : "";
    if (id === undefined || revision === undefined) return undefined;

    const loaded = await loadPickState(read, http, actor, id, sign);
    if (!loaded.ok) return typeof loaded.view === "string" ? modelNoticeView(`Models for ${id}`, [loaded.view], sign) : loaded.view;

    const folded = foldVisibleTicks(loaded.baseline, meta, view.state);
    const submittedSearch = (readSingle(view, callback, "search") ?? prevSearch).trim().slice(0, 100);
    if (submittedSearch !== prevSearch && loaded.modelsList.listed) {
      return buildPickView(loaded, { id, page: 0, search: submittedSearch, revision, add: folded.add, drop: folded.drop }, sign);
    }
    return runSelectionDryRun(read, http, actor, sign, view, callback, id, [...folded.selected].sort(), revision, false, {
      add: folded.add,
      drop: folded.drop,
    });
  }

  if (flow === "pick-typed") {
    const id = typeof meta["id"] === "string" && providerIdPattern.test(meta["id"]) ? meta["id"] : undefined;
    const revision = typeof meta["revision"] === "number" && Number.isSafeInteger(meta["revision"]) && meta["revision"] >= 0 ? meta["revision"] : undefined;
    if (id === undefined || revision === undefined) return undefined;
    const rawText = readSingle(view, callback, "models") ?? "";
    const models: string[] = [];
    const lineNumbers: number[] = [];
    const rawLines = rawText.split(/\r?\n/);
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = (rawLines[i] ?? "").trim();
      if (line === "") continue;
      if (!models.includes(line)) {
        models.push(line);
        lineNumbers.push(i + 1);
      }
    }
    return runSelectionDryRun(read, http, actor, sign, view, callback, id, models, revision, true, { lineNumbers });
  }

  if (flow === "selection-apply") {
    const id = typeof meta["id"] === "string" && providerIdPattern.test(meta["id"]) ? meta["id"] : undefined;
    const revision = typeof meta["revision"] === "number" && Number.isSafeInteger(meta["revision"]) && meta["revision"] >= 0 ? meta["revision"] : undefined;
    const rawList = meta["models"];
    if (id === undefined || revision === undefined || !Array.isArray(rawList) || rawList.length > maxSelectionModels) {
      return undefined;
    }
    const models: string[] = [];
    for (const item of rawList as unknown[]) {
      if (typeof item !== "string" || item.length > 200 || !modelIdPattern.test(item)) return undefined;
      models.push(item);
    }
    const typed = meta["typed"] === true;
    const canSeal = await supportsSealedBodies(read, http, actor);
    if (typed && !canSeal) {
      return modelNoticeView(`Models for ${id}`, [upgradeForTyped], sign);
    }
    const res = await apiCall(read, http, actor, {
      method: "PUT",
      path: `/providers/${id}/selection`,
      surface: "rc-modal",
      sealBody: canSeal,
      body: JSON.stringify({ models: models.map((modelId) => ({ modelId })), ifRevision: revision }),
    }, "The engine could not save this model selection.");
    if (!res.ok) {
      const count = res.body["count"];
      const limit = res.body["limit"];
      const msg = res.code === "over-ceiling"
        ? overCeilingMessage(res.body)
        : res.code === "route-limit" && typeof count === "number" && typeof limit === "number"
          ? `This selection exceeds the engine's model route limit (${count} of ${limit}).`
          : res.message;
      return modelNoticeView(`Models for ${id}`, [msg], sign, [
        modelButton("Back to models", { v: 1, screen: "pick", id, page: 0 }, sign),
      ]);
    }
    try {
      return await renderPostSelectionResult(read, http, actor, sign, id, parseSelectionOutcome(res.body));
    } catch (error) {
      if (error instanceof ModelMalformed) return modelNoticeView(`Models for ${id}`, [modelProblem("reply-invalid")], sign);
      throw error;
    }
  }

  return undefined;
}
