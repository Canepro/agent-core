import { isDeepStrictEqual } from "node:util";
import { nanoDown } from "../spend/decimal.ts";
import { DEFAULT_TURN_RESERVE_NANO_USD, defaultRegistryTools } from "../token-agent/model.ts";
import { isRoomListRestricted } from "../token-agent/room-scope.ts";
import { workspaceFilesTool } from "../tools/catalogue.ts";
import { canonicalEntry, internetModes } from "../workspace/egress-policy.ts";

// The one definition of "narrows" (design section 3) and the chat ceiling check, for every admin settings document.
// Holds, restart recovery, Class 2 /host/* admission and running answers all ask this module, and nothing else
// decides. Each document kind declares an order for every field it knows; a field without one, or a value the order
// does not list, counts as widening, so a missing order fails safe. A change is `same`, `narrows` (only shrinks or
// tightens), `widens` (only the other way, or touches an unordered field) or `mixed` (both). An individual API step
// cannot be mixed (binding ruling 1). Agent PATCH and model selection may split a request with changeSequence,
// narrowing first. A step that still mixes both directions is refused with `mixed-change`.

/** How one field may change. Narrowest-first everywhere: shrinking, lowering, turning off, moving down a rank. */
export type Order =
  /** Any change widens. */
  | { readonly t: "same" }
  /** Removing the field narrows; adding or changing it widens. */
  | { readonly t: "drop" }
  /** A number that only falls; absent is unlimited or a stated default. */
  | { readonly t: "down"; readonly absent: "unlimited" | number }
  /** A number that only rises (a hold against a budget); absent is a stated default. */
  | { readonly t: "up"; readonly absent: number }
  /** A boolean where true is wider; absent is its default. */
  | { readonly t: "off"; readonly absent: boolean }
  /** One of `values`, narrowest first; a value not listed, or absent, is unordered unless the change lands on the first. */
  | { readonly t: "rank"; readonly values: readonly string[]; readonly absent?: string }
  /** A list of plain values that only shrinks; absent is the empty list or, for an override, everything (widest). */
  | { readonly t: "subset"; readonly absent: "empty" | "widest" }
  /** An object whose named fields each follow their own order; any other field is unordered. */
  | { readonly t: "fields"; readonly fields: Readonly<Record<string, Order>> }
  /** A list of objects keyed by `key`: items are only removed, and the ones kept follow `item`. */
  | { readonly t: "keyed"; readonly key: string; readonly item: Order }
  /** An object keyed by name: keys are only removed, and the values kept follow `item`. */
  | { readonly t: "map"; readonly item: Order }
  /** A label that says nothing about what the document allows (the routes `version`): any change is `same`. */
  | { readonly t: "label" };

export type DocumentKind =
  | "connectors" | "connector_zones" | "agent_override" | "agent" | "skill" | "routes" | "routes.admin"
  | "host.budgets" | "host.slots" | "host.connector_actions" | "host.peers" | "host.room_ceiling" | "host.ceilings" | "host.votes_retention"
  | "tools";

export type ChangeClass = "same" | "narrows" | "widens" | "mixed";

const same: Order = { t: "same" };
const down = (absent: "unlimited" | number = "unlimited"): Order => ({ t: "down", absent });
const off = (absent = false): Order => ({ t: "off", absent });
const subset = (absent: "empty" | "widest" = "empty"): Order => ({ t: "subset", absent });
const fields = (map: Record<string, Order>): Order => ({ t: "fields", fields: map });

/** Dollars or nano-USD as one nano-USD number; absent stays absent, and a malformed figure is unordered. */
const nanoOf = (nano: unknown, usd: unknown): number | undefined | null => {
  if (nano !== undefined) return typeof nano === "number" ? nano : null;
  if (usd === undefined) return undefined;
  const parsed = typeof usd === "string" || typeof usd === "number" ? nanoDown(String(usd)) : undefined;
  return parsed === undefined || parsed > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(parsed);
};
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** A rising order read as a falling one: each number negated, anything else as it is. */
const negate = (value: unknown): unknown => typeof value === "number" ? -value : value;
/** Replaces a dollars-or-nano pair with one nano field, so a change of unit alone is `same`. */
function unitPair(value: Record<string, unknown>, nanoKey: string, usdKey: string, into: string): Record<string, unknown> {
  const out = Object.fromEntries(Object.entries(value).filter(([key]) => key !== nanoKey && key !== usdKey));
  const both = value[nanoKey] !== undefined && value[usdKey] !== undefined;
  const nano = both ? null : nanoOf(value[nanoKey], value[usdKey]);
  if (nano !== undefined) out[into] = nano;
  return out;
}

