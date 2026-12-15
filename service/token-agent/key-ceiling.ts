import type { ModelRoute } from "../config.ts";
import { readOpenRouterKeyLimit } from "../consumers/model.ts";
import { KeyReadCapability, OPENROUTER_KEY_LIMIT_URL } from "../spend/capability.ts";
import { applyRead, type KeyRead, keyRule, type Room, roomNano, settledAfterRead } from "../spend/key-limit.ts";
import type { SpendBook, SpendReserve } from "./accounting.ts";

// The OpenRouter key's own limit, read and reconciled beside the host's day spend (accounting.ts), as the shared
// engine's meter does (service/spend/key-limit.ts, step 2c). Off unless TOKEN_AGENT_KEY_READ_SECONDS is set (main.ts);
// then the host reads GET https://openrouter.ai/api/v1/key (no body, the model consumer's pinned `key-limit-read`
// capability) at start and on that timer, and every answer's hold asks it first. The key qualifies under one rule:
// `daily`, a daily limit at or below the host's day budget, or `total`, a limit with no reset, whose room is
// remaining minus every open hold minus everything charged since the read, and never grows from a later read. A key
// with no limit, a daily limit above the host's day budget, or another reset pauses every answer until a good read.
// Only a good, consistent read refreshes the figures and the grace clock. Any other failed read (transport, 5xx, 429,
// 408, another status, a bad body) is one "no fresh read": the key stays open on the last good figures, less local
// holds and charges, for at most `graceMs` from the last good read, then pauses. A 401, 403 or consumer refusal pauses
// at once. A good total read that disagrees with the room only on direction (usage fell, or remaining rose more than
// was released, as after a top-up, a usage reset, or a replica answering late) never pauses: a lower remaining bites at
// once, and a higher one waits for a second read that agrees with the first before the room is rebased on it.

export type KeyPause = "key-limit-missing" | "key-limit-above-ceiling" | "limit-reset-not-daily" | "read-failed";

export interface KeyBalance {
  readonly remainingNano: bigint;
  readonly limitNano: bigint;
}

export interface KeyCeiling {
  /** Reads the key once, and pauses or resumes every hold by what it says. */
  refresh(signal?: AbortSignal): Promise<void>;
  /**
   * Pauses or resumes every hold by one read made apart (readKeyLimit), as refresh does with its own: a routes reload
   * reads its keys before it changes anything, then applies the reads with the routes they were made for (model-routes.ts).
   */
  apply(result: KeyReadResult): void;
  /** Why answers are paused now, or undefined when the key qualifies. */
  paused(): KeyPause | undefined;
  /** The room a total-only key leaves now, in nano-USD; undefined under the daily rule or while paused. */
  room(): bigint | undefined;
  /** Atomic remaining and total limit for a total-only key, in nano-USD; undefined when daily, paused, unread, or non-positive limit. */
  balance(): KeyBalance | undefined;
  /** Takes `amount` from the key's room for one answer's hold, or undefined when it is paused or has no room. */
  take(amount: bigint): { end(kept: boolean): void } | undefined;
  /** A model call charged after the last read: its cost leaves the room at once. */
  charged(amount: bigint): void;
  /**
   * A new day ceiling for the key (the routes sharing it changed, model-routes.ts), applied from the next read; its
   * open holds and the charges since its last read are kept.
   */
  setCeiling(nano: bigint): void;
}

/** Why a read gave no fresh figures; each is ridden out for the grace. A fixed closed class: never a status text or body. */
export type KeyReadOutcome = "transport" | "status-5xx" | "status-429" | "status-408" | "status-other" | "bad-body";
/** A read the provider or the consumer refused: it pauses at once. */
export type KeyReadRefusal = "status-401" | "status-403" | "consumer-refused";
/** One key read: the provider's fields, or the closed class of why there were none. */
export type KeyReadResult = { kind: "ok"; read: KeyRead } | { kind: "failed"; outcome: KeyReadOutcome | KeyReadRefusal };

