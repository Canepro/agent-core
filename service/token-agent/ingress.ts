import { z } from "zod";
import { classifyError } from "../failures.ts";
import { releaseVersionPattern } from "../status.ts";
import type { UsageReport } from "../usage.ts";
import { signatureHeader, timestampHeader, maxSkewSeconds } from "../signing.ts";
import type { ApprovalEvent, ApprovalOutcome } from "./approval.ts";
import type { VoteEvent, VoteOutcome } from "./feedback.ts";
import type { LessonUndoEvent, LessonUndoOutcome, ReloadOutcome } from "./host.ts";
import type { HostEntry, Registry } from "./model.ts";
import type { EntryCheck } from "./page-source.ts";
import { MAX_RECORD_BYTES } from "../seats/record.ts";
import { type EngineMetrics, noteIngressRefusal } from "./metrics.ts";
import { agentRefusal } from "./policy.ts";
import type { Outcome, Presence } from "./presence.ts";
import type { StatusEvent, StatusOutcome } from "./status.ts";
import { relayBodyBytes } from "./wire.ts";
import type { SignInOutcome } from "../connectors/personal-signin.ts";
import { nameSlug as slug } from "../admin-client/agent-name.ts";

// The one door from the relay app (tools/token-app/): a slash command, a
// Retry click, a thumbs vote or an approval card's click (ADR 0070), HMAC-signed with the relay's secret in the same scheme as the
// engine's app contract (service/signing.ts, ADR 0028), with a nonce that is
// accepted once, for one of the host's agents: a click by its id, a slash
// command by the name typed (named below). The answer is the outcome only; the
// relay turns a refusal or an unavailable engine into a private notice for the
// person, and the engine never posts one. The same signing guards POST
// /reload, the registry's reload door (host.ts), and POST /v1/usage, the
// operator's read of settled model usage (`agent-core usage`). Personal sign-in
// (connectors/personal-signin.ts) comes through the same door: the confirm
// page's lookup of whose link it is, its Connect or Cancel, and a card's
// "New link" click.

const chatId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const agentId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
/** A typed name: an agent id, a username or a page name made into a slug (tools/token-app/src/relay.ts aliasPattern). */
const typedName = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
/** A sign-in link's state: 32 random bytes, base64url (connectors/personal-signin.ts). */
const signInState = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const envelope = { nonce: z.uuid(), appVersion: z.string().max(32).optional() };
export const relayEvent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("slash"), ...envelope, agentId: typedName, roomId: chatId, roomType: z.string().min(1).max(16).optional(), threadId: chatId.optional(), userId: chatId, username: z.string().min(1).max(120), text: z.string().min(1).max(8000) }).strict(),
  z.object({ kind: z.literal("status"), ...envelope, agentId: typedName, roomId: chatId, roomType: z.string().min(1).max(16), userId: chatId, username: z.string().min(1).max(120) }).strict(),
  z.object({ kind: z.literal("retry"), ...envelope, agentId, roomId: chatId, replyId: chatId, userId: chatId, username: z.string().min(1).max(120) }).strict(),
  z.object({ kind: z.literal("vote"), ...envelope, agentId, roomId: chatId, replyId: chatId, vote: z.enum(["up", "down"]), userId: chatId, username: z.string().min(1).max(120) }).strict(),
  z.object({ kind: z.literal("lesson-undo"), ...envelope, agentId, lessonId: z.uuid(), roomId: chatId, replyId: chatId, userId: chatId, username: z.string().min(1).max(120) }).strict(),
  z.object({ kind: z.literal("approval"), ...envelope, agentId, actionId: z.uuid(), decision: z.enum(["approve", "approve-thread", "approve-room", "deny"]), roomId: chatId, replyId: chatId, userId: chatId, username: z.string().min(1).max(120) }).strict(),
  z.object({ kind: z.literal("oauth-lookup"), ...envelope, state: signInState }).strict(),
  z.object({ kind: z.literal("oauth-callback"), ...envelope, state: signInState, decision: z.enum(["connect", "cancel"]), code: z.string().min(1).max(2048).regex(/^[\x21-\x7e]+$/).optional(),
    iss: z.string().min(1).max(512).optional(), emails: z.array(z.string().min(3).max(254)).max(20) }).strict(),
  z.object({ kind: z.literal("personal-share"), ...envelope, agentId, shareId: z.uuid(), roomId: chatId, replyId: chatId, userId: chatId }).strict(),
  z.object({ kind: z.literal("personal-disconnect"), ...envelope, agentId, registrationId: z.uuid(), roomId: chatId, replyId: chatId, userId: chatId }).strict(),
  z.object({ kind: z.literal("personal-allow"), ...envelope, agentId, registrationId: z.uuid(), roomId: chatId, replyId: chatId, userId: chatId }).strict(),
  z.object({ kind: z.literal("signin-link"), ...envelope, agentId, registrationId: z.uuid(), roomId: chatId, replyId: chatId, userId: chatId, username: z.string().min(1).max(120) }).strict(),
]);
export type RelayEvent = z.infer<typeof relayEvent>;

