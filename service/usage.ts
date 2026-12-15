import { isPlainName } from "./sql-name.ts";
import { classifyError } from "./failures.ts";
import type { Sql } from "./ledger.ts";

export type Purpose = "answer" | "reproduction-plan" | "reproduction" | "health-check";
type Decimal = string | number;
export interface Prices { input: Decimal; cachedInput: Decimal; output: Decimal }
export interface UsageSettings {
  retentionDays: number;
  prices: Record<string, Prices>;
  currency?: string;
  monthlyBudget?: Decimal;
  warningPercent: Decimal;
  /** Each route's declared class by model (config.ts): an unmetered or local route's use costs nothing rather than lacking a price. */
  routeClasses?: Record<string, "priced" | "unmetered" | "local">;
}
export interface Tokens { inputTokens: string; cachedInputTokens: string; outputTokens: string; calls: string; unreportedCalls: string }
export interface UsageRow extends Tokens { model: string; purpose: Purpose }
export interface PricedUsageRow extends UsageRow { estimate?: number; estimatedCost?: string; estimatedKnownCost?: string; atLeast?: boolean }
export interface UsagePeriod { from: string; to: string; rows: PricedUsageRow[]; total: Tokens; estimate?: number; estimatedCost?: string; atLeast?: boolean }
export interface UsageReport {
  at: string;
  today: UsagePeriod;
  lastSevenDays: UsagePeriod;
  month: UsagePeriod;
  /** Never swept: exact integer strings, suitable for subtraction across a UTC boundary or a retention sweep. */
  runningTotals: PricedUsageRow[];
  currency?: string;
  consistency?: { source: "service" | "database"; settled: boolean; failedWrites?: number };
  /** With no prices loaded, only the amount and state "unknown": nothing used, no share, no projection. */
  budget?: { amount: number; percent?: number; state: "below" | "warning" | "exhausted" | "unknown"; projected?: number; used?: number; atLeast?: boolean; exactAmount?: string; percentText?: string };
}
export interface UsageCall { model: string; purpose: Purpose; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; unreported?: boolean; at?: Date; helper?: string }
export interface UsageStore { write(call: UsageCall): Promise<void>; sweep(): Promise<number> }
export interface UsageRecorder { record(call: UsageCall): void; flush(): Promise<void>; snapshot(read: () => Promise<UsageReport>): Promise<UsageReport> }

const zero = (): Tokens => ({ inputTokens: "0", cachedInputTokens: "0", outputTokens: "0", calls: "0", unreportedCalls: "0" });
const directions = ["inputTokens", "cachedInputTokens", "outputTokens", "calls", "unreportedCalls"] as const;
const integer = (value: number | undefined): number => Number.isSafeInteger(value) && (value ?? 0) > 0 ? value ?? 0 : 0;
const tableOf = (schema: string): string => {
  if (!isPlainName(schema)) throw new Error("the usage schema must be a plain identifier");
  return `"${schema}"`;
};

/** SDK input includes cached input. Store disjoint counts so cached tokens are priced once. */
export function usageValues(call: UsageCall, agentId: string) {
  const cached = Math.min(integer(call.cachedInputTokens), integer(call.inputTokens));
  return [(call.at ?? new Date()).toISOString().slice(0, 10), call.model, call.purpose, integer(call.inputTokens) - cached, cached, integer(call.outputTokens), call.unreported === true ? 1 : 0, agentId];
}

/** Best effort, bounded, and never awaited by an answer. A separate, time-limited pool owns its SQL. */
export function usageRecorder(store: UsageStore, log: (line: Record<string, unknown>) => void) {
  const pending = new Set<Promise<void>>();
  let failedWrites = 0;
  const failed = (error?: unknown) => { failedWrites += 1; log({ event: "usage-write-failed", ...(error === undefined ? {} : classifyError(error).log) }); };
  async function settle() {
    // Capture before waiting: later answers do not extend this operator-only barrier.
    const captured = Promise.all([...pending]).then(() => true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const settled = await Promise.race([captured, new Promise<false>((resolve) => { timer = setTimeout(() => { resolve(false); }, 2000); })]);
      return { source: "service" as const, settled, failedWrites };
    } finally { clearTimeout(timer); }
  }
  return {
    settle,
    record(call: UsageCall) {
      if (pending.size >= 1024) { failed(); return; }
      const stamped = { ...call, at: call.at ?? new Date() };
      const work = Promise.resolve().then(() => store.write(stamped)).catch(failed).finally(() => { pending.delete(work); });
      pending.add(work);
    },
    async flush() { await Promise.all(pending); },
    async snapshot(read: () => Promise<UsageReport>) {
      const consistency = await settle();
      return { ...await read(), consistency: { ...consistency, failedWrites } };
    },
  };
}

