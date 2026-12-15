import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, ModelRouteRefusal } from "./config.ts";
import { parseModelRoutes } from "./model-catalogue.ts";
import { routePlans } from "./token-agent/model-routes.ts";

// The token engine's routes document at its boundary: the whole document checked before anything uses it, each route
// by the single route's rules (R1 classes and caps, ADR 0067 data policy, P3-1 fixed addresses), the document never
// beside a single-route setting, and a route whose key file cannot be read kept apart without stopping the others.
// Every price, cap, path and key is synthetic, and a refusal names places, never values.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const prices = { input: "0.15", cachedInput: "0.075", output: "0.6" };
const groq = { id: "groq/openai/gpt-oss-120b", provider: "groq", modelId: "openai/gpt-oss-120b", apiKeyFile: "/run/secrets/model-keys/groq_api_key", class: "unmetered", dailyCallCap: 500, dataPolicy: { class: "provider-attested" } };
const openRouter = { id: "openrouter/openai/gpt-6-luna", provider: "openrouter", modelId: "openai/gpt-6-luna", apiKeyFile: "/run/secrets/model-keys/openrouter_api_key", class: "priced", prices, dailyCapUsd: "4.5" };
const openAi = { id: "openai/gpt-6-luna", provider: "openai", modelId: "gpt-6-luna", apiKeyFile: "/run/secrets/model-keys/openai_api_key", class: "priced", prices, dataPolicy: { class: "provider-attested" } };
const local = { id: "openai/local-model", provider: "openai", modelId: "local-model", apiKeyFile: "/run/secrets/model-keys/local_key", class: "local", url: "http://10.0.0.7:8000/v1", plainHttp: "http://10.0.0.7:8000/v1", dataPolicy: { class: "operator-local" } };
const parse = (routes: unknown[], version = 1) => parseModelRoutes({ version, routes }, "TOKEN_AGENT_MODEL_ROUTES");
const refusal = (routes: unknown[]): string => { try { parse(routes); } catch (error) { return error instanceof Error ? error.message : "unknown"; } return "accepted"; };

