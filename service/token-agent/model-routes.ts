import { type ModelSettings, ModelRouteRefusal } from "../config.ts";
import { modelKeyFileStamp, type ModelKeyFileStamp } from "../consumers/model-key-file.ts";
import { currentRouteKey, watchRouteStatus } from "../consumers/model.ts";
import { type CatalogueRoute, catalogueUsage, parseModelRoutes, readRouteKey, type RouteCatalogue, type RoutesSource } from "../model-catalogue.ts";
import { agentModelParts, type CallGate, type Dispatch, dispatches } from "../model-route.ts";
import { holdsCredential } from "../secrets/registered.ts";
import type { Secret } from "../secrets/types.ts";
import type { UsageCall, UsageRecorder, UsageSettings } from "../usage.ts";
import { type CallCharge, callCost, callRows, type RouteCalls, type RouteCap, type SpendBook, type SpendReserve, withCharge } from "./accounting.ts";
import { type KeyBalance, type KeyCeiling, keyCeiling, type KeyCeilingParts, keyCeilingSpend, type KeyReadResult, openRouterKeyRead, readKeyLimit } from "./key-ceiling.ts";
import { refuseOfflineRoutes } from "../offline.ts";
import type { MetricsKeyBalance, MetricsRoute } from "./metrics.ts";
import { type RouteHealth, routeHealth, routeKeyFile, routeKeyRefresh, routeStatus, type RouteStatus, type StagedKey } from "./route-health.ts";
import { keyCeilingPlan, routeCap, routeCounted, routeGatedSpend, routeProbe, type SetupModelRoute, setupModelRoute } from "./routes.ts";
import type { HostEntry } from "./model.ts";
import type { ModelChoice } from "./spec.ts";

// Every model route the token host serves, each on its own (design note sections 4 to 7): its dispatch, its key file,
// its health and unpaid probe, its cap, and the OpenRouter key ceiling it shares with the other routes on the same key
// file. A route is `ready`, `disabled` (enabled false) or `key-unavailable` (its key file could not be read). An agent
// runs on the one route its model names and never on another (Requirement 4, ADR 0035, ADR 0067): a route that is
// missing, off or unkeyed refuses its agents (refusal, spec.ts), a route whose key the provider refuses or whose key
// ceiling pauses refuses their turns (spend), and the other routes' agents answer as before. A reload of the routes
// document (reload) is checked whole first; it keeps an unchanged ready route's dispatch, key, health and ceiling as
// they are, builds a changed, added or re-enabled route again, and names the routes it changed so only their agents
// are rebuilt or stopped (main.ts). It builds the new routes beside the running ones and reads their keys' limits
// before it publishes anything: until then every hold, model and status reads the routes as they were, and a stop
// during those reads publishes nothing. A key file is checked every KEY_FILE_CHECK_MS with a stat alone: a rotated key
// on a ready route is installed in place, and a route whose file was unreadable is read again on every check while the
// file is there, so a fixed file (a chmod alone included) makes it ready. With every route down the host keeps
// running, so a probe, a fixed file or a reload brings it back.
//
// Two things outlive a reload on purpose. An OpenRouter key ceiling belongs to its key (the key file), not to the routes
// that share it: it is made once per key and kept, with its open holds and the charges since its last read, whatever
// the routes on that key change to or however they are ordered; only its day ceiling follows them. And a model call is
// charged as it was sent: each agent's model carries its route's cap, prices and key ceiling as they were when it was
// built (accounting.ts CallCharge), so a reload while the call runs never re-prices it. Once the set stops, a reload is
// refused and nothing it was waiting on starts a timer or a read.

/** Why the host does not start for its routes: no enabled route's key file could be read. */
export class RouteStartRefusal extends Error {
  override name = "RouteStartRefusal";
  readonly reason: "token-agent-no-healthy-model-route";
  constructor(reason: RouteStartRefusal["reason"]) { super(reason); this.reason = reason; }
}

/** Why a routes reload is refused whole, as a fixed code (the caps of routes.ts, the document's version, or the host stopping). */
const reloadRefusals = ["model-route-cap-required", "token-agent-key-ceiling-unavailable", "peer-route-cap"] as const;
export type ReloadRefusal = (typeof reloadRefusals)[number] | "version-regressed" | "invalid" | "stopping" | "model-route-key-shaped" | "route-limit" | "routes-document-required";

/** How often each key file is checked (a stat, and a read only when it changed); nothing is sent. */
export const KEY_FILE_CHECK_MS = 30_000;

/** A route's key: read from its file (with the file's stamp), or the single route's from its setting; or why not. */
export type HeldKey = { readonly credential: Secret; readonly stamp?: ModelKeyFileStamp | undefined } | { readonly refusal: string };
type Settled = Exclude<HeldKey, { refusal: unknown }>;

interface Live {
  readonly route: CatalogueRoute;
  /** The route as configured, to tell a changed route on reload. */
  readonly print: string;
  readonly state: "ready" | "disabled" | "key-unavailable";
  /** A ready route's settings with its key; the definition's otherwise. */
  readonly settings: ModelSettings;
  readonly cap: RouteCap | undefined;
  readonly answer?: Dispatch | undefined;
  /** The legacy route's dispatch for each other model id on the same key (single route without a class). */
  readonly others: Map<string, Dispatch>;
  readonly keyFile?: ReturnType<typeof routeKeyFile> | undefined;
  readonly health?: RouteHealth | undefined;
  readonly unwatch?: (() => void) | undefined;
  /** A key-unavailable route: why, and since when. */
  readonly keyRefusal?: string | undefined;
  readonly downSince?: number | undefined;
}

/**
 * One OpenRouter key's ceiling, by its key custody (the key file, or the single route's setting): made once and kept for
 * the set's life, so its open holds and settled charges survive every reload. Its member routes and day ceiling follow
 * the routes now; with no member it reads nothing and holds no timer.
 */
interface Ceiling { readonly key: KeyCeiling; members: string[]; ceilingNano: bigint; timer?: NodeJS.Timeout | undefined }

type KeyCeilingRead = KeyCeilingParts["read"];

