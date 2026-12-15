import { expect, it } from "vitest";
import { type RoutePrices, tokenCharge } from "./money.ts";

// The charge of one call from its reported usage, exact and rounded up. Every
// price and count is synthetic.
const prices: RoutePrices = { input: "2", cachedInput: "0.5", cacheWrite: "2.5", output: "8", request: "0", image: "0", feePercent: "0" };

it("refuses a price written as an exponent or with a sign", () => {
  const usage = { promptTokens: 1n, completionTokens: 1n, cachedTokens: 0n, images: 0n };
  expect(() => tokenCharge({ ...prices, input: "2e0" }, usage)).toThrow("decimal-refused");
  expect(() => tokenCharge({ ...prices, output: "-8" }, usage)).toThrow("decimal-refused");
});

it("bills lifted prompt tokens at maxInput and never at cachedInput", () => {
  // Unlifted report: 1000 prompt with 600 cached = 400*2.5 + 600*0.5 = 1,300,000 nano-USD ($0.0013).
  expect(tokenCharge(prices, { promptTokens: 1000n, completionTokens: 0n, cachedTokens: 600n, images: 0n })).toBe(1_300_000n);
  // Lifted by cachedTokens > promptTokens: 5,000 lifted tokens billed at maxInput (2.5/M) = 12,500,000 nano-USD ($0.0125), never cachedInput (0.5/M = $0.0025).
  expect(tokenCharge(prices, { promptTokens: 1000n, completionTokens: 0n, cachedTokens: 5000n, images: 0n })).toBe(12_500_000n);
  // Lifted by cachedTokens + cacheWriteTokens > promptTokens: all 2,000 lifted tokens billed at maxInput (2.5/M) = 5,000,000 nano-USD.
  expect(tokenCharge(prices, { promptTokens: 1000n, completionTokens: 0n, cachedTokens: 1500n, cacheWriteTokens: 500n, images: 0n })).toBe(5_000_000n);
  // Explicit allowCachedDiscount: false (non-strict evidence): all 1,000 prompt tokens billed at maxInput (2.5/M) = 2,500,000 nano-USD.
  expect(tokenCharge(prices, { promptTokens: 1000n, completionTokens: 0n, cachedTokens: 600n, images: 0n }, { allowCachedDiscount: false })).toBe(2_500_000n);
  expect(() => tokenCharge(prices, { promptTokens: -1n, completionTokens: 0n, cachedTokens: 0n, images: 0n })).toThrow("usage-refused");
});

it("adds the fee and rounds up to a whole nano-USD, above 2^53 without a float", () => {
  const fee: RoutePrices = { input: "0.000000001", cachedInput: "0", cacheWrite: "0", output: "0", request: "0", image: "0", feePercent: "5.5" };
  // One prompt token at 1e-9 USD per million tokens is 1e-15 USD; with the fee it still rounds up to one nano-USD.
  expect(tokenCharge(fee, { promptTokens: 1n, completionTokens: 0n, cachedTokens: 0n, images: 0n })).toBe(1n);
  const large = tokenCharge({ ...prices, request: "10000000" }, { promptTokens: 0n, completionTokens: 0n, cachedTokens: 0n, images: 0n });
  expect(large).toBe(10_000_000n * 1_000_000_000n);
  expect(large > 2n ** 53n).toBe(true);
});