interface KindSpec {
  /** The document as the order reads it: units folded, defaults applied. Absent documents read as `initial`. */
  readonly normalize?: (payload: unknown) => unknown;
  readonly initial: unknown;
  readonly order: Order;
}

const policyOrder = fields({
  routineOnDestructive: off(), freeReadOnNonReadOnly: off(), roomStandingOnShared: off(),
  approvers: { t: "rank", values: ["nobody", "askerOnly", "all-askers"] },
  namedApprovers: subset(),
});
const connectorToolOrder = fields({
  name: same, digest: same, arguments: same, definition: same,
  // ADR 0072's classes, narrowest first: a mark-down is always a narrowing; an absent class follows the server's claims.
  class: { t: "rank", values: ["ask-once", "ask", "routine", "free-read"] },
});
const zoneOrder = fields({
  name: same, connectors: subset(), groups: subset(), publicTools: off(), memory: off(),
  // Only "no room tools" is known to be narrowest; a move between the other modes widens.
  rooms: { t: "rank", values: ["none"], absent: "none" },
  sandbox: off(),
});
const routeFields: Record<string, Order> = {
  id: same, provider: same, modelId: same, class: same, apiKeyFile: same, url: same, plainHttp: same, api: same,
  dailyCapNanoUsd: down(), dailyCallCap: down(), enabled: off(true),
};
const routeOrder = fields(routeFields);

/** Canonicalizes an allowList for narrowing comparison; malformed entries become null so compare and meet fail closed. */
function canonicalAllowList(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out = value.flatMap((item) => { const entry = typeof item === "string" ? canonicalEntry(item) : undefined; return entry === undefined ? [] : [entry]; });
  return out.length === value.length ? [...new Set(out)].sort() : null;
}

function normalizeRoomScope(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw) || Object.keys(raw).some((key) => key !== "mode" && key !== "roomIds" && key !== "onlyListedRooms")) {
    return { mode: null, roomIds: null };
  }
  const rawIds = raw["roomIds"], flag = raw["onlyListedRooms"];
  if ((rawIds !== undefined && (!Array.isArray(rawIds) || !rawIds.every((item): item is string => typeof item === "string")))
    || (flag !== undefined && typeof flag !== "boolean")) return { mode: null, roomIds: null };
  const roomIds = rawIds ?? [];
  return isRoomListRestricted({ onlyListedRooms: flag }) ? { mode: raw["mode"], roomIds: [...roomIds] } : { mode: raw["mode"] };
}

function normalizeAgent(payload: unknown): unknown {
  if (!isRecord(payload) || !isRecord(payload["agent"])) return payload;
  let agent = payload["agent"];
  if (agent["roomScope"] !== undefined) agent = { ...agent, roomScope: normalizeRoomScope(agent["roomScope"]) };
  if (isRecord(agent["approvalPolicy"]) && agent["approvalPolicy"]["allowList"] !== undefined) {
    agent = { ...agent, approvalPolicy: { ...agent["approvalPolicy"], allowList: canonicalAllowList(agent["approvalPolicy"]["allowList"]) } };
  }
  return agent === payload["agent"] ? payload : { ...payload, agent };
}

const approvalPolicyFields = {
  // Neither approver mode is stricter in every case, so a mode change widens; dropping a named approver narrows.
  mode: same, approverUserIds: subset(), roomSaves: { t: "rank", values: ["ask", "allow"], absent: "ask" },
  connectorWorkspaceApproval: { t: "rank", values: ["once", "conversation"], absent: "once" },
  computer: { t: "rank", values: ["off", "ask", "allow"], absent: "off" }, computerRoomIds: subset("widest"),
  browser: { t: "rank", values: ["off", "ask", "allow"], absent: "off" },
} as const satisfies Record<string, Order>;

const agentOrder = (internetFields: Record<string, Order>): Order => fields({
  agent: fields({
    status: { t: "rank", values: ["disabled", "draft", "active"] },
    roomScope: fields({ mode: same, roomIds: subset("widest") }),
    approvalPolicy: fields({ ...approvalPolicyFields, ...internetFields }),
  }),
  addedSkills: { t: "keyed", key: "name", item: same },
  profile: fields({ tools: subset(), skills: fields({ commit: same, ids: subset() }) }),
  credentialGroups: subset(), limits: fields({ running: down(), perHour: down(), perDay: down() }),
  memoryRetentionDays: down(), lessonsEnabled: off(true), dailyBudgetNanoUsd: down(),
  turnReserveNanoUsd: { t: "up", absent: DEFAULT_TURN_RESERVE_NANO_USD },
  state: { t: "rank", values: ["retired", "live"], absent: "live" },
});
const agentBaseOrder = agentOrder({ internet: { t: "label" }, allowList: { t: "label" } });