/** The key custody a route's key comes from: its file, an administrator's provider slot, or the single route's setting. */
const custodyOf = (route: CatalogueRoute): string => route.admin === undefined ? route.keyFile ?? "environment" : `admin:${route.admin.providerId}`;

export interface ModelRouteSetParts {
  team: string;
  /** The single route's whole usage settings, or the routes document's common ones (catalogueUsage adds its prices). */
  usage: UsageSettings;
  /** The routes document (model-catalogue.ts), or the single route as a one-route catalogue. */
  catalogue: RouteCatalogue;
  /** Each enabled route's key, read at start (config.ts). */
  keys: ReadonlyMap<string, HeldKey>;
  /** The host's GitHub, Jira and web search credentials (secrets/registered.ts hostCredentials), for route admission. */
  hostCredentials: readonly (string | Secret)[];
  hostBudget: number | undefined;
  keySeconds: number | undefined;
  keyGraceSeconds: number;
  /** The day spend in Postgres, ready once the host holds its lock (main.ts); used only when a turn holds or a call is sent. */
  book: () => SpendBook & RouteCalls;
  env: Readonly<Record<string, string | undefined>>;
  fetch: typeof fetch;
  log: (line: Record<string, unknown>) => void;
  /** After a change of any route's state; with the routes whose agents must be rebuilt, started or stopped. */
  changed: (affected: ReadonlySet<string>) => void;
}

/**
 * Each enabled route's cap and OpenRouter key-read plan under the host's day budget, or the refusal of the whole
 * catalogue: a priced route with neither its own day cap nor the host's (model-route-cap-required), or an OpenRouter
 * key read with no ceiling (token-agent-key-ceiling-unavailable), as routes.ts decides for one route.
 */
export function routePlans(catalogue: RouteCatalogue, hostBudget: number | undefined, keySeconds: number | undefined) {
  return new Map(catalogue.routes.filter((route) => route.enabled).map((route) => [route.id, {
    cap: routeCap(route.model, route.id, hostBudget, route.admin?.adminDayCalls),
    key: route.openRouterKeyCeiling === false ? { kind: "off" as const } : keyCeilingPlan(route.model, keySeconds, hostBudget),
  }]));
}

/**
 * Whether a route's provider or model id holds one of the model keys read or one of the host's credentials
 * (`holdsCredential`, secrets/registered.ts hostCredentials); a key not read has no value.
 */
function namesHoldKey(catalogue: RouteCatalogue, keys: Iterable<HeldKey | undefined>, host: readonly (string | Secret)[]): boolean {
  const held = [...keys].flatMap((key) => key !== undefined && "credential" in key ? [key.credential] : []);
  return holdsCredential(catalogue.routes.flatMap((route) => [route.model.provider, route.model.id]), [...held, ...host]);
}

/**
 * Route admission, one step for the start, the self-check and a routes reload: no route's provider or model id may hold
 * a model key the host has read, any route's and not only its own, or one of the host's GitHub, Jira and web search
 * credentials (`host`). A route name goes out raw on /healthz, the Agents page report, /metrics and to the provider, which
 * the log scanner does not cover. It runs before anything names a route (healthyAtStart, the start line, a reload's
 * publication, a down route made ready again) or calls a provider, and compares the values themselves, not the log
 * scanner's state. A key that could not be read cannot be compared; a name shaped like a key is refused earlier, when
 * the settings or the routes document are read (config.ts refuseKeyShapedRoute).
 */
export function admitRouteNames(catalogue: RouteCatalogue, keys: Iterable<HeldKey | undefined>, host: readonly (string | Secret)[]): void {
  if (!namesHoldKey(catalogue, keys, host)) return;
  const settings = catalogue.setting === "AGENT_CORE_MODEL" ? ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL"] : [catalogue.setting];
  throw new ModelRouteRefusal("model-route-key-shaped", settings, "a route's provider or model id holds a configured model key or host credential");
}

/** The routes that start healthy, and a fixed-field line for each one whose key file could not be read. */
export function healthyAtStart(catalogue: RouteCatalogue, keys: ReadonlyMap<string, HeldKey>, log: (line: Record<string, unknown>) => void): number {
  let healthy = 0;
  for (const route of catalogue.routes.filter((one) => one.enabled)) {
    const key = keys.get(route.id);
    if (key !== undefined && "refusal" in key) log({ event: "token-agent-model-route-unavailable", routeId: route.id, provider: route.model.provider, reason: "route-key-unreadable", keyRefusal: key.refusal });
    else healthy += 1;
  }
  return healthy;
}