export interface KeyCeilingParts {
  /** The host's day budget in nano-USD: a daily key limit above it does not qualify. */
  hostCeilingNano: bigint;
  read(signal?: AbortSignal): Promise<KeyReadResult>;
  log(line: Record<string, unknown>): void;
  /** How long after a good read failed reads keep the key open; 30,000 by default, 0 pauses at once. */
  graceMs?: number | undefined;
  /** Called when answers pause or resume, so the Agents page hears it now (main.ts). */
  changed?: (() => void) | undefined;
}

/** A throw no retry fixes: the model consumer's own capability, custody or size refusals (consumers/model.ts). */
function isNonTransientKeyReadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.startsWith("key-read-") || ["stale-after-revoke", "model-credential-ambiguous", "model-request-refused", "shared-model-handoff-required", "unclassed-purpose", "shared-purpose-refused", "key limit response is too large"].includes(error.message);
}

interface Cause { cause: "no-fresh-read-expired" | "key-refused"; outcome: KeyReadOutcome | KeyReadRefusal }
const isRefusal = (outcome: KeyReadOutcome | KeyReadRefusal): outcome is KeyReadRefusal => outcome === "status-401" || outcome === "status-403" || outcome === "consumer-refused";

/** One read of a key's limit, changing nothing: a throw is a failed read, by whether a retry could fix it. */
export function readKeyLimit(read: KeyCeilingParts["read"], signal?: AbortSignal): Promise<KeyReadResult> {
  return read(signal).catch((error: unknown): KeyReadResult => ({ kind: "failed", outcome: isNonTransientKeyReadError(error) ? "consumer-refused" : "transport" }));
}