export interface Daily extends UsageRow { day: string }
const selection = `model, purpose, input_tokens::text as "inputTokens", cached_input_tokens::text as "cachedInputTokens", output_tokens::text as "outputTokens", calls::text as calls, unreported_calls::text as "unreportedCalls"`;

/** Compare budgets in decimal integers, so adding prices such as 0.1 and 0.7 cannot miss the 80% boundary. */
function pricing(settings: UsageSettings) {
  const parts = (value: Decimal) => {
    const [mantissa = "0", exponent = "0"] = String(value).split("e");
    const fraction = mantissa.split(".")[1]?.length ?? 0;
    return { digits: BigInt(mantissa.replace(".", "")), places: fraction - Number(exponent) };
  };
  const places = Math.max(0, ...Object.values(settings.prices).flatMap((price) => [price.input, price.cachedInput, price.output]).concat(settings.monthlyBudget ?? 0, settings.warningPercent).map((value) => parts(value).places));
  const scale = 10n ** BigInt(places);
  const units = (value: Decimal) => { const p = parts(value); return p.digits * 10n ** BigInt(places - p.places); };
  const cost = (row: UsageRow): bigint | undefined => {
    const declared = settings.routeClasses?.[row.model];
    if (declared === "unmetered" || declared === "local") return 0n;
    const price = settings.prices[row.model];
    return price === undefined ? undefined : BigInt(row.inputTokens) * units(price.input) + BigInt(row.cachedInputTokens) * units(price.cachedInput) + BigInt(row.outputTokens) * units(price.output);
  };
  const exact = (cost: bigint) => {
    const digits = String(cost).padStart(places + 7, "0");
    const point = digits.length - places - 6;
    return `${digits.slice(0, point)}.${digits.slice(point)}`.replace(/0+$/, "").replace(/\.$/, "");
  };
  return { cost, exact, amount: (cost: bigint) => Number(`${String(cost)}e-${String(places + 6)}`), budget: units(settings.monthlyBudget ?? 0) * 1_000_000n, threshold: units(settings.warningPercent), scale };
}

/** Read only; all rows in one SQL snapshot so windows and running totals agree. */
export async function readUsage(sql: Pick<Sql, "one">, schema: string, settings: UsageSettings): Promise<UsageReport> {
  const at = new Date();
  const s = tableOf(schema);
  const { today, week, month } = usageWindow(at);
  const found = await sql.one<{ daily: Daily[]; totals: UsageRow[] }>(`select
    coalesce((select json_agg(r) from (select day::text as day, ${selection} from ${s}.agent_core_model_usage where day >= least($1::date, $2::date) and day <= $3::date order by day, model, purpose) r), '[]'::json) as daily,
    coalesce((select json_agg(r) from (select ${selection} from ${s}.agent_core_model_usage_totals order by model, purpose) r), '[]'::json) as totals`, [week, month, today]);
  return usageReport(settings, at, found);
}

/**
 * The token engine's usage (token-agent/accounting.ts): every agent's rows summed per day, model and purpose, and
 * their running totals per model and purpose. Read only, in one SQL snapshot.
 */
export async function readTokenUsage(sql: Pick<Sql, "one">, schema: string, settings: UsageSettings): Promise<UsageReport> {
  const at = new Date();
  const s = tableOf(schema);
  const { today, week, month } = usageWindow(at);
  const sums = `model, purpose, sum(input_tokens)::text as "inputTokens", sum(cached_input_tokens)::text as "cachedInputTokens", sum(output_tokens)::text as "outputTokens", sum(calls)::text as calls, sum(unreported_calls)::text as "unreportedCalls"`;
  const found = await sql.one<{ daily: Daily[]; totals: UsageRow[] }>(`select
    coalesce((select json_agg(r) from (select day::text as day, ${sums} from ${s}.token_agent_usage where day >= least($1::date, $2::date) and day <= $3::date group by day, model, purpose order by day, model, purpose) r), '[]'::json) as daily,
    coalesce((select json_agg(r) from (select ${sums} from ${s}.token_agent_usage_totals group by model, purpose order by model, purpose) r), '[]'::json) as totals`, [week, month, today]);
  return usageReport(settings, at, found);
}