/** The main listener's paths. `/metrics` is not one of them: that scrape has its own port. */
export function dispatchHost(request: Request, doors: {
  ingress: (request: Request) => Promise<Response>;
  reload: (request: Request) => Promise<Response>;
  usage: (request: Request) => Promise<Response>;
  /** POST /v1/entry-check, only on a host whose source is the Agents page. */
  entryCheck?: ((request: Request) => Promise<Response>) | undefined;
  health: () => Response;
}): Response | Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/relay") return doors.ingress(request);
  if (path === "/reload") return doors.reload(request);
  if (path === "/v1/usage") return doors.usage(request);
  if (path === "/v1/entry-check" && doors.entryCheck !== undefined) return doors.entryCheck(request);
  if (path === "/healthz") return doors.health();
  return new Response(null, { status: 404 });
}

const reply = (status: number, body: Outcome | VoteOutcome | LessonUndoOutcome | ApprovalOutcome | StatusOutcome | SignInOutcome | ReloadReply | UsageReport | EntryCheck | { error: string } | (Outcome & { botUserId: string }) | { outcome: string; reason?: string; botUserId: string }): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface DoorOptions { verify: (signature: string | undefined, timestamp: string | undefined, body: string) => boolean; log(line: Record<string, unknown>): void }

/**
 * A signed JSON body, checked for size, signature and shape, whose nonce is accepted once; or the refusal to send. A
 * door may take a smaller body and answer a replayed nonce as an unsigned request (`limits`).
 */
function signedDoor<T extends { nonce: string }>(options: DoorOptions, shape: z.ZodType<T>, door: string, limits: { maxBytes: number; replayStatus: number } = { maxBytes: relayBodyBytes, replayStatus: 409 }) {
  const seen = new Map<string, number>();
  return async (request: Request): Promise<T | Response> => {
    const refused = (reason: string, status: number): Response => {
      options.log({ event: "token-agent-ingress-refused", ...(door === "relay" ? {} : { door }), reason });
      noteIngressRefusal(door, reason);
      return reply(status, { error: reason });
    };
    if (request.method !== "POST") return refused("method", 405);
    if (Number(request.headers.get("content-length") ?? "0") > limits.maxBytes) return refused("size", 413);
    const body = await request.text();
    if (Buffer.byteLength(body) > limits.maxBytes) return refused("size", 413);
    if (!options.verify(request.headers.get(signatureHeader) ?? undefined, request.headers.get(timestampHeader) ?? undefined, body)) return refused("signature", 401);
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { return refused("shape", 400); }
    const checked = shape.safeParse(parsed);
    if (!checked.success) return refused("shape", 400);
    // A signed body is good for maxSkewSeconds either side; its nonce once within that.
    const now = Date.now();
    for (const [nonce, at] of seen) if (now - at > 2 * maxSkewSeconds * 1000) seen.delete(nonce);
    if (seen.has(checked.data.nonce)) return refused("replay", limits.replayStatus);
    seen.set(checked.data.nonce, now);
    return checked.data;
  };
}

