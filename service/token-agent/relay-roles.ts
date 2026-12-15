import { randomUUID } from "node:crypto";
import type { Fetch } from "../tools/http.ts";
import type { AskerFacts } from "./policy.ts";

// Where the engine learns an asker's roles. A bot token's users.info of
// another person carries no roles unless the bot holds
// view-full-other-user-info, which the engine never asks for: that grant
// shows every bot every user's emails, phones and custom fields. So the
// roles come down a ladder, and a missing one is never read as "none":
//   (a) users.info carried roles (a self read, or a workspace that granted
//       the permission): they are used, with no other call;
//   (b) the relay app's signed POST /asker-roles (tools/token-app,
//       0.1.4) is configured: it is asked, and a failure refuses the asker
//       as asker-roles-unavailable, never answered;
//   (c) neither: TOKEN_AGENT_MISSING_ROLES_POLICY decides, either
//       allow-without-roles (the default, logged as a warning at start:
//       guests and REST bots then go unfiltered) or refuse.
// With the relay, the engine probes it at start with a bot's own id and
// keeps probing every 30 s while it fails; the state shows on /healthz and
// on the Agents page (page-report.ts). Logs carry fixed codes only, never a
// user id, a role or a body.

export type RoleSource = "users-info" | "relay" | "none";
export type MissingRolesPolicy = "allow-without-roles" | "refuse";
/** Why a relay lookup failed, as a fixed class. */
export type RoleLookupReason = "http-404" | "http-401" | "http-4xx" | "http-5xx" | "timeout" | "network" | "invalid-response" | "bot-role-missing";
export type RoleLookup = { state: "ok" } | { state: "failing"; since: string; reason: RoleLookupReason };
/** The relay's answer for one user id, or why there is none. */
export type RelayRoles =
  | { ok: true; found: true; roles: string[]; type: string; active: boolean; federated?: boolean | undefined }
  | { ok: true; found: false }
  | { ok: false; reason: Exclude<RoleLookupReason, "bot-role-missing"> };
export type RelayRoleLookup = (userId: string, signal?: AbortSignal) => Promise<RelayRoles>;

const lookupTimeoutMs = 3_000;
const maxAnswerBytes = 16 * 1024;
const reprobeMs = 30_000;
const resolveTtlMs = 30_000;
const maxResolvedUsers = 10_000;
const urlShape = /^https?:\/\/[^/]+\/.+/;

/** TOKEN_AGENT_MISSING_ROLES_POLICY: allow-without-roles when unset or empty, refuse, or a stopped start. */
export function missingRolesPolicy(raw: string | undefined): MissingRolesPolicy {
  if (raw === undefined || raw === "") return "allow-without-roles";
  if (raw === "allow-without-roles" || raw === "refuse") return raw;
  throw new Error("setting-invalid: TOKEN_AGENT_MISSING_ROLES_POLICY");
}

/**
 * The relay's POST /asker-roles: TOKEN_AGENT_RELAY_ROLES_URL when set, which must share the origin of the update and
 * notify URLs that are set; else the update URL with its last `/update` made `/asker-roles`; else, with no update
 * URL, the notify URL with its last `/notify` made `/asker-roles`; else none (step (c) of the ladder).
 */
export function relayRolesUrl(updateUrl: string | undefined, notifyUrl: string | undefined, override: string | undefined): string | undefined {
  if (override !== undefined && override !== "") {
    let origin: string;
    try { origin = new URL(override).origin; } catch { throw new Error("token-agent-relay-roles-url-invalid"); }
    if (!urlShape.test(override)) throw new Error("token-agent-relay-roles-url-invalid");
    for (const other of [updateUrl, notifyUrl]) {
      if (other === undefined || other === "") continue;
      let otherOrigin: string | undefined;
      try { otherOrigin = new URL(other).origin; } catch { otherOrigin = undefined; }
      if (otherOrigin !== origin) throw new Error("token-agent-relay-roles-url-invalid");
    }
    return override;
  }
  if (updateUrl !== undefined && updateUrl !== "") return updateUrl.endsWith("/update") ? `${updateUrl.slice(0, -"/update".length)}/asker-roles` : undefined;
  if (notifyUrl?.endsWith("/notify") === true) return `${notifyUrl.slice(0, -"/notify".length)}/asker-roles`;
  return undefined;
}

const invalid = { ok: false, reason: "invalid-response" } as const;

