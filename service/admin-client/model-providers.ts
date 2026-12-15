// The admin API's model provider routes (ADR 0079, "the administrator chooses the models", section 10):
// `GET/PUT/DELETE /providers/:id`, `GET /providers/:id/models` and `PUT /providers/:id/selection`. Every reply is read
// field by field into bounded words, ids and counts; a reply of another shape is `reply-invalid`, never a success.
// API keys are only ever sent, never read back: no parser here returns one.

import { type AdminClient, AdminError, type Reply } from "./client.ts";
import { Malformed } from "./agent-views.ts";

export const providerIdShape = /^[a-z0-9][a-z0-9-]{0,62}$/, providerKindShape = /^[a-z0-9-]{1,64}$/;
export const modelIdShape = /^[A-Za-z0-9._:~-]+(?:\/[A-Za-z0-9._:~-]+)*$/, routeIdShape = /^[^\s\p{Cc}]{3,128}$/u;
export const decimalShape = /^\d{1,9}(?:\.\d{1,9})?$/;
/** A declaration, not an arrow, so a bare `bad();` narrows the value it guards. */
function bad(): never { throw new Malformed(); }
const hex32 = /^[0-9a-f]{32}$/, wordShape = /^[a-z0-9][a-z0-9-]{0,63}$/, agentShape = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const isInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const rec = (v: unknown): Record<string, unknown> => isObj(v) ? v : bad();
const str = (v: unknown, max = 200): string => typeof v === "string" ? v.replace(/\p{Cc}/gu, "").slice(0, max) : bad();
const safeInt = (v: unknown, min = 0): number => isInt(v, min) ? v : bad();
const optStr = (v: unknown, max = 200): string | undefined => v === undefined ? undefined : str(v, max);
const parseDec = (v: unknown): string => { const s = str(v, 32); return decimalShape.test(s) ? s : bad(); };
const parseCodeWord = (v: unknown): string => { const w = str(v, 64); return wordShape.test(w) ? w : bad(); };
const optional = <T>(v: unknown, read: (v: unknown) => T): T | undefined => v === undefined ? undefined : read(v);
const array = (v: unknown): unknown[] => Array.isArray(v) ? v as unknown[] : bad();

async function parsed<T>(reply: Promise<Reply>, parse: (body: unknown) => T): Promise<T> {
  const { status, body } = await reply;
  try { return parse(body); } catch (error) { if (error instanceof Malformed) throw new AdminError("reply-invalid", { status }); throw error; }
}

/** What to do about each fixed code the provider routes answer, in plain words. */
export const providerProblems: Readonly<Record<string, string>> = {
  "provider-not-found": "No provider with that id exists.", "invalid-provider-id": "Use lowercase letters, digits and hyphens, at most 63 characters.",
  "model-route-key-shaped": "That id looks like an API key; use a plain name instead.", "route-key-file-host-only": "Pipe the key value on stdin; host file and environment references belong only in operator files.",
  "sealed-secrets-disabled": "This engine cannot seal provider keys until TOKEN_AGENT_ADMIN_KEK_FILE is configured.", "provider-destination-required": "Provide the provider destination digest before setting its key.",
  "provider-destination-changed": "The provider's address changed; read it again before setting its key.", "provider-destination-invalid": "The provider address or data policy is not valid.",
  "provider-key-missing": "Set a key for this provider with agent-core models provider-set.", "provider-key-destination-changed": "The stored key was sealed for another destination; run provider-set again.",
  "provider-key-unreadable": "The stored key could not be opened; run provider-set again.", "provider-key-refused": "The provider refused the stored key (401/403).",
  "provider-list-unavailable": "Could not read the provider's model list right now.", "route-destination-refused": "The provider address is blocked by the destination fence.",
  "route-destination-from-provider": "Route changes cannot set provider, url, plainHttp, api or key fields.", "route-id-too-long": "The route id exceeds the 128-character limit.",
  "route-limit": "Adding these models would exceed the host's route limit.", "route-window-too-small": "That model's context window is below the engine's 4,000-token minimum.",
  "over-ceiling": "That value is above the operator's ceiling.", "document-locked": "Model routes are locked on this host by the operator.",
  "admin-change-held": "Model routes have a held change; resolve or discard the hold before widening.", "routes-document-required": "Configure a routes file instead of a single-route setting before managing admin routes.",
  "offline-public-destination": "Public model providers are disabled while offline mode is on.", "revision-conflict": "Model routes changed since they were read; run the command again.",
  "routes-unreadable": "The engine cannot read all configured routes. Check the stored model settings before retrying.",
  "providers-unavailable": "Model provider administration is not enabled on this engine.", "coordinator-unavailable": "The engine's admin coordinator is not ready.",
};

