import { tokenCharge } from "../spend/money.ts";
import { type Prices, type UsageCall, type UsageStore, usageValues } from "../usage.ts";
import type { Hold } from "./admission.ts";
import { noteSpendWrite, noteSpendWriteFailure } from "./metrics.ts";
import { identifier, type Queryable } from "./state.ts";

// Each token agent's model usage and day spend, in the host's schema and
// keyed by agent, so agents that share one database never add to each
// other's rows. The legacy tables (service/usage.ts) key usage by day, model
// and purpose alone; these key it by agent first.
//
// The day spend is whole nano-USD per agent and UTC day, plus one row for
// the host as a whole. An answer holds its worst case on both rows before
// its first model call, in one transaction that refuses when either day
// budget lacks room; each model call adds its priced cost as it is recorded;
// the hold is given back once the answer's calls are recorded. A hold a
// stopped process never gave back is counted as spent at the next start,
// and so is the hold of an answer whose usage or spend write failed: an
// accounting error never makes room under a day's cap.
//
// A model route with a declared class (config.ts, R1) adds one row of its own beside them, with no new table
// or column: a priced route's `_route:<routeId>` counts nano-USD under its own day cap when it has one, and an
// unmetered route's `_route_calls:<routeId>` counts model calls under its day call cap. A turn's hold only checks
// that one more call fits, so a route whose calls are used up refuses before the turn starts; each provider request
// of the turn, every step and every retry, then takes its own call on that row before it is sent (reserveCall), in
// the same locked transaction, and the call is counted as spent once the request is over, however it ended. So a
// day never passes its call cap, whatever the steps per turn or the turns at once. Unmetered and local routes charge
// 0 nano-USD to the agent and host rows; a local route holds nothing. A stale hold or call on any row is counted as
// spent at the next start, as on the others.
//
// A paid call that returns a stream with no usage report, or one that reports no input tokens, has an unknown cost:
// it is charged the turn hold its answer was taken with (host.ts), an estimate per call, so the day's caps still
// fill. Its real cost can be more. A record that lands after its turn settled is charged when it lands, so the next
// turn may be admitted before it; a call that failed before its stream returned, or a record dropped under load, can
// still go uncounted.

/** The host's row: no agent id has an underscore (model.ts). */
export const hostRow = "_host";
/** A priced route's day spend row, and a route's day call row (an unmetered route's, or a priced one with a call cap). */
export const routeRow = (routeId: string): string => `_route:${routeId}`;
export const routeCallsRow = (routeId: string): string => `_route_calls:${routeId}`;
/**
 * The host's one day bound across every administrator's route (ADR 0079 section 5): each provider request on any admin
 * route, priced or call-capped, takes one call here in the same locked transaction as its route's call, so the routes a
 * chat administrator adds can never make more calls a day than the operator's TOKEN_AGENT_ADMIN_MAX_DAY_CALLS.
 */
export const adminCallsRow = "_admin_calls";
const utcDay = (at: Date): string => at.toISOString().slice(0, 10);

/** Usage rows per agent, day, model and purpose, and running totals per agent, model and purpose. */
export async function postgresTokenUsage(db: Queryable, schema: string, retentionDays: number, agentId: string): Promise<UsageStore> {
  if (!Number.isInteger(retentionDays) || retentionDays < 31) throw new Error("the usage retention must be at least 31 whole days");
  const s = identifier(schema);
  const counts = "input_tokens bigint not null, cached_input_tokens bigint not null, output_tokens bigint not null, calls bigint not null, unreported_calls bigint not null";
  await db.query(`create table if not exists ${s}.token_agent_usage (agent_id text not null, day date not null, model text not null, purpose text not null, ${counts}, primary key (agent_id, day, model, purpose))`);
  await db.query(`create table if not exists ${s}.token_agent_usage_totals (agent_id text not null, model text not null, purpose text not null, ${counts}, primary key (agent_id, model, purpose))`);
  const columns = "input_tokens, cached_input_tokens, output_tokens, calls, unreported_calls";
  const increment = columns.split(", ").map((name) => `${name} = existing.${name} + excluded.${name}`).join(", ");
  return {
    async write(call) {
      const [day, model, purpose, input, cached, output, unreported] = usageValues(call, agentId);
      await db.query(`with daily as (
        insert into ${s}.token_agent_usage as existing (agent_id, day, model, purpose, ${columns}) values ($1, $2::date, $3, $4, $5, $6, $7, 1, $8)
        on conflict (agent_id, day, model, purpose) do update set ${increment}
      ) insert into ${s}.token_agent_usage_totals as existing (agent_id, model, purpose, ${columns}) values ($1, $3, $4, $5, $6, $7, 1, $8)
        on conflict (agent_id, model, purpose) do update set ${increment}`, [agentId, day, model, purpose, input, cached, output, unreported]);
    },
    async sweep() {
      const { rowCount } = await db.query(`delete from ${s}.token_agent_usage where day < (now() at time zone 'UTC')::date - $1::integer`, [retentionDays]);
      return rowCount ?? 0;
    },
  };
}

