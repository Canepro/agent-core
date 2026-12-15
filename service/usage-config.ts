import { SettingError, invalidSetting } from "./setting-error.ts";
import { nanoDown } from "./spend/decimal.ts";
import type { Prices, UsageSettings } from "./usage.ts";

type Env = Record<string, string | undefined>;
const routeClassNames = ["priced", "unmetered", "local"] as const;
const envValue = (env: Env, name: string): string | undefined => { const raw = env[name]?.trim(); return raw === "" ? undefined : raw; };
function envDecimal(env: Env, name: string, positive = false): string | undefined {
  const raw = envValue(env, name);
  if (raw === undefined) return undefined;
  const [whole = "0", fraction = ""] = raw.split(".");
  if (!/^\d+(\.\d{1,9})?$/.test(raw) || BigInt(whole) > 1_000_000_000n || (BigInt(whole) === 1_000_000_000n && /[1-9]/.test(fraction)) || (positive && !/[1-9]/.test(raw))) throw invalidSetting(name, `must be a ${positive ? "positive" : "non-negative"} decimal with at most nine fractional digits and at most 1000000000`);
  return raw.replace(/^0+(?=\d)/, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}
/** The settings that do not name a model: currency, budget, warning and retention. */
export function commonSettings(env: Env) {
  const currency = envValue(env, "AGENT_CORE_USAGE_CURRENCY");
  if (currency !== undefined && !/^[A-Z]{3}$/.test(currency)) throw invalidSetting("AGENT_CORE_USAGE_CURRENCY", "must be a three-letter currency code");
  const monthlyBudget = envDecimal(env, "AGENT_CORE_USAGE_MONTHLY_BUDGET", true);
  const warningPercent = envDecimal(env, "AGENT_CORE_USAGE_WARNING_PERCENT", true) ?? "80";
  if (Number(warningPercent) > 100) throw invalidSetting("AGENT_CORE_USAGE_WARNING_PERCENT", "must be at most 100");
  const retention = envValue(env, "AGENT_CORE_USAGE_RETENTION_DAYS") ?? "400";
  if (!/^\d{1,4}$/.test(retention) || Number(retention) < 31 || Number(retention) > 3650) throw invalidSetting("AGENT_CORE_USAGE_RETENTION_DAYS", "must be a whole number from 31 to 3650");
  return { currency, monthlyBudget, warningPercent, retentionDays: Number(retention) };
}

/** Prices are operator estimates in one currency, never fetched from a provider or a built-in list. */
export function usageSettings(env: Env, models: { main: string }): UsageSettings {
  const prices: Record<string, Prices> = {};
  const rates = ["INPUT", "CACHED_INPUT", "OUTPUT"].map((kind) => envDecimal(env, `AGENT_CORE_MODEL_${kind}_PRICE_PER_MILLION`));
  if (!rates.every((rate) => rate === undefined)) {
    if (rates.some((rate) => rate === undefined)) throw new SettingError(["AGENT_CORE_MODEL_*_PRICE_PER_MILLION"], "AGENT_CORE_MODEL_*_PRICE_PER_MILLION requires its model and all three prices");
    prices[models.main] = { input: rates[0] ?? "0", cachedInput: rates[1] ?? "0", output: rates[2] ?? "0" };
  }
  const { currency, monthlyBudget, warningPercent, retentionDays } = commonSettings(env);
  if (Object.keys(prices).length > 0 && currency === undefined) throw invalidSetting("AGENT_CORE_USAGE_CURRENCY", "is required with model prices");
  if (monthlyBudget !== undefined && prices[models.main] === undefined) throw invalidSetting("AGENT_CORE_USAGE_MONTHLY_BUDGET", "requires prices for every configured model");
  // The route's declared class (config.ts checks it): an unmetered or local route's use costs nothing, which is not a missing price.
  const declared = routeClassNames.find((name) => name === envValue(env, "AGENT_CORE_MODEL_ROUTE_CLASS"));
  return { prices, warningPercent, retentionDays, ...(currency === undefined ? {} : { currency }), ...(monthlyBudget === undefined ? {} : { monthlyBudget }), ...(declared === undefined ? {} : { routeClasses: { [models.main]: declared } }) };
}

/** A priced route's own daily dollar cap (AGENT_CORE_MODEL_DAILY_CAP_USD): as written, and in whole nano-USD rounded down. */
export function dailyCapUsd(text: string): { dailyCapUsd: string; dailyCapNanoUsd: number } {
  const nano = /^\d{1,9}(\.\d{1,9})?$/.test(text) ? nanoDown(text) : undefined;
  if (nano === undefined || nano <= 0n || nano > BigInt(Number.MAX_SAFE_INTEGER)) throw invalidSetting("AGENT_CORE_MODEL_DAILY_CAP_USD", "must be a positive decimal of US dollars with at most nine fractional digits");
  return { dailyCapUsd: text, dailyCapNanoUsd: Number(nano) };
}

/** An unmetered route's daily model call cap (AGENT_CORE_MODEL_DAILY_CALL_CAP). */
export function dailyCallCap(text: string): number {
  if (!/^[1-9]\d{0,14}$/.test(text) || !Number.isSafeInteger(Number(text))) throw invalidSetting("AGENT_CORE_MODEL_DAILY_CALL_CAP", "must be a positive whole number of model calls");
  return Number(text);
}
