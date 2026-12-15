import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { dataPolicySummary, loadConfig, openRouterNative, providerAttestedSummary } from "./config.ts";
import { parseModelRoutes } from "./model-catalogue.ts";
import { openRouterKeyUrl, unpaidProbeUrl } from "./model-destinations.ts";
import { dispatches } from "./model-route.ts";
import { parseRegistry } from "./token-agent/model.ts";
import { keyCeilingPlan, routeCap, setupModelRoute } from "./token-agent/routes.ts";
import { specRefusal } from "./token-agent/spec.ts";
import { tokenTestTeam } from "./test/token-agent.ts";

// A model route's class and cap (R1), its key from a sealed file (R3), its fixed provider address (Blocker 4) and its
// Engine Setup line (R6), checked where the configuration is read. The Kubernetes baseline is single-route Groq with no
// OpenRouter setting at all. Every key, price and cap here is synthetic.

const dir = mkdtempSync(join(tmpdir(), "model-route-class-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

/** A secret root laid out as a Kubernetes Secret volume: name -> ..data/name -> ..<stamp>/name. */
function kubeSecret(name: string, value: string, mode = 0o400): string {
  const root = mkdtempSync(join(dir, "secrets-"));
  mkdirSync(join(root, "..2026_12_04_00_00_00.000000001"));
  writeFileSync(join(root, "..2026_12_04_00_00_00.000000001", name), value, { mode });
  chmodSync(join(root, "..2026_12_04_00_00_00.000000001", name), mode);
  symlinkSync("..2026_12_04_00_00_00.000000001", join(root, "..data"));
  symlinkSync(join("..data", name), join(root, name));
  return join(root, name);
}

const base = {
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid/api/apps/public/app-id",
};
const groqKey = "synthetic-groq-route-value-0001";
/** The Kubernetes baseline: Groq alone, priced, its key in a sealed file, and no OpenRouter setting. */
const groq = (extra: Record<string, string> = {}) => ({
  ...base,
  AGENT_CORE_MODEL_PROVIDER: "groq",
  AGENT_CORE_MODEL: "openai/gpt-oss-120b",
  AGENT_CORE_MODEL_API_KEY_FILE: kubeSecret("groq_api_key", groqKey),
  AGENT_CORE_MODEL_DATA_POLICY: "provider-attested",
  AGENT_CORE_MODEL_ROUTE_CLASS: "priced",
  AGENT_CORE_USAGE_CURRENCY: "USD",
  AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION: "0.5",
  AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION: "0.25",
  AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION: "1.5",
  AGENT_CORE_MODEL_DAILY_CAP_USD: "2.5",
  ...extra,
});
const without = (env: Record<string, string>, ...names: string[]) => Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));