/** One model call's cost in whole nano-USD, rounded up, at the configured USD prices per million tokens; undefined unpriced. */
export function callCost(prices: Record<string, Prices>, call: UsageCall): number | undefined {
  const price = prices[call.model];
  if (price === undefined) return undefined;
  const count = (value: number | undefined) => BigInt(Number.isSafeInteger(value) && (value ?? 0) > 0 ? value ?? 0 : 0);
  const promptTokens = count(call.inputTokens);
  const cached = count(call.cachedInputTokens);
  return Number(tokenCharge(
    { input: String(price.input), cachedInput: String(price.cachedInput), cacheWrite: String(price.input), output: String(price.output), request: "0", image: "0", feePercent: "0" },
    { promptTokens, cachedTokens: cached < promptTokens ? cached : promptTokens, completionTokens: count(call.outputTokens), images: 0n },
  ));
}

/** A day's hold: given back when the answer's cost is on the rows, or kept as spent when it could not be counted. */
export interface SpendHold extends Hold { keep(): Promise<void> }
/** A hold; undefined when a budget has no room; "spend-unavailable" when spend cannot be checked now (a paused key or a refused route key). */
export type SpendReserve = SpendHold | "spend-unavailable" | undefined;

/**
 * The route an answer runs on and its own cap (config.ts routeClass); absent for the legacy route, which counts only
 * agent and host rows. A priced route may bound its calls too. An administrator's route carries the host's admin day
 * call bound (`adminDayCalls`, adminCallsRow) whatever its class.
 */
export type RouteCap = (
  | { readonly id: string; readonly class: "priced"; readonly dailyCapNanoUsd?: number | undefined; readonly dailyCallCap?: number | undefined }
  | { readonly id: string; readonly class: "unmetered"; readonly dailyCallCap: number }
  | { readonly id: string; readonly class: "local" }
) & { readonly adminDayCalls?: number | undefined };

/** The call rows each provider request on a route takes before it is sent: its own call cap, then the admin day bound. */
export function callRows(route: RouteCap | undefined): { readonly row: string; readonly limit: number }[] {
  if (route === undefined || route.class === "local") return route?.adminDayCalls === undefined ? [] : [{ row: adminCallsRow, limit: route.adminDayCalls }];
  return [
    ...route.dailyCallCap === undefined ? [] : [{ row: routeCallsRow(route.id), limit: route.dailyCallCap }],
    ...route.adminDayCalls === undefined ? [] : [{ row: adminCallsRow, limit: route.adminDayCalls }],
  ];
}

export interface SpendBook {
  /** A hold of `amount` on the agent's and the host's day rows, and the route's own row, or why there is none. */
  reserve(agentId: string, agentBudget: number | undefined, amount: number, route?: RouteCap): Promise<SpendReserve>;
  /** One model call's cost on the same rows; an unmetered route's call was counted before it was sent (RouteCalls). */
  charge(agentId: string, at: Date, amount: number, route?: RouteCap): Promise<void>;
}

/**
 * One model call's place on an unmetered route's call row: `end` counts it as spent once its request is over, and
 * `release` gives it back when the request is refused before it is sent. Only the first of them counts.
 */
export interface CallHold { end(): Promise<void>; release(): Promise<void> }