/** Every document kind's order (design section 3 table). The partition test reads these field lists. */
export const kinds: Readonly<Record<DocumentKind, KindSpec>> = {
  // Connectors, tools and private ranges only shrink; policies only tighten; endpoint, issuer and client id never move.
  connectors: {
    initial: { version: 2, connectors: [] },
    order: fields({
      version: same,
      connectors: {
        t: "keyed", key: "registrationId", item: fields({
          name: same, registrationId: same, origin: same, path: same, secret: same, auth: same, urlSecret: same,
          credentialGeneration: same, fingerprint: same,
          tools: { t: "keyed", key: "name", item: connectorToolOrder },
          privateRanges: subset(), plaintextInPrivateRange: off(), policy: policyOrder,
          // A personal sign-in's issuer, client and email rule never move by a narrowing; setPersonal revokes on a change.
          personal: same,
        }),
      },
    }),
  },
  // Zones' connectors and groups only shrink, and public tools, memory or sandbox only turn off. A connector in no
  // zone is alone in its own, so removing a zone narrows too.
  connector_zones: { initial: { zones: [] }, order: fields({ zones: { t: "keyed", key: "name", item: zoneOrder } }) },
  // An override's absent field leaves the page's value, the widest; scopes and tools only shrink, the policy only
  // tightens (ADR 0070: saves, commands and the browser only move towards asking or off).
  agent_override: {
    initial: {},
    order: fields({
      scopes: subset("widest"), tools: subset("widest"),
      approvalPolicy: fields(approvalPolicyFields),
    }),
  },
  // Empty is a revisioned removal, so an old If-Match cannot delete a re-add.
  skill: { initial: {}, order: fields({ package: { t: "drop" } }),
    normalize: (doc) => isRecord(doc) && Object.hasOwn(doc, "sha256") ? { package: doc } : {} },
  // An admin agent (ADR 0079 amendment, section 1): rooms, tools, skills and credential groups only shrink,
  // limits and the day budget only fall, a retirement narrows, and any change to the model, instructions, token or
  // anything unordered widens. An asker scope narrows only towards fewer askers, which depends on its mode, so any
  // change to it counts as widening (the safe side). Approval policy follows agent_override plus internet/allowList
  // checked as a whole effective change (internetVerdict).
  agent: {
    normalize: normalizeAgent,
    initial: {},
    order: agentOrder({ internet: { t: "rank", values: internetModes, absent: "none" }, allowList: subset() }),
  },
  // A route is removed or disabled, or its caps fall. The document's `version` is a label: operators raise it on every
  // edit, so it says nothing about what the routes allow, and a version-bumped disable still narrows (decision 618). A
  // meet keeps the later version, so the document it builds is still one the routes reload reads.
  routes: {
    normalize: (payload) => isRecord(payload) && Array.isArray(payload["routes"])
      ? { ...payload, routes: payload["routes"].map((route: unknown) => isRecord(route) ? unitPair(route, "dailyCapNanoUsd", "dailyCapUsd", "dailyCapNanoUsd") : route) }
      : payload,
    initial: { routes: [] },
    order: fields({ version: { t: "label" }, routes: { t: "keyed", key: "id", item: routeOrder } }),
  },
  // The administrator's providers and routes (ADR 0079, "the administrator chooses the models"): both keyed by id and
  // only removed to narrow. A provider's destination and data policy never move by a narrowing; a route keeps the file
  // routes' order and names its provider, and `priceInfo` is a label that allows nothing.
  "routes.admin": {
    // A route's day cap compares in nano-USD, so a lowered cap narrows (the routes file's own fold).
    normalize: (payload) => isRecord(payload) && Array.isArray(payload["routes"])
      ? { ...payload, routes: payload["routes"].map((route: unknown) => isRecord(route) ? unitPair(route, "dailyCapNanoUsd", "dailyCapUsd", "dailyCapNanoUsd") : route) }
      : payload,
    initial: { providers: [], routes: [] },
    order: fields({
      providers: { t: "keyed", key: "id", item: fields({ id: same, provider: same, url: same, plainHttp: same, api: same, dataPolicy: same }) },
      routes: { t: "keyed", key: "id", item: fields({ ...routeFields, providerId: same, priceInfo: { t: "label" } }) },
    }),
  },
  // Every number goes down; absent is unlimited, and dollars and nano-USD compare as one figure.
  "host.budgets": {
    normalize: (payload) => isRecord(payload)
      ? unitPair(unitPair(payload, "dailyBudgetNanoUsd", "dailyBudgetUsd", "dailyBudgetNanoUsd"), "maxAgentDailyBudgetNanoUsd", "maxAgentDailyBudgetUsd", "maxAgentDailyBudgetNanoUsd")
      : payload,
    initial: {},
    order: fields({ dailyBudgetNanoUsd: down(), maxAgentDailyBudgetNanoUsd: down() }),
  },
  // Every count goes down; absent counts are the registry's defaults (model.ts).
  "host.slots": { initial: {}, order: fields({ maxInFlight: down(4), maxInFlightPerAgent: down(2), maxQueuedPerAgent: down(4) }) },
  // On becomes off.
  "host.connector_actions": { initial: { enabled: false }, order: fields({ enabled: off() }) },
  // Peers are only removed.
  "host.peers": { initial: { peers: [] }, order: fields({ peers: { t: "keyed", key: "username", item: same } }) },
  // Lowering a ceiling narrows, but only Class 1 may change one (binding ruling 3, enforced by admission).
  "host.ceilings": {
    initial: {},
    order: fields({
      dailyBudgetNanoUsd: down(), slots: down(), connectorActions: { t: "rank", values: ["deny", "allow"], absent: "allow" },
      maxAdminRoutes: down(), maxRouteDayCapNanoUsd: down(), maxRouteDayCalls: down(), maxRouteContextTokens: down(),
    }),
  },
  // An absent list allows every room. Taking ownership from the administrator narrows the setting.
  "host.room_ceiling": { initial: { owner: "admin" }, order: fields({ owner: { t: "rank", values: ["file", "admin"] }, rooms: subset("widest") }) },
  // A shorter retention keeps less and narrows; a higher ceiling widens; any floor change counts as widening (Class 1
  // only, enforced by `retentionRefusal`).
  "host.votes_retention": { initial: {}, order: fields({ days: down(), maxDays: down(), minDays: same }) },
  // The tool turns off or its key is removed.
  tools: { initial: { enabled: false }, order: fields({ enabled: off(), keyRef: { t: "drop" } }) },
};