describe("a routes document", () => {
  it("reads each route as the single route would be read: class, cap, data policy, address and budget", () => {
    const catalogue = parse([groq, openRouter, openAi, { ...local, enabled: false }]);
    expect(catalogue.routes.map((route) => [route.id, route.enabled, route.model.routeClass, route.model.dailyCapNanoUsd, route.model.dailyCallCap])).toEqual([
      ["groq/openai/gpt-oss-120b", true, "unmetered", undefined, 500],
      ["openrouter/openai/gpt-6-luna", true, "priced", 4_500_000_000, undefined],
      ["openai/gpt-6-luna", true, "priced", undefined, undefined],
      ["openai/local-model", false, "local", undefined, undefined],
    ]);
    // OpenRouter's own address keeps OpenRouter's routing; every other destination declares its class (ADR 0067).
    expect(catalogue.routes.map((route) => route.model.dataPolicy)).toEqual([{ class: "provider-attested" }, { dataCollection: "deny", zdr: true }, { class: "provider-attested" }, { class: "operator-local" }]);
    expect(catalogue.routes[3]?.model).toMatchObject({ url: "http://10.0.0.7:8000/v1", budget: { contextTokens: 128_000, reservedTokens: 24_000 }, firstContentMs: 90_000 });
  });

  it("refuses the whole document for any one bad route, naming the route's place and never a value", () => {
    const value = "synthetic-inline-key-value-0001";
    const cases: [unknown[], string][] = [
      [[{ ...groq, class: undefined }], "model-route-class-required: TOKEN_AGENT_MODEL_ROUTES routes[0].class"],
      [[{ ...groq, dailyCallCap: undefined }], "model-route-cap-required: TOKEN_AGENT_MODEL_ROUTES routes[0].dailyCallCap"],
      [[{ ...openAi, prices: undefined }], "routes[0].prices is required for class priced"],
      [[{ ...groq, prices }], "routes[0].prices must not be set for class unmetered"],
      [[{ ...local, dataPolicy: { class: "provider-attested" } }], "routes[0].class local needs dataPolicy.class operator-local"],
      [[{ ...local, url: "http://models.example.invalid/v1", plainHttp: "http://models.example.invalid/v1", dataPolicy: { class: "operator-local" } }], "operator-local needs a url that is a literal loopback or private-network address"],
      [[{ ...openAi, dataPolicy: undefined }], "routes[0].dataPolicy.class must be operator-local or provider-attested"],
      [[{ ...groq, dataPolicy: { class: "provider-attested", zdr: true } }], "routes[0].dataPolicy.dataCollection and zdr apply only to provider openrouter"],
      [[{ ...openRouter, dataPolicy: { class: "provider-attested" } }], "routes[0].dataPolicy.class applies only to a destination other than OpenRouter's own address"],
      [[{ ...groq, openRouterKeyCeiling: true }], "routes[0].openRouterKeyCeiling applies only to a route on OpenRouter's own address"],
      [[groq, { ...groq }], "routes[1].id names a route listed before it"],
      [[{ ...groq, id: "groq/another-model" }], "routes[0].id must be <provider>/<modelId>"],
      // P3-1: a provider whose address is not fixed in code needs its own URL, never <PROVIDER>_BASE_URL.
      [[{ ...groq, id: "mistral/mistral-small", provider: "mistral", modelId: "mistral-small" }], "routes[0].url is required for a provider other than openrouter, openai, groq, anthropic"],
      // A route naming one provider never sends its key to Anthropic's own address, nor an Anthropic key elsewhere.
      [[{ ...groq, url: "https://api.anthropic.com/v1" }], "model-url-provider-mismatch: TOKEN_AGENT_MODEL_ROUTES routes[0].url"],
      [[{ ...groq, id: "anthropic/claude-haiku-5-5", provider: "anthropic", modelId: "claude-haiku-5-5", url: "https://api.openai.com/v1" }], "model-url-provider-mismatch: TOKEN_AGENT_MODEL_ROUTES routes[0].url"],
      [[{ ...groq, apiKey: value }], "routes[0] holds a key value, which is not accepted: a route's key comes only from its apiKeyFile"],
      [[{ ...groq, key: value }], "routes[0] holds a key value"],
      [[{ ...groq, apiKeyFile: "model-keys/groq" }], "routes[0].apiKeyFile must be an absolute path"],
      [Array.from({ length: 33 }, (_, index) => ({ ...groq, id: `groq/model-${String(index)}`, modelId: `model-${String(index)}` })), "routes must be a version"],
    ];
    for (const [routes, expected] of cases) {
      const message = refusal(routes);
      expect(message, expected).toContain(expected);
      expect(message).toContain("TOKEN_AGENT_MODEL_ROUTES ");
      expect(message).not.toContain(value);
      expect(message).not.toContain("/run/secrets");
    }
    expect(() => parse([groq], 0)).toThrow("version must be a version");
    expect(() => parse([{ ...groq, class: undefined }])).toThrow(ModelRouteRefusal);
  });

  it("needs a priced route's day dollar cap, its own or the host's, before the host serves it (R1)", () => {
    const catalogue = parse([groq, openAi]);
    expect(() => routePlans(catalogue, undefined, undefined)).toThrow("model-route-cap-required");
    expect(routePlans(catalogue, 2_000_000_000, undefined).get("openai/gpt-6-luna")?.cap).toEqual({ id: "openai/gpt-6-luna", class: "priced", dailyCapNanoUsd: undefined });
    // A disabled route is not served, so it needs no cap.
    expect(routePlans(parse([groq, { ...openAi, enabled: false }]), undefined, undefined).has("openai/gpt-6-luna")).toBe(false);
  });

  it("parses per-route promptCaching (defaulting to off) and restricts ephemeral to Anthropic models without a custom url", () => {
    const anthropic = {
      id: "anthropic/claude-sonnet-4-5", provider: "anthropic", modelId: "claude-sonnet-4-5",
      url: "https://api.anthropic.com/v1", apiKeyFile: "/run/secrets/model-keys/anthropic_api_key",
      class: "priced", prices, dailyCapUsd: "5", dataPolicy: { class: "provider-attested" }, promptCaching: "ephemeral",
    };
    const openRouterAnthropic = {
      id: "openrouter/anthropic/claude-sonnet-4-5", provider: "openrouter", modelId: "anthropic/claude-sonnet-4-5",
      apiKeyFile: "/run/secrets/model-keys/openrouter_api_key",
      class: "priced", prices, dailyCapUsd: "5", promptCaching: "ephemeral",
    };
    // Anthropic on its own address, with no url: the native client, which reads the breakpoint.
    const nativeAnthropic = Object.fromEntries(Object.entries(anthropic).filter(([name]) => name !== "url"));
    const catalogue = parse([
      openRouter,
      { ...openAi, promptCaching: "auto" },
      { ...groq, promptCaching: "off" },
      openRouterAnthropic,
      nativeAnthropic,
    ]);
    expect(catalogue.routes.map((route) => [route.id, route.model.promptCaching])).toEqual([
      ["openrouter/openai/gpt-6-luna", "off"],
      ["openai/gpt-6-luna", "auto"],
      ["groq/openai/gpt-oss-120b", "off"],
      ["openrouter/anthropic/claude-sonnet-4-5", "ephemeral"],
      ["anthropic/claude-sonnet-4-5", "ephemeral"],
    ]);
    expect(catalogue.routes[4]?.model).not.toHaveProperty("url");
    // OpenRouter ADR 0067 ZDR and dataCollection stay intact when promptCaching is enabled.
    expect(catalogue.routes[3]?.model.dataPolicy).toEqual({ dataCollection: "deny", zdr: true });
    // Ephemeral fails closed on direct anthropic (custom url uses OpenAI-compatible transport),
    // openrouter anthropic/* with a custom url, unsupported providers, and non-Anthropic OpenRouter models.
    expect(refusal([anthropic])).toContain("routes[0].promptCaching ephemeral is supported only");
    expect(refusal([{ ...openRouterAnthropic, url: "https://models.example.test/v1", dataPolicy: { class: "provider-attested" } }])).toContain("routes[0].promptCaching ephemeral is supported only");
    expect(refusal([{ ...openAi, promptCaching: "ephemeral" }])).toContain("routes[0].promptCaching ephemeral is supported only");
    expect(refusal([{ ...groq, promptCaching: "ephemeral" }])).toContain("routes[0].promptCaching ephemeral is supported only");
    expect(refusal([{ ...openRouter, promptCaching: "ephemeral" }])).toContain("routes[0].promptCaching ephemeral is supported only");
    expect(refusal([{ ...openAi, promptCaching: "always" }])).toContain("routes[0].promptCaching is missing, unknown or out of range");
  });
});