export function modelRouteSet(parts: ModelRouteSetParts) {
  const { log } = parts;
  const book: SpendBook & RouteCalls = {
    reserve: (...args) => parts.book().reserve(...args),
    charge: (...args) => parts.book().charge(...args),
    reserveCall: (...args) => parts.book().reserveCall(...args),
    reserveCalls: (...args) => parts.book().reserveCalls(...args),
  };
  let catalogue = parts.catalogue;
  const lives = new Map<string, Live>();
  const ceilings = new Map<string, Ceiling>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  // Set while a reload builds its routes beside the running ones: the key file check waits for the next tick then.
  let staging = false;
  // Read through a call: stop() can land during any await, which narrowing cannot see.
  const halted = (): boolean => stopped;
  const multi = catalogue.setting !== "AGENT_CORE_MODEL";
  const usage = (): UsageSettings => multi ? catalogueUsage(parts.usage, catalogue) : parts.usage;
  const ceilingOf = (live: Live): Ceiling | undefined => [...ceilings.values()].find((one) => one.members.includes(live.route.id));
  /** The key's limit read with a member route's key now: whichever member is ready reads it, so no route owns the ceiling. */
  const readKey = (custody: string): KeyCeilingRead => async (signal) => {
    const member = ceilings.get(custody)?.members.map((id) => lives.get(id)).find((one) => one?.answer !== undefined);
    if (stopped || member?.answer === undefined) return { kind: "failed", outcome: "consumer-refused" };
    return openRouterKeyRead(member.answer.route, parts.fetch)(signal);
  };
  const changed = (ids: Iterable<string>): void => { if (!stopped) parts.changed(new Set(ids)); };

  /** A route built from its definition: ready with its key, or disabled, or key-unavailable with why. */
  const build = (route: CatalogueRoute, key: HeldKey | undefined, plan: ReturnType<typeof routePlans>): Live => {
    const print = JSON.stringify(route);
    const base = { route, print, settings: { ...route.model }, cap: plan.get(route.id)?.cap, others: new Map<string, Dispatch>() };
    if (!route.enabled) return { ...base, state: "disabled" };
    if (key === undefined || "refusal" in key) {
      return { ...base, state: "key-unavailable", keyRefusal: key === undefined ? (route.admin === undefined ? "model-key-file-missing" : "provider-key-missing") : key.refusal, downSince: Date.now() };
    }
    // An administrator's route on an address of its own would dial with no fence at dial time, which is not built yet:
    // it never sends (admin/admin-routes.ts refuses such a route before it is stored; this is the second check).
    if (route.admin !== undefined && route.model.url !== undefined) return { ...base, state: "key-unavailable", keyRefusal: "model-destination-refused", downSince: Date.now() };
    return ready({ ...base, state: "ready" }, key);
  };

  /** The route's dispatch, key file, health and status watch, on the key just read. */
  const ready = (base: Omit<Live, "answer" | "keyFile" | "health" | "unwatch">, key: Settled): Live => {
    const { route } = base;
    const settings: ModelSettings = { ...route.model, credential: key.credential, ...(key.stamp === undefined ? {} : { keyFile: key.stamp }) };
    // An administrator's route sends under its Mastra id but counts under its own route id, and asks for at most its
    // reserved tokens of output (ADR 0079 section 5).
    const answer = dispatches({ model: settings }, parts.team, route.admin === undefined ? {} : { routeId: route.id, maxOutputTokens: route.model.budget?.reservedTokens }).answer;
    const credential = answer.route.credential;
    const keyFile = route.keyFile === undefined || credential === undefined || key.stamp === undefined ? undefined : routeKeyFile(route.id, route.keyFile, credential, key.stamp);
    const probe = routeProbe(route.model, answer.route, parts.env, parts.fetch);
    const health = probe === undefined ? undefined : routeHealth({ routeId: route.id, provider: route.model.provider, probe, refreshKey: keyFile?.refresh, log, changed: () => { changed([]); } });
    const unwatch = health === undefined || credential === undefined ? undefined : watchRouteStatus(credential, (status) => { health.observe(status); });
    return { ...base, state: "ready", settings, answer, keyFile, health, unwatch };
  };

  const teardown = (live: Live | undefined): void => {
    if (live === undefined) return;
    live.unwatch?.();
    live.health?.stop();
    // Retired, not forgotten: the scanner keeps the old key for its protection window (secrets/registered.ts).
    live.keyFile?.release();
  };

  /** A key's ceiling, new: paused until its first read is applied. */
  const makeCeiling = (custody: string, ceilingNano: bigint): KeyCeiling => keyCeiling({ hostCeilingNano: ceilingNano, read: readKey(custody), log, graceMs: parts.keyGraceSeconds * 1000, changed: () => { changed([]); } });

  /** One poll of a ceiling's key: each member's key file first, then the limit read with the key now in use. */
  const poll = async (ceiling: Ceiling): Promise<void> => {
    for (const id of ceiling.members) await routeKeyRefresh({ keyFile: lives.get(id)?.keyFile }).poll();
    if (!halted()) await ceiling.key.refresh();
  };

  type Groups = Map<string, { members: string[]; ceilingNano: bigint }>;
  /**
   * The key ceilings `view`'s ready routes need, one per key custody, its members in no particular order: each route
   * that reads OpenRouter's key limit, under the host's day budget, else every member's own cap together.
   */
  const groupsOf = (view: ReadonlyMap<string, Live>, routePlan: ReturnType<typeof routePlans>): Groups => {
    const groups: Groups = new Map();
    for (const live of view.values()) {
      const planned = routePlan.get(live.route.id)?.key;
      if (live.state !== "ready" || planned?.kind !== "poll") continue;
      const custody = custodyOf(live.route);
      const group = groups.get(custody) ?? { members: [], ceilingNano: 0n };
      group.members.push(live.route.id);
      group.ceilingNano = parts.hostBudget === undefined ? group.ceilingNano + BigInt(planned.ceilingNano) : BigInt(parts.hostBudget);
      groups.set(custody, group);
    }
    return groups;
  };

  /**
   * The ceilings `groups` names, installed: a ceiling seen before keeps its instance and only takes its members and day
   * ceiling; a new one is `made` (a reload's, already read) or made now. Returns the ones whose key must be read: a new
   * one, a changed day ceiling or a ceiling with members again.
   */
  const install = (groups: Groups, made: ReadonlyMap<string, KeyCeiling> = new Map()): Ceiling[] => {
    for (const [custody, ceiling] of ceilings) {
      if (groups.has(custody)) continue;
      ceiling.members = [];
      clearInterval(ceiling.timer);
      ceiling.timer = undefined;
    }
    const read: Ceiling[] = [];
    for (const [custody, group] of groups) {
      let ceiling = ceilings.get(custody);
      if (ceiling === undefined) {
        ceiling = { key: made.get(custody) ?? makeCeiling(custody, group.ceilingNano), members: group.members, ceilingNano: group.ceilingNano };
        ceilings.set(custody, ceiling);
        read.push(ceiling);
      } else {
        if (ceiling.ceilingNano !== group.ceilingNano) ceiling.key.setCeiling(group.ceilingNano);
        if (ceiling.ceilingNano !== group.ceilingNano || ceiling.members.length === 0) read.push(ceiling);
        ceiling.members = group.members;
        ceiling.ceilingNano = group.ceilingNano;
      }
      if (ceiling.timer === undefined && parts.keySeconds !== undefined) {
        const one = ceiling;
        one.timer = setInterval(() => { void poll(one); }, parts.keySeconds * 1000);
        one.timer.unref();
      }
    }
    return read;
  };

  /** The running routes' ceilings installed, then each one that needs it read. A stop ends this at its next step. */
  const placeCeilings = async (routePlan: ReturnType<typeof routePlans>): Promise<void> => {
    if (stopped) return;
    for (const ceiling of install(groupsOf(lives, routePlan))) {
      if (halted()) return;
      await ceiling.key.refresh();
    }
  };

  /** A key-unavailable route ready on `key`, its file's read once admitted; `recovered` logs it once it runs. */
  const revive = (live: Live, routePlan: ReturnType<typeof routePlans>, key: HeldKey | undefined): Live | undefined => {
    if (live.state !== "key-unavailable" || key === undefined || "refusal" in key) return undefined;
    return ready({ route: live.route, print: live.print, state: "ready", settings: live.settings, cap: routePlan.get(live.route.id)?.cap, others: new Map() }, key);
  };
  /** Each key `view`'s routes send with now: a rotated key file's once it is installed, not the key they started with. */
  const runningKeys = (view: ReadonlyMap<string, Live> = lives): HeldKey[] => [...view.values()].flatMap((live) => {
    const held = live.answer?.route.credential ?? live.settings.credential;
    return held === undefined ? [] : [{ credential: currentRouteKey(held) }];
  });
  const host = parts.hostCredentials;
  // The down routes the key file check keeps down because a route's name holds the key their file reads now, each
  // logged once (token-agent-model-route-unavailable, model-route-name-holds-key) until it comes back or a reload lands.
  const heldDown = new Set<string>();
  const holdDown = (live: Live, key: HeldKey): void => {
    if (heldDown.has(live.route.id)) return;
    heldDown.add(live.route.id);
    // The route is named only when its own name holds none of the values compared, so the line never carries one.
    const own = namesHoldKey({ ...catalogue, routes: [live.route] }, [key, ...runningKeys()], host);
    log({ event: "token-agent-model-route-unavailable", ...(own ? {} : { routeId: live.route.id, provider: live.route.model.provider }), reason: "model-route-name-holds-key" });
  };
  /** A route back from key-unavailable, logged with how long it was down. */
  const recovered = (live: Live, reason: "key-file" | "reload"): void => {
    log({ event: "token-agent-model-route-recovered", routeId: live.route.id, provider: live.route.model.provider, reason, downSeconds: Math.round((Date.now() - (live.downSince ?? Date.now())) / 1000) });
  };

  let plan = routePlans(catalogue, parts.hostBudget, parts.keySeconds);
  for (const route of catalogue.routes) lives.set(route.id, build(route, parts.keys.get(route.id), plan));

  /**
   * The key file check: a ready route's rotated key is installed (a stat, and a read only when the file changed), and an
   * unreadable route's file is read again on every check while it is there, so a repair that changes only its mode,
   * which no stamp shows, makes it ready too.
   */
  const check = (): void => {
    if (stopped || staging) return;
    const revived: string[] = [];
    for (const [id, live] of lives) {
      if (live.state === "ready") { routeKeyRefresh({ keyFile: live.keyFile }).check(); continue; }
      if (live.state !== "key-unavailable" || live.route.keyFile === undefined || modelKeyFileStamp(live.route.keyFile) === undefined) continue;
      // A key read now is admitted as at the start: while a route's name holds it, its route stays down.
      const key = readRouteKey(live.route.keyFile);
      if (namesHoldKey(catalogue, [key, ...runningKeys()], host)) { holdDown(live, key); continue; }
      heldDown.delete(id);
      const next = revive(live, plan, key);
      if (next === undefined) continue;
      lives.set(id, next);
      recovered(live, "key-file");
      revived.push(id);
    }
    if (revived.length > 0) void placeCeilings(plan).finally(() => { changed(revived); });
  };

  /** The route an agent's model choice names now: by its id; on the single legacy route, any model on its provider. */
  const lookup = (choice: ModelChoice | undefined): Live | undefined => {
    if (choice === undefined) return multi ? undefined : [...lives.values()][0];
    const id = `${choice.provider}/${choice.id}`;
    const exact = lives.get(id);
    const live = exact ?? (multi ? undefined : [...lives.values()].find((one) => one.route.model.routeClass === undefined && one.route.model.provider === choice.provider));
    if (live === undefined || (choice.address !== undefined && choice.address !== live.route.model.url)) return undefined;
    return live;
  };

  const statusOf = (live: Live): RouteStatus => {
    const { id } = live.route;
    const { provider } = live.route.model;
    if (live.state === "disabled") return { routeId: id, provider, state: "unavailable", reason: "model-route-unavailable" };
    if (live.state === "key-unavailable") return { routeId: id, provider, state: "unavailable", reason: "route-key-unreadable" };
    return routeStatus(id, provider, live.health, ceilingOf(live)?.key);
  };

  /** The book a hold or charge on this route goes through: the route's key ceiling, then its auth gate. */
  const bookOf = (live: Live): SpendBook => {
    const ceiling = ceilingOf(live);
    const keyed = ceiling === undefined ? book : keyCeilingSpend(book, ceiling.key, log);
    return live.health === undefined ? keyed : routeGatedSpend(keyed, live.health);
  };
  const byCap = (cap: RouteCap | undefined): Live | undefined => cap === undefined ? (multi ? undefined : [...lives.values()][0]) : lives.get(cap.id);
  /** Every route the reload just published holds its key again, after the routes it replaced let theirs go. */
  const holdKeys = (): void => { for (const live of lives.values()) live.keyFile?.hold(); };

  return {
    /** Every route's ceilings read once, then the key file check on its timer. */
    async start(): Promise<void> {
      await placeCeilings(plan);
      if (stopped) return;
      timer = setInterval(check, KEY_FILE_CHECK_MS);
      timer.unref();
    },
    /** The routes document's version now. */
    version: (): number => catalogue.version,
    /** The routes document published now: the one every agent runs on, never one a reload is still checking. */
    catalogue: (): RouteCatalogue => catalogue,
    /** Every configured route's state, in the document's order (/healthz, the Agents page). */
    status: (): RouteStatus[] => [...lives.values()].map(statusOf),
    /** Enabled routes' availability and cap for /metrics; intentionally disabled routes are omitted. */
    metrics: (): MetricsRoute[] => [...lives.values()].flatMap((live) => {
      if (live.state === "disabled") return [];
      const current = statusOf(live);
      return [{ routeId: current.routeId, provider: current.provider, state: current.state, cap: live.cap }];
    }),
    /** Atomic OpenRouter total-key balances for ready routes (zero network calls, zero key paths). */
    keyMetrics: (): MetricsKeyBalance[] => {
      const seen = new Map<Ceiling, KeyBalance | undefined>();
      const rows: MetricsKeyBalance[] = [];
      for (const live of lives.values()) {
        if (live.state !== "ready") continue;
        const ceiling = ceilingOf(live);
        if (ceiling === undefined) continue;
        let balance = seen.get(ceiling);
        if (!seen.has(ceiling)) {
          balance = ceiling.key.balance();
          seen.set(ceiling, balance);
        }
        if (balance !== undefined) rows.push({ routeId: live.route.id, provider: live.route.model.provider, remainingNano: balance.remainingNano, limitNano: balance.limitNano });
      }
      return rows;
    },
    /** Every configured route's id, in order. */
    ids: (): string[] => [...lives.keys()],
    /** Each configured route's Engine Setup row (routes.ts setupModelRoute). */
    setup: (): SetupModelRoute[] => [...lives.values()].flatMap((live) => {
      const priced = live.route.prices !== undefined || (!multi && usage().currency === "USD" && usage().prices[live.route.id] !== undefined);
      const row = setupModelRoute(live.settings, live.route.id, priced, parts.hostBudget, statusOf(live));
      return row === undefined ? [] : [row];
    }),
    /** The usage settings with every route's prices and class now (service/usage.ts). */
    usage,
    /** The route id an agent's model choice runs on, for its seat on the Agents page; undefined when it names none. */
    routeIdOf: (choice: ModelChoice | undefined): string | undefined => lookup(choice)?.route.id,
    /** A paused route and a disabled one share a refusal code. Only the published route knows which it is. */
    routeStateOf: (choice: ModelChoice | undefined): "available" | "unavailable" | "disabled" | undefined => {
      const live = lookup(choice);
      return live === undefined ? undefined : live.state === "disabled" ? "disabled" : statusOf(live).state;
    },
    /** Why an agent on this model choice cannot run now: model-route-unavailable or model-route-key-unavailable. */
    refusal(choice: ModelChoice | undefined): "model-route-unavailable" | "model-route-key-unavailable" | undefined {
      const live = lookup(choice);
      if (live === undefined || live.state === "disabled") return "model-route-unavailable";
      return live.state === "key-unavailable" ? "model-route-key-unavailable" : undefined;
    },
    /** Whether the day's budgets can count this choice's calls: priced, or a route that charges nothing. */
    priced(choice: ModelChoice | undefined): boolean {
      const live = lookup(choice);
      if (live === undefined) return false;
      const model = choice === undefined || live.route.model.routeClass !== undefined ? live.route.id : `${choice.provider}/${choice.id}`;
      return routeCounted(live.route.model, usage().currency === "USD" && usage().prices[model] !== undefined);
    },
    /** The cap an agent's hold is taken under: its route's (undefined on the legacy route). */
    capOf: (choice: ModelChoice | undefined): RouteCap | undefined => lookup(choice)?.cap,
    /** The cap a recorded call is charged under, by the route its usage is counted as. */
    capOfModel: (model: string): RouteCap | undefined => lives.get(model)?.cap,
    /** A model call's cost in nano-USD at the prices now; nothing on an unmetered or local route. */
    cost(call: UsageCall): number | undefined {
      const cap = lives.get(call.model)?.cap;
      return cap?.class === "unmetered" || cap?.class === "local" ? 0 : callCost(usage().prices, call);
    },
    /**
     * The host's spend: each hold and charge through its own route's key ceiling and auth gate. A route not ready holds
     * nothing, and neither does a cap a reload has replaced since (capOf gives a route's cap object, kept while the
     * route is unchanged): a hold is only ever taken under the routes running now, for an agent built on them.
     */
    spend: {
      reserve(agentId, agentBudget, amount, cap): Promise<SpendReserve> {
        const live = byCap(cap);
        if (live?.state !== "ready" || live.cap !== cap) return Promise.resolve("spend-unavailable");
        return bookOf(live).reserve(agentId, agentBudget, amount, cap);
      },
      charge(agentId, at, amount, cap): Promise<void> {
        const live = byCap(cap);
        return (live?.state === "ready" ? bookOf(live) : book).charge(agentId, at, amount, cap);
      },
    } satisfies SpendBook,
    /**
     * The model an agent answers with, on its own route alone, each provider request refused once a reload has let
     * the route go, then taking its call under an unmetered route's day call cap (accounting.ts reserveCall). Throws for a route that is not ready, which
     * the refusal above keeps any agent from reaching but a race with a reload.
     */
    modelParts(usageRecorder: UsageRecorder, choice: ModelChoice | undefined) {
      const live = lookup(choice);
      if (live?.state !== "ready" || live.answer === undefined) throw new Error("model-route-unavailable");
      let dispatch = live.answer;
      if (choice !== undefined && live.route.model.routeClass === undefined && choice.id !== live.route.model.id) {
        dispatch = live.others.get(choice.id) ?? dispatches({ model: { ...live.settings, id: choice.id } }, parts.team).answer;
        live.others.set(choice.id, dispatch);
      }
      // The accounting this route sends under now, carried by every call the model makes (accounting.ts CallCharge):
      // a reload while a call runs never re-prices it, and its cost goes on this route's key ceiling, kept per key.
      const { cap } = live;
      const prices = usage().prices;
      const custody = custodyOf(live.route);
      const ceiled = plan.get(live.route.id)?.key.kind === "poll";
      const charge: CallCharge = {
        cap,
        cost: (call) => cap?.class === "unmetered" || cap?.class === "local" ? 0 : callCost(prices, call),
        book: {
          reserve: (...args) => book.reserve(...args),
          charge(agentId, at, amount, chargedCap) {
            const ceiling = ceiled ? ceilings.get(custody) : undefined;
            return (ceiling === undefined ? book : keyCeilingSpend(book, ceiling.key, log)).charge(agentId, at, amount, chargedCap);
          },
        },
      };
      const recorder: UsageRecorder = { ...usageRecorder, record: (call) => { usageRecorder.record(withCharge(call, charge)); } };
      // Each request's calls: its route's own day call cap, and an administrator's route the host's admin day bound too.
      const calls = callRows(cap);
      // Every request first checks that this route is still the one published: an unchanged route keeps its Live
      // across reloads, so a reload that deleted, disabled or replaced it refuses a running answer's next step or
      // retry before anything is sent (ModelCallRefused, failures.ts). An unmetered route's call waits on Postgres,
      // and a reload can let the route go during that wait, so the route is checked again once the call is taken,
      // and a call taken for a route let go is given back unsent.
      const gate: CallGate = async () => {
        if (lives.get(live.route.id) !== live) return undefined;
        if (calls.length === 0) return { end: () => Promise.resolve() };
        const pass = await book.reserveCalls(calls);
        if (pass === undefined || lives.get(live.route.id) === live) return pass;
        await pass.release().catch(() => undefined);
        return undefined;
      };
      return agentModelParts(dispatch, recorder, gate);
    },
    /**
     * A reload of the routes document: checked whole (version, schema, caps) before anything changes, or refused with
     * the catalogue running as it was. An unchanged ready route keeps everything; its key file is read again if it
     * changed and, when down, it is probed at once. The new routes are built beside the running ones and every key's
     * limit is read with them first; only then are they published, all at once, with no wait between. A stop, or
     * `closing`, before that refuses it as `stopping` with nothing published: the running catalogue stays the one before
     * the reload, and the routes it built are let go. Returns the routes whose agents must be rebuilt, started or stopped.
     * `olderVersion` skips only the version order, for the admin-change coordinator putting its last good document back.
     */
    async reload(next: RouteCatalogue, closing: () => boolean = () => false, olderVersion = false, adminKeys: ReadonlyMap<string, HeldKey> = new Map()): Promise<{ outcome: "applied"; version: number; affected: ReadonlySet<string> } | { outcome: "refused"; reason: ReloadRefusal }> {
      const ending = (): boolean => halted() || closing();
      if (ending()) return { outcome: "refused", reason: "stopping" };
      if (next.version < catalogue.version && !olderVersion) return { outcome: "refused", reason: "version-regressed" };
      let nextPlan: ReturnType<typeof routePlans>;
      try { nextPlan = routePlans(next, parts.hostBudget, parts.keySeconds); } catch (error) {
        const reason = reloadRefusals.find((one) => error instanceof Error && error.message === one);
        return { outcome: "refused", reason: reason ?? "invalid" };
      }
      // The staging step. Every key file this reload uses is read here and nowhere after: each changed route's, each
      // unchanged down route's that revival would make ready, and each unchanged ready route's whose file changed since
      // its key was installed. Every read is admitted with the keys the running routes send with now and the host's
      // credentials before anything is built, probed, logged or published. From the admission on, the reload only
      // installs what it read here: build and revive take these reads, a rotated key is installed from `rotated`, and
      // the probe of a down route (RouteHealth.poke) reads no file.
      const read = new Map(next.routes.flatMap((route) => {
        const old = lives.get(route.id);
        const changed = old?.print !== JSON.stringify(route);
        const down = old?.state === "key-unavailable";
        if (!(changed ? route.enabled : down)) return [];
        // An administrator's route takes its provider's sealed key, read when the routes were joined.
        if (route.admin !== undefined) return [[route.id, adminKeys.get(route.id) ?? { refusal: "provider-key-missing" }] as const];
        return route.keyFile !== undefined ? [[route.id, readRouteKey(route.keyFile)] as const] : [];
      }));
      const rotated = new Map(next.routes.flatMap((route) => {
        const old = lives.get(route.id);
        if (old?.print !== JSON.stringify(route) || old.state !== "ready" || old.keyFile === undefined) return [];
        // A file that cannot be read leaves the key in use, as the key file check does.
        let fileRead: StagedKey | undefined;
        try { fileRead = old.keyFile.stage(); } catch { fileRead = undefined; }
        return fileRead === undefined ? [] : [[route.id, fileRead] as const];
      }));
      const staged = new Map<string, Live>();
      const admitted = (): boolean => !namesHoldKey(next, [...read.values(), ...rotated.values(), ...runningKeys(), ...runningKeys(staged)], host);
      if (!admitted()) return { outcome: "refused", reason: "model-route-key-shaped" };
      const affected = new Set<string>();
      // The routes this reload built, let go unless it publishes them; and the down routes it found ready again.
      const made: Live[] = [];
      const back: Live[] = [];
      let published = false;
      staging = true;
      try {
        for (const route of next.routes) {
          const old = lives.get(route.id);
          if (old?.print === JSON.stringify(route)) {
            const revived = revive(old, nextPlan, read.get(route.id));
            if (revived !== undefined) { made.push(revived); back.push(old); affected.add(route.id); }
            staged.set(route.id, revived ?? old);
            continue;
          }
          const built = build(route, read.get(route.id), nextPlan);
          made.push(built);
          staged.set(route.id, built);
          affected.add(route.id);
        }
        for (const id of lives.keys()) if (!staged.has(id)) affected.add(id);
        // An unchanged route keeps its key, health and ceiling; a key its file rotated to, read and admitted above, is
        // installed, and a down route probed now.
        for (const live of staged.values()) {
          if (live.state !== "ready" || affected.has(live.route.id)) continue;
          const key = rotated.get(live.route.id);
          if (key !== undefined) live.keyFile?.install(key);
          live.health?.poke();
        }
        // Every key's limit read with the routes about to run, changing nothing yet; a new key's ceiling is made now
        // and installed only with them.
        const groups = groupsOf(staged, nextPlan);
        const fresh = new Map<string, KeyCeiling>();
        const reads = new Map<string, KeyReadResult>();
        for (const [custody, group] of groups) {
          if (ending()) break;
          if (!ceilings.has(custody)) fresh.set(custody, makeCeiling(custody, group.ceilingNano));
          const member = group.members.map((id) => staged.get(id)).find((one) => one?.answer !== undefined);
          reads.set(custody, member?.answer === undefined ? { kind: "failed", outcome: "consumer-refused" } : await readKeyLimit(openRouterKeyRead(member.answer.route, parts.fetch)));
        }
        // A stop while the keys were read: nothing is published, and the routes running stay those before the reload.
        if (ending()) return { outcome: "refused", reason: "stopping" };
        // The final admission, with nothing awaited between it and publication: a key a timer installed while the key
        // limits were read (the ceiling's poll, a down route's probe) is compared too.
        if (!admitted()) return { outcome: "refused", reason: "model-route-key-shaped" };
        // Published at once, with no wait: the routes, the catalogue and its plan, the ceilings and their reads.
        for (const [id, live] of lives) if (staged.get(id) !== live) teardown(live);
        lives.clear();
        for (const [id, live] of staged) lives.set(id, live);
        holdKeys();
        catalogue = next;
        plan = nextPlan;
        published = true;
        heldDown.clear();
        for (const live of back) recovered(live, "reload");
        for (const live of made) if (live.state === "key-unavailable") log({ event: "token-agent-model-route-unavailable", routeId: live.route.id, provider: live.route.model.provider, reason: "route-key-unreadable", keyRefusal: live.keyRefusal });
        // Every key was read above, so the ceilings install without another read.
        install(groups, fresh);
        for (const [custody, result] of reads) ceilings.get(custody)?.key.apply(result);
        return { outcome: "applied", version: next.version, affected };
      } finally {
        staging = false;
        if (!published) {
          for (const live of made) teardown(live);
          // A built route may share a running route's key: the running routes hold theirs again, unless stopped.
          if (!halted()) holdKeys();
        }
      }
    },
    /**
     * Whether a reload of `next` would pass its first admission now: every enabled route's key file in it read, none
     * installed or registered, and compared with the keys the running routes send with and the host's credentials. The
     * admin-change coordinator asks before it commits a routes document (admin/engine-documents.ts), so a document whose
     * route name holds one is refused with nothing committed. The reload that publishes it still runs both admissions.
     */
    admits(next: RouteCatalogue): boolean {
      const read = next.routes.flatMap((route) => route.enabled && route.keyFile !== undefined ? [readRouteKey(route.keyFile)] : []);
      return !namesHoldKey(next, [...read, ...runningKeys()], host);
    },
    /** The single route's reload: its key file read again if it changed, a down route probed, its key limit read now. */
    async refresh(): Promise<void> {
      for (const live of lives.values()) {
        if (halted()) return;
        if (live.state !== "ready") continue;
        await routeKeyRefresh({ keyFile: live.keyFile, health: live.health, key: ceilingOf(live)?.key }).reload();
      }
    },
    /** Stops every timer, probe and watch, and retires every key from the scanner. */
    stop(): void {
      stopped = true;
      clearInterval(timer);
      for (const ceiling of ceilings.values()) { clearInterval(ceiling.timer); ceiling.timer = undefined; }
      for (const live of lives.values()) teardown(live);
    },
    /** Whether the set has stopped: then it refuses reloads and starts nothing. */
    stopped: (): boolean => stopped,
  };
}