/**
 * The relay's body: `{ found: false }`, `{ found: true, roles, type, active }` (0.1.4/0.1.5), or that with `federated`
 * (0.1.6+). Every key the engine reads is checked strictly, and a missing or mistyped one fails closed. Keys it does not
 * read are ignored, so a newer relay that adds one still works with this engine; the answer is unsigned, and the 16 KiB
 * cap bounds it. The engine never passes an unread key on. Because engines from 0.11.4 on ignore an unknown key, a
 * future relay must not rely on a new key to restrict access: those engines would admit the asker. A restriction needs
 * an engine change that reads (and requires) the key, as `resolve` requires `federated`.
 */
function relayAnswer(text: string): RelayRoles {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return invalid; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid;
  const body = value as Record<string, unknown>;
  if (body["found"] === false) return { ok: true, found: false };
  if (body["found"] !== true) return invalid;
  const { roles, type, active, federated } = body;
  if (!Array.isArray(roles) || roles.length > 200 || roles.some((role) => typeof role !== "string" || role.length > 128)) return invalid;
  if (typeof type !== "string" || type.length > 64 || typeof active !== "boolean") return invalid;
  if (Object.hasOwn(body, "federated") && typeof federated !== "boolean") return invalid;
  return { ok: true, found: true, roles: roles as string[], type, active, ...(typeof federated === "boolean" ? { federated } : {}) };
}

/** Reads at most `maxBytes` UTF-8 bytes from `response`, cancelling the stream as soon as a body passes the limit. */
async function readBoundedText(response: Response, maxBytes: number): Promise<string | undefined> {
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    if (!/^\d+$/.test(trimmed) || Number(trimmed) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
  }
  let bytes: Uint8Array;
  if (response.body === null) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) return undefined;
    bytes = new Uint8Array(buffer);
  } else {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        const chunk = part.value;
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return undefined;
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * One signed POST /asker-roles per call: `{ nonce, userId }`, 3 s at most, no redirect, a 16 KiB answer at most.
 * A failure comes back as its fixed class; only the caller's own abort throws, since that is no relay failure.
 */
export function relayRoleLookup(options: { url: string; sign(body: string): Record<string, string>; fetch: Fetch }): RelayRoleLookup {
  if (!urlShape.test(options.url)) throw new Error("token-agent-relay-roles-url-invalid");
  return async (userId, signal) => {
    const body = JSON.stringify({ nonce: randomUUID(), userId });
    const timeout = AbortSignal.timeout(lookupTimeoutMs);
    const failed = (error: unknown): RelayRoles => {
      if (signal?.aborted === true) throw error;
      return { ok: false, reason: timeout.aborted ? "timeout" : "network" };
    };
    let response: Response;
    try {
      response = await options.fetch(options.url, { method: "POST", headers: options.sign(body), body, redirect: "error", signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]) });
    } catch (error) { return failed(error); }
    const status = response.status;
    if (status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      if (status === 404) return { ok: false, reason: "http-404" };
      if (status === 401) return { ok: false, reason: "http-401" };
      if (status >= 400 && status < 500) return { ok: false, reason: "http-4xx" };
      return status >= 500 ? { ok: false, reason: "http-5xx" } : invalid;
    }
    let text: string | undefined;
    try { text = await readBoundedText(response, maxAnswerBytes); } catch (error) {
      if (signal?.aborted === true || timeout.aborted) return failed(error);
      return invalid;
    }
    return text === undefined ? invalid : relayAnswer(text);
  };
}

/** What /healthz says of the role source: the source, the policy when there is none, the relay's state when it is the relay. */
export interface RoleHealth { roleSource: RoleSource; missingRolesPolicy?: MissingRolesPolicy; roleLookup?: RoleLookup }

/** The ladder as each agent's checks use it (authority.ts, presence.ts). */
export interface AskerRoles {
  /**
   * An asker from users.info with roles filled in by the ladder; undefined when the relay finds no such user; or
   * asker-roles-unavailable when the relay fails or the policy refuses. `self` is a read of the agent's own bot.
   */
  complete(asker: AskerFacts, context: { self: boolean; signal?: AbortSignal | undefined }): Promise<AskerFacts | undefined | "asker-roles-unavailable">;
  /**
   * An agent started: with the relay, its bot joins the active probe pool and triggers the startup self-probe until one
   * completes for a still-active bot; without it, the first agent whose owner is another user has that owner read once,
   * to see whether users.info carries roles here. Never throws.
   */
  started(agent: { botUserId: string; ownerUserId: string; read(userId: string): Promise<AskerFacts | undefined> }): Promise<void>;
  /** An agent stopped: drop its bot from the active probe pool, replace a stopped startup probe when another bot remains, and clear the re-probe timer when none remain. */
  stopped?(botUserId: string): void;
}