/** The names a typed name reaches an agent by: its id first, then its alias, its username and its page name's slug. */
export function typedNames(entry: Pick<HostEntry, "agent" | "slashAlias" | "profile">): [string, ...string[]] {
  return [entry.agent.agentId, entry.slashAlias, entry.agent.username.toLowerCase(), slug(entry.profile?.name)];
}

/** The one agent a typed name means: its exact id, else the one agent whose alias, username or page name it is. */
function named(entries: readonly HostEntry[], key: string): HostEntry | "unknown-agent" | "ambiguous-agent" {
  const exact = entries.find((entry) => entry.agent.agentId === key);
  if (exact !== undefined) return exact;
  const [only, ...more] = entries.filter((entry) => typedNames(entry).slice(1).includes(key));
  return only === undefined ? "unknown-agent" : more.length > 0 ? "ambiguous-agent" : only;
}

/**
 * The name about_me tells people to type after the slash command (host.ts): the operator's alias when it set one, else
 * the agent's page name as a slug when that slug is a name the relay takes and names this agent alone among `entries`
 * (named), else the agent's id, which always names it.
 */
export function slashNameFor(entry: HostEntry, entries: readonly HostEntry[]): string {
  if (entry.slashAlias !== entry.agent.agentId) return entry.slashAlias;
  const candidate = slug(entry.profile?.name);
  if (candidate === "" || !typedName.safeParse(candidate).success) return entry.slashAlias;
  const resolved = named(entries, candidate);
  return typeof resolved !== "string" && resolved.agent.agentId === entry.agent.agentId ? candidate : entry.slashAlias;
}

/** The bundled release is independent of the last version this process heard from a verified relay. */
export function relayVersions(appVersion: string | undefined, metrics: EngineMetrics | undefined) {
  let last: { relayVersion: string; relayLastSeenAt: string } | undefined;
  const shipped = appVersion?.split(".").map(Number);
  if (appVersion !== undefined) metrics?.setRelayVersion("shipped", appVersion);
  return {
    health: () => ({ appVersion, ...(last ?? { relayVersion: "not seen yet" }) }),
    observe: (version: string) => {
      const now = new Date();
      last = { relayVersion: version, relayLastSeenAt: now.toISOString() };
      metrics?.setRelayVersion("seen", version);
      metrics?.noteRelaySeen(version.split(".").every((part, i) => Number(part) === shipped?.[i]), now.getTime() / 1000);
    },
  };
}