export type ModelRouteSet = ReturnType<typeof modelRouteSet>;

/**
 * The agents a published route change must rebuild: those on a route it changed, and those whose model the published
 * routes no longer resolve (a deleted route), so no agent keeps a generation built on a route that is gone.
 */
export function routeChangeReaches(routeIdOf: (choice: ModelChoice | undefined) => string | undefined, affected: ReadonlySet<string>): (entry: HostEntry) => boolean {
  return (entry) => { const id = routeIdOf(entry.profile?.model); return id === undefined || affected.has(id); };
}

/**
 * What one routes reload did: applied, with the document's version and the count of routes it changed when the host has
 * a routes document (a single route's reload reads its key again and has neither), or refused whole with a fixed reason.
 */
/** How many routes an administrator's document holds; zero for anything else. */
const adminRoutes = (payload: unknown): number => {
  const routes = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>)["routes"] : undefined;
  return Array.isArray(routes) ? routes.length : 0;
};

export type RoutesReloadOutcome =
  | { outcome: "applied"; version?: number | undefined; changed?: number | undefined }
  | { outcome: "refused"; reason: RoutesRefusal };

/** A routes reload's fixed refusal reason. */
export type RoutesRefusal = ReloadRefusal | ModelRouteRefusal["reason"];

/**
 * The host's routes reloads (SIGHUP and the signed POST /reload, main.ts), one at a time: the document read and checked
 * whole, applied to the route set, then to the agents of the routes it changed (`apply`). Once the host is closing
 * (`closing`: a stop, or the ownership lost), a reload is refused with `stopping` until the route set publishes the new
 * routes, so `stopping` always means the routes running are those before it. A stop that comes after they were
 * published applies nothing to the agents: the reload is still applied to the routes, and the agents' side is left to
 * the stop. `idle` settles once none is running.
 */