/** Each provider request's own call under its route's day call cap (the token host's model gate, main.ts). */
export interface RouteCalls {
  /** One call on `_route_calls:<routeId>`, taken before the request is sent; undefined when the day's calls are used up. */
  reserveCall(routeId: string, dailyCallCap: number): Promise<CallHold | undefined>;
  /**
   * One call on each of `rows` (callRows) in one locked transaction, taken before the request is sent; undefined when
   * any row's day calls are used up, and then none is taken.
   */
  reserveCalls(rows: readonly { readonly row: string; readonly limit: number }[]): Promise<CallHold | undefined>;
}

/**
 * One row a hold or charge touches: the units it holds, and the day limit it must stay within, if any, with room for
 * `need` units (its amount unless set: a turn's call row holds nothing and needs one call free).
 */
interface Line { readonly row: string; readonly amount: number; readonly need?: number; readonly limit?: number | undefined }

/** Whether calls on a route cost dollars: a priced route, or the legacy route, which has no class. */
export const paidRoute = (route: RouteCap | undefined): boolean => route === undefined || route.class === "priced";

/** The rows a turn's hold of `amount` nano-USD takes on a route, in one order so two holds never deadlock. */
function holdLines(agentId: string, agentBudget: number | undefined, hostBudget: number | undefined, amount: number, route: RouteCap | undefined): Line[] {
  const dollars = paidRoute(route) ? amount : 0;
  const lines: Line[] = [{ row: agentId, amount: dollars, limit: agentBudget }, { row: hostRow, amount: dollars, limit: hostBudget }];
  if (route?.class === "priced") lines.push({ row: routeRow(route.id), amount: dollars, limit: route.dailyCapNanoUsd });
  // Only a check at admission: each of the turn's model calls takes its own call (reserveCalls).
  for (const call of callRows(route)) lines.push({ row: call.row, amount: 0, need: 1, limit: call.limit });
  return lines.sort((a, b) => a.row < b.row ? -1 : a.row > b.row ? 1 : 0);
}

/** The rows one model call's cost of `amount` nano-USD adds to; an unmetered call was counted by its reserveCall. */
function chargeLines(agentId: string, amount: number, route: RouteCap | undefined): Line[] {
  const dollars = paidRoute(route) ? amount : 0;
  const lines: Line[] = [{ row: agentId, amount: dollars }, { row: hostRow, amount: dollars }];
  if (route?.class === "priced") lines.push({ row: routeRow(route.id), amount: dollars });
  return lines;
}

