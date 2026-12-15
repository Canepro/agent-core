// The key's own limit as the provider reports it (step 2c, G5; design sections
// 2.2 and 2.4, E25). A key qualifies under one of two rules: daily, with a
// limit at or below the engine ceiling, or total (no reset) with a limit set. A
// key with no limit does not qualify. For a total-only key the day's effective
// engine ceiling is capped at today's counted total of spend the meter caused
// plus the room:
//
//   room = last limit_remaining - every open reservation - every amount settled since that read
//
// Room never grows from a later read. A missing or non-numeric remaining, an
// all-time usage below the previous good read, or a remaining that rises by
// more than the reservations released since that read fails the read and
// pauses the route. Values arrive as raw JSON number text; remaining is rounded
// down and usage up, so rounding can only shrink room or raise a count.
// Pure functions; the token engine's key ceiling (token-agent/key-ceiling.ts)
// holds the state.

import { nanoDown, nanoUp } from "./decimal.ts";

/** The five fields the consumer's key read returns, as raw JSON text (`null` when the provider sends null). */
export interface KeyRead {
  readonly limit?: string | null;
  readonly limitReset?: string | null;
  readonly limitRemaining?: string | null;
  readonly usage?: string | null;
}

export type KeyRule =
  | { readonly kind: "daily"; readonly limitNano: bigint }
  | { readonly kind: "total" }
  | { readonly kind: "refused"; readonly reason: "key-limit-missing" | "key-limit-above-ceiling" | "limit-reset-not-daily" | "read-failed" };

/** Which rule a key qualifies under, if any (section 2.2). */
export function keyRule(read: KeyRead, engineCeilingNano: bigint): KeyRule {
  if (read.limit === undefined || read.limit === null) return { kind: "refused", reason: "key-limit-missing" };
  const limit = nanoDown(read.limit);
  if (limit === undefined) return { kind: "refused", reason: "read-failed" };
  if (read.limitReset === "daily") return limit <= engineCeilingNano ? { kind: "daily", limitNano: limit } : { kind: "refused", reason: "key-limit-above-ceiling" };
  if (read.limitReset !== undefined && read.limitReset !== null) return { kind: "refused", reason: "limit-reset-not-daily" };
  return { kind: "total" };
}

/** The room a total-only key leaves, as of the last good read. */
export interface Room {
  /** Remaining at the last good read, never above what the previous room allowed. */
  readonly remainingNano: bigint;
  /** The provider's total limit at the last good read, or 0n when absent. */
  readonly limitNano: bigint;
  /** The provider's raw remaining and all-time usage at the last good read. */
  readonly readRemainingNano: bigint;
  readonly readUsageNano: bigint;
  readonly settledSinceNano: bigint;
  readonly releasedSinceNano: bigint;
  /** Set while the last read failed; the route stays paused until a good read. */
  readonly paused: boolean;
}

/** Applies one read. A failed read pauses and keeps the last good figures. */
export function applyRead(previous: Room | undefined, read: KeyRead): Room {
  const pause = (): Room => previous === undefined
    ? { remainingNano: 0n, limitNano: 0n, readRemainingNano: 0n, readUsageNano: 0n, settledSinceNano: 0n, releasedSinceNano: 0n, paused: true }
    : { ...previous, paused: true };
  if (read.limitRemaining === undefined || read.limitRemaining === null || read.usage === undefined || read.usage === null) return pause();
  const remaining = nanoDown(read.limitRemaining), usage = nanoUp(read.usage);
  if (remaining === undefined || usage === undefined) return pause();
  const limitNano = read.limit === undefined || read.limit === null ? 0n : nanoDown(read.limit);
  if (limitNano === undefined) return pause();
  if (previous === undefined) return { remainingNano: remaining, limitNano, readRemainingNano: remaining, readUsageNano: usage, settledSinceNano: 0n, releasedSinceNano: 0n, paused: false };
  if (usage < previous.readUsageNano) return pause();
  if (remaining - previous.readRemainingNano > previous.releasedSinceNano) return pause();
  const carried = previous.remainingNano - previous.settledSinceNano;
  return { remainingNano: remaining < carried ? remaining : carried, limitNano, readRemainingNano: remaining, readUsageNano: usage, settledSinceNano: 0n, releasedSinceNano: 0n, paused: false };
}

/** A hold on this key settled at `amountNano` after the last read. */
export function settledAfterRead(room: Room, amountNano: bigint): Room {
  return { ...room, settledSinceNano: room.settledSinceNano + amountNano };
}

/** The room now: the last remaining minus every open reservation minus every amount settled since that read; never below zero. */
export function roomNano(room: Room, openNano: bigint): bigint {
  const value = room.remainingNano - openNano - room.settledSinceNano;
  return value > 0n ? value : 0n;
}
