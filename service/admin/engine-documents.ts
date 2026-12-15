import { isDeepStrictEqual } from "node:util";
import { votesRetentionRange } from "../config.ts";
import type { RoutesReloadReply } from "../token-agent/ingress.ts";
import type { RoutesRefusal, RoutesReloadOutcome } from "../token-agent/model-routes.ts";
import { type ChangeCaller, ChangeRefused, type Coordinator, type CoordinatorHealth, type DocumentSpec, type PublishOutcome } from "./coordinator.ts";

// The engine's settings documents as they reach the admin-change coordinator today (decision 602). In an admin mode
// (`hybrid` or `postgres-primary`) every settings change the engine can make while it runs goes through the
// coordinator: the model routes document, on SIGHUP and on a signed POST /reload, and at start. The other paths have no
// runtime change today, so they have no document here yet:
//
// - the registry (the operator's file or the Agents page) holds page-owned agent records, which are no admin document
//   (design section 4), and its host block cannot change while the engine runs (host.ts refuses `host-settings-changed`);
//   host.budgets and host.slots become documents with their appliers in S7;
// - connectors, connector actions, peers and built-in tools are read once at start, from files and settings; S5 and
//   S7 add their documents and appliers;
// - the vote retention (host.votes_retention) is imported once from AGENT_CORE_VOTES_RETENTION_DAYS and from then on
//   set through PUT /v1/admin/quality/retention;
// - a single route (no routes document) has no document to change: SIGHUP only reads its key file again.

export const ROUTES_DOCUMENT = "routes";
export const VOTES_RETENTION_DOCUMENT = "host.votes_retention";

/** A reconcile from the operator's own files. */
export const fileCaller: ChangeCaller = { class: "file", by: { kind: "bootstrap", id: "engine" }, surface: "bootstrap" };

interface RoutesReloads {
  reloadDocument(raw: unknown, via: "signal" | "request", options?: { readonly olderVersion?: boolean }): Promise<RoutesReloadOutcome>;
  admission(raw: unknown, via: "signal" | "request"): RoutesRefusal | undefined;
}
interface RoutesContext { readonly via: "signal" | "request"; reply?: RoutesReloadOutcome }

/**
 * The routes document. Prepare passes the document through unchanged, a JSON object only: the routes parser and its
 * refusals (model-catalogue.ts parseModelRoutes, the peer route cap, version order, key reads) still run in the reload
 * this document publishes to, which applies it whole or refuses it whole and leaves the running routes as they were.
 * So a file whose value that reload refuses is committed, held as `publish-refused`, and the last good routes keep
 * serving. Two refusals come before the commit instead (routesThroughCoordinator): a document the routes parser refuses,
 * and a route name that holds a model key or host credential. S6 moves the parser into Prepare. `running` is the
 * document the engine loaded at start, before the coordinator existed; a publish of the document that already runs
 * reloads nothing. What runs is remembered only once a reload applies: a reload that throws after the routes went live
 * (its agents' apply) leaves it unknown, so putting the good document back reloads it for real. The coordinator's own
 * republish of its good document skips only the version order, since the document it replaces may carry a higher
 * version.
 */
export function routesDocumentSpec(reloads: RoutesReloads, running: unknown): DocumentSpec {
  let applied = running;
  return {
    name: ROUTES_DOCUMENT, kind: "routes", namespace: "route", key: "document",
    prepare: (payload) => typeof payload === "object" && payload !== null && !Array.isArray(payload) ? { ok: true, payload } : { ok: false, code: "invalid" },
    publish: async (snapshot) => {
      if (applied !== undefined && isDeepStrictEqual(snapshot.payload, applied)) return { outcome: "applied" };
      const context = snapshot.context as RoutesContext | undefined;
      applied = undefined;
      const outcome = await reloads.reloadDocument(snapshot.payload, context?.via ?? "signal", { olderVersion: snapshot.restoresGood });
      if (context !== undefined) context.reply = outcome;
      if (outcome.outcome === "refused") return { outcome: "refused", code: outcome.reason };
      applied = snapshot.payload;
      return { outcome: "applied" };
    },
  };
}