export function usageWindow(at: Date) {
  const today = at.toISOString().slice(0, 10);
  const week = new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
  const month = `${today.slice(0, 7)}-01`;
  return { today, week, month };
}

export function usageReport(settings: UsageSettings, at: Date, found: { daily: Daily[]; totals: UsageRow[] }): UsageReport {
  const { today, week, month } = usageWindow(at);
  // Costs are known for priced models and for a route declared unmetered or local, which costs nothing (in US
  // dollars, as every route cap is, unless a currency is configured). A model with neither, such as an older route
  // still in the history, keeps its row unpriced and the period's estimate unavailable.
  const zeroCost = Object.values(settings.routeClasses ?? {}).some((routeClass) => routeClass === "unmetered" || routeClass === "local");
  const priced = Object.keys(settings.prices).length > 0 || zeroCost;
  const currency = settings.currency ?? (zeroCost ? "USD" : undefined);
  const money = pricing(settings);
  const withPrice = (row: UsageRow): PricedUsageRow => {
    const cost = money.cost(row);
    return { ...row, ...(cost === undefined ? {} : { estimatedKnownCost: money.exact(cost), estimate: money.amount(cost), estimatedCost: money.exact(cost), ...(row.unreportedCalls === "0" ? {} : { atLeast: true }) }) };
  };
  const period = (from: string): UsagePeriod => {
    const rows = new Map<string, UsageRow>();
    for (const row of found.daily.filter((row) => row.day >= from)) {
      const key = JSON.stringify([row.model, row.purpose]);
      const total = rows.get(key) ?? { model: row.model, purpose: row.purpose, ...zero() };
      for (const name of directions) total[name] = String(BigInt(total[name]) + BigInt(row[name]));
      rows.set(key, total);
    }
    const all = [...rows.values()].map(withPrice);
    const total = zero();
    for (const row of all) for (const name of directions) total[name] = String(BigInt(total[name]) + BigInt(row[name]));
    // An unpriced model makes the estimate unavailable, rather than silently undercounting it.
    const cost = all.reduce((sum, row) => sum + (money.cost(row) ?? 0n), 0n);
    const estimate = !priced || all.some((row) => row.estimate === undefined) ? undefined : money.amount(cost);
    return { from, to: at.toISOString(), rows: all, total, ...(estimate === undefined ? {} : { estimate, estimatedCost: money.exact(cost), ...(total.unreportedCalls === "0" ? {} : { atLeast: true }) }) };
  };
  const monthly = period(month);
  const budget = settings.monthlyBudget;
  const monthCost = monthly.rows.reduce((sum, row) => sum + (money.cost(row) ?? 0n), 0n);
  const knownEstimate = money.amount(monthCost);
  const state = monthCost >= money.budget ? "exhausted" : monthCost * 100n * money.scale >= money.budget * money.threshold ? "warning" : monthly.estimate === undefined ? "unknown" : "below";
  const days = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();
  const elapsed = (at.getTime() - Date.parse(`${month}T00:00:00Z`)) / 86_400_000;
  const tenths = money.budget === 0n ? 0n : monthCost * 1000n / money.budget;
  return {
    at: at.toISOString(), today: period(today), lastSevenDays: period(week), month: monthly, runningTotals: found.totals.map(withPrice),
    ...(priced && currency !== undefined ? { currency } : {}),
    // Missing usage cannot clear a threshold already crossed by known, priced tokens alone.
    ...(budget === undefined ? {} : !priced ? { budget: { amount: Number(budget), exactAmount: String(budget), state: "unknown" as const } } : { budget: { amount: Number(budget), exactAmount: String(budget), used: knownEstimate, percent: knownEstimate / Number(budget) * 100, percentText: `${String(tenths / 10n)}.${String(tenths % 10n)}`, state, ...(elapsed < 1 ? {} : { projected: knownEstimate / elapsed * days }), ...(monthly.estimate === undefined || monthly.atLeast === true ? { atLeast: true } : {}) } }),
  };
}

