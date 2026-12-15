import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AdminAppKey, bearerDigest, mintedTokenBody } from "../consumers/admin-token.ts";
import { seal } from "../secrets/types.ts";
import { votesRetentionRange } from "../config.ts";
import { classifyError } from "../failures.ts";
import type { RouteCatalogue } from "../model-catalogue.ts";
import type { agentOffer } from "../token-agent/page-report.ts";
import type { RelayRoleLookup } from "../token-agent/relay-roles.ts";
import type { HostWarning } from "../token-agent/room-warnings.ts";
import { changeRooms, refuseLockedRooms, ROOM_CEILING, roomDocument, roomLimitInput } from "./room-ceiling.ts";
import type { Queryable } from "../token-agent/state.ts";
import { type AdminBodyAad, adminBodyEncodingHeader, adminSealedBodyVersion, canonicalAdminString, canonicalQuery, relayAdministrator } from "../token-agent/wire.ts";
import { containsSecretShape } from "../tools/secret-shapes.ts";
import { lessonScopes, type LessonsStore, validateLessonText } from "../lessons.ts";
import { listVotes, triageInputSchema, writeTriage } from "../vote-triage.ts";
import { type ChangeCaller, type Class2Condition, type Coordinator, ChangeRefused, type SequenceResult } from "./coordinator.ts";
import { type DestinationFence, destinationAdmitted } from "./destination.ts";
import type { modelLists } from "./model-list.ts";
import { type AdminRouteSettings, adminRouteSchema, selectionChoices, selectionDiff, selectionFigures, selectionParts, selectionSchema } from "./admin-routes.ts";
import { adminRoutesOf, checkedEntry, destinationDigest, eraseProviderKeys, keyState, type KeyCustody, type ProviderEntry, providerIdPattern, ROUTES_ADMIN_DOCUMENT, sealProviderKey, slotIdOf, withoutProvider, withProvider } from "./providers.ts";
import type { AdminAgents } from "./agent-documents.ts";
import type { TokenInput } from "./agent-token.ts";
import { VOTES_RETENTION_DOCUMENT } from "./engine-documents.ts";
import { ConnectorRefusal, zone } from "../connectors/registry.ts";
import { type ConnectorKindsSource, connectorDirectoryView, runningZonePreview, type ZoneSource } from "./connectors-view.ts";
import { routesView } from "./routes-view.ts";
import type { SkillDocuments } from "./skill-documents.ts";
import { skillLimits, skillName } from "../skill-package.ts";
import { addedView, skillsResponse, type SkillsSource } from "./skills-view.ts";
import type { AdminMode } from "./secrets.ts";
import { type AdminStore, listTokens, readEntry, type UpdatedBy } from "./store.ts";
import { mintAdminToken, revokeAdminToken, type TokenCache, type TokenScope, tokenScopes } from "./tokens.ts";

// The engine admin listener (ADR 0079, design S1). It opens only when the operator turns admin on: an admin mode
// (`hybrid` or `postgres-primary`) and TOKEN_AGENT_ADMIN_PORT, on TOKEN_AGENT_ADMIN_HOST (127.0.0.1 when unset). A
// wildcard or public address needs TOKEN_AGENT_ADMIN_PUBLIC_BIND=true as well, so the default reach is this host or a
// private network. The relay port (8090) never routes /v1/admin (token-agent/ingress.ts dispatchHost).
//
// Every request passes the same steps before any handler runs, in this order:
//   1. the body limit, before anything reads the body;
//   2. sign-in: a bearer (Class 1, the operator's root token or a minted one) or the relay app's `v1-admin` HMAC
//      (Class 2), never both; a control byte in a signed field is `400 invalid-header`; anything else that fails is
//      `401`, the same for a path that does not exist;
//   3. the nonce, Class 2 only (`409 replay`, `429 busy` when 10,000 live nonces are held);
//   4. the route's scope (`403`); only the root token mints;
//   5. the Class 2 allowlist, by method and route (`403 operator-token-required` for anything else);
//   6. the rate limit per caller (`429 rate-limited`);
//   7. for a relay app write, a live uncached POST /asker-roles: the actor must still be an active, local, human
//      Rocket.Chat administrator (`403 admin-role-required`); a relay that cannot say, or does not say whether the
//      account is federated, gets `503 role-lookup-unavailable`.
// Every response is `Cache-Control: no-store`. A refusal carries a fixed code and never a value.

export type Scope = TokenScope;
type Need = Scope | "root";

/** Where the admin listener binds, or undefined when admin is off. */
export interface AdminBinding { readonly host: string; readonly port: number }

// RFC 1918, loopback, and RFC 6598 shared address space (100.64.0.0/10), which no internet route reaches and which
// Kubernetes clusters use for Pod addresses (EKS custom networking, for one).
const privateV4 = (address: string): boolean => {
  const [a = -1, b = -1] = address.split(".").map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
};
const privateV6 = (address: string): boolean => {
  const lower = address.toLowerCase();
  return lower === "::1" || /^f[cd][0-9a-f]{0,2}:/.test(lower);
};

/**
 * The admin listener's address. Unset port: none, and in an admin mode `setting-missing: TOKEN_AGENT_ADMIN_PORT`. A
 * port in `file-only`, a port that is not a whole number from 1024 to 65535 or that another listener uses, is
 * `setting-invalid: TOKEN_AGENT_ADMIN_PORT`. The host is `localhost` or an IP literal that is loopback or private;
 * a wildcard or public one only with TOKEN_AGENT_ADMIN_PUBLIC_BIND=true, else `setting-invalid: TOKEN_AGENT_ADMIN_HOST`.
 */
export function adminBinding(env: NodeJS.ProcessEnv, mode: AdminMode): AdminBinding | undefined {
  const raw = env["TOKEN_AGENT_ADMIN_PORT"] ?? "";
  if (raw === "") {
    if (mode === "file-only") return undefined;
    throw new Error("setting-missing: TOKEN_AGENT_ADMIN_PORT");
  }
  if (mode === "file-only" || !/^[0-9]{4,5}$/.test(raw)) throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_PORT");
  const port = Number(raw);
  const set = (name: string): string | undefined => { const value = env[name]; return value === undefined || value === "" ? undefined : value; };
  const taken = [set("TOKEN_AGENT_PORT") ?? "8090", set("TOKEN_AGENT_METRICS_PORT") ?? ""].map(Number);
  if (port < 1024 || port > 65535 || taken.includes(port)) throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_PORT");
  const publicBind = env["TOKEN_AGENT_ADMIN_PUBLIC_BIND"] ?? "";
  if (publicBind !== "" && publicBind !== "true" && publicBind !== "false") throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_PUBLIC_BIND");
  const host = set("TOKEN_AGENT_ADMIN_HOST") ?? "127.0.0.1";
  const family = isIP(host);
  const near = host === "localhost" || (family === 4 && privateV4(host)) || (family === 6 && privateV6(host));
  if (family === 0 && host !== "localhost") throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_HOST");
  if (!near && publicBind !== "true") throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_HOST");
  return { host, port };
}

// ---- Routes and who may call them ----

const prefix = "/v1/admin";
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const writes: readonly Method[] = ["POST", "PUT", "PATCH", "DELETE"];

/** The routes this listener serves and the scope each needs. A route missing here answers 404 to a signed-in caller. */
export const adminRoutes: readonly { readonly method: Method; readonly path: string; readonly need: Need }[] = [
  { method: "GET", path: `${prefix}/host`, need: "read:ops" },
  { method: "PUT", path: `${prefix}/host/room-ceiling`, need: "operator:admin" },
  { method: "GET", path: `${prefix}/overview`, need: "read:ops" },
  { method: "GET", path: `${prefix}/tokens`, need: "operator:admin" },
  { method: "POST", path: `${prefix}/tokens`, need: "root" },
  { method: "DELETE", path: `${prefix}/tokens/:tokenId`, need: "operator:admin" },
  { method: "POST", path: `${prefix}/state/resolve`, need: "operator:admin" },
  { method: "GET", path: `${prefix}/quality/votes`, need: "read:ops" },
  { method: "POST", path: `${prefix}/quality/triage`, need: "write:quality" },
  { method: "GET", path: `${prefix}/quality/retention`, need: "read:ops" },
  { method: "PUT", path: `${prefix}/quality/retention`, need: "operator:admin" },
  { method: "GET", path: `${prefix}/routes`, need: "read:ops" },
  { method: "GET", path: `${prefix}/skills`, need: "read:ops" },
  { method: "GET", path: `${prefix}/connectors/catalogue`, need: "read:ops" },
  { method: "POST", path: `${prefix}/connectors/zone-preview`, need: "operator:admin" },
  { method: "POST", path: `${prefix}/skills`, need: "write:workspace" },
  { method: "DELETE", path: `${prefix}/skills/:name`, need: "write:workspace" },
  { method: "GET", path: `${prefix}/agents/offer`, need: "read:ops" },
  { method: "GET", path: `${prefix}/agents`, need: "read:ops" },
  { method: "GET", path: `${prefix}/agents/:id`, need: "read:ops" },
  { method: "GET", path: `${prefix}/agents/:id/room-permissions`, need: "read:ops" },
  { method: "POST", path: `${prefix}/agents`, need: "write:workspace" },
  { method: "PATCH", path: `${prefix}/agents/:id`, need: "write:workspace" },
  { method: "DELETE", path: `${prefix}/agents/:id`, need: "write:workspace" },
  { method: "GET", path: `${prefix}/agents/:id/lessons`, need: "read:ops" },
  { method: "POST", path: `${prefix}/agents/:id/lessons`, need: "write:workspace" },
  { method: "PATCH", path: `${prefix}/agents/:id/lessons/:lessonId`, need: "write:workspace" },
  { method: "POST", path: `${prefix}/agents/:id/lessons/:lessonId/promote`, need: "write:workspace" },
  { method: "DELETE", path: `${prefix}/agents/:id/lessons/:lessonId`, need: "write:workspace" },
  { method: "GET", path: `${prefix}/providers`, need: "read:ops" },
  { method: "GET", path: `${prefix}/providers/:id/models`, need: "read:ops" },
  { method: "PUT", path: `${prefix}/providers/:id`, need: "operator:admin" },
  { method: "PUT", path: `${prefix}/providers/:id/key`, need: "operator:admin" },
  { method: "DELETE", path: `${prefix}/providers/:id`, need: "operator:admin" },
  { method: "PUT", path: `${prefix}/providers/:id/selection`, need: "write:workspace" },
];

/**
 * The fixed segments this router matches under `/agents/` before `/agents/:id` (such as `offer`), read from the route
 * table itself: a GET for an agent with one of these ids would answer the fixed route instead, so a create refuses it.
 */