describe("the single-route Groq baseline", () => {
  it("loads from a Kubernetes-style key file with no OpenRouter setting, and sends no OpenRouter header or routing field", () => {
    const config = loadConfig(groq());
    expect(config.model).toMatchObject({ provider: "groq", id: "openai/gpt-oss-120b", routeClass: "priced", dailyCapUsd: "2.5", dailyCapNanoUsd: 2_500_000_000, dataPolicy: { class: "provider-attested" } });
    expect(config.model.keyFile?.path).toMatch(/\/groq_api_key$/);
    const answer = dispatches(config, "support").answer;
    expect(answer.route.id).toBe("groq/openai/gpt-oss-120b");
    expect(answer.route.headers).toBeUndefined();
    expect(answer.providerOptions).toBeUndefined();
    // The key never enters the configuration as text.
    expect(JSON.stringify(config)).not.toContain(groqKey);
  });

  it("skips the OpenRouter key read when TOKEN_AGENT_KEY_READ_SECONDS is set, and keeps it for OpenRouter's own route", () => {
    const config = loadConfig(groq());
    expect(keyCeilingPlan(config.model, undefined, undefined)).toEqual({ kind: "off" });
    expect(keyCeilingPlan(config.model, 60, undefined)).toEqual({ kind: "skip" });
    const router = loadConfig({ ...base, AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value-0001" }).model;
    expect(() => keyCeilingPlan(router, 60, undefined)).toThrow("token-agent-key-ceiling-unavailable");
    expect(keyCeilingPlan(router, 60, 1_000_000_000)).toEqual({ kind: "poll", ceilingNano: 1_000_000_000 });
  });

  it("shows the route on Engine Setup with its cap and the provider-attested sentence, and as unavailable while its key is refused", () => {
    const config = loadConfig(groq());
    expect(setupModelRoute(config.model, "groq/openai/gpt-oss-120b", true, undefined, undefined)).toEqual({
      id: "groq/openai/gpt-oss-120b", provider: "groq", class: "priced", capLabel: "$2.5/day",
      dataPolicySummary: "The workspace operator, not Rocket.Chat or agent-core, attests that this provider account's contract and settings meet the organization's retention and training rules.",
    });
    expect(setupModelRoute(config.model, "groq/openai/gpt-oss-120b", true, undefined, { routeId: "groq/openai/gpt-oss-120b", provider: "groq", state: "unavailable", reason: "route-auth-failed" })?.capLabel).toBe("unavailable");
    expect(dataPolicySummary({ dataCollection: "deny", zdr: true })).toBe("OpenRouter zero-data-retention (zdr=true, data_collection=deny)");
    expect(dataPolicySummary({ dataCollection: "allow", zdr: false, class: "provider-attested" })).toBe(`OpenRouter routing (zdr=false, data_collection=allow). ${providerAttestedSummary}`);
  });
});

describe("the route class and its cap", () => {
  it("is required off the legacy OpenRouter default, which still loads without one", () => {
    expect(() => loadConfig(without(groq(), "AGENT_CORE_MODEL_ROUTE_CLASS", "AGENT_CORE_MODEL_DAILY_CAP_USD"))).toThrow("model-route-class-required");
    expect(loadConfig({ ...base, AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value-0001" }).model.routeClass).toBeUndefined();
    expect(() => loadConfig(groq({ AGENT_CORE_MODEL_ROUTE_CLASS: "metered" }))).toThrow("AGENT_CORE_MODEL_ROUTE_CLASS must be priced, unmetered, local");
  });

  it("treats AGENT_CORE_MODEL_PROVIDER openrouter on OpenRouter's own address as the legacy default, with no class", () => {
    const router = { ...base, AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value-0001" };
    const unset = loadConfig(router).model;
    // OPENROUTER_BASE_URL on OpenRouter's own origin keeps the OpenRouter-named key's default, provider unset or named.
    for (const same of [{ OPENROUTER_BASE_URL: "https://openrouter.ai/api/v1" }, { AGENT_CORE_MODEL_PROVIDER: "openrouter" }, { AGENT_CORE_MODEL_PROVIDER: "openrouter", OPENROUTER_BASE_URL: "https://openrouter.ai/api/v1" }]) {
      const explicit = loadConfig({ ...router, ...same }).model;
      expect(explicit.routeClass).toBeUndefined();
      expect(explicit.dataPolicy).toEqual(unset.dataPolicy);
      expect(keyCeilingPlan(explicit, 60, 1_000_000_000)).toEqual(keyCeilingPlan(unset, 60, 1_000_000_000));
      expect(routeCap(explicit, "openrouter/synthetic", undefined)).toBeUndefined();
    }
  });

  it("needs the OpenRouter-named key's provider and model stated, then a class, for OpenRouter at any other address", () => {
    const router = { ...base, AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value-0001", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested" };
    const stated = { AGENT_CORE_MODEL_PROVIDER: "openrouter", AGENT_CORE_MODEL: "openai/gpt-6-luna" };
    for (const elsewhere of [{ AGENT_CORE_MODEL_URL: "https://models.example.test/v1" }, { OPENROUTER_BASE_URL: "https://models.example.test/v1" }]) {
      // Unstated, the key's OpenRouter default never follows it to another address, whatever else is declared.
      const unstated = { ...router, ...elsewhere, AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "50" };
      expect(() => loadConfig(unstated)).toThrow(expect.objectContaining({ message: expect.stringMatching(/^model-provider-required: /) as unknown, settings: ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL"] }));
      expect(() => loadConfig({ ...unstated, AGENT_CORE_MODEL_PROVIDER: "openrouter" })).toThrow(expect.objectContaining({ settings: ["AGENT_CORE_MODEL"] }));
      expect(() => loadConfig({ ...router, ...elsewhere, ...stated })).toThrow("model-route-class-required");
      expect(() => loadConfig({ ...router, ...elsewhere, ...stated, AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered" })).toThrow("model-route-cap-required");
    }
    const capped = loadConfig({ ...router, ...stated, AGENT_CORE_MODEL_URL: "https://models.example.test/v1", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "50" }).model;
    expect(capped).toMatchObject({ provider: "openrouter", routeClass: "unmetered", dailyCallCap: 50 });
    expect(keyCeilingPlan(capped, 60, 1_000_000_000)).toEqual({ kind: "skip" });
  });

  it("needs prices and a daily dollar cap for priced: its own or the host's day budget", () => {
    expect(() => loadConfig(without(groq(), "AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION", "AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION", "AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION"))).toThrow("priced needs AGENT_CORE_MODEL_*_PRICE_PER_MILLION");
    const uncapped = loadConfig(without(groq(), "AGENT_CORE_MODEL_DAILY_CAP_USD")).model;
    expect(() => routeCap(uncapped, "groq/openai/gpt-oss-120b", undefined)).toThrow("model-route-cap-required");
    expect(routeCap(uncapped, "groq/openai/gpt-oss-120b", 5_000_000_000)).toEqual({ id: "groq/openai/gpt-oss-120b", class: "priced", dailyCapNanoUsd: undefined });
    expect(() => loadConfig(groq({ AGENT_CORE_MODEL_DAILY_CAP_USD: "0" }))).toThrow("AGENT_CORE_MODEL_DAILY_CAP_USD must be a positive decimal");
  });

  it("needs a daily call cap for unmetered, and no prices or dollar cap", () => {
    const unmetered = without(groq({ AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered" }), "AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION", "AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION", "AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION", "AGENT_CORE_MODEL_DAILY_CAP_USD");
    expect(() => loadConfig(unmetered)).toThrow("model-route-cap-required");
    expect(loadConfig({ ...unmetered, AGENT_CORE_MODEL_DAILY_CALL_CAP: "500" }).model).toMatchObject({ routeClass: "unmetered", dailyCallCap: 500 });
    expect(() => loadConfig({ ...unmetered, AGENT_CORE_MODEL_DAILY_CALL_CAP: "1.5" })).toThrow("AGENT_CORE_MODEL_DAILY_CALL_CAP must be a positive whole number");
    expect(() => loadConfig({ ...groq({ AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "500" }) })).toThrow("must not be set for AGENT_CORE_MODEL_ROUTE_CLASS unmetered");
  });

  it("needs an operator-local address for local, and no prices or cap", () => {
    const local = { ...base, AGENT_CORE_MODEL_PROVIDER: "openai", AGENT_CORE_MODEL: "local-model", AGENT_CORE_MODEL_API_KEY: "synthetic-local-value-0001", AGENT_CORE_MODEL_ROUTE_CLASS: "local" };
    expect(() => loadConfig({ ...local, AGENT_CORE_MODEL_DATA_POLICY: "provider-attested" })).toThrow("local needs AGENT_CORE_MODEL_DATA_POLICY operator-local");
    const config = loadConfig({ ...local, AGENT_CORE_MODEL_DATA_POLICY: "operator-local", AGENT_CORE_MODEL_URL: "http://127.0.0.1:11434/v1" });
    expect(routeCap(config.model, "openai/local-model", undefined)).toEqual({ id: "openai/local-model", class: "local" });
    expect(() => loadConfig({ ...local, AGENT_CORE_MODEL_DATA_POLICY: "operator-local", AGENT_CORE_MODEL_URL: "http://127.0.0.1:11434/v1", AGENT_CORE_MODEL_DAILY_CALL_CAP: "5" })).toThrow("must not be set for AGENT_CORE_MODEL_ROUTE_CLASS local");
  });
});

describe("an OpenRouter route with an explicit URL on OpenRouter's own origin", () => {
  // Review BD-NEON-02: the data policy and the routes document took such a URL as OpenRouter's own address, while the
  // key ceiling took only an unset URL, so TOKEN_AGENT_KEY_READ_SECONDS silently skipped it.
  it("is OpenRouter-native, so its key's limit is read, as with no URL; another address still skips the read", () => {
    const routerKey = kubeSecret("openrouter_api_key", "synthetic-router-route-value-0001");
    const route = (id: string, extra: Record<string, unknown>) => ({ id: `openrouter/${id}`, provider: "openrouter", modelId: id, apiKeyFile: routerKey, class: "priced", prices: { input: "1", cachedInput: "0.5", output: "2" }, dailyCapUsd: "1", ...extra });
    const catalogue = parseModelRoutes({ version: 1, routes: [
      route("openai/gpt-6-luna", { url: "https://openrouter.ai/api/v1" }),
      route("openai/gpt-6-mini", {}),
      route("openai/gpt-6-nano", { url: "https://openrouter.ai/api/v1", openRouterKeyCeiling: false }),
      route("openai/gpt-6-elsewhere", { url: "https://models.example.test/v1", dataPolicy: { class: "provider-attested" } }),
    ] }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const [explicit, unset, off, elsewhere] = catalogue.routes;
    if (explicit === undefined || unset === undefined || off === undefined || elsewhere === undefined) throw new Error("routes missing");
    expect([explicit, unset, off, elsewhere].map((one) => openRouterNative(one.model))).toEqual([true, true, true, false]);
    expect(keyCeilingPlan(explicit.model, 60, undefined)).toEqual({ kind: "poll", ceilingNano: 1_000_000_000 });
    expect(keyCeilingPlan(explicit.model, 60, undefined)).toEqual(keyCeilingPlan(unset.model, 60, undefined));
    expect(off.openRouterKeyCeiling).toBe(false);
    expect(keyCeilingPlan(elsewhere.model, 60, undefined)).toEqual({ kind: "skip" });
    // A single route set the same way, with its provider and model stated as any explicit URL needs, loads as the legacy
    // OpenRouter default, with no class, and polls its key.
    const single = loadConfig({ ...base, AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value-0001", AGENT_CORE_MODEL_PROVIDER: "openrouter", AGENT_CORE_MODEL: "openai/gpt-6-luna", AGENT_CORE_MODEL_URL: "https://openrouter.ai/api/v1" }).model;
    expect(single.routeClass).toBeUndefined();
    expect(keyCeilingPlan(single, 60, 1_000_000_000)).toEqual({ kind: "poll", ceilingNano: 1_000_000_000 });
  });

  it("probes such a route's key with OpenRouter's key read, written any way on its origin, and any other address with GET /models", () => {
    for (const base of [undefined, "https://openrouter.ai/api/v1", "https://openrouter.ai/api/v1/", "https://openrouter.ai"]) expect(unpaidProbeUrl("openrouter", base)).toBe(openRouterKeyUrl);
    expect(unpaidProbeUrl("openrouter", "https://models.example.test/v1/")).toBe("https://models.example.test/v1/models");
    expect(unpaidProbeUrl("openai", "https://openrouter.ai/api/v1")).toBe("https://openrouter.ai/api/v1/models");
  });
});

describe("the route's key file and address", () => {
  it("refuses a link out of the secret root, a file others may read, a short value and a second key source", () => {
    const outside = mkdtempSync(join(dir, "outside-"));
    writeFileSync(join(outside, "groq_api_key"), groqKey, { mode: 0o400 });
    const root = mkdtempSync(join(dir, "escape-"));
    symlinkSync(join(outside, "groq_api_key"), join(root, "groq_api_key"));
    expect(() => loadConfig(groq({ AGENT_CORE_MODEL_API_KEY_FILE: join(root, "groq_api_key") }))).toThrow("model-key-file-outside");
    expect(() => loadConfig(groq({ AGENT_CORE_MODEL_API_KEY_FILE: kubeSecret("groq_api_key", groqKey, 0o440) }))).toThrow("model-key-file-open");
    expect(() => loadConfig(groq({ AGENT_CORE_MODEL_API_KEY_FILE: kubeSecret("groq_api_key", "too-short") }))).toThrow("model-key-file-unusable");
    expect(() => loadConfig(groq({ AGENT_CORE_MODEL_API_KEY: "synthetic-second-value-0001" }))).toThrow("AGENT_CORE_MODEL_API_KEY_FILE must not be set with AGENT_CORE_MODEL_API_KEY");
  });

  it("refuses a GROQ_BASE_URL or OPENAI_BASE_URL that would move the provider's address", () => {
    expect(() => loadConfig(groq({ GROQ_BASE_URL: "https://elsewhere.example.test/v1" }))).toThrow("GROQ_BASE_URL must be unset, or exactly the address the groq route sends to");
    expect(loadConfig(groq({ GROQ_BASE_URL: "https://api.groq.com/openai/v1" })).model.provider).toBe("groq");
    const openai = { ...base, AGENT_CORE_MODEL_PROVIDER: "openai", AGENT_CORE_MODEL: "fixture-model", AGENT_CORE_MODEL_API_KEY: "synthetic-openai-value-0001", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "10" };
    expect(() => loadConfig({ ...openai, OPENAI_BASE_URL: "https://elsewhere.example.test/v1" })).toThrow("OPENAI_BASE_URL must be unset");
  });
});

describe("a page agent's model on a classed route", () => {
  it("refuses another model id on the same provider, so the route's cap and prices cannot be passed by picking a model", () => {
    const config = loadConfig(groq());
    const settings = { team: tokenTestTeam(), config };
    const agent = (model: Record<string, unknown>) => parseRegistry({ agents: [{
      agent: { agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
      tokenFile: "/run/secrets/alpha", profile: { tools: ["docs_search"], model },
    }] }).agents[0];
    const refusal = (model: Record<string, unknown>) => { const entry = agent(model); if (entry === undefined) throw new Error("no entry"); return specRefusal(entry, settings); };
    expect(refusal({ provider: "groq", id: "openai/gpt-oss-120b" })).toBeUndefined();
    expect(refusal({ provider: "groq", id: "openai/gpt-oss-20b" })).toBe("model-route-unavailable");
    expect(refusal({ provider: "openrouter", id: "openai/gpt-oss-120b" })).toBe("model-route-unavailable");
  });
});