export interface UsageStatus { inputTokens: string; cachedInputTokens: string; outputTokens: string; unreportedCalls: string; unpriced?: boolean; estimate?: number; estimatedCost?: string; atLeast?: boolean; currency?: string; budget?: UsageReport["budget"] }
export function usageStatus(report: UsageReport): UsageStatus {
  const estimate = report.month.estimate ?? report.budget?.used;
  return { ...report.month.total, ...(report.currency !== undefined && report.month.rows.some((row) => row.estimate === undefined && row.unreportedCalls === "0") ? { unpriced: true } : {}), ...(estimate === undefined ? {} : { estimate, ...(report.month.estimatedCost === undefined ? {} : { estimatedCost: report.month.estimatedCost }), ...(report.month.atLeast === true || report.budget?.atLeast === true ? { atLeast: true } : {}) }), ...(report.currency === undefined ? {} : { currency: report.currency }), ...(report.budget === undefined ? {} : { budget: report.budget }) };
}

/** A budget's state: one of its four words itself, never a value that only prints as one (an array, say). */
const budgetState = (value: unknown): value is "below" | "warning" | "exhausted" | "unknown" => typeof value === "string" && ["below", "warning", "exhausted", "unknown"].includes(value);

/** Only counts and checked amounts cross the signed status boundary. */
export function checkedUsage(value: unknown): UsageStatus | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const row = value as Record<string, unknown>;
  const token = (name: string): string | undefined => typeof row[name] === "string" && /^\d{1,30}$/.test(row[name]) ? row[name] : undefined;
  const inputTokens = token("inputTokens"), cachedInputTokens = token("cachedInputTokens"), outputTokens = token("outputTokens"), unreportedCalls = token("unreportedCalls");
  if (inputTokens === undefined || cachedInputTokens === undefined || outputTokens === undefined || unreportedCalls === undefined) return undefined;
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const currency = typeof row["currency"] === "string" && /^[A-Z]{3}$/.test(row["currency"]) ? row["currency"] : undefined;
  const estimate = currency !== undefined && finite(row["estimate"]) ? row["estimate"] : undefined;
  const decimal = (value: unknown): value is string => typeof value === "string" && /^\d{1,40}(\.\d{1,20})?$/.test(value);
  const b = typeof row["budget"] === "object" && row["budget"] !== null ? row["budget"] as Record<string, unknown> : {};
  const budget = estimate !== undefined && finite(b["amount"]) && b["amount"] > 0 && finite(b["percent"]) && (b["projected"] === undefined || finite(b["projected"])) && budgetState(b["state"]) ? { amount: b["amount"], percent: b["percent"], ...(b["projected"] === undefined ? {} : { projected: b["projected"] }), ...(decimal(b["percentText"]) ? { percentText: b["percentText"] } : {}), ...(decimal(b["exactAmount"]) ? { exactAmount: b["exactAmount"] } : {}), used: finite(b["used"]) ? b["used"] : estimate, ...(b["atLeast"] === true ? { atLeast: true } : {}), state: b["state"] } : undefined;
  return { inputTokens, cachedInputTokens, outputTokens, unreportedCalls, ...(row["unpriced"] === true ? { unpriced: true } : {}), ...(estimate === undefined ? {} : { estimate, currency, ...(decimal(row["estimatedCost"]) ? { estimatedCost: row["estimatedCost"] } : {}), ...(row["atLeast"] === true ? { atLeast: true } : {}) }), ...(budget === undefined ? {} : { budget }) };
}

/** The same fixed sentence accompanies a returned call without usage in status and the command. */
export function unreportedWords(calls: string): string {
  return `${calls} model ${calls === "1" ? "call did" : "calls did"} not report tokens; estimates are lower bounds.`;
}