/** The ingress handler for POST /relay; `entries` is the host's registry now (host.ts). Mount it on any fetch-style server. */
export function relayIngress(options: DoorOptions & {
  observeVersion?: (version: string) => void;
  presences: ReadonlyMap<string, Presence>;
  entries: () => readonly HostEntry[];
  vote(event: VoteEvent): Promise<VoteOutcome>;
  lessonUndo?: ((event: LessonUndoEvent) => Promise<LessonUndoOutcome>) | undefined;
  approve?: ((event: ApprovalEvent) => Promise<ApprovalOutcome>) | undefined;
  status?: ((event: StatusEvent, entry: HostEntry, presence: Presence | undefined) => Promise<StatusOutcome>) | undefined;
  /** Personal sign-in; absent while it is off, when its events are refused as unavailable. */
  signIn?: {
    lookup(state: string): Promise<SignInOutcome>;
    callback(event: Extract<RelayEvent, { kind: "oauth-callback" }>): Promise<SignInOutcome>;
    allow(event: Extract<RelayEvent, { kind: "personal-allow" }>): Promise<SignInOutcome>;
    link(event: Extract<RelayEvent, { kind: "signin-link" }>): Promise<SignInOutcome>;
  } | undefined;
}) {
  const door = signedDoor(options, relayEvent, "relay");
  // Neither what was typed nor which agents matched is logged: a typed name may be a person's username.
  const refused = (reason: "unknown-agent" | "ambiguous-agent"): Response => {
    options.log({ event: "token-agent-ingress-refused", reason });
    noteIngressRefusal("relay", reason);
    return reply(400, { outcome: "refused", reason });
  };
  return async (request: Request): Promise<Response> => {
    const event = await door(request);
    if (event instanceof Response) return event;
    if (event.appVersion !== undefined && releaseVersionPattern.test(event.appVersion)) options.observeVersion?.(event.appVersion);
    // A sign-in event names a link or a card, never chooses an agent: the state or the card's row decides whose it is.
    if (event.kind === "oauth-lookup" || event.kind === "oauth-callback" || event.kind === "signin-link" || event.kind === "personal-allow") {
      const signIn = options.signIn;
      if (signIn === undefined) return reply(503, { outcome: "refused", reason: "unavailable" });
      let outcome: SignInOutcome;
      try { outcome = event.kind === "oauth-lookup" ? await signIn.lookup(event.state) : event.kind === "oauth-callback" ? await signIn.callback(event) : event.kind === "personal-allow" ? await signIn.allow(event) : await signIn.link(event); }
      catch (error) {
        options.log({ event: "personal-signin-failed", kind: event.kind, ...classifyError(error).log });
        outcome = { outcome: "refused", reason: "unavailable" };
      }
      return reply(200, outcome);
    }
    // Only the agents this host runs: a signed event for any other is refused, never forwarded or guessed.
    const entry = event.kind === "slash" || event.kind === "status" ? named(options.entries(), event.agentId) : undefined;
    if (entry === "unknown-agent" || entry === "ambiguous-agent") return refused(entry);
    const presence = options.presences.get(entry?.agent.agentId ?? event.agentId);
    // Status runs before the presence === undefined short-circuit so owners and admins can inspect offline/draft/disabled agents (ADR 0076).
    if (event.kind === "status") {
      if (entry === undefined) return refused("unknown-agent");
      if (options.status === undefined) return reply(503, { outcome: "unavailable", reason: "not-listening" });
      let outcome: StatusOutcome;
      try { outcome = await options.status(event, entry, presence); } catch { outcome = { outcome: "unavailable", reason: "not-listening" }; }
      return reply(outcome.outcome === "unavailable" ? 503 : 200, outcome);
    }
    // A known agent that never started, such as one added turned off: the same notice as a stopped one.
    if (presence === undefined && entry !== undefined) return reply(503, { outcome: "unavailable", reason: agentRefusal(entry.agent) ?? "not-listening" });
    if (presence === undefined) return refused("unknown-agent");
    if (event.kind === "personal-disconnect") {
      const ended = await presence.disconnect(event).catch(() => false);
      if (!ended) options.log({ event: "personal-connections-failed", agentId: event.agentId, kind: "button" });
      return reply(200, ended ? { outcome: "accepted" } : { outcome: "refused", reason: "unavailable" });
    }
    if (event.kind === "personal-share") {
      const handled = await presence.share(event).catch(() => false);
      if (!handled) options.log({ event: "personal-share", agentId: event.agentId, outcome: "unavailable" });
      return reply(200, handled ? { outcome: "accepted" } : { outcome: "refused", reason: "unavailable" });
    }
    let outcome: Outcome | VoteOutcome | LessonUndoOutcome | ApprovalOutcome;
    try {
      outcome = event.kind === "slash" ? await presence.slash(event)
        : event.kind === "retry" ? await presence.retry(event)
        : event.kind === "vote" ? await options.vote(event)
        : event.kind === "lesson-undo" ? await options.lessonUndo?.(event) ?? { outcome: "refused", reason: "lesson-not-found" }
        // A host with no cards knows no card: the relay tells the clicker it is unavailable.
        : await options.approve?.(event) ?? { outcome: "refused", reason: "unknown-approval" };
    } catch {
      outcome = { outcome: "unavailable", reason: "not-listening" };
    }
    // A taken Retry or Undo names the bot that wrote the answer, so the relay can drop its button row (update.ts in the relay).
    const taken = (event.kind === "retry" && (outcome.outcome === "accepted" || (outcome.outcome === "refused" && outcome.reason === "duplicate")))
      || (event.kind === "lesson-undo" && (outcome.outcome === "accepted" || (outcome.outcome === "refused" && outcome.reason === "lesson-not-found")));
    // A slash command's room refusal carries where to ask instead, and names the bot so the relay can check which of
    // those rooms it is in (notify.ts in the relay); an asker refusal carries neither.
    const hinted = event.kind === "slash" && outcome.outcome === "refused" && "hint" in outcome && outcome.hint !== undefined;
    return reply(outcome.outcome === "unavailable" ? 503 : 200, taken || hinted ? { ...outcome, botUserId: presence.current().userId } : outcome);
  };
}

