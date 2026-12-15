import { describe, expect, it } from "vitest";
import { ownDatabase, ownPool } from "../../service/test/own-database.ts";
import { legacyUsage } from "../../service/test/usage-store.ts";
import { postgresTokenUsage } from "../../service/token-agent/accounting.ts";
import { cleanup, cli, fixture } from "./test/harness.ts";

// Register each pool after its database so its clients finish closing before the drop.
const legacyUrl = ownDatabase("usage_cli");
const legacyPool = ownPool(legacyUrl, 2);

describe.skipIf(legacyUrl === undefined)("agent-core usage at the CLI boundary", () => {
  it("prints empty, partial and over-budget months through the image driver, with subtractable totals", async () => {
    if (legacyUrl === undefined || legacyPool === undefined) throw new Error("no usage database");
    const f = fixture();
    try {
      await legacyPool.query("create schema agent_memory");
      const store = await legacyUsage({ none: (query, values) => legacyPool.query(query, values) }, "agent_memory", "ledger");
      const env = { AGENT_CORE_CLI_IMAGE: "1", AGENT_CORE_TEAM: "ledger", AGENT_CORE_DATABASE_URL: legacyUrl, AGENT_CORE_MODEL: "synthetic/main", AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION: "1", AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION: "0.25", AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION: "2", AGENT_CORE_USAGE_CURRENCY: "USD", AGENT_CORE_USAGE_MONTHLY_BUDGET: "1" };
      const empty = await cli(f, ["usage", "--json"], { env });
      expect(empty.code, empty.stdout).toBe(1);
      expect(JSON.parse(empty.stdout)).toMatchObject({ usage: { consistency: { source: "database", settled: false } } });
      expect(empty.stdout).toContain("may trail pending writes");
      expect(JSON.parse(empty.stdout)).toMatchObject({ usage: { month: { total: { calls: "0" }, estimate: 0 }, budget: { state: "below" }, runningTotals: [] } });
      await store.write({ model: "openrouter/synthetic/main", purpose: "answer", inputTokens: 200000, cachedInputTokens: 0, outputTokens: 0 });
      const partial = await cli(f, ["usage", "--json"], { env });
      expect(JSON.parse(partial.stdout)).toMatchObject({ usage: { month: { estimate: 0.2 }, budget: { percent: 20, state: "below" }, runningTotals: [{ inputTokens: "200000", calls: "1" }] } });
      await store.write({ model: "openrouter/synthetic/main", purpose: "answer", inputTokens: 900000, cachedInputTokens: 0, outputTokens: 0 });
      const full = await cli(f, ["usage", "--json"], { env });
      expect(full.code).toBe(1);
      const fullJson = JSON.parse(full.stdout) as { usage: { runningTotals: { inputTokens: string }[] } };
      expect(fullJson).toMatchObject({ usage: { month: { estimate: 1.1 }, budget: { state: "exhausted" } } });
      expect(BigInt(fullJson.usage.runningTotals[0]?.inputTokens ?? "0") - 200000n).toBe(900000n);
      const human = await cli(f, ["usage"], { env });
      expect(human.stdout).toContain("Month so far (UTC): 2 calls; 1100000 input");
      expect(human.stdout).toContain("answer / openrouter/synthetic/main");
      expect(human.stdout).toContain("The bot keeps answering.");
    } finally {
      cleanup(f);
    }
  });
});

const tokenUrl = ownDatabase("token_usage_cli");
const tokenPool = ownPool(tokenUrl, 2);

describe.skipIf(tokenUrl === undefined)("agent-core usage of the token engine at the CLI boundary", () => {
  it("prints a known zero cost in US dollars for an unmetered or local route, and keeps an older unpriced model apart", async () => {
    if (tokenUrl === undefined || tokenPool === undefined) throw new Error("no token usage database");
    const f = fixture();
    try {
      // The token engine's own tables, written by its own usage store, one schema per deployment shape.
      const rows = async (schema: string, calls: { agent: string; model: string }[]) => {
        await tokenPool.query(`create schema ${schema}`);
        for (const call of calls) {
          const store = await postgresTokenUsage(tokenPool, schema, 400, call.agent);
          await store.write({ model: call.model, purpose: "answer", inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500 });
        }
      };
      await rows("unmetered_only", [{ agent: "alpha", model: "groq/openai/gpt-oss-20b" }, { agent: "beta", model: "groq/openai/gpt-oss-20b" }]);
      await rows("local_only", [{ agent: "alpha", model: "openai/local-model" }]);
      await rows("mixed", [{ agent: "alpha", model: "groq/openai/gpt-oss-20b" }, { agent: "alpha", model: "openrouter/older-model" }]);
      const token = { AGENT_CORE_CLI_IMAGE: "1", AGENT_CORE_TEAM: "ledger", AGENT_CORE_DATABASE_URL: tokenUrl, TOKEN_AGENT_RECORD: "/run/token-agent/record.json" };
      const groq = { ...token, AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-20b", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered" };
      const local = { ...token, AGENT_CORE_MODEL_PROVIDER: "openai", AGENT_CORE_MODEL: "local-model", AGENT_CORE_MODEL_ROUTE_CLASS: "local" };

      const unmetered = await cli(f, ["usage", "--json"], { env: { ...groq, TOKEN_AGENT_SCHEMA: "unmetered_only" } });
      expect(JSON.parse(unmetered.stdout)).toMatchObject({ usage: {
        currency: "USD", consistency: { source: "database", settled: false },
        month: { total: { calls: "2", inputTokens: "2000" }, estimate: 0, estimatedCost: "0", rows: [{ model: "groq/openai/gpt-oss-20b", calls: "2", estimate: 0, estimatedCost: "0" }] },
        today: { estimate: 0 }, runningTotals: [{ model: "groq/openai/gpt-oss-20b", calls: "2", estimatedCost: "0" }],
      } });
      const unmeteredText = await cli(f, ["usage"], { env: { ...groq, TOKEN_AGENT_SCHEMA: "unmetered_only" } });
      expect(unmeteredText.stdout).toContain("Month so far (UTC): 2 calls; 2000 input, 0 cached input, 1000 output tokens; estimated 0 USD");
      expect(unmeteredText.stdout).not.toContain("has no price");

      const localOnly = await cli(f, ["usage", "--json"], { env: { ...local, TOKEN_AGENT_SCHEMA: "local_only" } });
      expect(JSON.parse(localOnly.stdout)).toMatchObject({ usage: { currency: "USD", month: { total: { calls: "1" }, estimate: 0, estimatedCost: "0", rows: [{ model: "openai/local-model", estimate: 0 }] } } });

      const mixed = await cli(f, ["usage", "--json"], { env: { ...groq, TOKEN_AGENT_SCHEMA: "mixed" } });
      const mixedJson = JSON.parse(mixed.stdout) as { usage: { currency?: string; month: { estimate?: number; rows: { model: string; estimate?: number }[] } } };
      expect(mixedJson.usage.currency).toBe("USD");
      // The older model has no price and no declared class: its row and the month stay unpriced, never zero.
      expect(mixedJson.usage.month.estimate).toBeUndefined();
      expect(mixedJson.usage.month.rows.map((row) => [row.model, row.estimate])).toEqual([["groq/openai/gpt-oss-20b", 0], ["openrouter/older-model", undefined]]);
      const mixedText = await cli(f, ["usage"], { env: { ...groq, TOKEN_AGENT_SCHEMA: "mixed" } });
      expect(mixed.code).toBe(1);
      expect(mixedText.stdout).toContain("Some model use has no price; a complete monthly estimate is unavailable.");
    } finally {
      cleanup(f);
    }
  });
});