export function usageWords(usage: UsageStatus): string {
  const tokens = `Model use this month: ${usage.inputTokens} input, ${usage.cachedInputTokens} cached input and ${usage.outputTokens} output tokens.`;
  const estimated = usage.estimate === undefined ? "" : ` Estimated ${usage.atLeast === true || usage.budget?.atLeast === true ? "at least " : ""}${usage.estimatedCost ?? String(usage.estimate)} ${usage.currency ?? ""}${usage.budget === undefined ? "." : ` of ${usage.budget.exactAmount ?? String(usage.budget.amount)} budget (${usage.budget.percentText ?? String(Math.floor((usage.budget.percent ?? 0) * 10) / 10)} percent).`}`;
  return `${tokens}${estimated}${usage.unreportedCalls === "0" ? "" : ` ${unreportedWords(usage.unreportedCalls)}`}${usage.unpriced === true ? " Some model use has no configured price; the estimate is incomplete." : ""}`;
}

/**
 * Many recorders' queued writes waited for at once (the token host's agents, main.ts), each for up to two seconds:
 * settled only when every one is, with every recorder's failed writes added up.
 */
export async function settleAll(recorders: readonly { settle(): Promise<{ settled: boolean; failedWrites: number }> }[]): Promise<{ source: "service"; settled: boolean; failedWrites: number }> {
  const all = await Promise.all(recorders.map((recorder) => recorder.settle()));
  return { source: "service", settled: all.every((one) => one.settled), failedWrites: all.reduce((sum, one) => sum + one.failedWrites, 0) };
}

const purposes: readonly Purpose[] = ["answer", "reproduction-plan", "reproduction", "health-check"];
const tokenText = (value: unknown): value is string => typeof value === "string" && /^\d{1,30}$/.test(value);
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const decimalText = (value: unknown): value is string => typeof value === "string" && /^\d{1,40}(\.\d{1,40})?$/.test(value);
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const optional = (row: Record<string, unknown>, name: string, check: (value: unknown) => boolean): boolean => row[name] === undefined || check(row[name]);
const isTokens = (value: unknown): value is Tokens => record(value) && directions.every((name) => tokenText(value[name]));
const isRow = (value: unknown): value is PricedUsageRow => record(value) && isTokens(value)
  && typeof value["model"] === "string" && value["model"].length > 0 && value["model"].length <= 300 && purposes.includes(value["purpose"] as Purpose)
  && optional(value, "estimate", amount) && optional(value, "estimatedCost", decimalText) && optional(value, "estimatedKnownCost", decimalText) && optional(value, "atLeast", (one) => typeof one === "boolean");
const isPeriod = (value: unknown): value is UsagePeriod => record(value) && typeof value["from"] === "string" && typeof value["to"] === "string"
  && Array.isArray(value["rows"]) && value["rows"].every(isRow) && isTokens(value["total"])
  && optional(value, "estimate", amount) && optional(value, "estimatedCost", decimalText) && optional(value, "atLeast", (one) => typeof one === "boolean");
const isBudget = (value: unknown): boolean => record(value) && amount(value["amount"]) && budgetState(value["state"])
  && ["percent", "projected", "used"].every((name) => optional(value, name, amount)) && ["exactAmount", "percentText"].every((name) => optional(value, name, decimalText))
  && optional(value, "atLeast", (one) => typeof one === "boolean");

/**
 * A usage report a running service answered (`agent-core usage`), checked whole: its three periods with their rows and
 * totals as whole-number strings, its running totals, any amounts as finite numbers and exact decimals, its currency and
 * budget, and a service-settled consistency. Anything else is undefined: the caller refuses it as invalid.
 */
export function checkedUsageReport(value: unknown): UsageReport | undefined {
  if (!record(value) || typeof value["at"] !== "string") return undefined;
  if (![value["today"], value["lastSevenDays"], value["month"]].every(isPeriod)) return undefined;
  if (!Array.isArray(value["runningTotals"]) || !value["runningTotals"].every(isRow)) return undefined;
  if (!optional(value, "currency", (one) => typeof one === "string" && /^[A-Z]{3}$/.test(one)) || !optional(value, "budget", isBudget)) return undefined;
  const consistency = value["consistency"];
  if (!record(consistency) || consistency["source"] !== "service" || typeof consistency["settled"] !== "boolean" || !Number.isSafeInteger(consistency["failedWrites"]) || (consistency["failedWrites"] as number) < 0) return undefined;
  return value as unknown as UsageReport;
}