/** A routes reload as the door hears it (model-routes.ts RoutesReloadOutcome). */
export type RoutesReloadReply = { outcome: "applied"; version?: number | undefined; changed?: number | undefined } | { outcome: "refused"; reason: string };

/**
 * What POST /reload answers. Applied (200): the registry's outcome, with `routes` (the routes document's version and
 * the count of routes it changed) when the host has a routes document. Refused (409): the registry's refusal as before,
 * or, when the routes were refused, `scope: "routes"` and the routes' fixed reason, with the registry left unread.
 */
export type ReloadReply =
  | (Extract<ReloadOutcome, { outcome: "applied" }> & { routes?: { version: number; changed: number } })
  | Extract<ReloadOutcome, { outcome: "refused" }>
  | { outcome: "refused"; scope: "routes"; reason: string };

/**
 * POST /reload's two parts, in order: the model routes, then the registry. A refused routes document refuses the
 * request whole, with its fixed reason, and the registry is not read again; a routes reload that fails another way is
 * refused as `unavailable`. Only fixed codes, versions and counts are answered.
 */
export async function routesThenRegistry(routes: () => Promise<RoutesReloadReply>, registry: () => Promise<ReloadOutcome>): Promise<ReloadReply> {
  let routed: RoutesReloadReply;
  try { routed = await routes(); } catch { return { outcome: "refused", scope: "routes", reason: "unavailable" }; }
  if (routed.outcome === "refused") return { outcome: "refused", scope: "routes", reason: routed.reason };
  const outcome = await registry();
  if (outcome.outcome !== "applied" || routed.version === undefined) return outcome;
  return { ...outcome, routes: { version: routed.version, changed: routed.changed ?? 0 } };
}

/** A signed POST /reload that came before the host watched its registry source. */
const notWatching = { outcome: "refused", reason: "invalid" } as const;

/**
 * POST /reload's registry part (main.ts): the source read again, as a signed request asks. Once the host is closing (a
 * stop, or the ownership lost), the source is not asked: its watch may have ended, which takes the operator file's
 * change callback with it, and the Agents page may find nothing to change. The host answers itself instead, with the
 * registry it runs: refused as `stopping`, with that registry's version, and logged as any request's reload. So a stop
 * that comes after the routes were published answers the registry's `stopping`, whichever source the host has.
 */
export function registryRequest(parts: {
  closing(): boolean;
  host: { registry(): Registry; reload(next: unknown, via: "request"): Promise<ReloadOutcome> };
  source: { request(): Promise<ReloadOutcome> | undefined };
}): () => Promise<ReloadOutcome> {
  return () => parts.closing() ? parts.host.reload(parts.host.registry(), "request") : parts.source.request() ?? Promise.resolve(notWatching);
}

/**
 * POST /reload, signed with the relay's secret like /relay: it asks the host to read its routes document and registry
 * file again (routesThenRegistry, host.ts). The body names nothing to apply, so whoever can sign it can only ask for
 * what the files already say.
 */