export interface ConfiguredRoute { id: string; modelId: string; enabled: boolean }
function parseConfiguredRoutes(raw: unknown): ConfiguredRoute[] | undefined {
  return optional(raw, (v) => array(v).map((entry): ConfiguredRoute => {
    const o = rec(entry), id = str(o["id"], 128), modelId = str(o["modelId"], 200), enabled = o["enabled"];
    if (id !== o["id"] || modelId !== o["modelId"] || !routeIdShape.test(id) || !modelIdShape.test(modelId) || typeof enabled !== "boolean") bad();
    return { id, modelId, enabled };
  }));
}

export interface ProviderRow { id: string; provider: string; url?: string; plainHttp?: string; api?: string; dataPolicy: Record<string, unknown>; destination: string; key: "set" | "missing" | "unreadable"; routes?: ConfiguredRoute[] }
function parseProviders(body: unknown): { items: ProviderRow[]; revision: number } {
  const root = rec(body), raw = array(root["items"]), revision = safeInt(root["revision"], 0);
  const items = raw.map((item): ProviderRow => {
    const o = rec(item), id = str(o["id"], 64), provider = str(o["provider"], 64), destination = str(o["destination"], 32), key = o["key"];
    if (!providerIdShape.test(id) || !providerKindShape.test(provider) || !hex32.test(destination) || (key !== "set" && key !== "missing" && key !== "unreadable")) bad();
    const dataPolicy = rec(o["dataPolicy"]), url = optStr(o["url"], 2048), plainHttp = optStr(o["plainHttp"], 2048), api = optStr(o["api"], 32);
    const routes = parseConfiguredRoutes(o["routes"]);
    if (id !== o["id"] || (routes && (routes.some((r) => r.id !== `@${id}/${r.modelId}`) || new Set(routes.map((r) => r.id)).size !== routes.length))) bad();
    return { id, provider, ...(url === undefined ? {} : { url }), ...(plainHttp === undefined ? {} : { plainHttp }), ...(api === undefined ? {} : { api }), dataPolicy, destination, key, ...(routes === undefined ? {} : { routes }) };
  });
  if (new Set(items.map((p) => p.id)).size !== items.length) bad();
  return { items, revision };
}
export function policyText(policy: Record<string, unknown>): string {
  const parts = [typeof policy["class"] === "string" ? policy["class"] : undefined, typeof policy["dataCollection"] === "string" ? `data-collection=${policy["dataCollection"]}` : undefined, typeof policy["zdr"] === "boolean" ? `zdr=${String(policy["zdr"])}` : undefined].filter((x): x is string => x !== undefined);
  return parts.length === 0 ? "unspecified" : parts.join(", ");
}
export const providerLine = (row: ProviderRow): string =>
  [`${row.id} (${row.provider})`, `key ${row.key}`, `policy ${policyText(row.dataPolicy)}`, ...(row.url === undefined ? [] : [`url ${row.url}`]), ...(row.api === undefined ? [] : [`api ${row.api}`])].join(" · ");

