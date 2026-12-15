import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { dispatches } from "../model-route.ts";

// G1, the qualified-route-id regression (step 2c, S6 price half; 2a C1).
// The meter keys a route profile, its qualification receipt, its prices and the
// seed by the fence route id, `provider/model`, never by the provider's own
// model id. 2a C1 moved shared usage onto the same id; until that joins, the
// shared engine on this base still records the provider's id (joins.md, G1).
// These facts are what the meter's keying rests on. Every value is synthetic.
const env = (provider: string) => ({
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: randomUUID(),
  AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid/api/apps/public/app-id",
  AGENT_CORE_MODEL_PROVIDER: provider,
  AGENT_CORE_MODEL: "fixture/model",
  AGENT_CORE_MODEL_API_KEY: randomUUID(),
  // A route class and cap, which every route but OpenRouter's own address needs (config.ts, R1).
  AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered",
  AGENT_CORE_MODEL_DAILY_CALL_CAP: "100",
  ...(provider === "openrouter" ? {} : { AGENT_CORE_MODEL_URL: "https://models.example.test/v1", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested" }),
});

it("names every dispatch by the full route id, distinct from the provider's model id", () => {
  const router = dispatches(loadConfig(env("openrouter")), "fixture-team").answer;
  expect(router.route.id).toBe("openrouter/fixture/model");
  expect(router.modelId).toBe("fixture/model");
  expect(router.route.id).not.toBe(router.modelId);
});

it("gives the same model on another provider another route id, so one route's profile cannot qualify the other", () => {
  const router = dispatches(loadConfig(env("openrouter")), "fixture-team").answer;
  const direct = dispatches(loadConfig(env("openai")), "fixture-team").answer;
  expect(direct.modelId).toBe(router.modelId);
  expect(direct.route.id).toBe("openai/fixture/model");
  expect(direct.route.id).not.toBe(router.route.id);
});