/**
 * The vote retention, `{ days, maxDays, minDays? }`: how long votes are kept, and triage rows seven days more (ADR
 * 0078), with the operator's bounds on a chat admin's change (`retentionRefusal`): the ceiling `maxDays`, first the
 * imported value, and the optional floor `minDays`, off by default. Its applier sets the retention every vote log and
 * both sweepers read at their next use, so a shorter one is swept within the hour. In an admin mode the setting is
 * imported once (`importVotesRetention`); after that the database holds it.
 */
export function votesRetentionDocumentSpec(apply: (days: number) => void): DocumentSpec {
  const inRange = (value: unknown): value is number =>
    Number.isSafeInteger(value) && (value as number) >= votesRetentionRange.min && (value as number) <= votesRetentionRange.max;
  const valid = (payload: unknown): payload is { days: number; maxDays: number; minDays?: number } => {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
    const { days, maxDays, minDays, ...rest } = payload as Record<string, unknown>;
    return Object.keys(rest).length === 0 && inRange(days) && inRange(maxDays)
      && (minDays === undefined || (inRange(minDays) && minDays <= maxDays));
  };
  return {
    name: VOTES_RETENTION_DOCUMENT, kind: "host.votes_retention", namespace: "host", key: "votes_retention",
    prepare: (payload) => valid(payload) ? { ok: true, payload } : { ok: false, code: "invalid-body", fields: ["days", "maxDays", "minDays"] },
    publish: (snapshot) => {
      if (!valid(snapshot.payload)) return Promise.resolve<PublishOutcome>({ outcome: "refused", code: "invalid" });
      apply(snapshot.payload.days);
      return Promise.resolve<PublishOutcome>({ outcome: "applied" });
    },
  };
}

/** The first start in an admin mode stores the setting's retention as the value and its ceiling; a stored one stays. */
export function importVotesRetention(coordinator: Coordinator, days: number): Promise<unknown> {
  return coordinator.change({ document: VOTES_RETENTION_DOCUMENT, next: (current) => current ?? { days, maxDays: days }, caller: fileCaller, action: "votes-retention-import" });
}

/**
 * The routes part of SIGHUP and POST /reload through the coordinator: the source read inside its queue, committed,
 * then published to the reload. A source that cannot be read is refused as `invalid`, as before; the same
 * document as runs now is no settings change, and only reads the key files again and probes a down route, as before.
 * In `hybrid` and `postgres-primary` modes a routes change on SIGHUP, an emergency route disable included, therefore
 * needs the database: while Postgres cannot be written it is refused `unavailable` and the running routes stay. The
 * owner lock bounds how long that lasts (ADR 0050); file-only mode reloads without it.
 *
 * The builder checks the document before the coordinator commits (routesReloader's `admission`): it is parsed as the
 * reload parses it, then each enabled route's key file is read and the names are compared with those keys, the running
 * routes' keys and the host's credentials, as the reload's first admission does (model-routes.ts). A document that
 * does not parse is refused with the parser's reason, since it can never publish and its names cannot be compared, and
 * a match is refused `model-route-key-shaped`. Either way no revision is written, so a value that must not reach
 * /healthz, the page report or /metrics is not stored, held or published later by a restart or a resolve. The refusal
 * is audited, logged (`admin-mutation` and `token-agent-model-routes-reload`, codes only), answered on POST /reload, and
 * kept for /healthz (`refusals`) until the next file read passes the builder, so it is as visible as the hold it
 * replaces. A key that changes between this check and the reload's own admissions is still refused there; the committed
 * revision is then held `publish-refused` and never marked good, and every later publish of it (a resolve's retry, a
 * restart's recovery) runs that reload and its two admissions again.
 */
