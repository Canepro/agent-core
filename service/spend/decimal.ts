// Exact money for prices, charges and key reads. Every amount is a
// BigInt count of nano-USD, one billionth of a dollar. A JavaScript number never
// carries money: decimals arrive as text and are read digit by digit.

/** An exact non-negative decimal: value = digits / 10^scale. */
export interface Decimal { readonly digits: bigint; readonly scale: number }

const plain = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
const json = /^-?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;

/** A non-negative decimal written without sign or exponent, as prices are configured. */
export function decimal(text: string): Decimal {
  const match = plain.exec(text);
  if (match === null) throw new Error("decimal-refused");
  const fraction = match[2] ?? "";
  if (fraction.length > 18) throw new Error("decimal-refused");
  return { digits: BigInt((match[1] ?? "") + fraction), scale: fraction.length };
}

/**
 * The raw text of a JSON number as an exact decimal, or undefined when it is
 * negative, malformed, or needs more than `maxScale` fractional digits. The
 * exponent is applied to the digits, so `1.5e-7` is read exactly.
 */
function jsonDecimal(text: string, maxScale: number): Decimal | undefined {
  const match = json.exec(text);
  if (match === null || text.startsWith("-")) return undefined;
  const fraction = match[2] ?? "";
  const exponent = match[3] === undefined ? 0 : Number(match[3]);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 64) return undefined;
  let digits = BigInt((match[1] ?? "") + fraction);
  let scale = fraction.length - exponent;
  if (scale < 0) { digits *= 10n ** BigInt(-scale); scale = 0; }
  while (scale > 0 && digits % 10n === 0n) { digits /= 10n; scale -= 1; }
  return scale > maxScale ? undefined : { digits, scale };
}

/** The ceiling of numerator / denominator for non-negative BigInts. */
export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n || numerator < 0n) throw new Error("division-refused");
  return (numerator + denominator - 1n) / denominator;
}

/** A JSON number of dollars as nano-USD, rounded down (a figure that may only shrink room). */
export function nanoDown(raw: string): bigint | undefined {
  const value = jsonDecimal(raw, 64);
  if (value === undefined) return undefined;
  return value.scale <= 9 ? value.digits * 10n ** BigInt(9 - value.scale) : value.digits / 10n ** BigInt(value.scale - 9);
}

/** A JSON number of dollars as nano-USD, rounded up (a figure that may only raise a count). */
export function nanoUp(raw: string): bigint | undefined {
  const value = jsonDecimal(raw, 64);
  if (value === undefined) return undefined;
  return value.scale <= 9 ? value.digits * 10n ** BigInt(9 - value.scale) : ceilDiv(value.digits, 10n ** BigInt(value.scale - 9));
}