export function routesReloader(parts: {
  routes: ModelRouteSet;
  source?: RoutesSource | undefined;
  /** How many routes the operator's file may list. 32 when unset. */
  maxRoutes?: number | undefined;
  /** The page's route cap. A reload that lists more is refused and the running set stays. */
  peerRouteCap?: (() => number | undefined) | undefined;
  /** The offline profile as the start read it (config.ts offline): a public route is refused as `invalid`. */
  offline: boolean;
  /**
   * The administrator's routes (admin/admin-routes.ts), joined onto every reload: the published `routes.admin`
   * document, the published routes file document, and the join, which reads each provider's sealed key. Absent in
   * file-only mode, where the catalogue is the file's alone.
   */
  admin?: {
    current(): unknown;
    file(): unknown;
    join(payload: unknown): Promise<{ readonly routes: readonly CatalogueRoute[]; readonly keys: ReadonlyMap<string, HeldKey> }>;
  } | undefined;
  apply(affected: ReadonlySet<string>): Promise<void>;
  closing(): boolean;
  log(line: Record<string, unknown>): void;
}) {
  let running: Promise<unknown> = Promise.resolve();
  /** A document refused before the coordinator commits it, logged as the refused reload it would have been. */
  const refusedBefore = (via: "signal" | "request", reason: RoutesRefusal): RoutesRefusal => {
    parts.log({ event: "token-agent-model-routes-reload", via, outcome: "refused", reason });
    return reason;
  };
  /** One reload; `document`, when given, is the routes document to apply in place of a fresh read of the source. */
  const once = async (via: "signal" | "request", document?: { readonly raw: unknown; readonly olderVersion: boolean }, adminPayload?: { readonly payload: unknown }): Promise<RoutesReloadOutcome> => {
    const refused = (reason: Extract<RoutesReloadOutcome, { outcome: "refused" }>["reason"]): RoutesReloadOutcome => {
      if (parts.source !== undefined) parts.log({ event: "token-agent-model-routes-reload", via, outcome: "refused", reason });
      return { outcome: "refused", reason };
    };
    if (parts.closing() || parts.routes.stopped()) return refused("stopping");
    if (parts.source === undefined) {
      // The administrator's routes join a routes document; a single route has none to join (ADR 0079 section 8).
      if (adminPayload !== undefined && (parts.admin === undefined || adminRoutes(adminPayload.payload) > 0)) return refused("routes-document-required");
      await parts.routes.refresh();
      return { outcome: "applied" };
    }
    let next: RouteCatalogue;
    try { next = parseModelRoutes(document === undefined ? parts.source.read() : document.raw, parts.source.setting, parts.maxRoutes); } catch (error) { return refused(error instanceof ModelRouteRefusal ? error.reason : "invalid"); }
    const peerCap = parts.peerRouteCap?.();
    if (peerCap !== undefined && next.routes.length > peerCap) return refused("peer-route-cap");
    // The administrator's routes joined after the file's, each with its provider's key; the file's routes and the admin
    // routes together stay within the host's route limit. Their ids never meet the file's (`@<provider id>/...`).
    let adminKeys: ReadonlyMap<string, HeldKey> = new Map();
    if (parts.admin !== undefined) {
      let joined: Awaited<ReturnType<NonNullable<typeof parts.admin>["join"]>>;
      try { joined = await parts.admin.join(adminPayload === undefined ? parts.admin.current() : adminPayload.payload); } catch { return refused("invalid"); }
      next = { ...next, routes: [...next.routes, ...joined.routes] };
      adminKeys = joined.keys;
      if (next.routes.length > (parts.maxRoutes ?? 32)) return refused("route-limit");
    }
    // The offline profile holds on reload too, as the start decided it (offline.ts).
    try { refuseOfflineRoutes(next, parts.offline); } catch { return refused("invalid"); }
    const outcome = await parts.routes.reload(next, () => parts.closing(), document?.olderVersion === true, adminKeys);
    if (outcome.outcome === "refused") return refused(outcome.reason);
    parts.log({ event: "token-agent-model-routes-reload", via, outcome: "applied", version: outcome.version, changed: outcome.affected.size });
    // Published: a stop since then starts or rebuilds no agent for it.
    if (!parts.closing()) await parts.apply(outcome.affected);
    return { outcome: "applied", version: outcome.version, changed: outcome.affected.size };
  };
  return {
    reload(via: "signal" | "request"): Promise<RoutesReloadOutcome> {
      const run = running.then(() => once(via));
      running = run.catch(() => undefined);
      return run;
    },
    /**
     * The same reload with a routes document already read, which the admin-change coordinator hands over (admin/engine-
     * documents.ts): parsed, checked and applied whole or refused whole exactly as a fresh read would be, except that
     * `olderVersion` (the coordinator putting its last good document back) skips the version order and nothing else.
     */
    reloadDocument(raw: unknown, via: "signal" | "request", options: { readonly olderVersion?: boolean } = {}): Promise<RoutesReloadOutcome> {
      const run = running.then(() => once(via, { raw, olderVersion: options.olderVersion === true }));
      running = run.catch(() => undefined);
      return run;
    },
    /**
     * A `routes.admin` publish (admin/admin-routes.ts): the published routes file document joined with `payload`, the
     * administrator's routes about to be published, and applied whole or refused whole as any reload, so the running
     * routes stay as they were on a refusal. `olderVersion` is the coordinator putting its last good document back.
     */
    reloadAdmin(payload: unknown, options: { readonly olderVersion?: boolean } = {}): Promise<RoutesReloadOutcome> {
      const run = running.then(() => once("request", parts.source === undefined ? undefined : { raw: parts.admin?.file(), olderVersion: options.olderVersion === true }, { payload }));
      running = run.catch(() => undefined);
      return run;
    },
    /**
     * A routes document checked before the admin-change coordinator commits it: parsed as its reload parses it, then
     * its route names admitted by the route set (`admits`). Returns the refusal's fixed reason, the parser's own
     * (`invalid` when it gives none) or `model-route-key-shaped`, logged as a refused reload, or undefined when both
     * pass. A document that cannot parse can never publish, and its names cannot be compared, so it is refused here
     * rather than stored and held.
     */
    admission(raw: unknown, via: "signal" | "request"): RoutesRefusal | undefined {
      if (parts.source === undefined) return undefined;
      let next: RouteCatalogue;
      try { next = parseModelRoutes(raw, parts.source.setting, parts.maxRoutes); } catch (error) {
        return refusedBefore(via, error instanceof ModelRouteRefusal ? error.reason : "invalid");
      }
      // Refused here too, so the coordinator never stores a public route on an offline engine.
      try { refuseOfflineRoutes(next, parts.offline); } catch { return refusedBefore(via, "invalid"); }
      return parts.routes.admits(next) ? undefined : refusedBefore(via, "model-route-key-shaped");
    },
    /** Settles once no reload is running: the host's end waits for it before its last cleanup. */
    idle: (): Promise<void> => running.then(() => undefined),
  };
}
