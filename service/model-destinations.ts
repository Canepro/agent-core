// The fixed addresses of the providers a model route can name without AGENT_CORE_MODEL_URL (or a routes document's
// `url`), and the unpaid read each one answers with the key alone. A route with its own URL sends only there. Without
// one, the address comes from here, never from the process environment: Mastra's models.dev gateway and the AI SDK
// clients it builds would otherwise read <PROVIDER>_BASE_URL (OPENAI_BASE_URL, GROQ_BASE_URL, ANTHROPIC_BASE_URL) at
// call time and send there (config.ts refuses such a setting at start). Without a URL, `anthropic` goes through
// Mastra's native Anthropic client (Messages API); with one, through its OpenAI-compatible client, as any provider. A provider missing from this list needs its own URL (config.ts, model-catalogue.ts), and
// a route without either sends nothing (consumers/model.ts). OpenRouter keeps OPENROUTER_BASE_URL on a single route,
// which config.ts already treats as a destination of its own that needs a declared data policy (ADR 0067).

/** Each known provider's own base address, path prefix kept, without a trailing slash. */
export const providerBases: Readonly<Record<string, string>> = Object.freeze({
  openrouter: "https://openrouter.ai/api/v1",
  openai: "https://api.openai.com/v1",
  groq: "https://api.groq.com/openai/v1",
  anthropic: "https://api.anthropic.com/v1",
});

/** The environment settings Mastra's gateway would read as a provider's address, by provider. */
export const ambientBaseSettings: Readonly<Record<string, string>> = Object.freeze({
  openai: "OPENAI_BASE_URL",
  groq: "GROQ_BASE_URL",
  anthropic: "ANTHROPIC_BASE_URL",
});

/**
 * Whether an address is on the fixed origin of a known provider other than `provider`: a route naming one provider and
 * sending to another's own address would hand that provider a key the route does not name. Origins only, after URL
 * normalisation; false for an address that does not parse.
 */
export function onOtherProviderOrigin(provider: string, url: string): boolean {
  let origin: string;
  try {
    const parsed = new URL(url);
    // A fully qualified name's trailing dot names the same host: openrouter.ai. is openrouter.ai.
    parsed.hostname = parsed.hostname.replace(/\.+$/, "");
    origin = parsed.origin;
  } catch { return false; }
  return Object.entries(providerBases).some(([name, base]) => name !== provider && new URL(base).origin === origin);
}

/** OpenRouter's own API origin, the only destination OpenRouter's data-policy settings cover on their own (ADR 0067). */
export const openRouterOrigin = "https://openrouter.ai";

/** Whether an address is on OpenRouter's own origin, over HTTPS, with no credentials, after URL normalisation. */
export function openRouterAddress(text: string): boolean {
  try { const url = new URL(text); return url.protocol === "https:" && url.origin === openRouterOrigin && url.username === "" && url.password === ""; } catch { return false; }
}

/** OpenRouter's key read, which costs nothing and answers 401 or 403 for a key it refuses. */
export const openRouterKeyUrl = "https://openrouter.ai/api/v1/key";

/**
 * Where a route without its own URL sends: the provider's fixed address, or for OpenRouter its OPENROUTER_BASE_URL
 * when set (config.ts has checked it and its data policy); undefined for a provider this list does not know.
 */
export function nativeProviderBase(provider: string, env: Readonly<Record<string, string | undefined>>): string | undefined {
  if (provider === "openrouter") {
    const base = env["OPENROUTER_BASE_URL"];
    return base === undefined ? providerBases["openrouter"] : base.replace(/\/+$/, "");
  }
  return providerBases[provider];
}

/**
 * The unpaid read that tells whether the provider still takes the key: OpenRouter's key read on its own address (any
 * address on its origin, as config.ts openRouterNative decides it for the key ceiling), else `GET <base>/models`,
 * which OpenAI, Groq, Anthropic and OpenAI-compatible servers answer without a model call.
 */
export function unpaidProbeUrl(provider: string, base: string | undefined): string | undefined {
  if (provider === "openrouter" && (base === undefined || openRouterAddress(base))) return openRouterKeyUrl;
  return base === undefined ? undefined : `${base.replace(/\/+$/, "")}/models`;
}

/** Anthropic's own API origin, whose model list takes the key in its own header rather than a bearer token. */
const anthropicOrigin = new URL(providerBases["anthropic"] ?? "").origin;

/** Whether an address is on Anthropic's own API origin (consumers/model.ts chooses the key's header by it). */
export function anthropicAddress(url: string): boolean {
  return new URL(url).origin === anthropicOrigin;
}