interface Verdict { narrower: boolean; wider: boolean }
const none: Verdict = { narrower: false, wider: false };
const merge = (a: Verdict, b: Verdict): Verdict => ({ narrower: a.narrower || b.narrower, wider: a.wider || b.wider });
const narrower: Verdict = { narrower: true, wider: false };
const wider: Verdict = { narrower: false, wider: true };

function compare(order: Order, before: unknown, after: unknown): Verdict {
  if (isDeepStrictEqual(before, after)) return none;
  switch (order.t) {
    case "label": return none;
    case "up": return compare({ t: "down", absent: -order.absent }, negate(before), negate(after));
    case "same": return wider;
    case "drop": return after === undefined ? narrower : wider;
    case "down": {
      const read = (value: unknown): number | null => value === undefined ? (order.absent === "unlimited" ? Infinity : order.absent)
        : typeof value === "number" && Number.isFinite(value) ? value : null;
      const [a, b] = [read(before), read(after)];
      if (a === null || b === null) return wider;
      return b < a ? narrower : b > a ? wider : none;
    }
    case "off": {
      const read = (value: unknown): boolean | null => value === undefined ? order.absent : typeof value === "boolean" ? value : null;
      const [a, b] = [read(before), read(after)];
      if (a === null || b === null) return wider;
      return a === b ? none : a ? narrower : wider;
    }
    case "rank": {
      const index = (value: unknown): number => order.values.indexOf(typeof value === "string" ? value : value === undefined ? order.absent ?? "\u0000" : "\u0000");
      const [a, b] = [index(before), index(after)];
      if (b === 0 && a !== 0) return narrower;
      if (a < 0 || b < 0) return wider;
      return b < a ? narrower : b > a ? wider : none;
    }
    case "subset": {
      if (before === undefined && order.absent === "widest") return Array.isArray(after) ? narrower : wider;
      if (after === undefined && order.absent === "widest") return wider;
      const list = (value: unknown): unknown[] | null => value === undefined ? [] : Array.isArray(value) ? value : null;
      const [a, b] = [list(before), list(after)];
      if (a === null || b === null) return wider;
      const has = (all: unknown[], one: unknown): boolean => all.some((x) => isDeepStrictEqual(x, one));
      return merge(b.some((one) => !has(a, one)) ? wider : none, a.some((one) => !has(b, one)) ? narrower : none);
    }
    case "fields": {
      if (!isRecord(before) || !isRecord(after)) return before === undefined && isRecord(after) ? compare(order, {}, after) : wider;
      let verdict = none;
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const field = Object.hasOwn(order.fields, key) ? order.fields[key] : undefined;
        verdict = merge(verdict, field === undefined ? (isDeepStrictEqual(before[key], after[key]) ? none : wider) : compare(field, before[key], after[key]));
      }
      return verdict;
    }
    case "keyed": {
      const list = (value: unknown): Map<string, unknown> | null => {
        if (value === undefined) return new Map();
        if (!Array.isArray(value)) return null;
        const map = new Map<string, unknown>();
        for (const item of value) {
          const key = isRecord(item) ? item[order.key] : undefined;
          if (typeof key !== "string" || map.has(key)) return null;
          map.set(key, item);
        }
        return map;
      };
      const [a, b] = [list(before), list(after)];
      if (a === null || b === null) return wider;
      let verdict = none;
      for (const [key, item] of b) verdict = merge(verdict, a.has(key) ? compare(order.item, a.get(key), item) : wider);
      for (const key of a.keys()) if (!b.has(key)) verdict = merge(verdict, narrower);
      return verdict;
    }
    case "map": {
      const [a, b] = [before === undefined ? {} : before, after === undefined ? {} : after];
      if (!isRecord(a) || !isRecord(b)) return wider;
      let verdict = none;
      for (const key of Object.keys(b)) verdict = merge(verdict, Object.hasOwn(a, key) ? compare(order.item, a[key], b[key]) : wider);
      for (const key of Object.keys(a)) if (!Object.hasOwn(b, key)) verdict = merge(verdict, narrower);
      return verdict;
    }
  }
}

