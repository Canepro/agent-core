import { randomUUID } from "node:crypto";
import { PostgresStore } from "@mastra/pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageSettings } from "./usage-config.ts";
import { statusFacts } from "./status.ts";
import { legacyUsage } from "./test/usage-store.ts";
import { readUsage, usageStatus, type UsageSettings } from "./usage.ts";

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const opened: { storage: PostgresStore; schema: string }[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-02T12:00:00Z")); });
afterEach(async () => { vi.useRealTimers(); for (const { storage, schema } of opened.splice(0)) { await storage.db.none(`drop schema "${schema}" cascade`); await storage.close(); } });
const unpriced: UsageSettings = { prices: {}, retentionDays: 400, warningPercent: 80 };
const settings: UsageSettings = { ...unpriced, currency: "USD", prices: { "synthetic/main": { input: 2, cachedInput: 0.5, output: 4 } }, monthlyBudget: 10 };
async function database() {
  const schema = `usage_${randomUUID().replaceAll("-", "")}`;
  const storage = new PostgresStore({ id: "usage-test", connectionString: url ?? "", schemaName: schema, disableInit: true });
  await storage.db.none(`create schema "${schema}"`);
  opened.push({ storage, schema });
  const store = await legacyUsage(storage.db, schema, "support");
  return { storage, schema, store };
}
const call = { model: "synthetic/main", purpose: "answer" as const, inputTokens: 1_000_000, cachedInputTokens: 200_000, outputTokens: 100_000 };
const at = new Date("2026-12-02T12:00:00Z");

describe.skipIf(url === undefined)("persisted model usage", () => {
  it("survives closing and reopening Postgres, and groups UTC days and the month boundary", async () => {
    const db = await database();
    await db.store.write({ ...call, at: new Date("2026-11-30T23:59:59Z") });
    await db.store.write({ ...call, purpose: "reproduction", at: new Date("2026-12-01T00:00:00Z") });
    await db.store.write({ ...call, at });
    await db.storage.close();
    const storage = new PostgresStore({ id: "usage-restarted", connectionString: url ?? "", schemaName: db.schema, disableInit: true });
    opened[0] = { storage, schema: db.schema };
    const report = await readUsage(storage.db, db.schema, unpriced);
    expect(report.today.total).toMatchObject({ calls: "1", inputTokens: "800000", cachedInputTokens: "200000", outputTokens: "100000" });
    expect(report.lastSevenDays.total.calls).toBe("3");
    expect(report.month.total.calls).toBe("2");
    expect(report.month.rows.map((row) => row.purpose).sort()).toEqual(["answer", "reproduction"]);
    expect(report.runningTotals.map((row) => row.calls).sort()).toEqual(["1", "2"]);
    expect(JSON.stringify(report)).not.toMatch(/estimate|currency|budget|projected/);
  });

  it("prices disjoint cached input by hand, withholds an unpriced estimate and keeps unreported use as a lower bound", async () => {
    const db = await database();
    await db.store.write({ ...call, at });
    const report = await readUsage(db.storage.db, db.schema, settings);
    // 800000 * 2 + 200000 * 0.5 + 100000 * 4, per million = 2.10.
    expect(report.month.estimate).toBeCloseTo(2.1, 10);
    expect(report.runningTotals[0]?.estimatedCost).toBe("2.1");
    expect(report.budget).toMatchObject({ amount: 10, state: "below" });
    expect(report.budget?.percent).toBeCloseTo(21, 10);
    expect(report.budget?.projected).toBeCloseTo(43.4, 8);
    await db.store.write({ ...call, model: "synthetic/other", purpose: "reproduction", at });
    const unpriced = await readUsage(db.storage.db, db.schema, settings);
    expect(unpriced.month).not.toHaveProperty("estimate");
    expect(statusFacts({ modelUsage: usageStatus(unpriced) }, undefined).warnings.map((warning) => warning.id)).toEqual(["model-usage-unpriced"]);
    const prices = { ...settings.prices, "synthetic/other": { input: 1, cachedInput: 0, output: 1 } };
    expect((await readUsage(db.storage.db, db.schema, { ...settings, prices })).month.estimate).toBeCloseTo(3, 10);
    await db.store.write({ ...call, unreported: true, at });
    const incomplete = await readUsage(db.storage.db, db.schema, { ...settings, prices });
    expect(incomplete.month.total.unreportedCalls).toBe("1");
    expect(incomplete.month).toMatchObject({ estimate: 5.1, estimatedCost: "5.1", atLeast: true });
    expect(incomplete.runningTotals.find((row) => row.model === "synthetic/main")?.estimatedKnownCost).toBe("4.2");
    expect(incomplete.budget).toMatchObject({ state: "below", atLeast: true, used: 5.1 });
    expect(statusFacts({ modelUsage: usageStatus(incomplete) }, undefined).warnings.map((warning) => warning.id)).toEqual(["model-usage-incomplete"]);
    const minimum = await readUsage(db.storage.db, db.schema, { ...settings, prices, monthlyBudget: 1 });
    expect(minimum.budget).toMatchObject({ state: "exhausted", atLeast: true, used: 5.1 });
    const facts = statusFacts({ modelUsage: usageStatus(minimum) }, undefined);
    expect(facts.warnings.map((warning) => warning.id)).toEqual(["model-budget-warning", "model-budget-exhausted", "model-usage-incomplete"]);
    expect(facts.usageSummary).toContain("Estimated at least 5.1 USD");
  });

  it.each([[799999, "below"], [800000, "warning"], [999999, "warning"], [1000000, "exhausted"]] as const)("warns at the exact budget boundary: %i input tokens", async (inputTokens, state) => {
    const db = await database();
    await db.store.write({ model: "synthetic/main", purpose: "answer", inputTokens, outputTokens: 0, at });
    const config = { ...settings, prices: { "synthetic/main": { input: 1, cachedInput: 0, output: 0 } }, monthlyBudget: 1 };
    const report = await readUsage(db.storage.db, db.schema, config);
    expect(report.budget?.state).toBe(state);
    const facts = statusFacts({ modelUsage: usageStatus(report) }, undefined);
    expect(facts.warnings.map((warning) => warning.id)).toEqual(state === "below" ? [] : state === "warning" ? ["model-budget-warning"] : ["model-budget-warning", "model-budget-exhausted"]);
    expect(facts.usageSummary).toContain("budget");
    if (inputTokens === 799999) expect(facts.usageSummary).toContain("Estimated 0.799999 USD of 1 budget (79.9 percent).");
    expect(facts.status).toBe("ok");
  });

  it("keeps integer running totals beyond JavaScript's exact number range", async () => {
    const db = await database();
    await Promise.all(Array.from({ length: 3 }, () => db.store.write({ ...call, inputTokens: Number.MAX_SAFE_INTEGER, cachedInputTokens: 0, at })));
    const report = await readUsage(db.storage.db, db.schema, unpriced);
    expect(report.runningTotals[0]).toMatchObject({ calls: "3", inputTokens: "27021597764222973" });
    expect(report.month.total.inputTokens).toBe("27021597764222973");
  });

  it("does not miss a budget boundary when different decimal prices add to the threshold", async () => {
    const db = await database();
    await db.store.write({ model: "synthetic/main", purpose: "answer", inputTokens: 1_000_000, outputTokens: 1_000_000, at });
    const report = await readUsage(db.storage.db, db.schema, { ...settings, monthlyBudget: 1, prices: { "synthetic/main": { input: 0.1, cachedInput: 0, output: 0.7 } } });
    expect(report.month.estimate).toBe(0.8);
    expect(report.budget?.state).toBe("warning");
  });

  it("keeps every configured price digit in the exact estimate", async () => {
    const db = await database();
    await db.store.write({ model: "synthetic/main", purpose: "answer", inputTokens: 1000000, outputTokens: 0, at });
    for (const price of ["999999999.123456789", "999999999.999999999"]) {
      const configured = usageSettings({ AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION: price, AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION: "0", AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION: "0", AGENT_CORE_USAGE_CURRENCY: "USD" }, { main: "synthetic/main" });
      const report = await readUsage(db.storage.db, db.schema, configured);
      expect(report.runningTotals[0]?.estimatedKnownCost).toBe(price);
      expect(statusFacts({ modelUsage: usageStatus(report) }, undefined).usageSummary).toContain(`Estimated ${price} USD`);
    }
  });

  it("does not project a one-second rate, and starts projecting after a full UTC day", async () => {
    const db = await database();
    await db.store.write({ ...call, at: new Date("2026-12-01T00:00:01Z") });
    vi.setSystemTime(new Date("2026-12-01T00:00:01Z"));
    const early = await readUsage(db.storage.db, db.schema, settings);
    expect(early.budget).toMatchObject({ used: 2.1, state: "below" });
    expect(early.budget).not.toHaveProperty("projected");
    expect(statusFacts({ modelUsage: usageStatus(early) }, undefined).usageSummary).toContain("of 10 budget");
    vi.setSystemTime(new Date("2026-12-02T00:00:00Z"));
    expect((await readUsage(db.storage.db, db.schema, settings)).budget?.projected).toBeCloseTo(65.1, 10);
  });
});
