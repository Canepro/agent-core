import { describe, expect, it } from "vitest";
import { applyRead, keyRule, roomNano, settledAfterRead } from "./key-limit.ts";

// The key's own limit qualifies a route under the daily or the total rule, a
// key with no limit does not, and a total-only key's room never grows from a
// later read. Figures are synthetic dollars.
const usd = (n: number) => BigInt(Math.round(n * 1e6)) * 1000n;
const ceiling = usd(10);

describe("qualification", () => {
  it.each([
    ["no limit", { limit: null, limitReset: null }, { kind: "refused", reason: "key-limit-missing" }],
    ["a daily limit at the ceiling", { limit: "10", limitReset: "daily" }, { kind: "daily", limitNano: usd(10) }],
    ["a daily limit above the ceiling", { limit: "10.000000001", limitReset: "daily" }, { kind: "refused", reason: "key-limit-above-ceiling" }],
    ["a weekly reset", { limit: "5", limitReset: "weekly" }, { kind: "refused", reason: "limit-reset-not-daily" }],
    ["a total limit", { limit: "50", limitReset: null }, { kind: "total" }],
    ["a non-numeric limit", { limit: "\"50\"", limitReset: null }, { kind: "refused", reason: "read-failed" }],
  ] as const)("%s", (_name, read, rule) => {
    expect(keyRule(read, ceiling)).toEqual(rule);
  });
});

describe("a total-only key", () => {
  const first = applyRead(undefined, { limitRemaining: "10", usage: "40" });

  it("keeps room at 6 when four open dollars settle with no new read, not 10", () => {
    expect(roomNano(first, usd(4))).toBe(usd(6));
    expect(roomNano(settledAfterRead(first, usd(4)), 0n)).toBe(usd(6));
  });

  it("never lets a later read enlarge room", () => {
    const lagging = applyRead(settledAfterRead(first, usd(4)), { limitRemaining: "9", usage: "40" });
    expect(lagging.paused).toBe(false);
    expect(roomNano(lagging, 0n)).toBe(usd(6));
  });

  it("pauses on a missing or non-numeric remaining", () => {
    expect(applyRead(first, { limitRemaining: null, usage: "41" }).paused).toBe(true);
    expect(applyRead(first, { limitRemaining: "\"9\"", usage: "41" }).paused).toBe(true);
    expect(applyRead(first, { usage: "41" }).paused).toBe(true);
  });

  it("fails a backwards all-time usage and a rising remaining", () => {
    expect(applyRead(first, { limitRemaining: "10", usage: "39.999999999" }).paused).toBe(true);
    expect(applyRead(first, { limitRemaining: "11", usage: "40" }).paused).toBe(true);
  });

  it("rounds remaining down and usage up below one nano-USD", () => {
    const fine = applyRead(undefined, { limit: "50.0000000009", limitRemaining: "1.0000000009", usage: "0.0000000001" });
    expect(fine.remainingNano).toBe(1_000_000_000n);
    expect(fine.limitNano).toBe(50_000_000_000n);
    expect(fine.readUsageNano).toBe(1n);
    const lowered = applyRead(fine, { limit: "40", limitRemaining: "0.5", usage: "0.5" });
    expect(lowered.paused).toBe(false);
    expect(lowered.limitNano).toBe(40_000_000_000n);
    expect(applyRead(fine, { limit: "\"bad\"", limitRemaining: "0.5", usage: "0.5" }).paused).toBe(true);
  });
});