const read = (kind: DocumentKind, payload: unknown): unknown => {
  const spec = kinds[kind];
  const value = payload === undefined ? spec.initial : payload;
  return spec.normalize === undefined ? value : spec.normalize(value);
};

/** Whole-change Internet verdict for an admin agent: checks mode, site list and command interactions; fails closed when unsure. */
function internetVerdict(before: unknown, after: unknown): Verdict {
  const policyOf = (doc: unknown): unknown => isRecord(doc) && isRecord(doc["agent"]) ? doc["agent"]["approvalPolicy"] : undefined;
  const [bRaw, aRaw] = [policyOf(before), policyOf(after)];
  if (bRaw === undefined && aRaw === undefined) return none;
  if (bRaw !== undefined && !isRecord(bRaw)) return wider;
  if (aRaw !== undefined && !isRecord(aRaw)) return wider;
  const [bPol, aPol]: [Record<string, unknown>, Record<string, unknown>] = [bRaw ?? {}, aRaw ?? {}];
  const modeIdx = (raw: unknown): number => raw === undefined ? 0 : typeof raw === "string" ? (internetModes as readonly string[]).indexOf(raw) : -1;
  const [bIdx, aIdx] = [modeIdx(bPol["internet"]), modeIdx(aPol["internet"])];
  const [bList, aList] = [canonicalAllowList(bPol["allowList"]), canonicalAllowList(aPol["allowList"])];
  if (bIdx < 0 || aIdx < 0 || bList === null || aList === null) return wider;
  const listAdded = aList.some((host) => !bList.includes(host));
  const listRemoved = bList.some((host) => !aList.includes(host));
  if (aIdx === bIdx) return { narrower: listRemoved, wider: listAdded };
  if (aIdx > bIdx) return wider;
  // Lowering internet mode: adding sites or relaxing command approval/file isolation can increase effective access.
  if (listAdded) return aIdx === 0 ? { narrower: true, wider: true } : wider;
  const afterComputer = aPol["computer"] === undefined ? "off" : aPol["computer"];
  if (afterComputer !== "off" && afterComputer !== "ask" && afterComputer !== "allow") return wider;
  // Approved sites skip the site card and allow room-wide command and browser approvals.
  if (aIdx === 1) {
    const browserOff = aPol["browser"] === undefined || aPol["browser"] === "off";
    return afterComputer === "off" && browserOff ? narrower : wider;
  }
  // Turning internet off while commands stay "allow" or keep workspace_files restores unasked commands / file mounts (commands.ts).
  if (afterComputer === "allow") return wider;
  if (afterComputer === "ask") {
    const rawTools = isRecord(after) && isRecord(after["profile"]) ? after["profile"]["tools"] : undefined;
    const tools: readonly unknown[] | null = rawTools === undefined ? defaultRegistryTools : Array.isArray(rawTools) ? rawTools : null;
    if (tools === null || tools.includes(workspaceFilesTool)) return wider;
  }
  return narrower;
}