interface ResolvedUser { roles: string[]; type: string; active: boolean; federated: boolean; at: number }

function abortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error("aborted");
}

function raceSignal<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.reject(abortError(signal.reason));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(abortError(signal.reason)); };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error instanceof Error ? error : new Error(String(error))); },
    );
  });
}

/** The host's one role source, shared by every agent: the ladder, its health, and the relay probe while it fails. */
export function askerRoles(options: { lookup?: RelayRoleLookup | undefined; policy: MissingRolesPolicy; log: (line: Record<string, unknown>) => void; changed?: (() => void) | undefined }) {
  const { lookup, policy, log } = options;
  let source: RoleSource = lookup === undefined ? "none" : "relay";
  let state: RoleLookup = { state: "ok" };
  const activeBots = new Set<string>();
  const resolved = new Map<string, ResolvedUser>();
  const pendingResolved = new Map<string, Promise<ResolvedUser | undefined | "asker-roles-unavailable">>();
  const stopController = new AbortController();
  let startupPending = true, ownerRead = false, stopped = false, announced = false;
  let probeInFlight: { bot: string } | undefined;
  let timer: NodeJS.Timeout | undefined;
  // Read through calls: stop() or stopped() can land during any await, which narrowing cannot see.
  const halted = (): boolean => stopped;
  const currentProbe = (): { bot: string } | undefined => probeInFlight;
  const changed = (): void => { options.changed?.(); };
  const triggerProbe = (): void => {
    if (halted() || lookup === undefined || probeInFlight !== undefined || activeBots.size === 0) return;
    void probe().catch(() => undefined);
  };
  /** The re-probe, while the lookup fails and an active bot is known to probe with. */
  const arm = (): void => {
    if (stopped || timer !== undefined || state.state !== "failing" || activeBots.size === 0) return;
    (timer = setInterval(() => { triggerProbe(); }, reprobeMs)).unref();
  };
  const failed = (reason: RoleLookupReason): void => {
    if (halted()) return;
    // Already failing: the first time it failed stands, and the reason is the latest; no second warning.
    if (state.state === "failing") { state = { ...state, reason }; return; }
    state = { state: "failing", since: new Date().toISOString(), reason };
    log({ event: "token-agent-role-lookup-failed", level: "warn", state: "failing", reason });
    arm();
    changed();
  };
  const recovered = (): void => {
    if (halted() || state.state === "ok") return;
    state = { state: "ok" };
    clearInterval(timer);
    timer = undefined;
    log({ event: "token-agent-role-lookup-recovered", state: "ok" });
    changed();
  };
  /** An active bot's own lookup: the relay answers 200 with the bot found, active and holding the bot role. */
  const probe = async (): Promise<void> => {
    const bot = activeBots.values().next().value;
    if (lookup === undefined || bot === undefined || halted() || probeInFlight !== undefined) return;
    const current = { bot };
    probeInFlight = current;
    let stillCurrent: boolean;
    let answer: RelayRoles;
    try {
      answer = await lookup(bot);
      stillCurrent = currentProbe() === current;
    } finally {
      if (currentProbe() === current) probeInFlight = undefined;
    }
    if (halted() || !stillCurrent) return;
    if (!activeBots.has(bot)) {
      if (startupPending && activeBots.size > 0) triggerProbe();
      return;
    }
    startupPending = false;
    if (!answer.ok) failed(answer.reason);
    else if (!answer.found || !answer.active || !answer.roles.includes("bot")) failed("bot-role-missing");
    else recovered();
  };
  const roles: AskerRoles = {
    async complete(asker, { self, signal }) {
      if (asker.roles !== undefined) {
        if (!self && lookup === undefined) source = "users-info";
        return asker;
      }
      if (lookup !== undefined) {
        const answer = await lookup(asker.id, signal);
        if (!answer.ok) { failed(answer.reason); return "asker-roles-unavailable"; }
        recovered();
        if (!answer.found) return undefined;
        // users.info keeps its id, username and federation; either side can only narrow: inactive, federated or not a person wins.
        return { ...asker, roles: answer.roles, active: asker.active && answer.active, type: asker.type !== "user" ? asker.type : answer.type, federated: asker.federated || answer.federated === true };
      }
      if (!self) source = "none";
      return policy === "refuse" ? "asker-roles-unavailable" : { ...asker, roles: [] };
    },
    async started(agent) {
      if (stopped) return;
      if (lookup !== undefined) {
        activeBots.add(agent.botUserId);
        arm();
        if (startupPending) triggerProbe();
        return;
      }
      if (ownerRead || agent.ownerUserId === agent.botUserId) return;
      ownerRead = true;
      try {
        const owner = await agent.read(agent.ownerUserId);
        if (owner !== undefined) source = owner.roles === undefined ? "none" : "users-info";
      } catch { /* the source stays as it was: the next non-self read decides */ }
    },
    stopped(botUserId) {
      const replacedInFlight = probeInFlight?.bot === botUserId;
      activeBots.delete(botUserId);
      if (replacedInFlight) probeInFlight = undefined;
      if (activeBots.size === 0) { clearInterval(timer); timer = undefined; }
      else if (startupPending && (replacedInFlight || probeInFlight === undefined)) triggerProbe();
    },
  };
  return {
    ...roles,
    /**
     * Offline caller verification through signed POST /asker-roles (ADR 0076): always fails closed when no relay
     * lookup is configured (ignoring TOKEN_AGENT_MISSING_ROLES_POLICY) or when the relay omits `federated: boolean`.
     * Uses a 30 s positive-only bounded cache and coalesces concurrent lookups per userId.
     */
    async resolve(userId: string, username: string, signal?: AbortSignal): Promise<AskerFacts | undefined | "asker-roles-unavailable"> {
      if (lookup === undefined || halted()) return "asker-roles-unavailable";
      if (signal?.aborted === true) throw abortError(signal.reason);
      const toFacts = (entry: ResolvedUser): AskerFacts => ({
        id: userId, username, roles: entry.roles, type: entry.type, active: entry.active, federated: entry.federated || username.includes(":"),
      });
      const hit = resolved.get(userId);
      if (hit !== undefined && Date.now() - hit.at < resolveTtlMs) return toFacts(hit);
      if (hit !== undefined) resolved.delete(userId);
      let shared = pendingResolved.get(userId);
      if (shared === undefined) {
        shared = (async (): Promise<ResolvedUser | undefined | "asker-roles-unavailable"> => {
          let answer: RelayRoles;
          try { answer = await lookup(userId, stopController.signal); } catch { return "asker-roles-unavailable"; }
          if (halted()) return "asker-roles-unavailable";
          if (!answer.ok) { failed(answer.reason); return "asker-roles-unavailable"; }
          recovered();
          if (!answer.found) return undefined;
          if (answer.federated === undefined) return "asker-roles-unavailable";
          const at = Date.now();
          const entry: ResolvedUser = { roles: answer.roles, type: answer.type, active: answer.active, federated: answer.federated, at };
          resolved.delete(userId);
          if (resolved.size >= maxResolvedUsers) {
            for (const [key, item] of resolved) if (at - item.at >= resolveTtlMs) resolved.delete(key);
            if (resolved.size >= maxResolvedUsers) {
              const oldest = resolved.keys().next().value;
              if (oldest !== undefined) resolved.delete(oldest);
            }
          }
          resolved.set(userId, entry);
          return entry;
        })();
        pendingResolved.set(userId, shared);
        void shared.finally(() => { if (pendingResolved.get(userId) === shared) pendingResolved.delete(userId); });
      }
      const settled = await raceSignal(shared, signal);
      return settled === undefined || settled === "asker-roles-unavailable" ? settled : toFacts(settled);
    },
    /** True while the relay lookup fails: every listening seat then reports itself unavailable (page-report.ts). */
    failing: (): boolean => state.state === "failing",
    health: (): RoleHealth => ({ roleSource: source, ...(source === "none" && { missingRolesPolicy: policy }), ...(source === "relay" && { roleLookup: state }) }),
    /** The start's one line on where roles come from; a warning when nothing filters guests and REST bots. */
    announce(): void {
      if (announced) return;
      announced = true;
      log(source === "none" ? { event: "token-agent-role-source", level: "warn", source, policy, gap: "guests-and-rest-bots-unfiltered" } : { event: "token-agent-role-source", source });
    },
    /** Stops the re-probe, at the host's end. */
    stop(): void { stopped = true; stopController.abort(); activeBots.clear(); resolved.clear(); pendingResolved.clear(); probeInFlight = undefined; clearInterval(timer); timer = undefined; },
  };
}

export type HostRoles = ReturnType<typeof askerRoles>;
