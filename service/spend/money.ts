// The charge of one model call from its reported usage, exact. Every figure is
// a BigInt; prices are decimal text. Token prices are USD per million tokens;
// `request` and `image` are USD each. The token engine's accounting
// (token-agent/accounting.ts) calls `tokenCharge`.

import { ceilDiv, decimal, type Decimal } from "./decimal.ts";

export interface RoutePrices {
  /** USD per million tokens. */
  readonly input: string;
  readonly cachedInput: string;
  readonly cacheWrite: string;
  readonly output: string;
  /** USD per request and per image. */
  readonly request: string;
  readonly image: string;
  /** The gateway's fee, in percent. */
  readonly feePercent: string;
}

const scale = 18;
/** A price as an integer count of 10^-18 USD (per million tokens, or per item). */
function atto(text: string): bigint {
  const value: Decimal = decimal(text);
  return value.digits * 10n ** BigInt(scale - value.scale);
}
const big = (values: readonly bigint[]) => values.reduce((a, b) => (a > b ? a : b));

/** The fee multiplier (1 + fee/100) as numerator and denominator. */
function fee(prices: RoutePrices): { num: bigint; den: bigint } {
  const f = decimal(prices.feePercent);
  const den = 100n * 10n ** BigInt(f.scale);
  return { num: den + f.digits, den };
}

/** Rounds an amount held as 10^-18 USD per million tokens, times the fee, up to whole nano-USD. */
function toNano(attoPerMillion: bigint, prices: RoutePrices): bigint {
  const { num, den } = fee(prices);
  // atto-USD x 10^-6 (per million) -> nano-USD is a further 10^-9: divide by 10^(18 - 9 + 6).
  return ceilDiv(attoPerMillion * num, den * 10n ** BigInt(scale - 9 + 6));
}

/** Usage counts as a settlement reads them (section 4.5). */
export interface SettledUsage {
  readonly promptTokens: bigint;
  readonly completionTokens: bigint;
  readonly cachedTokens: bigint;
  readonly cacheWriteTokens?: bigint;
  readonly images: bigint;
}

/**
 * The charge computed from reported tokens at the prices stored on the hold.
 * Uncached prompt tokens are priced at the highest input rate, because the
 * split between input and cache write is not one the meter can rely on;
 * cached tokens at the cached rate only when the report is unlifted and
 * `allowCachedDiscount` is not false. When `cachedTokens + cacheWriteTokens`
 * exceeds `promptTokens` (lifted prompt tokens) or when cached discounts are
 * disallowed (conflicting/non-strict evidence), all prompt tokens are billed at
 * `maxInput`, never `cachedInput`. Rounded up, fee included.
 */
export function tokenCharge(
  prices: RoutePrices,
  usage: SettledUsage,
  options: { readonly allowCachedDiscount?: boolean } = {},
): bigint {
  const cacheWrite = usage.cacheWriteTokens ?? 0n;
  if (usage.promptTokens < 0n || usage.completionTokens < 0n || usage.cachedTokens < 0n || cacheWrite < 0n || usage.images < 0n) {
    throw new Error("usage-refused");
  }
  const promptMin = usage.cachedTokens + cacheWrite;
  const lifted = promptMin > usage.promptTokens;
  const promptTokens = lifted ? promptMin : usage.promptTokens;
  const cachedTokens = options.allowCachedDiscount !== false && !lifted ? usage.cachedTokens : 0n;
  const maxInput = big([atto(prices.input), atto(prices.cachedInput), atto(prices.cacheWrite)]);
  const tokens = (promptTokens - cachedTokens) * maxInput + cachedTokens * atto(prices.cachedInput) + usage.completionTokens * atto(prices.output);
  const items = (usage.images * atto(prices.image) + atto(prices.request)) * 1_000_000n;
  return toNano(tokens + items, prices);
}
