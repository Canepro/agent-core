import { modelKeyFileStamp, type ModelKeyFileStamp, readModelKeyFile, sameModelKeyFile } from "../consumers/model-key-file.ts";
import { replaceRouteKey } from "../consumers/model.ts";
import { registerDerived, releaseDerived } from "../secrets/registered.ts";
import type { Secret } from "../secrets/types.ts";

// Whether the host's model route still takes its key (R2). A model call the provider answers 401 marks the route
// unavailable at once; a 403, which providers also send for moderation, region or edge blocks, marks it only when the
// route's unpaid probe (model-destinations.ts unpaidProbeUrl) answers 401 or 403 too, and otherwise refuses only that
// one call. A 402, a 429 and the local day caps never reach this: they keep their own paths (accounting.ts,
// key-ceiling.ts). While the route is unavailable, every new turn hears that the agent is unavailable before any
// model call (routes.ts routeGatedSpend), and the probe runs again after 30, 60, 120, 240 and then every 300 seconds,
// each within 10 percent either way, spending no model call. Before each probe a key file that changed or was
// unreadable is read again (routeKeyFile). A 200 makes the route available again; a reload of the registry probes at
// once. Each change logs one fixed-field line and asks for a page report.

export type RouteState = "available" | "unavailable";
/**
 * Why a route is unavailable: its key refused (route-auth-failed, below), its key file unreadable (route-key-unreadable,
 * model-routes.ts), or the OpenRouter key ceiling pausing every answer or the route turned off
 * (model-route-unavailable, key-ceiling.ts, model-catalogue.ts `enabled`).
 */
export type RouteDownReason = "route-auth-failed" | "route-key-unreadable" | "model-route-unavailable";
/** One route as /healthz (host.ts hostHealth) and the Agents page (page-report.ts) show it. */
export interface RouteStatus { routeId: string; provider: string; state: RouteState; reason?: RouteDownReason }

/** The probe's waits in milliseconds, before jitter; the last repeats. */
export const probeBackoffMs = [30_000, 60_000, 120_000, 240_000, 300_000] as const;

export interface RouteHealthParts {
  routeId: string;
  provider: string;
  /** The unpaid probe's HTTP status; a throw is no answer. */
  probe: () => Promise<number>;
  /** Reads the route's key file again when it changed or was unreadable; a throw leaves the old key in place. */
  refreshKey?: (() => void) | undefined;
  log: (line: Record<string, unknown>) => void;
  /** Called after each change of state, so the page hears it now. */
  changed: () => void;
}

export interface RouteHealth {
  status(): RouteStatus;
  available(): boolean;
  /** A model call's 401 or 403 (consumers/model.ts watchRouteStatus); any other status is ignored. */
  observe(status: number): void;
  /** A reload: an unavailable route probes now, with the backoff reset, on the key the reload installed; no file read. */
  poke(): void;
  stop(): void;
}

export function routeHealth(parts: RouteHealthParts): RouteHealth {
  const { routeId, provider, log } = parts;
  let down: number | undefined;
  let attempt = 0;
  let timer: NodeJS.Timeout | undefined;
  let confirming = false;
  let recovering = false;
  let stopped = false;
  /** When the route went down, read afresh after any wait: undefined once it is up again or the health stopped. */
  const downSince = (): number | undefined => stopped ? undefined : down;
  const answer = async (): Promise<number | undefined> => { try { return await parts.probe(); } catch { return undefined; } };
  const schedule = (): void => {
    if (stopped || down === undefined) return;
    const wait = probeBackoffMs[Math.min(attempt, probeBackoffMs.length - 1)] ?? 300_000;
    attempt += 1;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void recover("probe-ok"); }, Math.round(wait * (0.9 + Math.random() * 0.2)));
    timer.unref();
  };
  const markDown = (status: 401 | 403): void => {
    if (stopped || down !== undefined) return;
    down = Date.now();
    attempt = 0;
    log({ event: "token-agent-model-route-unavailable", routeId, provider, reason: "route-auth-failed", statusClass: `status-${String(status)}` });
    parts.changed();
    schedule();
  };
  const recover = async (reason: "probe-ok" | "reload"): Promise<void> => {
    if (stopped || down === undefined || recovering) return;
    recovering = true;
    try {
      // The backoff's probe reads a changed key file first. A reload's does not: the reload read and admitted every key
      // file before it began (model-routes.ts), and a read here would come after that admission.
      if (reason === "probe-ok") try { parts.refreshKey?.(); } catch { /* the old key stays; the probe says whether it still works */ }
      const status = await answer();
      const since = downSince();
      if (since === undefined) return;
      if (status !== 200) { schedule(); return; }
      const downSeconds = Math.round((Date.now() - since) / 1000);
      down = undefined;
      clearTimeout(timer);
      timer = undefined;
      log({ event: "token-agent-model-route-recovered", routeId, provider, reason, downSeconds });
      parts.changed();
    } finally { recovering = false; }
  };
  return {
    status: () => ({ routeId, provider, state: down === undefined ? "available" : "unavailable", ...(down === undefined ? {} : { reason: "route-auth-failed" as const }) }),
    available: () => down === undefined,
    observe(status) {
      if (status === 401) { markDown(401); return; }
      if (status !== 403 || down !== undefined || confirming) return;
      confirming = true;
      void answer().then((probed) => { if (probed === 401 || probed === 403) markDown(403); }).finally(() => { confirming = false; });
    },
    poke() {
      if (stopped || down === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      attempt = 0;
      void recover("reload");
    },
    stop() { stopped = true; clearTimeout(timer); },
  };
}