/** How `after` differs from `before` for one document kind; an absent `before` is the kind's empty document. */
export function classify(kind: DocumentKind, before: unknown, after: unknown): ChangeClass {
  if (isDeepStrictEqual(before, after)) return "same";
  const [b, a] = [read(kind, before), read(kind, after)];
  const verdict = kind === "agent"
    ? merge(compare(agentBaseOrder, b, a), internetVerdict(b, a))
    : compare(kinds[kind].order, b, a);
  return verdict.wider ? (verdict.narrower ? "mixed" : "widens") : verdict.narrower ? "narrows" : "same";
}

/** True when `after` only shrinks or tightens `before` (or equals it): the single definition every caller uses. */
export const narrows = (kind: DocumentKind, before: unknown, after: unknown): boolean => {
  const change = classify(kind, before, after);
  return change === "narrows" || change === "same";
};

/** What `meet` answers when no document narrows both: nothing at that place is allowed. */
export const NOTHING: unique symbol = Symbol("nothing");

/** The narrowest-first meet of one field: a value that narrows both or equals one of them, or NOTHING. */
function meetOrder(order: Order, a: unknown, b: unknown): unknown {
  if (isDeepStrictEqual(a, b)) return a;
  switch (order.t) {
    case "label": return b;
    case "up": { const met = meetOrder({ t: "down", absent: -order.absent }, negate(a), negate(b)); return met === NOTHING ? NOTHING : negate(met); }
    case "same": return NOTHING;
    case "drop": return a === undefined || b === undefined ? undefined : NOTHING;
    case "down": {
      const read = (value: unknown): number | null => value === undefined ? (order.absent === "unlimited" ? Infinity : order.absent)
        : typeof value === "number" && Number.isFinite(value) ? value : null;
      const [x, y] = [read(a), read(b)];
      if (x === null || y === null) return NOTHING;
      return x <= y ? a : b;
    }
    case "off": {
      const read = (value: unknown): boolean | null => value === undefined ? order.absent : typeof value === "boolean" ? value : null;
      const [x, y] = [read(a), read(b)];
      if (x === null || y === null) return NOTHING;
      return x ? b : a;
    }
    case "rank": {
      const index = (value: unknown): number => order.values.indexOf(typeof value === "string" ? value : value === undefined ? order.absent ?? "\u0000" : "\u0000");
      const [x, y] = [index(a), index(b)];
      if (x === 0) return a;
      if (y === 0) return b;
      if (x < 0 || y < 0) return NOTHING;
      return x <= y ? a : b;
    }
    case "subset": {
      if (order.absent === "widest" && a === undefined) return Array.isArray(b) ? b : NOTHING;
      if (order.absent === "widest" && b === undefined) return Array.isArray(a) ? a : NOTHING;
      const list = (value: unknown): unknown[] | null => value === undefined ? [] : Array.isArray(value) ? value : null;
      const [x, y] = [list(a), list(b)];
      if (x === null || y === null) return NOTHING;
      return x.filter((one) => y.some((other) => isDeepStrictEqual(one, other)));
    }
    case "fields": {
      const [x, y] = [a === undefined ? {} : a, b === undefined ? {} : b];
      if (!isRecord(x) || !isRecord(y)) return NOTHING;
      const out: Record<string, unknown> = {};
      for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
        const field = Object.hasOwn(order.fields, key) ? order.fields[key] : undefined;
        const met = field === undefined ? (isDeepStrictEqual(x[key], y[key]) ? x[key] : NOTHING) : meetOrder(field, x[key], y[key]);
        if (met === NOTHING) return NOTHING;
        if (met !== undefined) out[key] = met;
      }
      return out;
    }
    case "keyed": {
      const list = (value: unknown): Map<string, unknown> | null => {
        if (value === undefined) return new Map();
        if (!Array.isArray(value)) return null;
        const map = new Map<string, unknown>();
        for (const item of value) {
          const key = isRecord(item) ? item[order.key] : undefined;
          if (typeof key !== "string" || map.has(key)) return null;
          map.set(key, item);
        }
        return map;
      };
      const [x, y] = [list(a), list(b)];
      if (x === null || y === null) return NOTHING;
      // Only items in both are kept; one the two cannot agree on is removed, since removing an item narrows.
      return [...x].flatMap(([key, item]) => {
        if (!y.has(key)) return [];
        const met = meetOrder(order.item, item, y.get(key));
        return met === NOTHING ? [] : [met];
      });
    }
    case "map": {
      const [x, y] = [a === undefined ? {} : a, b === undefined ? {} : b];
      if (!isRecord(x) || !isRecord(y)) return NOTHING;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(x)) {
        if (!Object.hasOwn(y, key)) continue;
        const met = meetOrder(order.item, x[key], y[key]);
        if (met !== NOTHING) out[key] = met;
      }
      return out;
    }
  }
}