/** The key's rule and room as the last reads left them; paused (`read-failed`) until the first good read. */
export function keyCeiling(parts: KeyCeilingParts): KeyCeiling {
  let ceilingNano = parts.hostCeilingNano;
  let pause: KeyPause | undefined = "read-failed";
  let cause: Cause["cause"] | undefined;
  let rule: "daily" | "total" | undefined;
  let room: Room | undefined;
  // A total read that disagreed with `room` only on direction, held until a second read agrees with it.
  let pendingRoom: Room | undefined;
  let open = 0n;
  const graceMs = parts.graceMs ?? 30_000;
  // When the last good read left the key open, and whether failed reads since are being ridden out, and why.
  let lastGoodAt: number | undefined;
  let transientFailed = false;
  let lastOutcome: KeyReadOutcome = "transport";
  const tell = (next: KeyPause | undefined, kind?: "daily" | "total", why?: Cause): void => {
    // Logged once a change: a pause by its reason (and, for a failed read, its closed cause and outcome), a resume by its rule.
    if (next === undefined ? pause !== undefined || kind !== rule : next !== pause || why?.cause !== cause) parts.log(next === undefined ? { event: "token-agent-key-ready", rule: kind } : { event: "token-agent-key-paused", reason: next, ...why });
    const flipped = (next === undefined) !== (pause === undefined);
    pause = next;
    cause = why?.cause;
    if (next === undefined) rule = kind;
    if (flipped) parts.changed?.();
  };
  const pauseNow = (reason: KeyPause, why?: Cause): void => {
    transientFailed = false;
    lastGoodAt = undefined;
    pendingRoom = undefined;
    tell(reason, undefined, why);
  };
  const within = (): boolean => lastGoodAt !== undefined && graceMs > 0 && performance.now() - lastGoodAt <= graceMs;
  const expire = (): void => { pauseNow("read-failed", { cause: "no-fresh-read-expired", outcome: lastOutcome }); };
  // Checked on every use, not only on the next read: an outage pauses once its bound passes.
  const checkGrace = (): void => { if (transientFailed && !within()) expire(); };
  const good = (kind: "daily" | "total"): void => { transientFailed = false; lastGoodAt = performance.now(); tell(undefined, kind); };
  const failed = (outcome: KeyReadOutcome | KeyReadRefusal): void => {
    pendingRoom = undefined;
    if (isRefusal(outcome)) { pauseNow("read-failed", { cause: "key-refused", outcome }); return; }
    lastOutcome = outcome;
    if (pause === undefined && within()) transientFailed = true;
    else expire();
  };
  const settle = (amount: bigint): void => {
    if (room !== undefined) room = settledAfterRead(room, amount);
    if (pendingRoom !== undefined) pendingRoom = settledAfterRead(pendingRoom, amount);
  };
  /** One read's figures: a good one refreshes the rule and room and resumes; any other pauses as its outcome says. */
  const apply = (result: KeyReadResult): void => {
    checkGrace();
    if (result.kind === "failed") { failed(result.outcome); return; }
    const found = keyRule(result.read, ceilingNano);
    if (found.kind === "refused") {
      if (found.reason === "read-failed") failed("bad-body");
      else pauseNow(found.reason);
      return;
    }
    if (found.kind === "daily") { pendingRoom = undefined; good("daily"); return; }
    // A total-only key: the room never grows from one read (key-limit.ts). A read with no numeric remaining or usage
    // is a bad body; one that agrees with the room (or is the first) refreshes it.
    const candidate = applyRead(undefined, result.read);
    if (candidate.paused) { failed("bad-body"); return; }
    const next = applyRead(room, result.read);
    if (room === undefined || !next.paused) { room = next; pendingRoom = undefined; good("total"); return; }
    // Usage fell or remaining rose: never a pause. A second read that agrees with the first rebases the room on it.
    const rebased = pendingRoom === undefined ? undefined : applyRead(pendingRoom, result.read);
    if (rebased !== undefined && !rebased.paused) {
      room = rebased;
      pendingRoom = undefined;
      parts.log({ event: "token-agent-key-rebased" });
      good("total");
      return;
    }
    // Until then a lower remaining bites at once, against the old baseline, and a higher one raises nothing.
    const left = room.remainingNano - room.settledSinceNano;
    if (candidate.remainingNano < (left > 0n ? left : 0n)) room = { ...room, remainingNano: candidate.remainingNano, settledSinceNano: 0n };
    pendingRoom = candidate;
  };
  return {
    async refresh(signal) {
      checkGrace();
      apply(await readKeyLimit((one) => parts.read(one), signal));
    },
    apply,
    paused: () => { checkGrace(); return pause; },
    room: () => { checkGrace(); return pause !== undefined || rule !== "total" || room === undefined ? undefined : roomNano(room, open); },
    balance: () => {
      checkGrace();
      if (pause !== undefined || rule !== "total" || room === undefined || room.limitNano <= 0n) return undefined;
      return { remainingNano: roomNano(room, open), limitNano: room.limitNano };
    },
    take(amount) {
      checkGrace();
      if (pause !== undefined) return undefined;
      if (rule === "total" && (room === undefined || roomNano(room, open) < amount)) return undefined;
      // Every hold stays open under any rule, so a later switch to a total key still counts the ones in flight.
      open += amount;
      let ended = false;
      return {
        end(kept) {
          if (ended) return;
          ended = true;
          open -= amount;
          // A hold kept as spent (an accounting failure) stays out of the room as if it were all charged.
          if (kept) settle(amount);
        },
      };
    },
    charged(amount) { if (amount > 0n) settle(amount); },
    setCeiling(nano) { ceilingNano = nano; },
  };
}