export const reservedAgentIds: ReadonlySet<string> = new Set(adminRoutes.flatMap((route) => {
  const rest = route.path.startsWith(`${prefix}/agents/`) ? route.path.slice(`${prefix}/agents/`.length).split("/")[0] : undefined;
  return rest === undefined || rest.startsWith(":") ? [] : [rest];
}));

/** A path pattern: `exact` matches itself, `tree` itself and anything under it, `under` only what is under it. */
interface PathRule { readonly kind: "exact" | "tree" | "under"; readonly path: string }
const exact = (path: string): PathRule => ({ kind: "exact", path: prefix + path });
const tree = (path: string): PathRule => ({ kind: "tree", path: prefix + path });
const under = (path: string): PathRule => ({ kind: "under", path: prefix + path });
const segment = "[^/]+";
const ruleMatches = (rule: PathRule, path: string): boolean => {
  const base = rule.path.split("/").map((part) => part.startsWith(":") ? segment : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/");
  const tail = rule.kind === "exact" ? "" : rule.kind === "tree" ? "(?:/.*)?" : "/.+";
  return new RegExp(`^${base}${tail}$`).test(path);
};

/**
 * What the relay app (Class 2) may call, by method and route (design section 1). `ceiling` and `narrows` routes are
 * admitted here and must pass that check in the change coordinator (S2, S7) before anything commits.
 */
export interface Class2Rule { readonly methods: readonly Method[]; readonly rule: PathRule; readonly condition?: "ceiling" | "narrows" }
export const class2Allowlist: readonly Class2Rule[] = [
  ...[exact("/overview"), tree("/host"), exact("/audit"), under("/quality"), tree("/connectors"), tree("/connector-zones"), tree("/routes"),
    tree("/tools"), exact("/peers"), exact("/skills"), tree("/agents"), tree("/providers")].map((rule) => ({ methods: ["GET"] as const, rule })),
  { methods: ["POST"], rule: exact("/skills") },
  { methods: ["DELETE"], rule: exact("/skills/:name") },
  ...[exact("/quality/triage"), tree("/connectors"), tree("/connector-zones"), tree("/routes"), tree("/providers"), tree("/tools"),
    exact("/peers"), exact("/agents"), exact("/agents/:id"), exact("/agents/:id/override"),
    exact("/agents/:id/lessons"), exact("/agents/:id/lessons/:lessonId"), exact("/agents/:id/lessons/:lessonId/promote")].map((rule) => ({ methods: writes, rule })),
  ...["/host/budgets", "/host/slots", "/host/connector_actions", "/quality/retention"].map((path) => ({ methods: ["PUT"] as const, rule: exact(path), condition: "ceiling" as const })),
  { methods: ["PUT"], rule: exact("/host/room-ceiling") },
  { methods: writes, rule: under("/host"), condition: "narrows" },
];

/** Routes only an operator bearer (Class 1) may call; checked before the allowlist, so they win over it. */
export const class1Only: readonly { readonly methods: readonly Method[]; readonly rule: PathRule }[] = [
  { methods: ["GET", ...writes], rule: tree("/tokens") },
  { methods: ["GET", ...writes], rule: under("/state") },
  { methods: ["PUT"], rule: exact("/host/ceilings") },
  { methods: ["POST"], rule: exact("/connectors/zone-preview") },
];

const isClass1Only = (method: string, path: string): boolean => class1Only.some((one) => one.methods.includes(method as Method) && ruleMatches(one.rule, path));
/** The allowlist rule admitting a Class 2 call, or undefined when only an operator bearer may make it. */
export function class2Rule(method: string, path: string): Class2Rule | undefined {
  if (isClass1Only(method, path)) return undefined;
  return class2Allowlist.find((one) => one.methods.includes(method as Method) && ruleMatches(one.rule, path));
}
/** Whether a route listed in neither set exists: the route-table test calls this for every route the app serves. */
export function routeClassified(method: string, path: string): boolean {
  return isClass1Only(method, path) || class2Rule(method, path) !== undefined;
}

const routeFor = (method: string, path: string): { readonly need: Need } | undefined =>
  adminRoutes.find((route) => route.method === method && ruleMatches({ kind: "exact", path: route.path }, path));

// ---- Sign-in ----

type Caller =
  | { readonly kind: "root" }
  | { readonly kind: "token"; readonly tokenId: string; readonly scopes: readonly string[] }
  | { readonly kind: "app"; readonly actorId: string; readonly actorKey: string; readonly surface: "api" | "rc-slash" | "rc-modal" };

const updatedBy = (caller: Caller): UpdatedBy => caller.kind === "root" ? { kind: "operator-token", id: "root" }
  : caller.kind === "token" ? { kind: "operator-token", id: caller.tokenId } : { kind: "rc-admin", id: caller.actorKey };
const logActor = (caller: Caller): Record<string, string> => caller.kind === "root" ? { actorKind: "root" }
  : caller.kind === "token" ? { actorKind: "token", tokenId: caller.tokenId } : { actorKind: "app", actor: caller.actorKey };

const scopeRank = (scope: string): number => tokenScopes.indexOf(scope as Scope);
const allows = (caller: Caller, need: Need): boolean => {
  if (caller.kind === "root") return true;
  if (caller.kind !== "token" || need === "root") return false;
  return caller.scopes.some((scope) => scopeRank(scope) >= scopeRank(need));
};

const hasControl = (text: string): boolean => {
  for (let i = 0; i < text.length; i += 1) { const code = text.charCodeAt(i); if (code < 0x20 || code === 0x7f) return true; }
  return false;
};
const appHeaders = ["x-agent-core-signature", "x-agent-core-timestamp", "x-agent-core-nonce", "x-agent-core-actor"];
const nonceShape = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const actorShape = /^[A-Za-z0-9_-]{1,64}$/;
export const maxSkewSeconds = 300;
const maxNonces = 10_000;
const configBodyBytes = 64 * 1024;
const sealedWireBodyBytes = 96 * 1024;
const secretBodyBytes = 16 * 1024;

export interface AdminLimits {
  readonly readsPerMinute: number; readonly writesPerMinute: number; readonly appReadsPerMinute: number; readonly appWritesPerMinute: number;
  /** Failed sign-ins one remote address may make in a minute before it gets `429 signin-throttled`. */
  readonly failedSigninsPerMinute: number;
}
export const defaultAdminLimits: AdminLimits = { readsPerMinute: 120, writesPerMinute: 30, appReadsPerMinute: 600, appWritesPerMinute: 150, failedSigninsPerMinute: 10 };

/** The admin limits from settings: TOKEN_AGENT_ADMIN_FAILED_SIGNINS_PER_MINUTE, a whole number from 1 to 10000 (10 when unset). */
export function adminLimits(env: NodeJS.ProcessEnv): AdminLimits {
  const raw = env["TOKEN_AGENT_ADMIN_FAILED_SIGNINS_PER_MINUTE"] ?? "";
  if (raw === "") return defaultAdminLimits;
  const value = /^[0-9]{1,5}$/.test(raw) ? Number(raw) : 0;
  if (value < 1 || value > 10_000) throw new Error("setting-invalid: TOKEN_AGENT_ADMIN_FAILED_SIGNINS_PER_MINUTE");
  return { ...defaultAdminLimits, failedSigninsPerMinute: value };
}

export interface AdminAppDeps {
  readonly engineId?: string | undefined;
  readonly roomWarnings?: () => HostWarning[];
  readonly heldByRooms?: () => string[];
  readonly configuredRooms?: () => readonly string[] | undefined;
  readonly mode: AdminMode;
  /** SHA-256 of the root token (consumers/admin-token.ts readAdminRootToken). */
  readonly rootDigest: Buffer;
  /** The relay app's admin secret, when TOKEN_AGENT_ADMIN_APP_SECRET_FILE is set; Class 2 is refused without it. */
  readonly appKey?: AdminAppKey | undefined;
  readonly tokens: TokenCache;
  readonly store: AdminStore;
  readonly db: Queryable;
  readonly log: (line: Record<string, unknown>) => void;
  readonly limits?: AdminLimits | undefined;
  readonly now?: (() => number) | undefined;
  /** The admin-change coordinator, once the engine has started it (main.ts); until then `/state/*` answers 503. */
  readonly coordinator?: (() => Coordinator | undefined) | undefined;
  /** The relay's live POST /asker-roles, once the engine knows its address; a relay app write is refused 503 without it. */
  readonly actorRoles?: (() => RelayRoleLookup | undefined) | undefined;
  /** Each agent's bot user id, so the vote queue masks that agent's direct-message rooms (vote-triage.ts). */
  readonly botUserIds?: (() => ReadonlyMap<string, string>) | undefined;
  /** The published model routes document (model-routes.ts catalogue); `GET /routes` answers 503 without it. */
  readonly routes?: (() => RouteCatalogue | undefined) | undefined;
  readonly skillPackages?: SkillDocuments;
  readonly skills?: () => SkillsSource | undefined;
  /** The connector runtime, or undefined when no connector file is set; `GET /connectors/catalogue` then answers `off`. */
  readonly connectors?: (() => ConnectorKindsSource | undefined) | undefined;
  readonly zoneSource?: () => ZoneSource | undefined;
  /** What this host offers an agent now (page-report.ts agentOffer), once the engine knows its agents; 503 until then. */
  readonly offer?: (() => Pick<ReturnType<typeof agentOffer>, "tools" | "toolEntries" | "skillsCommit" | "skills" | "skillEntries" | "internet"> | undefined) | undefined;
  /** The admin agents (agent-documents.ts), once the engine has them; until then `/agents` answers 503. */
  readonly agents?: (() => AdminAgents | undefined) | undefined;
  /** Per-agent behavioural lessons store (ADR 0084); `/agents/:id/lessons` answers 503 without it. */
  readonly lessons?: LessonsStore | undefined;
  /** The administrator's model providers: key custody (absent without TOKEN_AGENT_ADMIN_KEK_FILE), the fence and the list reader. */
  readonly providers?: {
    readonly custody: KeyCustody | undefined; readonly fence: DestinationFence; readonly lists: ReturnType<typeof modelLists>;
    /** The administrator's routes (admin/admin-routes.ts); `PUT /providers/:id/selection` answers 503 without them. */
    readonly routes?: AdminRoutesDeps | undefined;
  } | undefined;
}

/** What the selection route needs from the engine around it (token-agent/main.ts). */
export interface AdminRoutesDeps {
  readonly settings: AdminRouteSettings;
  /** TOKEN_AGENT_MAX_MODEL_ROUTES: the file's routes and the admin routes together. */
  readonly maxRoutes: number;
  /** How many routes the operator's routes file holds now; undefined on a single route, which admin routes cannot join. */
  readonly fileRoutes: () => number | undefined;
  /** Each agent with a model of its own: the route id it names, and whether that route serves it now. */
  readonly agents: () => readonly { readonly agentId: string; readonly routeId: string; readonly live: boolean }[];
  /** Joins the published admin routes again, so a key set alone reaches its routes. */
  readonly rejoin: () => Promise<void>;
}

interface Env {
  Variables: {
    caller: Caller;
    body: Uint8Array | undefined;
    condition: Class2Condition | undefined;
    bodySealed: boolean | undefined;
    bodyAad: AdminBodyAad | undefined;
    sealedJson: { readonly ok: true; readonly value: unknown } | { readonly ok: false } | undefined;
  };
}

const refusal = (c: Context, status: 400 | 401 | 403 | 404 | 409 | 413 | 428 | 429 | 500 | 503, error: string, extra: Record<string, unknown> = {}): Response => {
  if (status === 413) c.header("connection", "close");
  return c.json({ error, ...extra }, status);
};

/** The admin API as a Hono app; mount it on its own listener (listenAdmin). */
export function createAdminApp(deps: AdminAppDeps): Hono<Env> {
  const now = deps.now ?? Date.now;
  const limits = deps.limits ?? defaultAdminLimits;
  const app = new Hono<Env>();
  // Every refusal is logged by reason and status with the caller's id or keyed hash, never a credential.
  const refused = (c: Context, status: 400 | 401 | 403 | 409 | 429 | 503, error: string, reason: string, caller?: Caller): Response => {
    deps.log({ event: "admin-auth-refused", reason, status, ...(caller === undefined ? {} : logActor(caller)) });
    return refusal(c, status, error);
  };

  app.use("*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });

  // 1. The body limit, before sign-in reads the body for its signature.
  const bodyLimitFor = (maxSize: number): MiddlewareHandler<Env> =>
    bodyLimit({ maxSize, onError: (c) => refusal(c, 413, "body-too-large") });
  const smallBody = bodyLimitFor(secretBodyBytes);
  const archiveBody = bodyLimitFor(skillLimits.wire);
  const largeBody = bodyLimitFor(configBodyBytes);
  const sealedBody = bodyLimitFor(sealedWireBodyBytes);
  app.use(`${prefix}/tokens`, smallBody);
  app.use(`${prefix}/tokens/*`, smallBody);
  app.use(`${prefix}/providers/:id`, smallBody);
  app.use(`${prefix}/providers/:id/key`, smallBody);
  app.use("*", ((c, next) => (c.req.raw.headers.get(adminBodyEncodingHeader) === adminSealedBodyVersion ? sealedBody :
    c.req.method === "POST" && c.req.path === `${prefix}/skills` ? archiveBody : largeBody)(c, next)) satisfies MiddlewareHandler<Env>);

  // 2. Sign-in. A remote address whose sign-ins failed failedSigninsPerMinute times this minute is throttled: a bearer
  // it sends is still checked (one hash, one constant-time compare and one lookup), and a match signs in, so a noisy
  // neighbour behind the same address or proxy never locks out the operator; anything else from it, a relay app
  // request included, gets `429 signin-throttled` before its body is read. The counts live in memory and start afresh
  // each minute; past 10,000 addresses in one minute the rest share one count, so many addresses neither bypass the
  // throttle nor grow the map. No step of sign-in reads the database. A throttled refusal is logged once a minute per
  // address, by reason only: neither the address nor anything presented.
  const overflow = "overflow";
  let failures = new Map<string, { count: number; logged: boolean }>();
  let failuresMinute = -1;
  const failuresNow = (): Map<string, { count: number; logged: boolean }> => {
    const minute = Math.floor(now() / 60_000);
    if (minute !== failuresMinute) { failures = new Map(); failuresMinute = minute; }
    return failures;
  };
  const failureKey = (source: string): string => failuresNow().has(source) || failures.size < 10_000 ? source : overflow;
  const throttled = (source: string): { logged: boolean } | undefined => {
    const window = failuresNow().get(failureKey(source));
    return window !== undefined && window.count >= limits.failedSigninsPerMinute ? window : undefined;
  };
  const failed = (source: string): void => {
    const key = failureKey(source);
    const window = failuresNow().get(key);
    if (window === undefined) failures.set(key, { count: 1, logged: false });
    else window.count += 1;
  };
  const sourceOf = (c: Context): string => {
    try { return getConnInfo(c).remote.address ?? "unknown"; } catch { return "unknown"; }
  };
  const nonces = new Map<string, number>();
  app.use("*", (async (c, next) => {
    const source = sourceOf(c);
    const blocked = throttled(source);
    const signinRefused = (status: 400 | 401, error: string, reason: string): Response => {
      failed(source);
      if (blocked === undefined) return refused(c, status, error, reason);
      if (!blocked.logged) { blocked.logged = true; deps.log({ event: "admin-auth-refused", reason: "throttled", status: 429 }); }
      c.header("retry-after", String(60 - Math.floor(now() / 1000) % 60));
      return refusal(c, 429, "signin-throttled");
    };
    const headers = c.req.raw.headers;
    const bearer = headers.get("authorization");
    const signed = appHeaders.some((name) => headers.has(name));
    if (bearer !== null && signed) return signinRefused(401, "ambiguous-credentials", "ambiguous");
    const url = new URL(c.req.url);
    const ifMatch = headers.get("if-match") ?? "";
    const encodingHeader = headers.get(adminBodyEncodingHeader);
    const signedFields = [
      ifMatch,
      headers.get("x-agent-core-actor") ?? "",
      headers.get("x-agent-core-nonce") ?? "",
      headers.get("x-agent-core-timestamp") ?? "",
      headers.get("x-agent-core-interface") ?? "",
      encodingHeader ?? "",
      url.pathname,
      url.search,
    ];
    if (signedFields.some(hasControl)) return signinRefused(400, "invalid-header", "invalid-header");
    let caller: Caller | undefined;
    if (bearer !== null) {
      const match = /^Bearer ([\x21-\x7e]{1,4096})$/.exec(bearer);
      const digest = bearerDigest(match?.[1] ?? "");
      if (match !== null && timingSafeEqual(digest, deps.rootDigest)) caller = { kind: "root" };
      else {
        const hit = match === null ? undefined : deps.tokens.lookup(digest.toString("hex"));
        if (hit !== undefined) { caller = { kind: "token", tokenId: hit.tokenId, scopes: hit.scopes }; deps.tokens.noteUse(hit.tokenId); }
      }
      if (caller === undefined) return signinRefused(401, "unauthorized", "invalid");
      if (encodingHeader !== null) return refused(c, 400, "invalid-body-encoding", "invalid-body-encoding", caller);
    } else if (signed) {
      const timestamp = headers.get("x-agent-core-timestamp") ?? "";
      const nonce = headers.get("x-agent-core-nonce") ?? "";
      const actor = headers.get("x-agent-core-actor") ?? "";
      const signature = headers.get("x-agent-core-signature") ?? "";
      if (blocked !== undefined) return signinRefused(401, "unauthorized", "throttled");
      if (deps.appKey === undefined) return signinRefused(401, "unauthorized", "app-disabled");
      if (!/^[0-9]{1,12}$/.test(timestamp) || Math.abs(now() / 1000 - Number(timestamp)) > maxSkewSeconds) return signinRefused(401, "unauthorized", "stale");
      if (!actorShape.test(actor)) return signinRefused(401, "unauthorized", "invalid");
      const body = new Uint8Array(await c.req.raw.arrayBuffer());
      c.set("body", body);
      const surface = headers.get("x-agent-core-interface") ?? undefined;
      if (surface !== undefined && surface !== "rc-slash" && surface !== "rc-modal") return refusal(c, 400, "invalid-interface");
      const query = canonicalQuery(url.search);
      const canonical = canonicalAdminString({ surface, bodyEncoding: encodingHeader ?? undefined, timestamp, nonce, actor, method: c.req.method, pathname: url.pathname, query, ifMatch, body });
      if (!deps.appKey.verify(canonical, signature)) return signinRefused(401, "unauthorized", "invalid");
      caller = { kind: "app", actorId: actor, actorKey: deps.appKey.actorKey(actor), surface: surface ?? "api" };
      // 3. The nonce, only once the signature holds, so an unsigned caller can never fill the cache.
      if (!nonceShape.test(nonce)) return refused(c, 400, "invalid-nonce", "invalid-nonce", caller);
      const at = now();
      for (const [seen, when] of nonces) {
        if (at - when <= 2 * maxSkewSeconds * 1000) break;
        nonces.delete(seen);
      }
      if (nonces.has(nonce)) return refused(c, 409, "replay", "replay", caller);
      if (nonces.size >= maxNonces) return refused(c, 429, "busy", "busy", caller);
      nonces.set(nonce, at);
      if (encodingHeader !== null && encodingHeader !== adminSealedBodyVersion) return refused(c, 400, "invalid-body-encoding", "invalid-body-encoding", caller);
      if (encodingHeader === adminSealedBodyVersion) {
        c.set("bodySealed", true);
        c.set("bodyAad", { method: c.req.method, pathname: url.pathname, query, ifMatch, surface: caller.surface, timestamp, nonce, actor: caller.actorId });
      }
    } else return signinRefused(401, "unauthorized", "missing");
    c.set("caller", caller);
    await next();
  }) satisfies MiddlewareHandler<Env>);

  // 4 and 5. The route's scope, then the Class 2 allowlist.
  app.use("*", (async (c, next) => {
    const caller = c.get("caller");
    const path = new URL(c.req.url).pathname;
    const route = routeFor(c.req.method, path);
    if (route === undefined) return refusal(c, 404, "not-found");
    if (caller.kind === "app") {
      const rule = class2Rule(c.req.method, path);
      if (rule === undefined) return refused(c, 403, "operator-token-required", "caller-class", caller);
      // The coordinator's admission reads this, and only this (decision 622): no handler names a condition itself.
      c.set("condition", rule.condition ?? "allowlisted");
    } else if (!allows(caller, route.need)) return refused(c, 403, route.need === "root" ? "root-token-required" : "scope-required", "scope", caller);
    await next();
  }) satisfies MiddlewareHandler<Env>);

  // 6. The rate limit, per caller and, for the relay app, for all its actors together.
  const windows = new Map<string, { start: number; count: number }>();
  const spend = (key: string, limit: number): boolean => {
    const minute = Math.floor(now() / 60_000);
    const window = windows.get(key);
    if (window?.start === minute) {
      window.count += 1;
      return window.count <= limit;
    }
    if (windows.size > 50_000) for (const [stale, one] of windows) if (one.start !== minute) windows.delete(stale);
    windows.set(key, { start: minute, count: 1 });
    return true;
  };
  app.use("*", (async (c, next) => {
    const caller = c.get("caller");
    const write = c.req.method !== "GET";
    const key = `${write ? "w" : "r"}:${caller.kind === "app" ? `app:${caller.actorKey}` : caller.kind === "token" ? caller.tokenId : "root"}`;
    const allowed = spend(key, write ? limits.writesPerMinute : limits.readsPerMinute)
      && (caller.kind !== "app" || spend(`${write ? "w" : "r"}:app`, write ? limits.appWritesPerMinute : limits.appReadsPerMinute));
    if (!allowed) {
      c.header("retry-after", String(60 - Math.floor(now() / 1000) % 60));
      return refused(c, 429, "rate-limited", "rate-limited", caller);
    }
    await next();
  }) satisfies MiddlewareHandler<Env>);

  // 7. A relay app write: the actor's roles, read live from the relay now and never from a cache.
  const requireLiveAdmin = async (c: Context<Env>, caller: Extract<Caller, { kind: "app" }>): Promise<Response | undefined> => {
    const lookup = deps.actorRoles?.();
    const answer = lookup === undefined ? undefined : await lookup(caller.actorId);
    if (answer?.ok !== true || (answer.found && answer.federated === undefined)) return refused(c, 503, "role-lookup-unavailable", "role-lookup", caller);
    if (!answer.found || !relayAdministrator(answer)) return refused(c, 403, "admin-role-required", "actor-role", caller);
    return undefined;
  };
  app.use("*", (async (c, next) => {
    const caller = c.get("caller");
    if (caller.kind !== "app" || c.req.method === "GET") { await next(); return; }
    const denied = await requireLiveAdmin(c, caller);
    if (denied !== undefined) return denied;
    await next();
  }) satisfies MiddlewareHandler<Env>);

  // 8. Sealed request bodies (Class 2 only), opened after authentication, allowlist, rate limit and live role check.
  app.use("*", (async (c, next) => {
    if (c.get("bodySealed") !== true) { await next(); return; }
    const caller = c.get("caller");
    const rawBody = c.get("body");
    const aad = c.get("bodyAad");
    if (!["POST", "PUT", "PATCH"].includes(c.req.method) || rawBody === undefined || rawBody.length === 0 || aad === undefined || deps.appKey === undefined) {
      return refused(c, 400, "invalid-sealed-body", "invalid-sealed-body", caller);
    }
    const opened = deps.appKey.openBody(aad, rawBody, configBodyBytes);
    if (!opened.ok) {
      return opened.reason === "too-large" ? refusal(c, 413, "body-too-large") : refused(c, 400, "invalid-sealed-body", "invalid-sealed-body", caller);
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(opened.plain);
      const value: unknown = JSON.parse(text);
      c.set("sealedJson", { ok: true, value });
    } catch {
      c.set("sealedJson", { ok: false });
    } finally {
      opened.plain.fill(0);
    }
    await next();
  }) satisfies MiddlewareHandler<Env>);

  /** Who asks, as the coordinator takes it, with the relay app's allowlist condition for this route (step 5). */
  const asked = (c: Context<Env>): { caller: ChangeCaller; condition: Class2Condition | undefined } => {
    const caller = c.get("caller");
    return { caller: { class: caller.kind === "app" ? 2 : 1, by: updatedBy(caller), surface: caller.kind === "app" ? caller.surface : c.req.header("x-agent-core-interface") === "cli" ? "cli" : "api", log: logActor(caller) }, condition: c.get("condition") };
  };
  /** `If-Match: "rev-<n>"`: the revision an update replaces; undefined when absent, null when malformed. */
  const ifMatch = (c: Context<Env>, initial = false): number | undefined | null => {
    const raw = c.req.header("if-match");
    if (raw === undefined) return undefined;
    if (initial && raw === '"rev-0"') return 0;
    const match = /^"rev-([1-9][0-9]{0,14})"$/.exec(raw);
    return match === null ? null : Number(match[1]);
  };
  const invalidBody = (c: Context, issues: readonly { path: readonly PropertyKey[] }[]): Response =>
    refusal(c, 400, "invalid-body", { fields: [...new Set(issues.map((issue) => issue.path.map(String).join(".")))] });

  const bodyText = async (c: Context<Env>): Promise<string> => {
    const held = c.get("body");
    return held === undefined ? await c.req.text() : new TextDecoder().decode(held);
  };
  const jsonBody = async (c: Context<Env>): Promise<unknown> => {
    const sealed = c.get("sealedJson");
    if (sealed !== undefined) return sealed.ok ? sealed.value : undefined;
    try { return JSON.parse(await bodyText(c)); } catch (error) {
      if (error instanceof Error && error.name === "BodyLimitError") throw error;
      return undefined;
    }
  };

  app.get(`${prefix}/overview`, (c) => c.json({ mode: deps.mode }));

  app.get(`${prefix}/tokens`, async (c) => c.json({ items: await listTokens(deps.db, deps.store.schema) }));

  const mintShape = z.strictObject({
    label: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    scopes: z.array(z.enum(tokenScopes)).min(1).max(tokenScopes.length).refine((all) => new Set(all).size === all.length),
    expiresDays: z.number().int().min(1).max(3650).optional(),
    idempotencyId: z.string().regex(nonceShape).optional(),
  });
  app.post(`${prefix}/tokens`, async (c) => {
    const caller = c.get("caller");
    const checked = mintShape.safeParse(await jsonBody(c));
    if (!checked.success) return refusal(c, 400, "invalid-body", { fields: [...new Set(checked.error.issues.map((issue) => issue.path.join(".")))] });
    const { label, scopes, expiresDays = 90, idempotencyId } = checked.data;
    let minted: Awaited<ReturnType<typeof mintAdminToken>>;
    try { minted = await mintAdminToken(deps.store, deps.db, deps.tokens, updatedBy(caller), { label, scopes, expiresDays, idempotencyId }); }
    catch (error) {
      if (error instanceof Error && error.message === "admin-token-idempotency-mismatch") return refusal(c, 409, "idempotency-mismatch");
      throw error;
    }
    // A replay never carries the token: tokenDelivered tells the caller that, if the first answer was lost, nobody
    // holds this token, so it should revoke it and mint again.
    if (minted.replayed) return c.json({ ok: true, replayed: true, tokenDelivered: false, tokenId: minted.tokenId, auditId: minted.auditId }, 200);
    deps.log({ event: "admin-mutation", action: "token-mint", outcome: "applied", tokenId: minted.tokenId, auditId: minted.auditId, ...logActor(caller) });
    return c.body(mintedTokenBody(minted.tokenId, minted.token, { ok: true, applied: true, auditId: minted.auditId, expiresDays }), 201, { "content-type": "application/json" });
  });

  app.delete(`${prefix}/tokens/:tokenId`, async (c) => {
    const caller = c.get("caller");
    const tokenId = c.req.param("tokenId");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tokenId)) return refusal(c, 400, "invalid-token-id");
    const result = await revokeAdminToken(deps.store, deps.tokens, updatedBy(caller), tokenId);
    if (!result.revoked) return refusal(c, 404, "token-not-active");
    deps.log({ event: "admin-mutation", action: "token-revoke", outcome: "applied", tokenId, auditId: result.auditId, ...logActor(caller) });
    return c.json({ ok: true, applied: true, auditId: result.auditId });
  });

  // The operator's resolution of a held document (design section 3 (f)): `keep-good` swaps back from exactly the held
  // revision, `retry` prepares and publishes it again. Class 1 only (class1Only `/state`).
  const resolveShape = z.strictObject({
    document: z.string().regex(/^[a-z][a-z0-9_.:-]{0,127}$/),
    action: z.enum(["keep-good", "retry"]),
    heldRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  });
  app.post(`${prefix}/state/resolve`, async (c) => {
    const checked = resolveShape.safeParse(await jsonBody(c));
    if (!checked.success) return refusal(c, 400, "invalid-body", { fields: [...new Set(checked.error.issues.map((issue) => issue.path.join(".")))] });
    const coordinator = deps.coordinator?.();
    if (coordinator === undefined) return c.json({ error: "coordinator-unavailable" }, 503);
    const { document, action, heldRevision } = checked.data;
    const result = await coordinator.resolve(document, action, heldRevision, asked(c).caller);
    if (!result.ok) return c.json({ error: result.code, ...(result.revision === undefined ? {} : { revision: result.revision }) }, result.status);
    return c.json({ ok: true, applied: result.applied, auditId: result.auditId, revision: result.revision });
  });

  // The quality routes (ADR 0078): the masked thumbs-down queue, a vote's triage and the vote retention. They serve an
  // administrator and never a model: no tool or prompt reaches this listener, and nothing here returns message text.
  const votesQuery = z.strictObject({
    days: z.string().regex(/^[0-9]{1,4}$/).transform(Number).pipe(z.number().int().min(1).max(3650)).optional(),
    agentId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
    all: z.enum(["true", "false"]).optional(),
    details: z.enum(["true", "false"]).optional(),
    limit: z.string().regex(/^[0-9]{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(500)).optional(),
  });
  app.get(`${prefix}/quality/votes`, async (c) => {
    const checked = votesQuery.safeParse(c.req.query());
    if (!checked.success) return refusal(c, 400, "invalid-query", { fields: [...new Set(checked.error.issues.map((issue) => issue.path.join(".")))] });
    const { days = 7, agentId, all, details, limit = 50 } = checked.data;
    const items = await listVotes(deps.db, deps.store.schema, {
      from: new Date(now() - days * 86_400_000), to: new Date(now() + 60_000), agentId, includeAll: all === "true", details: details === "true",
      limit, botUserIdByAgent: deps.botUserIds?.(),
    });
    return c.json({ items });
  });

  // Writes take no query: a `?dryRun=true` this slice does not offer must never be read as a real write.
  const writeQuery = (c: Context): Response | undefined => new URL(c.req.url).search === "" ? undefined : refusal(c, 400, "invalid-query");

  app.get(`${prefix}/host`, async (c) => {
    const coordinator = deps.coordinator?.();
    if (!coordinator) return refusal(c, 503, "coordinator-unavailable");
    const { revision, payload } = await coordinator.snapshot(ROOM_CEILING);
    // The applied registry is authoritative even while a failed lock write awaits a retry.
    const configured = deps.configuredRooms?.();
    const current = roomDocument(payload);
    const rooms = configured ?? current.rooms;
    c.header("etag", `"rev-${String(revision)}"`);
    return c.json({ engineId: deps.engineId ?? null, revision, roomCeiling: {
      mode: rooms === undefined ? "none" : "listed", rooms: rooms ?? [], locked: configured !== undefined || current.owner === "file",
    }, warnings: deps.roomWarnings?.() ?? [] });
  });

  app.put(`${prefix}/host/room-ceiling`, async (c) => {
    const bad = writeQuery(c);
    if (bad !== undefined) return bad;
    const coordinator = deps.coordinator?.();
    if (!coordinator) return refusal(c, 503, "coordinator-unavailable");
    const request = { document: ROOM_CEILING, action: "room-ceiling-put", ...asked(c) };
    // Audit a locked form even if it has a stale revision.
    if (deps.configuredRooms?.() !== undefined || roomDocument(coordinator.current(ROOM_CEILING)).owner === "file") return result(c, await coordinator.change({ ...request, next: refuseLockedRooms }));
    const input = roomLimitInput.safeParse(await jsonBody(c));
    if (!input.success) return invalidBody(c, input.error.issues);
    const expected = ifMatch(c);
    if (expected === null) return refusal(c, 400, "invalid-if-match");
    if (expected === undefined) return refusal(c, 428, "if-match-required");
    const changed = await coordinator.change({ ...request, ifRevision: expected, next: (current) => deps.configuredRooms?.() !== undefined ? refuseLockedRooms() : changeRooms(current, input.data) });
    return result(c, changed, { held: deps.heldByRooms?.() ?? [] });
  });

  // A vote's first triage needs no If-Match and gets `409 already-exists` when one is there; a later one replaces
  // exactly the revision in `If-Match`. One fenced transaction holds the row and its audit row (coordinator record).
  app.post(`${prefix}/quality/triage`, async (c) => {
    const bad = writeQuery(c);
    if (bad !== undefined) return bad;
    const checked = triageInputSchema.strict().safeParse(await jsonBody(c));
    if (!checked.success) return invalidBody(c, checked.error.issues);
    const expected = ifMatch(c);
    if (expected === null) return refusal(c, 400, "invalid-if-match");
    const key = `${checked.data.agentId}/${checked.data.replyId}`;
    if (key.length > 128) return refusal(c, 400, "invalid-body", { fields: ["replyId"] });
    const coordinator = deps.coordinator?.();
    if (coordinator === undefined) return refusal(c, 503, "coordinator-unavailable");
    // `asked(c)` goes last, so no key written here can replace the caller or its allowlist condition (decision 622).
    const result = await coordinator.record({
      target: "quality_triage", key, action: expected === undefined ? "triage-create" : "triage-update",
      write: async (tx) => {
        const done = await writeTriage(tx, deps.store.schema, checked.data, expected);
        return done.ok ? { ok: true, revision: done.row.revision, fromRevision: done.fromRevision, value: done.row }
          : { ok: false, status: done.code === "vote-not-found" ? 404 : 409, code: done.code, revision: done.revision };
      },
      ...asked(c),
    });
    if (!result.ok) return c.json({ error: result.code, ...(result.revision === undefined ? {} : { revision: result.revision }) }, result.status);
    return c.json({ ok: true, applied: true, auditId: result.auditId, revision: result.revision, triage: result.value }, expected === undefined ? 201 : 200);
  });

  app.get(`${prefix}/quality/retention`, async (c) => {
    const coordinator = deps.coordinator?.();
    if (coordinator === undefined) return refusal(c, 503, "coordinator-unavailable");
    const stored = await readEntry(deps.db, deps.store.schema, "host", "votes_retention");
    return c.json({ ...coordinator.current(VOTES_RETENTION_DOCUMENT) as { days: number; maxDays: number; minDays?: number } | undefined, revision: stored?.revision ?? 0 });
  });

  app.put(`${prefix}/quality/retention`, async (c) => {
    const bad = writeQuery(c);
    if (bad !== undefined) return bad;
    const days = z.number().int().min(votesRetentionRange.min).max(votesRetentionRange.max);
    // `maxDays` and `minDays` (null turns the floor off) are the operator's; a chat admin's change to either is refused.
    const checked = z.strictObject({ days, maxDays: days.optional(), minDays: days.nullable().optional() }).safeParse(await jsonBody(c));
    if (!checked.success) return invalidBody(c, checked.error.issues);
    const expected = ifMatch(c);
    if (expected === null) return refusal(c, 400, "invalid-if-match");
    if (expected === undefined) return refusal(c, 428, "if-match-required");
    const coordinator = deps.coordinator?.();
    if (coordinator === undefined) return refusal(c, 503, "coordinator-unavailable");
    const { days: wanted, maxDays, minDays } = checked.data;
    const next = (current: unknown): unknown => {
      const merged: Record<string, unknown> = { ...(current as Record<string, unknown> | undefined), days: wanted, ...(maxDays === undefined ? {} : { maxDays }) };
      const { minDays: floor, ...kept } = merged;
      const nextFloor = minDays === undefined ? floor : minDays ?? undefined;
      return nextFloor === undefined ? kept : { ...kept, minDays: nextFloor };
    };
    const result = await coordinator.change({ document: VOTES_RETENTION_DOCUMENT, next, ifRevision: expected, action: "votes-retention-put", ...asked(c) });
    if (!result.ok) return c.json({ error: result.code, ...(result.fields === undefined ? {} : { fields: result.fields }), ...(result.revision === undefined ? {} : { revision: result.revision }) }, result.status);
    return c.json({ ok: true, applied: result.applied, auditId: result.auditId, revision: result.revision });
  });

  // The reads a form picks from (ADR 0079 section 2): the models an agent may run on and the tools it may be given.
  app.get(`${prefix}/routes`, (c) => {
    const catalogue = deps.routes?.();
    return catalogue === undefined ? refusal(c, 503, "routes-unavailable") : c.json({ items: routesView(catalogue) });
  });

  app.get(`${prefix}/skills`, () => skillsResponse(deps.skills?.(), deps.skillPackages));

  // The setup choices an administrator can pick a connector from, with what this engine has of each kind now.
  app.get(`${prefix}/connectors/catalogue`, (c) => c.json(connectorDirectoryView(deps.connectors?.())));

  // POST carries a candidate only. There is no apply mode or change coordinator on this route.
  app.post(`${prefix}/connectors/zone-preview`, async (c) => {
    const checked = zone.safeParse(await jsonBody(c));
    if (!checked.success) return refusal(c, 400, "connector-zone-invalid");
    try {
      const impact = runningZonePreview(checked.data, deps.zoneSource?.());
      return impact === undefined ? refusal(c, 503, "zone-preview-unavailable") : c.json(impact);
    } catch (error) {
      if (!(error instanceof ConnectorRefusal)) throw error;
      if (["connector-zone-invalid", "connector-zone-taken", "connector-unknown"].includes(error.code)) return refusal(c, 400, error.code);
      return refusal(c, 503, "zone-preview-unavailable");
    }
  });

  app.get(`${prefix}/agents/offer`, (c) => {
    const offer = deps.offer?.();
    return offer === undefined ? refusal(c, 503, "offer-unavailable") : c.json({
      tools: offer.tools, toolEntries: offer.toolEntries, skillsCommit: offer.skillsCommit,
      skills: offer.skills, skillEntries: offer.skillEntries, internet: offer.internet,
      sealedBody: [adminSealedBodyVersion],
    });
  });

  // Agents as admin documents (ADR 0079 amendment): list, show, create, edit and remove, each write through the change
  // coordinator with its audit row. `?dryRun=true` checks everything a write would, the workspace's `/me` included, and
  // commits nothing. A token arrives only in the body, `{ custody: "host-ref", ref }` or `{ custody: "sealed-db", value }`,
  // and never comes back: a read shows `set`, `missing` or `unreadable`. A read lists file and page agents by owner too.
  const agentsNow = (c: Context): AdminAgents | Response => deps.agents?.() ?? refusal(c, 503, "coordinator-unavailable");
  const dryRunOf = (c: Context): boolean | null => {
    const search = new URL(c.req.url).search;
    return search === "" ? false : search === "?dryRun=true" ? true : null;
  };
  app.post(`${prefix}/skills`, async (c) => {
    const dryRun = dryRunOf(c);
    if (dryRun === null) return refusal(c, 400, "invalid-query");
    const coordinator = deps.coordinator?.(), source = deps.skills?.(), packages = deps.skillPackages;
    if (!coordinator || !source) return refusal(c, 503, "coordinator-unavailable");
    if (!packages?.root) return refusal(c, 409, "skills-add-disabled");
    const bytes = c.get("body") ?? new Uint8Array(await c.req.raw.arrayBuffer());
    if (bytes.length > skillLimits.wire) return refusal(c, 413, "body-too-large");
    const result = await packages.add(coordinator, deps.store, asked(c), bytes, dryRun);
    if (!result.ok) return refusal(c, result.status, result.code);
    return c.json({ ...result, skill: result.skill && addedView(source, packages, result.skill) }, result.applied ? 201 : 200);
  });
  app.delete(`${prefix}/skills/:name`, async (c) => {
    const dryRun = dryRunOf(c), name = c.req.param("name");
    if (dryRun === null) return refusal(c, 400, "invalid-query");
    if (!skillName.test(name)) return refusal(c, 400, "invalid-skill-name");
    const coordinator = deps.coordinator?.(), packages = deps.skillPackages;
    if (!coordinator || !packages || !deps.skills?.()) return refusal(c, 503, "coordinator-unavailable");
    const expected = ifMatch(c);
    if (expected === null) return refusal(c, 400, "invalid-if-match");
    if (expected === undefined) return refusal(c, 428, "if-match-required");
    const result = await packages.remove(coordinator, asked(c), name, expected, dryRun);
    return result.ok ? c.json(result) : refusal(c, result.status, result.code);
  });
  const agentCaller = (c: Context<Env>) => {
    const caller = c.get("caller");
    return { handoff: asked(c), operator: caller.kind === "root" || (caller.kind === "token" && caller.scopes.includes("operator:admin")) };
  };
  // A host-ref names exactly `file:<agentId>.token` in the operator's token folder; any other name is refused.
  const tokenShape = z.discriminatedUnion("custody", [z.strictObject({ custody: z.literal("host-ref"), ref: z.string() }), z.strictObject({ custody: z.literal("sealed-db"), value: z.string().regex(/^[\x21-\x7e]{1,4096}$/) })]);
  const tokenInput = (raw: z.infer<typeof tokenShape>): TokenInput => raw.custody === "host-ref" ? { custody: "host-ref" } : { custody: "sealed-db", token: seal(raw.value) };
  const refFits = (raw: z.infer<typeof tokenShape> | undefined, agentId: unknown): boolean => raw?.custody !== "host-ref" || raw.ref === `file:${String(agentId)}.token`;
  const agentBody = z.looseObject({ token: tokenShape.optional(), state: z.never().optional() });
  type AgentAnswer = Awaited<ReturnType<AdminAgents["create"]>>;
  const agentReply = (c: Context, result: AgentAnswer, created = false): Response => {
    if (!result.ok && result.code === "room-not-allowed") return c.json({ error: result.code, advice: "Remove the room or ask the operator to allow it in the host room limit." }, result.status);
    if (!result.ok) return c.json({ error: result.code, ...(result.fields === undefined ? {} : { fields: result.fields }), ...(result.revision === undefined ? {} : { revision: result.revision }) }, result.status);
    return c.json({ ok: true, applied: result.applied, ...(result.dryRun === true ? { dryRun: true } : {}), auditId: result.auditId, revision: result.revision, change: result.change, skills: result.skills }, created && result.applied ? 201 : 200);
  };
  const agentId = (c: Context): string | undefined => { const id = c.req.param("id"); return id !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(id) ? id : undefined; };

  app.get(`${prefix}/agents`, async (c) => {
    const agents = agentsNow(c);
    return agents instanceof Response ? agents : c.json({ items: await agents.list() });
  });
  app.get(`${prefix}/agents/:id`, async (c) => {
    const agents = agentsNow(c);
    const id = agentId(c);
    if (agents instanceof Response) return agents;
    if (id === undefined) return refusal(c, 400, "invalid-agent-id");
    const shown = await agents.show(id);
    if (!shown.ok) return c.json({ error: shown.code }, shown.status);
    if (shown.view.revision !== undefined) c.header("etag", `"rev-${String(shown.view.revision)}"`);
    return c.json(shown.view);
  });
  app.get(`${prefix}/agents/:id/room-permissions`, async (c) => {
    const agents = agentsNow(c);
    const id = agentId(c);
    if (agents instanceof Response) return agents;
    if (id === undefined) return refusal(c, 400, "invalid-agent-id");
    const result = await agents.roomPermissions(id);
    return result.ok ? c.json({ permissions: result.permissions }) : c.json({ error: result.code }, result.status);
  });
  app.post(`${prefix}/agents`, async (c) => {
    const caller = c.get("caller");
    if (caller.kind === "app" && c.get("bodySealed") !== true) return refused(c, 400, "sealed-body-required", "sealed-body-required", caller);
    const agents = agentsNow(c);
    const dryRun = dryRunOf(c);
    if (agents instanceof Response) return agents;
    if (dryRun === null) return refusal(c, 400, "invalid-query");
    const checked = agentBody.safeParse(await jsonBody(c));
    if (!checked.success || checked.data.token === undefined) return invalidBody(c, checked.success ? [{ path: ["token"] }] : checked.error.issues);
    const { token, ...body } = checked.data;
    const named = typeof body["agent"] === "object" && body["agent"] !== null ? (body["agent"] as Record<string, unknown>)["agentId"] : undefined;
    if (!refFits(token, named)) return invalidBody(c, [{ path: ["token", "ref"] }]);
    return agentReply(c, await agents.create(body, tokenInput(token), agentCaller(c), dryRun), true);
  });
  app.patch(`${prefix}/agents/:id`, async (c) => {
    const caller = c.get("caller");
    const rawBody = await jsonBody(c);
    if (caller.kind === "app" && c.get("bodySealed") !== true && (caller.surface === "rc-modal" || (typeof rawBody === "object" && rawBody !== null && Object.hasOwn(rawBody, "token")))) {
      return refused(c, 400, "sealed-body-required", "sealed-body-required", caller);
    }
    const agents = agentsNow(c);
    const dryRun = dryRunOf(c);
    const id = agentId(c);
    if (agents instanceof Response) return agents;
    if (dryRun === null) return refusal(c, 400, "invalid-query");
    if (id === undefined) return refusal(c, 400, "invalid-agent-id");
    const checked = agentBody.safeParse(rawBody);
    if (!checked.success) return invalidBody(c, checked.error.issues);
    const expected = ifMatch(c);
    if (expected === null) return refusal(c, 400, "invalid-if-match");
    const { token, ...body } = checked.data;
    if (!refFits(token, id)) return invalidBody(c, [{ path: ["token", "ref"] }]);
    return agentReply(c, await agents.patch(id, body, token === undefined ? undefined : tokenInput(token), agentCaller(c), expected, dryRun));
  });
  app.delete(`${prefix}/agents/:id`, async (c) => {
    const agents = agentsNow(c);
    const dryRun = dryRunOf(c);
    const id = agentId(c);
    if (agents instanceof Response) return agents;
    if (dryRun === null) return refusal(c, 400, "invalid-query");
    if (id === undefined) return refusal(c, 400, "invalid-agent-id");
    const expected = ifMatch(c);
    if (expected === null) return refusal(c, 400, "invalid-if-match");
    return agentReply(c, await agents.remove(id, agentCaller(c), expected, dryRun));
  });

  // Per-agent behavioural lessons (ADR 0084): list, add, edit, preview/promote room or person lessons, and delete.
  const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const lessonsQuery = z.strictObject({
    scope: z.enum([...lessonScopes, "all"]).optional(),
    roomId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    limit: z.string().regex(/^[0-9]{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(200)).optional(),
  });
  const lessonAddBody = z.strictObject({ text: z.string().min(1).max(500), sourceReplyId: z.string().min(1).max(128).optional() });
  const lessonEditBody = z.strictObject({ text: z.string().min(1).max(500) });

  const lessonWrite = (c: Context<Env>, opts: { needLessonId?: boolean; ifMatch?: "none" | "optional" | "required"; allowDryRun?: boolean } = {}) => {
    const dryRun = opts.allowDryRun === true ? dryRunOf(c) : false;
    if (dryRun === null) return refusal(c, 400, "invalid-query");
    if (opts.allowDryRun !== true) { const bad = writeQuery(c); if (bad !== undefined) return bad; }
    const id = agentId(c);
    if (id === undefined) return refusal(c, 400, "invalid-agent-id");
    const lessonId = c.req.param("lessonId");
    if (opts.needLessonId === true && (lessonId === undefined || !uuidShape.test(lessonId))) return refusal(c, 400, "invalid-lesson-id");
    const lessons = deps.lessons;
    if (lessons === undefined) return refusal(c, 503, "lessons-unavailable");
    const coordinator = deps.coordinator?.();
    if (coordinator === undefined) return refusal(c, 503, "coordinator-unavailable");
    let expected: number | undefined;
    if (opts.ifMatch !== undefined && opts.ifMatch !== "none") {
      const parsed = ifMatch(c);
      if (parsed === null) return refusal(c, 400, "invalid-if-match");
      if (opts.ifMatch === "required" && parsed === undefined) return refusal(c, 428, "if-match-required");
      expected = parsed;
    }
    return { id, lessonId: lessonId ?? "", lessons, coordinator, expected, dryRun };
  };
  const lessonFail = (c: Context, out: { readonly status: 403 | 404 | 409; readonly code: string; readonly revision?: number | undefined }): Response =>
    c.json({ error: out.code, ...(out.revision === undefined ? {} : { revision: out.revision }) }, out.status);

  app.get(`${prefix}/agents/:id/lessons`, async (c) => {
    const id = agentId(c);
    if (id === undefined) return refusal(c, 400, "invalid-agent-id");
    if (deps.lessons === undefined) return refusal(c, 503, "lessons-unavailable");
    const checked = lessonsQuery.safeParse(c.req.query());
    if (!checked.success) return refusal(c, 400, "invalid-query", { fields: [...new Set(checked.error.issues.map((issue) => issue.path.join(".")))] });
    const caller = c.get("caller");
    const askedScope = checked.data.scope;
    // Room- and person-scoped lessons require write:workspace, operator:admin, root, or a live-verified Class 2 admin (ADR 0084).
    let scope: "agent" | "room" | "person" | "all";
    if (askedScope === "agent") {
      scope = "agent";
    } else if (caller.kind === "root" || (caller.kind === "token" && (caller.scopes.includes("write:workspace") || caller.scopes.includes("operator:admin")))) {
      scope = askedScope ?? "all";
    } else if (caller.kind === "app") {
      if (askedScope === undefined && checked.data.roomId === undefined) {
        scope = "agent";
      } else {
        const denied = await requireLiveAdmin(c, caller);
        if (denied !== undefined) return denied;
        scope = askedScope ?? "room";
      }
    } else if (askedScope === undefined && checked.data.roomId === undefined) {
      scope = "agent";
    } else {
      return refused(c, 403, "scope-required", "scope", caller);
    }
    const items = await deps.lessons.listForAdmin(id, { scope, roomId: checked.data.roomId, limit: checked.data.limit, now: new Date(now()) });
    return c.json({ items });
  });

  app.post(`${prefix}/agents/:id/lessons`, async (c) => {
    const ready = lessonWrite(c);
    if (ready instanceof Response) return ready;
    const checked = lessonAddBody.safeParse(await jsonBody(c));
    if (!checked.success) return invalidBody(c, checked.error.issues);
    const validated = validateLessonText(checked.data.text);
    if (!validated.ok) return refusal(c, 400, validated.code);
    const result = await ready.coordinator.record({
      target: "agent", key: `${ready.id}/lessons`, action: "lesson-add",
      write: async (tx) => {
        const done = await ready.lessons.learn({ agentId: ready.id, scope: "agent", text: validated.text, source: "admin", sourceReplyId: checked.data.sourceReplyId, now: new Date(now()) }, tx);
        return done.ok ? { ok: true, revision: done.lesson.revision, value: done } : { ok: false, status: 409, code: done.code };
      },
      ...asked(c),
    });
    if (!result.ok) return lessonFail(c, result);
    return c.json({ ok: true, applied: true, outcome: result.value.outcome, auditId: result.auditId, revision: result.revision, lesson: result.value.lesson }, result.value.outcome === "added" ? 201 : 200);
  });

  app.patch(`${prefix}/agents/:id/lessons/:lessonId`, async (c) => {
    const ready = lessonWrite(c, { needLessonId: true, ifMatch: "required" });
    if (ready instanceof Response) return ready;
    const checked = lessonEditBody.safeParse(await jsonBody(c));
    if (!checked.success) return invalidBody(c, checked.error.issues);
    const validated = validateLessonText(checked.data.text);
    if (!validated.ok) return refusal(c, 400, validated.code);
    const result = await ready.coordinator.record({
      target: "agent", key: `${ready.id}/lesson/${ready.lessonId}`, action: "lesson-edit",
      write: async (tx) => {
        const done = await ready.lessons.edit(ready.id, ready.lessonId, validated.text, ready.expected ?? 0, tx);
        return done.ok
          ? { ok: true, revision: done.lesson.revision, fromRevision: done.fromRevision, value: done.lesson }
          : { ok: false, status: done.code === "lesson-not-found" ? 404 : 409, code: done.code, revision: done.revision };
      },
      ...asked(c),
    });
    if (!result.ok) return lessonFail(c, result);
    return c.json({ ok: true, applied: true, auditId: result.auditId, revision: result.revision, lesson: result.value });
  });

  app.post(`${prefix}/agents/:id/lessons/:lessonId/promote`, async (c) => {
    const ready = lessonWrite(c, { needLessonId: true, ifMatch: "required", allowDryRun: true });
    if (ready instanceof Response) return ready;
    if (ready.dryRun) {
      const lesson = await ready.lessons.getForAdmin(ready.id, ready.lessonId);
      if (lesson === undefined) return refusal(c, 404, "lesson-not-found");
      if (lesson.scope === "agent") return refusal(c, 409, "lesson-already-shared");
      if (lesson.taintPersonal) return refusal(c, 409, "lesson-tainted-personal");
      if (lesson.revision !== ready.expected) return c.json({ error: "revision-conflict", revision: lesson.revision }, 409);
      return c.json({ ok: true, applied: false, dryRun: true, lesson });
    }
    const result = await ready.coordinator.record({
      target: "agent", key: `${ready.id}/lesson/${ready.lessonId}`, action: "lesson-promote",
      write: async (tx) => {
        const done = await ready.lessons.promote(ready.id, ready.lessonId, ready.expected ?? 0, tx);
        return done.ok
          ? { ok: true, revision: done.lesson.revision, fromRevision: done.fromRevision, value: done }
          : { ok: false, status: done.code === "lesson-not-found" ? 404 : 409, code: done.code, revision: done.revision };
      },
      ...asked(c),
    });
    if (!result.ok) return lessonFail(c, result);
    return c.json({ ok: true, applied: true, outcome: result.value.outcome, auditId: result.auditId, revision: result.revision, lesson: result.value.lesson });
  });

  app.delete(`${prefix}/agents/:id/lessons/:lessonId`, async (c) => {
    const ready = lessonWrite(c, { needLessonId: true, ifMatch: "optional" });
    if (ready instanceof Response) return ready;
    const result = await ready.coordinator.record({
      target: "agent", key: `${ready.id}/lesson/${ready.lessonId}`, action: "lesson-delete",
      write: async (tx) => {
        const done = await ready.lessons.remove(ready.id, ready.lessonId, ready.expected, tx);
        return done.ok
          ? { ok: true, revision: done.fromRevision, fromRevision: done.fromRevision, value: true }
          : { ok: false, status: done.code === "lesson-not-found" ? 404 : 409, code: done.code, revision: done.revision };
      },
      ...asked(c),
    });
    if (!result.ok) return lessonFail(c, result);
    return c.json({ ok: true, applied: true, auditId: result.auditId });
  });

  // The administrator's model providers (ADR 0079, "the administrator chooses the models", sections 1 and 2).
  const result = (c: Context, done: Awaited<ReturnType<Coordinator["change"]>>, extra: Record<string, unknown> = {}): Response => done.ok
    ? c.json({ ok: true, applied: done.applied, auditId: done.auditId, revision: done.revision, ...extra })
    : c.json({ error: done.code, ...(done.fields === undefined ? {} : { fields: done.fields }), ...(done.revision === undefined ? {} : { revision: done.revision }) }, done.status);
  /** A provider id from the path: one shaped like a key is refused before anything could log it. */
  const providerPath = (c: Context): string | Response => {
    const id = c.req.param("id") ?? "";
    if (containsSecretShape(id)) return refusal(c, 400, "model-route-key-shaped");
    return providerIdPattern.test(id) ? id : refusal(c, 400, "invalid-provider-id");
  };
  /** A write refused before it could change anything, audited by its fixed code alone (ADR 0079 section 9). */
  const auditedRefusal = async (c: Context<Env>, coordinator: Coordinator, action: string, code: string): Promise<Response> => result(c, await coordinator.change({
    document: ROUTES_ADMIN_DOCUMENT, action, next: () => { throw new ChangeRefused(code, 400, { audited: true }); }, ...asked(c),
  }));
  /** The id a write names: one shaped like a key is refused and audited, and neither record holds the id. */
  const writtenPath = async (c: Context<Env>, coordinator: Coordinator, action: string): Promise<string | Response> => {
    const id = c.req.param("id") ?? "";
    return containsSecretShape(id) ? auditedRefusal(c, coordinator, action, "model-route-key-shaped") : providerPath(c);
  };
  /** A key in a body: a value, never a host file or environment reference, which only the operator's files may name. */
  const keyOf = (body: Record<string, unknown>): { key?: string; refused?: string } => {
    const key = body["key"];
    if ("apiKeyFile" in body || (typeof key === "string" && /^(?:file|env):/.test(key))) return { refused: "route-key-file-host-only" };
    if (key === undefined) return {};
    return typeof key === "string" && /^[\x21-\x7e]{1,4096}$/.test(key) ? { key } : { refused: "invalid-body" };
  };
  const providersOf = (c: Context): { models: NonNullable<AdminAppDeps["providers"]>; coordinator: Coordinator } | Response => {
    const models = deps.providers;
    const coordinator = deps.coordinator?.();
    return models === undefined || coordinator === undefined ? refusal(c, 503, "providers-unavailable") : { models, coordinator };
  };
  const providerNamed = (coordinator: Coordinator, id: string): ProviderEntry | undefined => adminRoutesOf(coordinator.current(ROUTES_ADMIN_DOCUMENT)).providers.find((one) => one.id === id);
  const configuredRoutesOf = (doc: ReturnType<typeof adminRoutesOf>, providerId: string): { readonly id: string; readonly modelId: string; readonly enabled: boolean }[] =>
    doc.routes.flatMap((raw) => {
      const parsed = adminRouteSchema.safeParse(raw);
      return parsed.success && parsed.data.providerId === providerId
        ? [{ id: parsed.data.id, modelId: parsed.data.modelId, enabled: parsed.data.enabled }]
        : [];
    });

  app.get(`${prefix}/providers`, async (c) => {
    const ready = providersOf(c);
    if (ready instanceof Response) return ready;
    const { revision, payload } = await ready.coordinator.snapshot(ROUTES_ADMIN_DOCUMENT);
    const doc = adminRoutesOf(payload);
    // Recovery replaces the whole selection. Never label a partial read as complete.
    if (doc.routes.some((row) => !adminRouteSchema.safeParse(row).success)) return refusal(c, 503, "routes-unreadable");
    const items = await Promise.all(doc.providers.map(async (entry) => ({
      ...entry,
      destination: destinationDigest(entry),
      key: await keyState(deps.db, deps.store.schema, ready.models.custody, entry),
      routes: configuredRoutesOf(doc, entry.id),
    })));
    return c.json({ items, revision });
  });

  app.put(`${prefix}/providers/:id`, async (c) => {
    const bad = writeQuery(c);
    if (bad !== undefined) return bad;
    const ready = providersOf(c);
    if (ready instanceof Response) return ready;
    const id = await writtenPath(c, ready.coordinator, "provider-set");
    if (id instanceof Response) return id;
    const expected = ifMatch(c, true);
    if (expected === null) return refusal(c, 400, "invalid-if-match");
    const body = await jsonBody(c);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return refusal(c, 400, "invalid-body");
    const caller = c.get("caller");
    if (caller.kind === "app" && c.get("bodySealed") !== true && Object.hasOwn(body, "key")) {
      return refused(c, 400, "sealed-body-required", "sealed-body-required", caller);
    }
    const fields = Object.fromEntries(Object.entries(body).filter(([name]) => name !== "key"));
    const key = keyOf(body as Record<string, unknown>);
    const custody = ready.models.custody;
    if (key.key !== undefined && custody === undefined) return refusal(c, 409, "sealed-secrets-disabled");
    // Every refusal goes through the queue as an audited refusal, so the audit record holds it (section 9).
    let entry: ProviderEntry | undefined;
    let reason = key.refused;
    try { if (reason === undefined) entry = checkedEntry({ ...fields, id }); } catch (error) { reason = error instanceof ChangeRefused ? error.code : "invalid-body"; }
    if (entry?.url !== undefined && !await destinationAdmitted(entry.url, ready.models.fence)) reason = "route-destination-refused";
    const done = await ready.coordinator.change({
      document: ROUTES_ADMIN_DOCUMENT, ifRevision: expected, action: "provider-set",
      next: (current) => {
        if (reason !== undefined || entry === undefined) throw new ChangeRefused(reason ?? "invalid-body", 400, { audited: true });
        return withProvider(entry)(current);
      },
      // The entry and its key in one commit: a slot for any other destination is erased, and a key given here is sealed
      // for this entry's digest. Only a key makes the same entry commit again: an unchanged entry has no other slot.
      commitSame: key.key !== undefined,
      alongside: async (tx) => {
        if (entry === undefined) return;
        await eraseProviderKeys(tx, deps.store.schema, entry.id, slotIdOf(entry));
        if (key.key !== undefined && custody !== undefined) await sealProviderKey(tx, custody, entry, seal(key.key));
      },
      ...asked(c),
    });
    if (!done.ok && reason === "route-destination-refused") return c.json({ error: reason, fields: ["url"] }, 400);
    return result(c, done, entry === undefined ? {} : { destination: destinationDigest(entry), ...(key.key === undefined ? {} : { key: "set" }) });
  });

  app.put(`${prefix}/providers/:id/key`, async (c) => {
    const caller = c.get("caller");
    if (caller.kind === "app" && c.get("bodySealed") !== true) return refused(c, 400, "sealed-body-required", "sealed-body-required", caller);
    const bad = writeQuery(c);
    if (bad !== undefined) return bad;
    const ready = providersOf(c);
    if (ready instanceof Response) return ready;
    const id = await writtenPath(c, ready.coordinator, "provider-key-set");
    if (id instanceof Response) return id;
    const body = await jsonBody(c);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return refusal(c, 400, "invalid-body");
    const { destination, ...rest } = body as Record<string, unknown>;
    delete rest["key"];
    const key = keyOf(body as Record<string, unknown>);
    if (key.refused !== undefined) return auditedRefusal(c, ready.coordinator, "provider-key-set", key.refused);
    if (destination === undefined) return refusal(c, 400, "provider-destination-required");
    if (key.key === undefined || typeof destination !== "string" || Object.keys(rest).length > 0) return refusal(c, 400, "invalid-body");
    const custody = ready.models.custody;
    if (custody === undefined) return refusal(c, 409, "sealed-secrets-disabled");
    const value = seal(key.key);
    // Inside the queue: the published entry, and only for the destination the caller was shown.
    const done = await ready.coordinator.record({
      target: "route", key: "admin", action: "provider-key-set",
      write: async (tx) => {
        const entry = providerNamed(ready.coordinator, id);
        if (entry === undefined) return { ok: false, status: 404, code: "provider-not-found" };
        if (destinationDigest(entry) !== destination) return { ok: false, status: 409, code: "provider-destination-changed" };
        // The entry's own checks again, the offline profile among them, so no key is sealed for a public provider while
        // the engine is offline, whenever that provider was added (the same check the entry write runs).
        try { checkedEntry(entry); } catch (error) { return { ok: false, status: 409, code: error instanceof ChangeRefused ? error.code : "provider-destination-invalid" }; }
        return { ok: true, revision: await sealProviderKey(tx, custody, entry, value), value: undefined };
      },
      ...asked(c),
    });
    if (!done.ok) return c.json({ error: done.code }, done.status);
    // The routes on this provider take the new key at once: the admin routes are joined again with it.
    await ready.models.routes?.rejoin();
    return c.json({ ok: true, applied: true, auditId: done.auditId, key: "set" });
  });

  app.delete(`${prefix}/providers/:id`, async (c) => {
    const bad = writeQuery(c);
    if (bad !== undefined) return bad;
    const ready = providersOf(c);
    if (ready instanceof Response) return ready;
    const id = await writtenPath(c, ready.coordinator, "provider-remove");
    if (id instanceof Response) return id;
    const expected = ifMatch(c);
    if (expected === null) return refusal(c, 400, "invalid-if-match");
    const done = await ready.coordinator.change({
      document: ROUTES_ADMIN_DOCUMENT, ifRevision: expected, action: "provider-remove", next: withoutProvider(id),
      alongside: (tx) => eraseProviderKeys(tx, deps.store.schema, id), ...asked(c),
    });
    return result(c, done);
  });

  // The administrator's selection of models on one provider (ADR 0079 section 4): one narrowing part, then one widening
  // part, in one queue reservation (coordinator.ts changeSequence). The answer names what is live, read from the
  // published document after the sequence, never from what was asked.
  app.put(`${prefix}/providers/:id/selection`, async (c) => {
    const dryRun = dryRunOf(c);
    if (dryRun === null) return refusal(c, 400, "invalid-query");
    const ready = providersOf(c);
    if (ready instanceof Response) return ready;
    const engine = ready.models.routes;
    if (engine === undefined) return refusal(c, 503, "providers-unavailable");
    const id = await writtenPath(c, ready.coordinator, "route-select");
    if (id instanceof Response) return id;
    const body = selectionSchema.safeParse(await jsonBody(c));
    if (!body.success) return invalidBody(c, body.error.issues);
    const picked = selectionChoices(body.data.models);
    if (!picked.ok) {
      // These refusals are audited by their code alone (section 9); a model id shaped like a key is never echoed.
      if (picked.code !== "invalid-body") await auditedRefusal(c, ready.coordinator, "route-select", picked.code);
      return c.json({ error: picked.code, fields: picked.fields }, 400);
    }
    const caller = asked(c);
    const parts = selectionParts(id, picked.choices, engine.settings, caller.caller.class === 2);
    const snapshotBefore = ready.coordinator.current(ROUTES_ADMIN_DOCUMENT);
    const request = { document: ROUTES_ADMIN_DOCUMENT, action: "route-select", dryRun, ...caller };
    const results = await ready.coordinator.changeSequence([
      { ...request, next: parts.narrowing, ...(body.data.ifRevision === undefined ? {} : { ifRevision: body.data.ifRevision }) },
      { ...request, next: parts.widening },
    ]);
    const [first, second] = results;
    /** A part refused before anything of it committed: its fixed code, the fields, revision and whole numbers it names. */
    const refusedReply = (part: Extract<SequenceResult[number], { ok: false }>): Response => c.json({
      error: part.code, ...("fields" in part && part.fields !== undefined ? { fields: part.fields } : {}),
      ...("revision" in part && part.revision !== undefined ? { revision: part.revision } : {}), ...("detail" in part && part.detail !== undefined ? part.detail : {}),
    }, part.status);
    if (first === undefined) return refusal(c, 404, "provider-not-found");
    if (!first.ok && first.code !== "admin-publish-failed") return refusedReply(first);
    if (second !== undefined && !second.ok && second.code !== "admin-publish-failed" && second.code !== "not-run") return refusedReply(second);
    const mine = (doc: unknown) => new Map(adminRoutesOf(doc).routes.flatMap((raw) => {
      const route = adminRouteSchema.safeParse(raw);
      return route.success && route.data.providerId === id ? [[route.data.id, route.data] as const] : [];
    }));
    const before = parts.before(snapshotBefore);
    // The provider was there when the sequence ran (it refuses `provider-not-found` otherwise); read again, it may not be.
    let wanted: ReturnType<typeof parts.wanted>;
    try { wanted = parts.wanted(before); } catch { wanted = []; }
    const fileRoutes = engine.fileRoutes() ?? 0;
    if (dryRun) {
      const diff = selectionDiff(before, id, wanted);
      const stopping = new Set([...diff.removed, ...wanted.filter((route) => !route.enabled).map((route) => route.id)]);
      const others = adminRoutesOf(before).routes.filter((raw) => raw["providerId"] !== id).length;
      return c.json({
        dryRun: true, ...diff, ...selectionFigures(wanted, engine.settings),
        routeCount: { count: fileRoutes + others + wanted.length, limit: engine.maxRoutes },
        stoppedAgents: engine.agents().filter((agent) => stopping.has(agent.routeId)).map(({ agentId, routeId }) => ({ agentId, routeId })),
      });
    }
    // What is live now, against what was live before and what was asked.
    const was = mine(before);
    const now = mine(ready.coordinator.current(ROUTES_ADMIN_DOCUMENT));
    const hold = ready.coordinator.health().held.find((one) => one.document === ROUTES_ADMIN_DOCUMENT);
    const held = (part: typeof first | undefined): boolean => part !== undefined && !part.ok && part.code === "admin-publish-failed";
    const state = held(first) ? "not-run" : held(second) ? "held" : "not-run";
    const reason = hold?.reason ?? "not-run";
    const removed = [...was.keys()].filter((routeId) => !now.has(routeId));
    const added = wanted.filter((route) => !was.has(route.id) && isDeepStrictEqual(now.get(route.id), route)).map((route) => route.id);
    const changed = wanted.filter((route) => was.has(route.id) && !isDeepStrictEqual(was.get(route.id), route) && isDeepStrictEqual(now.get(route.id), route)).map((route) => route.id);
    const wantedIds = new Set(wanted.map((route) => route.id));
    const notApplied = [
      ...wanted.filter((route) => !isDeepStrictEqual(now.get(route.id), route)).map((route) => route.id),
      ...[...now.keys()].filter((routeId) => !wantedIds.has(routeId)),
    ].map((routeId) => ({ routeId, state: held(first) && !held(second) && was.has(routeId) && !wantedIds.has(routeId) ? "held" : state, reason }));
    const stoppedAll = hold?.stopped === true;
    const stoppedAgents = engine.agents().filter((agent) => !agent.live && (agent.routeId.startsWith(`@${id}/`) || (stoppedAll && agent.routeId.startsWith("@")))).map(({ agentId, routeId }) => ({ agentId, routeId }));
    const outcome = notApplied.length === 0 ? "applied" : removed.length + added.length + changed.length > 0 ? "partly-applied" : "not-applied";
    return c.json({
      outcome, ...(outcome === "partly-applied" ? { code: "selection-partly-applied" } : {}), removed, changed, added, notApplied, stoppedAgents,
      ...(hold === undefined || outcome === "applied" ? {} : { hold: { document: ROUTES_ADMIN_DOCUMENT, revision: hold.revision, reason: hold.reason, stopped: hold.stopped } }),
      ...(outcome === "applied" ? {} : { recovery: stoppedAll ? ["operator-resolve"] : ["discard-held", "operator-resolve"] }),
    });
  });

  app.get(`${prefix}/providers/:id/models`, async (c) => {
    const id = providerPath(c);
    if (id instanceof Response) return id;
    const ready = providersOf(c);
    if (ready instanceof Response) return ready;
    const query = z.strictObject({ refresh: z.enum(["true", "false"]).optional() }).safeParse(c.req.query());
    if (!query.success) return refusal(c, 400, "invalid-query");
    const entry = providerNamed(ready.coordinator, id);
    if (entry === undefined) return refusal(c, 404, "provider-not-found");
    const answer = await ready.models.lists.read(entry, query.data.refresh === "true");
    if (!answer.ok) return c.json({ error: answer.code }, answer.status);
    const doc = adminRoutesOf(ready.coordinator.current(ROUTES_ADMIN_DOCUMENT));
    if (doc.routes.some((row) => !adminRouteSchema.safeParse(row).success)) return refusal(c, 503, "routes-unreadable");
    const configured = configuredRoutesOf(doc, id);
    if (!answer.listed) return c.json({ listed: false, routes: configured });
    // Each model names the route it already is, who owns that route, and whether it is enabled; `routes` carries
    // every configured admin route for this provider, disabled ones and orphans no longer in the provider's list included.
    const fileRoutes = (deps.routes?.()?.routes ?? []).filter((route) => route.admin === undefined);
    const byModel = new Map(configured.map((route) => [route.modelId, route]));
    return c.json({ listed: true, routes: configured, models: answer.models.map((model) => {
      const file = fileRoutes.find((route) => route.model.provider === entry.provider && route.model.id === model.id && route.model.url === undefined);
      const admin = byModel.get(model.id);
      return {
        ...model,
        ...(admin !== undefined
          ? { routeId: admin.id, owner: "admin" as const, enabled: admin.enabled }
          : file !== undefined
            ? { routeId: file.id, owner: "file" as const, enabled: file.enabled }
            : {}),
      };
    }) });
  });

  app.notFound((c) => refusal(c, 404, "not-found"));
  app.onError((error, c) => {
    if (error.name === "BodyLimitError") return refusal(c, 413, "body-too-large");
    deps.log({ event: "admin-request-failed", ...classifyError(error).log });
    return refusal(c, 500, "internal");
  });
  return app;
}

/** Serves the admin app on its own socket; resolves once it listens, with the bound port and a close. */
export function listenAdmin(app: Hono<Env>, binding: AdminBinding, log: (line: Record<string, unknown>) => void): Promise<{ readonly port: number; close(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, hostname: binding.host, port: binding.port }, (info) => {
      server.off("error", reject);
      server.on("error", (error: Error) => { log({ event: "admin-listener-error", ...classifyError(error).log }); });
      log({ event: "admin-listening", port: info.port });
      resolve({ port: info.port, close: () => new Promise((done) => { server.close(() => { done(); }); }) });
    });
    server.once("error", reject);
  });
}