export interface ListedModel {
  id: string; name?: string; routable: boolean; described: boolean; kind: { value: string; source?: string };
  window?: number; extraFees?: true; released?: { value: string; source: string }; retires?: { value: string; source: string; passed: boolean };
  price?: { value: { input: string; output: string; cachedInput?: string }; source: string };
  routeId?: string; owner?: "admin" | "file"; enabled?: boolean;
}
function parseProviderModels(body: unknown): { listed: false; routes?: ConfiguredRoute[] } | { listed: true; models: ListedModel[]; routes?: ConfiguredRoute[] } {
  const root = rec(body), routes = parseConfiguredRoutes(root["routes"]);
  if (root["listed"] === false) return { listed: false, ...(routes === undefined ? {} : { routes }) };
  if (root["listed"] !== true) bad();
  const models = array(root["models"]).map((entry): ListedModel => {
    const o = rec(entry), kindObj = rec(o["kind"]), id = str(o["id"], 200), kindVal = str(kindObj["value"], 32);
    const routable = o["routable"], described = o["described"];
    if (id === "" || typeof routable !== "boolean" || typeof described !== "boolean") bad();
    const name = optStr(o["name"], 200), kindSrc = optStr(kindObj["source"], 16), window = optional(o["window"], (v) => safeInt(v, 1));
    const rel = optional(o["released"], (v) => { const r = rec(v); return { value: str(r["value"], 32), source: str(r["source"], 16) }; });
    const ret = optional(o["retires"], (v) => { const r = rec(v), passed = r["passed"]; if (typeof passed !== "boolean") bad(); return { value: str(r["value"], 32), source: str(r["source"], 16), passed }; });
    const price = optional(o["price"], (v) => { const p = rec(v), pv = rec(p["value"]), c = optStr(pv["cachedInput"], 32); return { value: { input: str(pv["input"], 32), output: str(pv["output"], 32), ...(c === undefined ? {} : { cachedInput: c }) }, source: str(p["source"], 16) }; });
    const routeId = optStr(o["routeId"], 128), owner = o["owner"] === "admin" || o["owner"] === "file" ? o["owner"] : o["owner"] === undefined ? undefined : bad();
    const enabled = o["enabled"] === undefined ? undefined : typeof o["enabled"] === "boolean" ? o["enabled"] : bad();
    return { id, ...(name === undefined ? {} : { name }), routable, described, kind: { value: kindVal, ...(kindSrc === undefined ? {} : { source: kindSrc }) }, ...(window === undefined ? {} : { window }), ...(o["extraFees"] === true ? { extraFees: true as const } : {}), ...(rel === undefined ? {} : { released: rel }), ...(ret === undefined ? {} : { retires: ret }), ...(price === undefined ? {} : { price }), ...(routeId === undefined ? {} : { routeId }), ...(owner === undefined ? {} : { owner }), ...(enabled === undefined ? {} : { enabled }) };
  });
  return { listed: true, models, ...(routes === undefined ? {} : { routes }) };
}
export const listedModelLine = (m: ListedModel): string => [
  m.id, m.kind.source === undefined ? m.kind.value : `${m.kind.value} (${m.kind.source})`,
  ...(!m.routable ? ["id cannot be a route"] : []), ...(!m.described ? ["not described"] : []),
  ...(m.window === undefined ? [] : [`window ${m.window}`]),
  ...(m.price === undefined ? [] : [`$${m.price.value.input}/$${m.price.value.output} per 1M (${m.price.source})`]),
  ...(m.extraFees === true ? ["extra-fees"] : []),
  ...(m.retires === undefined ? [] : [m.retires.passed ? `retired (${m.retires.value})` : `retires ${m.retires.value}`]),
  ...(m.routeId === undefined ? [] : [`route ${m.routeId}${m.owner === undefined ? "" : ` (${m.owner}${m.enabled === false ? ", disabled" : ""})`}`]),
].join(" · ");

const parseStopped = (raw: unknown): { agentId: string; routeId: string }[] => raw === undefined ? [] : array(raw).map((entry) => {
  const o = rec(entry), agentId = str(o["agentId"], 64), routeId = str(o["routeId"], 128);
  if (!agentShape.test(agentId) || !routeIdShape.test(routeId)) bad();
  return { agentId, routeId };
});
const parseRouteIds = (raw: unknown): string[] => raw === undefined ? [] : array(raw).map((item) => { const id = str(item, 128); return routeIdShape.test(id) ? id : bad(); });
export const stoppedLine = (stopped: readonly { agentId: string; routeId: string }[]): string[] =>
  stopped.length === 0 ? [] : [`stopped agents: ${stopped.map((s) => `${s.agentId} (${s.routeId})`).join(", ")}`];