/** A key file's read, taken apart from installing it: a reload admits it first (model-routes.ts). */
export interface StagedKey { readonly credential: Secret; readonly stamp: ModelKeyFileStamp }

/**
 * The route's key file (AGENT_CORE_MODEL_API_KEY_FILE) kept current: `refresh` reads it again only when its stamp
 * changed or the last read failed, registers the new key with the scanner (`model-route:<routeId>`) before the route
 * sends it, and retires the one it replaces, which stays redacted for the scanner's protection window. `stage` is the
 * read alone (nothing when the file is unchanged; a throw when it cannot be read) and `install` the rest, so a reload
 * reads every file before it admits route names and installs only what it read. `release` retires the key in use at
 * shutdown.
 */
export function routeKeyFile(routeId: string, path: string, credential: Secret, stamp: ModelKeyFileStamp) {
  const owner = `model-route:${routeId}`;
  let current = credential;
  let seen: ModelKeyFileStamp | undefined = stamp;
  registerDerived(owner, credential);
  const stage = (): StagedKey | undefined => {
    const now = modelKeyFileStamp(path);
    if (now !== undefined && sameModelKeyFile(now, seen)) return undefined;
    // Read again on the next check until a read is installed.
    seen = undefined;
    return readModelKeyFile(path);
  };
  const install = (read: StagedKey): void => {
    // Retired first, then the new key held: the scanner keeps the old value for its window, and a file touched
    // with the same key keeps that value held.
    releaseDerived(owner, current);
    registerDerived(owner, read.credential);
    replaceRouteKey(credential, read.credential);
    current = read.credential;
    seen = read.stamp;
  };
  return {
    stage,
    install,
    refresh: (): void => {
      const read = stage();
      if (read !== undefined) install(read);
    },
    release: (): void => { releaseDerived(owner, current); },
    /**
     * Holds the key in use again. A route built by a reload holds its key before the route it replaces lets the same
     * value go, so a reload publishes the replaced routes' release first and then holds every route it keeps (model-routes.ts).
     */
    hold: (): void => { registerDerived(owner, current); },
  };
}

/**
 * The route's one state for /healthz and the Agents page: unavailable while its key is refused (route health), else
 * while the OpenRouter key ceiling pauses every answer (key-ceiling.ts), else available.
 */
export function routeStatus(routeId: string, provider: string, health: Pick<RouteHealth, "status"> | undefined, key: { paused(): unknown } | undefined): RouteStatus {
  const now = health?.status();
  if (now?.state === "unavailable") return now;
  if (key?.paused() !== undefined) return { routeId, provider, state: "unavailable", reason: "model-route-unavailable" };
  return { routeId, provider, state: "available" };
}

/**
 * The route's key kept current without a model call (R2, R3): the key ceiling's timer, the host's key file check
 * (model-routes.ts, every KEY_FILE_CHECK_MS on every key-file route, with or without a key ceiling: a stat, then a
 * read only when the file changed) and a reload (SIGHUP or a signed POST /reload) each read a changed key file first,
 * whether or not the route is marked unavailable. So a key replaced while the route is healthy, such as a Kubernetes
 * Secret an ExternalSecret refreshed with no reload signal, or while OpenRouter's key read is paused, is installed
 * (consumers/model.ts currentKey) before the next model call, key read or probe. A reload also probes an unavailable
 * route at once (RouteHealth.poke) and reads the key's limit again, so a paused ceiling resumes on the new key with no
 * restart. A file that cannot be read leaves the key in use.
 */
export function routeKeyRefresh(parts: { keyFile?: { refresh(): void } | undefined; health?: Pick<RouteHealth, "poke"> | undefined; key?: { refresh(): Promise<void> } | undefined }) {
  const reread = (): void => { try { parts.keyFile?.refresh(); } catch { /* the old key stays; the next read tries again */ } };
  return {
    /** The key ceiling's timer: the file, then the key's limit read with the key now in use. */
    async poll(): Promise<void> { reread(); await parts.key?.refresh(); },
    /** The key file check: a stat, and a read only when the file changed; no model call and nothing sent. */
    check(): void { reread(); },
    /** A reload: the file, a probe of an unavailable route, and the key's limit at once. */
    async reload(): Promise<void> { reread(); parts.health?.poke(); await parts.key?.refresh(); },
  };
}