export function reloadIngress(options: DoorOptions & { reload(): Promise<ReloadReply> }) {
  const door = signedDoor(options, z.object({ kind: z.literal("reload"), nonce: z.uuid() }).strict(), "reload");
  return async (request: Request): Promise<Response> => {
    const event = await door(request);
    if (event instanceof Response) return event;
    const outcome = await options.reload();
    return reply(outcome.outcome === "applied" ? 200 : 409, outcome);
  };
}

/** The largest body POST /v1/usage takes: a kind and a nonce. */
export const usageBodyBytes = 1000;

/**
 * POST /v1/usage, signed with the relay's secret like /relay, read only: the engine's model usage once its count writes
 * have settled (main.ts), as `agent-core usage` reads it. The body names nothing but the request's nonce, which is
 * accepted once; a replayed one is refused as unsigned. A read that fails answers 503 and logs only its error's class
 * and code.
 */
export function usageIngress(options: DoorOptions & { usage(): Promise<UsageReport> }) {
  const door = signedDoor(options, z.object({ kind: z.literal("usage"), nonce: z.uuid() }).strict(), "usage", { maxBytes: usageBodyBytes, replayStatus: 401 });
  return async (request: Request): Promise<Response> => {
    const event = await door(request);
    if (event instanceof Response) return event;
    return failClosed((line) => { options.log(line); }, { event: "token-agent-usage-failed", error: "usage unavailable" }, async () => reply(200, await options.usage()));
  };
}

/**
 * A signed read-only door's answer, fail closed: a read that throws answers 503 with the door's fixed `error`, and logs
 * `event` with only the error's own class and code, never its message, cause or a status.
 */
async function failClosed(log: (line: Record<string, unknown>) => void, fixed: { event: string; error: string }, read: () => Response | Promise<Response>): Promise<Response> {
  try { return await read(); } catch (error) {
    const { errorClass, errorCode } = classifyError(error).log;
    log({ event: fixed.event, ...(errorClass === undefined ? {} : { errorClass }), ...(errorCode === undefined ? {} : { errorCode }) });
    return reply(503, { error: fixed.error });
  }
}

/** The largest body POST /v1/entry-check takes: a kind, a nonce, a seat id and one record at its own cap. */
export const entryCheckBodyBytes = MAX_RECORD_BYTES + 1024;

/**
 * POST /v1/entry-check, signed with the relay's secret like /relay, read only: the Agents page asks, before a Save,
 * whether the engine would run a seat's record as it stands (page-source.ts checkEntry), so a record publish would
 * refuse is never saved as one that stops the agent. The answer is `ok`, or the fixed code publish would refuse it with
 * and the advice sentence the engine reports beside it. Nothing changes: no state, no record, no audit row; one log
 * line with the code alone, never the record's text. A check that throws answers 503, as /v1/usage does (failClosed).
 */
export function entryCheckIngress(options: DoorOptions & { check(agentId: string, record: unknown, engineId: string): EntryCheck | Promise<EntryCheck> }) {
  const shape = z.object({ kind: z.literal("entry-check"), nonce: z.uuid(), engineId: chatId, agentId, record: z.record(z.string(), z.unknown()) }).strict();
  const door = signedDoor(options, shape, "entry-check", { maxBytes: entryCheckBodyBytes, replayStatus: 409 });
  return async (request: Request): Promise<Response> => {
    const event = await door(request);
    if (event instanceof Response) return event;
    return failClosed((line) => { options.log(line); }, { event: "page-entry-check-failed", error: "entry check unavailable" }, async () => {
      const outcome = await options.check(event.agentId, event.record, event.engineId);
      options.log({ event: "page-entry-checked", agentId: event.agentId, reason: outcome.outcome === "ok" ? "ok" : outcome.reason });
      if (outcome.outcome === "refused" && outcome.reason === "engine-mismatch") return reply(409, outcome);
      return reply(outcome.outcome === "refused" && outcome.reason === "unknown-agent" ? 400 : 200, outcome);
    });
  };
}