export interface ProviderWriteReply { applied: boolean; revision?: number; auditId?: string; destination?: string; key?: string }
function parseProviderWrite(body: unknown): ProviderWriteReply {
  const o = rec(body), applied = o["applied"];
  if (o["ok"] !== true || typeof applied !== "boolean") bad();
  const revision = optional(o["revision"], (v) => safeInt(v, 0)), auditId = optStr(o["auditId"], 64);
  const destination = optStr(o["destination"], 32), key = optStr(o["key"], 16);
  return { applied, ...(revision === undefined ? {} : { revision }), ...(auditId === undefined ? {} : { auditId }), ...(destination === undefined ? {} : { destination }), ...(key === undefined ? {} : { key }) };
}
export const providerWriteLines = (result: ProviderWriteReply): string[] => [
  `${result.applied ? "applied" : "not applied"}${result.revision === undefined ? "" : `: revision ${result.revision}`}`,
  ...(result.destination === undefined ? [] : [`destination digest: ${result.destination}`]),
  ...(result.key === undefined ? [] : [`key: ${result.key}`]),
  ...(result.auditId === undefined ? [] : [`audit ${result.auditId}`]),
];

function dryRouteLine(tag: string, item: unknown): { routeId: string; line: string } {
  const o = rec(item), routeId = str(o["routeId"], 128), cls = o["class"];
  if (!routeIdShape.test(routeId) || (cls !== "priced" && cls !== "unmetered" && cls !== "local")) bad();
  const usdCap = optional(o["dailyCapUsd"], parseDec), callsCap = optional(o["dailyCallCap"], (v) => safeInt(v, 1));
  const budget = optional(o["budget"], (v) => { const b = rec(v); return `${safeInt(b["contextTokens"], 1)}/${safeInt(b["reservedTokens"], 1)}`; });
  const extraFees = o["priceInfo"] !== undefined && (() => { const p = rec(o["priceInfo"]), ef = p["extraFees"]; str(p["source"], 32); if (typeof ef !== "boolean") bad(); return ef; })();
  const w = rec(o["worstDay"]), wUsd = optional(w["usd"], parseDec), wCalls = optional(w["calls"], (v) => safeInt(v, 0));
  const worst = wUsd !== undefined ? `$${wUsd} estimated worst day${wCalls === undefined ? "" : ` (${wCalls} calls/day)`}` : wCalls !== undefined ? `${wCalls} calls/day` : bad();
  const parts = [`${tag} ${routeId}`, cls, ...(usdCap === undefined ? [] : [`$${usdCap}/day cap`]), ...(callsCap === undefined ? [] : [`${callsCap} calls/day cap`]), ...(budget === undefined ? [] : [`budget ${budget}`]), ...(extraFees ? ["extra-fees"] : []), worst];
  return { routeId, line: parts.join(" · ") };
}