describe("the configuration with a routes document", () => {
  const base = { AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid" };
  const keys = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "model-routes-"));
    dirs.push(dir);
    writeFileSync(join(dir, "groq_api_key"), "synthetic-groq-route-value-0001", { mode: 0o600 });
    return dir;
  };

  it("is the one source of the model routes: never beside a single-route setting, and never both forms at once", () => {
    const inline = JSON.stringify({ version: 1, routes: [groq] });
    for (const name of ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL_API_KEY_FILE", "AGENT_CORE_OPENROUTER_API_KEY", "AGENT_CORE_MODEL_DAILY_CALL_CAP"]) {
      expect(() => loadConfig({ ...base, TOKEN_AGENT_MODEL_ROUTES: inline, [name]: "synthetic" })).toThrow(`TOKEN_AGENT_MODEL_ROUTES must not be set with ${name}`);
    }
    // An ambient base address counts even when empty: Mastra's gateway would read it as written.
    expect(() => loadConfig({ ...base, TOKEN_AGENT_MODEL_ROUTES: inline, GROQ_BASE_URL: "" })).toThrow("TOKEN_AGENT_MODEL_ROUTES must not be set with GROQ_BASE_URL");
    expect(() => loadConfig({ ...base, TOKEN_AGENT_MODEL_ROUTES: inline, ANTHROPIC_BASE_URL: "https://ambient.example.invalid/v1" })).toThrow("TOKEN_AGENT_MODEL_ROUTES must not be set with ANTHROPIC_BASE_URL");
    expect(() => loadConfig({ ...base, TOKEN_AGENT_MODEL_ROUTES: inline, TOKEN_AGENT_MODEL_ROUTES_FILE: "/run/routes.json" })).toThrow("TOKEN_AGENT_MODEL_ROUTES_FILE must not be set with TOKEN_AGENT_MODEL_ROUTES");
    expect(() => loadConfig({ ...base, TOKEN_AGENT_MODEL_ROUTES: "{ not json" })).toThrow("TOKEN_AGENT_MODEL_ROUTES must hold one JSON document");
    // The retry waits are the host's, not a route's: they stay.
    expect(() => loadConfig({ ...base, TOKEN_AGENT_MODEL_ROUTES: inline, AGENT_CORE_MODEL_RETRY_WAITS_SECONDS: "none" })).not.toThrow("must not be set with");
  });

  it("keeps a route whose key file cannot be read, without its key, and serves from the first route that has one", () => {
    const dir = keys();
    const file = join(dir, "routes.json");
    writeFileSync(file, JSON.stringify({ version: 3, routes: [{ ...openAi, apiKeyFile: join(dir, "openai_api_key") }, { ...groq, apiKeyFile: join(dir, "groq_api_key") }] }));
    const config = loadConfig({ ...base, TOKEN_AGENT_MODEL_ROUTES_FILE: file });
    expect(config.modelRoutes?.catalogue.version).toBe(3);
    expect(config.modelRoutes?.keys.get("openai/gpt-6-luna")).toEqual({ refusal: "model-key-file-missing" });
    expect(config.model).toMatchObject({ provider: "groq", id: "openai/gpt-oss-120b", routeClass: "unmetered" });
    // Every route's prices and class in US dollars: an unmetered route is a known zero, never unpriced.
    expect(config.usage).toMatchObject({ currency: "USD", prices: { "openai/gpt-6-luna": prices }, routeClasses: { "openai/gpt-6-luna": "priced", "groq/openai/gpt-oss-120b": "unmetered" } });
    expect(() => loadConfig({ ...base, TOKEN_AGENT_MODEL_ROUTES_FILE: file, AGENT_CORE_USAGE_CURRENCY: "EUR" })).toThrow("AGENT_CORE_USAGE_CURRENCY must be USD with TOKEN_AGENT_MODEL_ROUTES_FILE");
  });
});
