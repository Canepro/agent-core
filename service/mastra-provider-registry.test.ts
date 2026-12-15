import { defaultGateways, PROVIDER_REGISTRY } from "@mastra/core/llm";
import { afterEach, expect, it, vi } from "vitest";
import { providerBases } from "./model-destinations.ts";

// What the model routes rely on in the installed @mastra/core (package.json), read with no network call (R4): the
// provider registry's own addresses for OpenRouter and Groq (none for OpenAI or Anthropic, whose SDK defaults are
// api.openai.com/v1 and api.anthropic.com/v1), and the models.dev gateway building the OpenRouter, OpenAI Responses,
// Groq chat and native Anthropic Messages models.
// A Mastra upgrade that moves any of these fails here, before a route sends anywhere new.

afterEach(() => { vi.unstubAllGlobals(); });

it("finds OpenRouter, OpenAI, Groq and Anthropic where the model routes expect them, without a network call", async () => {
  const network = vi.fn(() => Promise.reject(new Error("no network in this test")));
  vi.stubGlobal("fetch", network);
  expect(PROVIDER_REGISTRY.openrouter.url).toBe(providerBases["openrouter"]);
  expect(PROVIDER_REGISTRY.groq.url).toBe(providerBases["groq"]);
  expect(PROVIDER_REGISTRY.openai.url).toBeUndefined();
  expect(PROVIDER_REGISTRY.groq.models).toContain("openai/gpt-oss-120b");
  expect(PROVIDER_REGISTRY.anthropic.url).toBeUndefined();
  expect(PROVIDER_REGISTRY.anthropic.models).toContain("claude-haiku-5-5");
  const gateway = defaultGateways.find((item) => item.id === "models.dev");
  if (gateway === undefined) throw new Error("no models.dev gateway");
  expect(gateway.buildUrl("groq/openai/gpt-oss-120b", {})).toBe(providerBases["groq"]);
  expect(gateway.buildUrl("openrouter/openai/gpt-6-luna", {})).toBe(providerBases["openrouter"]);
  expect(gateway.buildUrl("openai/gpt-6-luna", {})).toBeUndefined();
  expect(gateway.buildUrl("anthropic/claude-haiku-5-5", {})).toBeUndefined();
  const built = await Promise.all(([["openrouter", "openai/gpt-6-luna"], ["openai", "gpt-6-luna"], ["groq", "openai/gpt-oss-120b"], ["anthropic", "claude-haiku-5-5"]] as const).map(async ([providerId, modelId]) => {
    const model = await gateway.resolveLanguageModel({ providerId, modelId, apiKey: "synthetic-registry-value-0001", headers: {} });
    return [model.provider, model.modelId];
  }));
  expect(built).toEqual([["openrouter", "openai/gpt-6-luna"], ["openai.responses", "gpt-6-luna"], ["groq.chat", "openai/gpt-oss-120b"], ["anthropic.messages", "claude-haiku-5-5"]]);
  expect(network).not.toHaveBeenCalled();
});