/**
 * Keep unordered changes (names, tokens, model, etc.) for the second step. For a list
 * with both additions and removals, publish only its intersection first. This is
 * distinct from the meet used by running answers, which must reject any disagreement.
 */
function restrictions(order: Order, before: unknown, after: unknown): unknown {
  const change = compare(order, before, after);
  if (!change.narrower) return before;
  if (!change.wider) return after;
  if (order.t !== "fields" || !isRecord(after)) return meetOrder(order, before, after);
  const prior = isRecord(before) ? before : {};
  const out = Object.fromEntries(Object.entries(prior).filter(([key]) => !Object.hasOwn(order.fields, key)));
  for (const [key, field] of Object.entries(order.fields)) {
    const value = restrictions(field, prior[key], after[key]);
    if (value === NOTHING) return NOTHING;
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** A mixed PATCH can be split only if both steps pass the same whole-agent comparison as the coordinator. */
export function agentRestrictions(before: unknown, after: unknown): unknown {
  const first = restrictions(kinds.agent.order, read("agent", before), read("agent", after));
  if (!isRecord(first) || !isRecord(first["agent"]) || !isRecord(before) || !isRecord(before["agent"])) return NOTHING;
  const scope = first["agent"]["roomScope"];
  if (!isRecord(scope)) return NOTHING;
  // The comparator drops unrestricted room IDs. Retain the actual selection when it did not narrow.
  const roomScope = scope["roomIds"] === undefined ? before["agent"]["roomScope"] : { ...scope, onlyListedRooms: true };
  const candidate = { ...first, agent: { ...first["agent"], roomScope } };
  return classify("agent", before, candidate) === "narrows" && classify("agent", candidate, after) === "widens" ? candidate : NOTHING;
}

/** A document as its kind's order reads it: an absent one is the kind's empty document, and units are folded. */
export const reading = (kind: DocumentKind, payload: unknown): unknown => read(kind, payload);

/**
 * The narrowest document both `a` and `b` allow, read the way `narrows` reads them (absent is the kind's empty document,
 * dollars are nano-USD): lists and keyed items intersect, numbers take the lower, switches stay off if either is, ranks
 * take the narrower, and an unordered field the two disagree on removes its keyed item or, with none, gives NOTHING.
 * The result narrows both, and is never larger than either, so a running answer keeps one per document (coordinator.ts).
 */
export function meet(kind: DocumentKind, a: unknown, b: unknown): unknown {
  if (a === NOTHING || b === NOTHING) return NOTHING;
  const met = meetOrder(kinds[kind].order, read(kind, a), read(kind, b));
  if (kind !== "agent" || met === NOTHING) return met;
  let adjusted = met;
  if (isRecord(adjusted) && isRecord(adjusted["agent"]) && isRecord(adjusted["agent"]["roomScope"])) {
    const scope = adjusted["agent"]["roomScope"];
    if (scope["mode"] === null || scope["roomIds"] === null) return NOTHING;
    const roomScope = scope["roomIds"] === undefined
      ? { mode: scope["mode"], roomIds: [], onlyListedRooms: false }
      : { mode: scope["mode"], roomIds: scope["roomIds"], onlyListedRooms: true };
    adjusted = { ...adjusted, agent: { ...adjusted["agent"], roomScope } };
  }
  if (isRecord(adjusted) && isRecord(adjusted["agent"]) && isRecord(adjusted["agent"]["approvalPolicy"])) {
    const policy = adjusted["agent"]["approvalPolicy"];
    const list = policy["allowList"];
    if (policy["internet"] === "allow-list" && (!Array.isArray(list) || list.length === 0)) {
      adjusted = { ...adjusted, agent: { ...adjusted["agent"], approvalPolicy: { ...policy, internet: "none" } } };
    }
  }
  return narrows("agent", a, adjusted) && narrows("agent", b, adjusted) ? adjusted : NOTHING;
}

// ---- Ceilings ----

/** The operator's ceilings document `('host','ceilings')`: what a chat admin may raise a host setting to. */
export interface Ceilings {
  /** The highest day budget, host or per agent, in nano-USD. */
  readonly dailyBudgetNanoUsd?: number | undefined;
  /** The highest of each slot count. */
  readonly slots?: number | undefined;
  /** Whether a chat admin may turn connector actions on. */
  readonly connectorActions?: "allow" | "deny" | undefined;
  /**
   * The bounds on a chat admin's model routes (ADR 0079 section 5, admin/admin-routes.ts): how many admin routes there
   * may be, and one route's highest day dollar cap, day call cap and context window. Each has a default until the
   * operator sets it.
   */
  readonly maxAdminRoutes?: number | undefined;
  readonly maxRouteDayCapNanoUsd?: number | undefined;
  readonly maxRouteDayCalls?: number | undefined;
  readonly maxRouteContextTokens?: number | undefined;
}

const budgetFields = new Set(["dailyBudgetNanoUsd", "dailyBudgetUsd", "maxAgentDailyBudgetNanoUsd", "maxAgentDailyBudgetUsd"]);
const slotFields = ["maxInFlight", "maxInFlightPerAgent", "maxQueuedPerAgent"] as const;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Whether a chat write's `after` stays within the operator's ceilings (binding ruling 2): the ceiling bounds every
 * field of its document, dollars converted to nano-USD; a bounded field that is omitted, unlimited, malformed or given
 * in both units, an unknown field, or a missing ceiling, refuses. Only `host.budgets`, `host.slots` and
 * `host.connector_actions` have ceilings; every other kind is never within one.
 *
 * The ceiling governs raises only (the planner's ruling, superseding binding ruling 2 for narrowing writes): the
 * coordinator asks this only for a chat write that widens, so a narrowing write is never refused here, even when a
 * bounded field keeps an unlimited value it already had. A chat write can still never change a bounded field to
 * unlimited (that widens, and unlimited is never within a ceiling) or raise one past its ceiling.
 */
export function withinCeiling(kind: DocumentKind, after: unknown, ceilings: Ceilings): boolean {
  if (!isRecord(after)) return false;
  switch (kind) {
    case "host.budgets": {
      const cap = ceilings.dailyBudgetNanoUsd;
      if (!finite(cap) || Object.keys(after).some((key) => !budgetFields.has(key))) return false;
      return [["dailyBudgetNanoUsd", "dailyBudgetUsd"], ["maxAgentDailyBudgetNanoUsd", "maxAgentDailyBudgetUsd"]].every(([nanoKey = "", usdKey = ""]) => {
        if (after[nanoKey] !== undefined && after[usdKey] !== undefined) return false;
        const nano = nanoOf(after[nanoKey], after[usdKey]);
        return finite(nano) && nano <= cap;
      });
    }
    case "host.slots": {
      const cap = ceilings.slots;
      if (!finite(cap) || Object.keys(after).some((key) => !(slotFields as readonly string[]).includes(key))) return false;
      return slotFields.every((key) => { const count = after[key]; return finite(count) && count <= cap; });
    }
    case "host.connector_actions": {
      if (Object.keys(after).some((key) => key !== "enabled") || typeof after["enabled"] !== "boolean") return false;
      return !after["enabled"] || ceilings.connectorActions === "allow";
    }
    default: return false;
  }
}

/**
 * The kinds a chat admin may raise up to a ceiling (design section 1, `PUT /host/budgets|slots|connector_actions`, and
 * `PUT /quality/retention`, whose bounds live in its own document; see `retentionRefusal`).
 */
export const ceilingKinds: ReadonlySet<DocumentKind> = new Set(["host.budgets", "host.slots", "host.connector_actions", "host.votes_retention"]);

/**
 * Why a chat write of the vote retention `{ days, maxDays, minDays? }` is refused, or undefined when it is admitted
 * (planner ruling on security P2-1). The bounds are the operator's: `maxDays` starts as the value first imported, and
 * `minDays`, the floor, is off until an operator sets one. A chat write may not change either bound; it may shorten
 * down to the floor and raise up to the ceiling. The ceiling governs raises only, as for the other ceiling kinds.
 */
export function retentionRefusal(before: unknown, after: unknown, narrowing: boolean): "operator-token-required" | "below-floor" | "ceiling-exceeded" | undefined {
  const was = isRecord(before) ? before : {};
  if (!isRecord(after)) return "ceiling-exceeded";
  if (after["maxDays"] !== was["maxDays"] || after["minDays"] !== was["minDays"]) return "operator-token-required";
  const { days, maxDays, minDays } = after;
  if (minDays !== undefined && !(finite(minDays) && finite(days) && days >= minDays)) return "below-floor";
  if (!narrowing && !(finite(maxDays) && finite(days) && days <= maxDays)) return "ceiling-exceeded";
  return undefined;
}