export function routesThroughCoordinator(coordinator: Coordinator, read: () => unknown, reloads: RoutesReloads) {
  /** The last file read the builder refused, until a later one passes it. */
  let refused: string | undefined;
  return {
    async reload(via: "signal" | "request", action = via === "signal" ? "routes-reload-signal" : "routes-reload-request"): Promise<RoutesReloadReply> {
      const context: RoutesContext = { via };
      const next = (): unknown => {
        let raw: unknown;
        try { raw = read(); } catch { refused = "invalid"; throw new ChangeRefused("invalid", 400, { audited: true }); }
        refused = reloads.admission(raw, via);
        if (refused !== undefined) throw new ChangeRefused(refused, 400, { audited: true });
        return raw;
      };
      let result: Awaited<ReturnType<Coordinator["change"]>>;
      try { result = await coordinator.change({ document: ROUTES_DOCUMENT, next, caller: fileCaller, action, context }); } catch { return { outcome: "refused", reason: "unavailable" }; }
      if (result.ok) return result.applied ? context.reply ?? { outcome: "applied" } : reloads.reloadDocument(coordinator.current(ROUTES_DOCUMENT), via);
      if (context.reply?.outcome === "refused") return { outcome: "refused", reason: context.reply.reason };
      return { outcome: "refused", reason: result.code === "admin-publish-failed" ? "unavailable" : result.code };
    },
    /** The routes document's refusal before a commit, for /healthz (withAdminHealth), while it is the latest. */
    refusals: (): { document: string; reason: string }[] => refused === undefined ? [] : [{ document: ROUTES_DOCUMENT, reason: refused }],
  };
}

/**
 * The engine's stop for a stopped settings document (decision 612), the coordinator's `onStop` and `onResume`. The
 * routes document covers every agent this host runs, so while it is stopped `refusing()` is true and the token host
 * refuses each new question `settings-held` with the plain unavailable notice; answers already running finish. Only the
 * coordinator lifts it, when the document publishes again through `POST /state/resolve` or an operator reconcile that
 * succeeds. S6 narrows this to the agents a document covers.
 */
export function documentStops(): { onStop: (document: string) => void; onResume: (document: string) => void; refusing: () => boolean } {
  const stopped = new Set<string>();
  return {
    onStop: (document) => { stopped.add(document); },
    onResume: (document) => { stopped.delete(document); },
    refusing: () => stopped.has(ROUTES_DOCUMENT),
  };
}

interface AgentHold { agentId: string; reason: string }
interface AdminHealth { held: { document: string; reason: string }[]; refused?: { document: string; reason: string }[]; agents?: { held: AgentHold[]; retiring: AgentHold[] } }

/**
 * /healthz with the coordinator's holds, and the agents the owner resolver holds or whose retirement waits (an admin
 * agent with a sealed token that cannot be opened, a file entry on an admin agent's id or bot, `token-shared`): each held document by name and fixed reason, the host `degraded` while one
 * is held (its last good settings still serve), and 503 once a held document's good revision could not be published again.
 * A reconcile refused before its commit (`refused`, routesThroughCoordinator's `refusals`) is reported the same way as a
 * hold that is not stopped: degraded, with the document and its fixed reason, while its last good settings serve.
 */
export function withAdminHealth<B extends object>(now: { readonly status: number; readonly body: B }, health: CoordinatorHealth | undefined, refused: readonly { document: string; reason: string }[] = [], agents: { held: AgentHold[]; retiring: AgentHold[] } = { held: [], retiring: [] }): { status: number; body: B | (B & { status: "degraded"; admin: AdminHealth }) } {
  const held = health?.held ?? [];
  const agentsOut = agents.held.length + agents.retiring.length > 0;
  if (held.length === 0 && refused.length === 0 && !agentsOut) return now;
  const admin: AdminHealth = { held: held.map(({ document, reason }) => ({ document, reason })), ...(refused.length === 0 ? {} : { refused: [...refused] }), ...(agentsOut ? { agents } : {}) };
  return { status: held.some((one) => one.stopped) ? 503 : now.status, body: { ...now.body, status: "degraded", admin } };
}