/** A selection dry run as plan lines: each route with its caps and worst day, then totals, the shared bound and stopped agents. */
function selectionPlan(body: unknown): string[] {
  const o = rec(body);
  if (o["dryRun"] !== true) bad();
  const routes = array(o["routes"]), added = parseRouteIds(o["added"]), changed = parseRouteIds(o["changed"]), removed = parseRouteIds(o["removed"]);
  const lines: string[] = [], shown = new Set<string>();
  for (const item of routes) {
    const rid = str(rec(item)["routeId"], 128);
    const built = dryRouteLine(added.includes(rid) ? "add" : changed.includes(rid) ? "change" : "keep", item);
    shown.add(built.routeId);
    lines.push(built.line);
  }
  for (const rid of added) if (!shown.has(rid)) lines.push(`add ${rid}`);
  for (const rid of changed) if (!shown.has(rid)) lines.push(`change ${rid}`);
  for (const rid of removed) lines.push(`remove ${rid}`);
  const tot = rec(o["total"]), totUsd = parseDec(tot["usd"]), without = tot["routesWithoutUsd"] === undefined ? 0 : safeInt(tot["routesWithoutUsd"], 0);
  lines.push(`total: $${totUsd} estimated worst day${without > 0 ? `, ${without} route${without === 1 ? "" : "s"} without USD estimate` : ""}`);
  const bound = rec(o["adminDayBound"]), boundCalls = safeInt(bound["calls"], 0), boundUsd = optional(bound["usd"], parseDec);
  lines.push(`admin day bound: ${boundCalls} calls/day (${boundUsd === undefined ? "bounded in calls only" : `~$${boundUsd} estimate`}; shared across all admin routes)`);
  const rc = rec(o["routeCount"]), count = safeInt(rc["count"], 0), limit = safeInt(rc["limit"], 1);
  lines.push(`routes: ${count}/${limit}${limit > 32 ? " (Agents page shows up to 32)" : ""}`);
  return [...lines, ...stoppedLine(parseStopped(o["stoppedAgents"]))];
}

function selectionResult(body: unknown) {
  const o = rec(body), outcome = o["outcome"];
  if (outcome !== "applied" && outcome !== "partly-applied" && outcome !== "not-applied") bad();
  const notApplied = o["notApplied"] === undefined ? [] : array(o["notApplied"]).map((item) => {
    const e = rec(item), routeId = str(e["routeId"], 128), state = e["state"], reason = parseCodeWord(e["reason"]);
    if (!routeIdShape.test(routeId) || (state !== "held" && state !== "not-run")) bad();
    return { routeId, state, reason };
  });
  const hold = optional(o["hold"], (v) => { const h = rec(v), stopped = h["stopped"]; if (typeof stopped !== "boolean") bad(); return { document: str(h["document"], 64), revision: safeInt(h["revision"], 0), reason: parseCodeWord(h["reason"]), stopped }; });
  const recovery = o["recovery"] === undefined ? [] : array(o["recovery"]).map((item) => item === "discard-held" || item === "operator-resolve" ? item : bad());
  return { outcome, code: optional(o["code"], parseCodeWord), added: parseRouteIds(o["added"]), changed: parseRouteIds(o["changed"]), removed: parseRouteIds(o["removed"]), notApplied, stoppedAgents: parseStopped(o["stoppedAgents"]), recovery, hold, revision: optional(o["revision"], (v) => safeInt(v, 0)), auditId: optStr(o["auditId"], 64) };
}

/** The client's model provider calls. Writes with a revision send it as If-Match; a revision of 0 means none is stored yet. */
export function modelsApi(client: AdminClient) {
  const ifMatch = (revision: number) => revision > 0 ? { ifMatch: revision } : {};
  return {
    holds: client.holds.bind(client),
    providers: () => parsed(client.get(["providers"]), parseProviders),
    models: (id: string) => parsed(client.get(["providers", id, "models"]), parseProviderModels),
    setProvider: (id: string, body: object, revision: number) => parsed(client.write("PUT", ["providers", id], { body, ifMatch: revision }), parseProviderWrite),
    removeProvider: (id: string, revision: number) => parsed(client.write("DELETE", ["providers", id], ifMatch(revision)), parseProviderWrite),
    previewSelection: (id: string, body: object) => parsed(client.write("PUT", ["providers", id, "selection"], { body, dryRun: true }), selectionPlan),
    select: (id: string, body: object) => parsed(client.write("PUT", ["providers", id, "selection"], { body }), selectionResult),
    // Only the provider view includes disabled routes. A change list or the enabled-only /routes cannot reconstruct the selection.
    async liveRoutes(id: string): Promise<{ ids: string[]; revision: number } | undefined> {
      return await parsed(client.get(["providers"]), parseProviders)
        .then(({ items, revision }) => {
          const routes = items.find((item) => item.id === id)?.routes;
          return routes === undefined ? undefined : { ids: routes.map((route) => route.id), revision };
        })
        .catch(() => undefined);
    },
  };
}
export type ModelsApi = ReturnType<typeof modelsApi>;