/** The day spend in Postgres. `pool` gives the one connection each reservation's transaction runs on. */
export async function postgresSpend(pool: Queryable & { connect(): Promise<Queryable & { release(): void }> }, schema: string, hostBudget: number | undefined): Promise<SpendBook & RouteCalls> {
  const t = `${identifier(schema)}.token_agent_spend`;
  await pool.query(`create table if not exists ${t} (agent_id text not null, day date not null, spent_nano bigint not null default 0, reserved_nano bigint not null default 0, primary key (agent_id, day))`);
  // This process holds the schema's lock, so every open hold is a stopped process's: it may have been spent.
  await pool.query(`update ${t} set spent_nano = spent_nano + reserved_nano, reserved_nano = 0 where reserved_nano > 0`);
  await pool.query(`delete from ${t} where day < (now() at time zone 'UTC')::date - 62`);
  /** Holds every line's amount on `day` in one transaction, or nothing when a line's limit lacks room for its need. */
  const take = async (day: string, lines: readonly Line[]): Promise<boolean> => {
    const rowIds = lines.map((line) => line.row);
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`insert into ${t} (agent_id, day) select unnest($1::text[]), $2::date on conflict do nothing`, [rowIds, day]);
      // Locked in one order, so two agents' holds on a shared row never deadlock.
      const { rows } = await client.query(`select agent_id, (spent_nano + reserved_nano)::text as used from ${t} where day = $2 and agent_id = any($1::text[]) order by agent_id collate "C" for update`, [rowIds, day]);
      const used = (id: string): number => Number(rows.find((row) => row["agent_id"] === id)?.["used"] ?? 0);
      if (lines.some((line) => line.limit !== undefined && used(line.row) + (line.need ?? line.amount) > line.limit)) {
        await client.query("rollback");
        return false;
      }
      for (const line of lines) if (line.amount > 0) await client.query(`update ${t} set reserved_nano = reserved_nano + $3 where day = $2 and agent_id = $1`, [line.row, day, line.amount]);
      await client.query("commit");
      return true;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  };
  /** Settles held lines once: given back, or moved to spent. A failed update leaves it reserved, which the next start counts as spent. */
  const settler = (day: string, lines: readonly Line[]) => {
    let held = true;
    return async (keep: boolean): Promise<void> => {
      if (!held) return;
      held = false;
      for (const line of lines) if (line.amount > 0) await pool.query(`update ${t} set spent_nano = spent_nano + $4, reserved_nano = greatest(0, reserved_nano - $3) where day = $2 and agent_id = $1`, [line.row, day, line.amount, keep ? line.amount : 0]);
      for (const line of lines) if (line.amount > 0) noteSpendWrite(line.row, -line.amount, keep ? line.amount : 0, day);
    };
  };
  /** One call on each row, in one locked transaction, or none when any row's day calls are used up. */
  const reserveCalls = async (rows: readonly { readonly row: string; readonly limit: number }[]): Promise<CallHold | undefined> => {
    const day = utcDay(new Date());
    const lines = rows.map((one) => ({ row: one.row, amount: 1, limit: one.limit }));
    if (lines.length === 0) return { end: () => Promise.resolve(), release: () => Promise.resolve() };
    if (!await take(day, lines)) return undefined;
    for (const line of lines) noteSpendWrite(line.row, line.amount, 0, day);
    // A request that was sent may have been served: the call is spent however it ended. One refused before it was
    // sent gives its call back.
    const settle = settler(day, lines);
    return { end: () => settle(true), release: () => settle(false) };
  };
  return {
    async reserve(agentId, agentBudget, amount, route) {
      const lines = holdLines(agentId, agentBudget, hostBudget, amount, route);
      // Nothing to count against (no day budget or route cap): no row is touched, and a local route holds nothing.
      if ((route?.class === "local" && route.adminDayCalls === undefined) || lines.every((line) => line.limit === undefined)) return { release: () => Promise.resolve(), keep: () => Promise.resolve() };
      const day = utcDay(new Date());
      if (!await take(day, lines)) return undefined;
      for (const line of lines) if (line.amount > 0) noteSpendWrite(line.row, line.amount, 0, day);
      const settle = settler(day, lines);
      return { release: () => settle(false), keep: () => settle(true) };
    },
    reserveCall: (routeId, dailyCallCap) => reserveCalls([{ row: routeCallsRow(routeId), limit: dailyCallCap }]),
    reserveCalls,
    async charge(agentId, at, amount, route) {
      if (route?.class === "local") return;
      const lines = chargeLines(agentId, amount, route);
      const day = utcDay(at);
      await pool.query(`insert into ${t} as spend (agent_id, day, spent_nano) select unnest($1::text[]), $2::date, unnest($3::bigint[]) on conflict (agent_id, day) do update set spent_nano = spend.spent_nano + excluded.spent_nano`, [lines.map((line) => line.row), day, lines.map((line) => String(line.amount))]);
      for (const line of lines) if (line.amount > 0) noteSpendWrite(line.row, 0, line.amount, day);
    },
  };
}

/** Today's UTC aggregate rows only: the host, each priced route, and each unmetered route's call count. Per-agent rows stay out. */
export async function todayAggregateSpend(db: Queryable, schema: string, day: string): Promise<{ agentId: string; spentNano: number; reservedNano: number }[]> {
  const t = `${identifier(schema)}.token_agent_spend`;
  const { rows } = await db.query(`select agent_id, spent_nano::text as spent_nano, reserved_nano::text as reserved_nano from ${t} where day = $1::date and (agent_id = '_host' or left(agent_id, 7) = '_route:' or left(agent_id, 13) = '_route_calls:')`, [day]);
  return rows.flatMap((row) => {
    const agentId = row["agent_id"];
    const spentNano = Number(row["spent_nano"]);
    const reservedNano = Number(row["reserved_nano"]);
    if (typeof agentId !== "string" || !Number.isFinite(spentNano) || !Number.isFinite(reservedNano)) return [];
    return [{ agentId, spentNano, reservedNano }];
  });
}