/** The host's day spend with the key's ceiling first: no hold without the key's room, and every charge leaves it. */
export function keyCeilingSpend(book: SpendBook, key: KeyCeiling, log: (line: Record<string, unknown>) => void): SpendBook {
  return {
    async reserve(agentId, agentBudget, amount, route): Promise<SpendReserve> {
      const taken = key.take(BigInt(amount));
      if (taken === undefined) {
        // A paused key is not the day's limit spent: the asker hears the agent is unavailable, not out of budget.
        const paused = key.paused();
        log({ event: "token-agent-key-refused", agentId, reason: paused ?? "key-room-exhausted" });
        return paused === undefined ? undefined : "spend-unavailable";
      }
      let hold: SpendReserve;
      try { hold = await book.reserve(agentId, agentBudget, amount, route); } catch (error) { taken.end(false); throw error; }
      if (hold === undefined || hold === "spend-unavailable") { taken.end(false); return hold; }
      const held = hold;
      return {
        release: async () => { try { await held.release(); } finally { taken.end(false); } },
        keep: async () => { try { await held.keep(); } finally { taken.end(true); } },
      };
    },
    async charge(agentId, at, amount, route) {
      // Counted before the write: the provider spent it whether or not the day's row records it.
      key.charged(BigInt(amount));
      await book.charge(agentId, at, amount, route);
    },
  };
}

const statusOutcomes = new Map<number, KeyReadOutcome | KeyReadRefusal>([[401, "status-401"], [403, "status-403"], [408, "status-408"], [429, "status-429"]]);

/**
 * The key read of one OpenRouter-native route (config.ts openRouterNative) through the model consumer, with that
 * route's own key and attribution headers: `transport` is the host's fetch (a fake one in tests); no body, no redirect.
 */
export function openRouterKeyRead(route: ModelRoute, transport: typeof fetch): KeyCeilingParts["read"] {
  const { headers, ...bare } = route;
  return async (signal) => {
    const capability = new KeyReadCapability({ purpose: "key-limit-read", url: OPENROUTER_KEY_LIMIT_URL, expiresAt: performance.now() + 5000 });
    let result: Awaited<ReturnType<typeof readOpenRouterKeyLimit>>;
    try {
      result = await readOpenRouterKeyLimit({
        route: bare, capability, headers, signal: signal ?? AbortSignal.timeout(3000), transport,
      });
    } catch (error) {
      return { kind: "failed", outcome: isNonTransientKeyReadError(error) ? "consumer-refused" : "transport" };
    }
    const { status } = result;
    if (status !== 200) return { kind: "failed", outcome: statusOutcomes.get(status) ?? (status >= 500 && status <= 599 ? "status-5xx" : "status-other") };
    if (result.data === undefined) return { kind: "failed", outcome: "bad-body" };
    const { limit, limit_reset: limitReset, limit_remaining: limitRemaining, usage } = result.data;
    return { kind: "ok", read: { limit, limitReset, limitRemaining, usage } };
  };
}

/** TOKEN_AGENT_KEY_READ_SECONDS: unset or empty is off; else whole seconds from 5 to 86,400. */
export function keyReadSeconds(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < 5 || seconds > 86_400) throw new Error("setting-invalid: TOKEN_AGENT_KEY_READ_SECONDS");
  return seconds;
}

/** TOKEN_AGENT_KEY_READ_GRACE_SECONDS: unset or empty is 30; else whole seconds from 0 (no grace) to 300. Grace is measured from the last good read, so any non-zero grace must be at least twice (and in practice several times) TOKEN_AGENT_KEY_READ_SECONDS (or 0 to pause at once). */
export function keyReadGraceSeconds(value: string | undefined, readSeconds?: number): number {
  let seconds = 30;
  if (value !== undefined && value !== "") {
    seconds = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(seconds) || seconds > 300) throw new Error("setting-invalid: TOKEN_AGENT_KEY_READ_GRACE_SECONDS");
  }
  if (readSeconds !== undefined && seconds > 0 && seconds < 2 * readSeconds) {
    throw new Error("setting-invalid: TOKEN_AGENT_KEY_READ_GRACE_SECONDS must be 0 or at least twice TOKEN_AGENT_KEY_READ_SECONDS (grace is measured from the last good read)");
  }
  return seconds;
}