/** Today's UTC spend rows for a small set of exact primary-key row ids (agent, `_host`, and route row). */
export async function todaySpendRows(
  db: Queryable,
  schema: string,
  day: string,
  rowIds: readonly string[],
): Promise<Map<string, { spentNano: number; reservedNano: number }>> {
  const unique = [...new Set(rowIds)];
  const result = new Map<string, { spentNano: number; reservedNano: number }>();
  if (unique.length === 0) return result;
  const t = `${identifier(schema)}.token_agent_spend`;
  const { rows } = await db.query(
    `select agent_id, spent_nano::text as spent_nano, reserved_nano::text as reserved_nano from ${t} where day = $1::date and agent_id = any($2::text[])`,
    [day, unique],
  );
  for (const row of rows) {
    const agentId = row["agent_id"];
    const spentNano = Number(row["spent_nano"]);
    const reservedNano = Number(row["reserved_nano"]);
    if (typeof agentId !== "string" || !Number.isFinite(spentNano) || !Number.isFinite(reservedNano)) continue;
    result.set(agentId, { spentNano, reservedNano });
  }
  return result;
}

/**
 * The accounting a model call was sent under (model-routes.ts modelParts): its route's cap, its price at that route's
 * prices then, and the book its cost goes on (the route's key ceiling, when its key has one). It travels with the call
 * from the model that sent it to its usage write, so a reload that changes or removes the route while the call is on
 * its way never charges it at the new route's prices or cap.
 */
export interface CallCharge {
  readonly cap: RouteCap | undefined;
  /** The call's cost in nano-USD at the sending route's prices; undefined when that route had no price for it. */
  cost(call: UsageCall): number | undefined;
  readonly book: SpendBook;
}

const sentUnder = Symbol("sent-under");
type ChargedCall = UsageCall & { readonly [sentUnder]?: CallCharge };

/** The call with the accounting it is sent under; a copy of the call keeps it (service/usage.ts usageRecorder). */
export function withCharge(call: UsageCall, charge: CallCharge): UsageCall {
  const charged: ChargedCall = { ...call, [sentUnder]: charge };
  return charged;
}

/** The accounting a call was sent under, when its model carried one. */
export function callCharge(call: UsageCall): CallCharge | undefined {
  return (call as ChargedCall)[sentUnder];
}

const estimatedAt = Symbol("estimated-at");
type EstimatedCall = UsageCall & { readonly [estimatedAt]?: number };

/**
 * The call with the turn hold its answer was taken with (host.ts Generation), in nano-USD: what a call of unknown cost
 * is charged. A copy of the call keeps it, so a reload that changes the hold while the call runs never changes it.
 */
export function withEstimate(call: UsageCall, nanoUsd: number): UsageCall {
  const estimated: EstimatedCall = { ...call, [estimatedAt]: nanoUsd };
  return estimated;
}

/** The turn hold a call was sent with, when its model carried one. */
export function callEstimate(call: UsageCall): number | undefined {
  return (call as EstimatedCall)[estimatedAt];
}

/** A call's cost: at the prices it was sent under when it carries them, else at `current` (the host's prices now). */
export function sentCost(call: UsageCall, current: (call: UsageCall) => number | undefined): number | undefined {
  const sent = callCharge(call);
  return sent === undefined ? current(call) : sent.cost(call);
}

/**
 * The agent's usage store that also adds each call's cost to the day spend, counting the writes that failed. `route`
 * is the cap every call is charged under, or how to find it from the call (its route, by the model it is counted as);
 * a call that carries the accounting it was sent under (CallCharge) is charged on that book and cap instead. `cost`
 * is given the cap the call is charged under.
 */
export function chargingUsage(store: UsageStore, spend: SpendBook, agentId: string, cost: (call: UsageCall, cap: RouteCap | undefined) => number, route?: RouteCap | ((call: UsageCall) => RouteCap | undefined)): UsageStore & { failures(): number } {
  let failures = 0;
  return {
    async write(call) {
      const sent = callCharge(call);
      const cap = sent !== undefined ? sent.cap : typeof route === "function" ? route(call) : route;
      // Both writes end before this does, so a hold settled after the flush sees every charge that will land.
      const results = await Promise.allSettled([store.write(call), (sent?.book ?? spend).charge(agentId, call.at ?? new Date(), cost(call, cap), cap)]);
      const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failed === undefined) return;
      failures += 1;
      noteSpendWriteFailure();
      throw failed.reason;
    },
    sweep: () => store.sweep(),
    failures: () => failures,
  };
}
