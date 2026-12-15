import { getModelReasoningOptions, getProviderConfig, modelSupportsAttachments, modelSupportsStructuredOutput, modelSupportsTemperature } from "@mastra/core/llm";

// What is known about one model a provider lists (ADR 0079, "the administrator chooses the models", section 3): the
// provider's own fields first, then Mastra's registry as it ships in the pinned package, each fact with its source.
// Nothing is dropped for its kind, date or price, and no name pattern of the engine's decides anything. A model Mastra
// does not know is `described: false` and can still be chosen. Mastra's gateway `fetchProviders()` is never called:
// it would reach models.dev at run time, and a price read there would decide a cap.

/** One model as a provider's list states it, every field optional but the id. */
export interface ProviderModel {
  readonly id: string;
  readonly name?: string | undefined;
  /** The provider says whether the model answers chat (Groq and OpenRouter modalities, every Anthropic model). */
  readonly chat?: boolean | undefined;
  /** The provider's own release or creation date, as `YYYY-MM-DD`. */
  readonly released?: string | undefined;
  /** The provider's own retirement: a date, or `inactive` when it says the model no longer runs. */
  readonly retires?: string | undefined;
  readonly window?: number | undefined;
  /** The provider's own price in USD per million tokens, exact decimals. */
  readonly price?: { readonly input: string; readonly output: string; readonly cachedInput?: string | undefined } | undefined;
  /** A per-request, search or image fee in the provider's pricing, which a dollar cap counting tokens cannot see. */
  readonly extraFees?: boolean | undefined;
}

interface Sourced<T> { readonly value: T; readonly source: "provider" | "mastra" }

export interface ModelLabels {
  readonly kind: Sourced<"chat" | "not-chat" | "language-model"> | { readonly value: "not-stated" };
  readonly released?: Sourced<string>;
  readonly retires?: Sourced<string> & { readonly passed: boolean };
  readonly window?: number;
  readonly price?: Sourced<{ input: string; output: string; cachedInput?: string }>;
  readonly extraFees?: true;
  readonly capabilities: { readonly attachments?: boolean; readonly structuredOutput?: boolean; readonly temperature?: boolean; readonly reasoning?: boolean };
  readonly described: boolean;
}

/** Mastra's registry figure (USD per million tokens) as an exact decimal string; undefined for anything else. */
const decimal = (value: number | undefined): string | undefined =>
  value !== undefined && Number.isFinite(value) && value >= 0 && !/e/i.test(String(value)) ? String(value) : undefined;

/** Labels one listed model of provider kind `kind`; `now` decides whether a retirement date has passed. */
export function labelModel(kind: string, model: ProviderModel, now: Date): ModelLabels {
  const config = getProviderConfig(kind);
  const known = config?.models.includes(model.id) === true;
  const routerId = `${kind}/${model.id}`;
  const kindLabel: ModelLabels["kind"] = model.chat !== undefined ? { value: model.chat ? "chat" : "not-chat", source: "provider" }
    : known ? { value: "language-model", source: "mastra" } : { value: "not-stated" };
  const releasedMastra = known ? config.modelReleaseDates?.[model.id] : undefined;
  const released = model.released !== undefined ? { value: model.released, source: "provider" as const }
    : releasedMastra === undefined ? undefined : { value: releasedMastra, source: "mastra" as const };
  const retiresAt = model.retires !== undefined ? { value: model.retires, source: "provider" as const }
    : known && config.deprecatedModels?.includes(model.id) === true ? { value: "deprecated", source: "mastra" as const } : undefined;
  const retires = retiresAt === undefined ? undefined
    : { ...retiresAt, passed: retiresAt.value === "inactive" || (/^\d{4}-\d{2}-\d{2}/.test(retiresAt.value) && new Date(retiresAt.value) <= now) };
  const rates = known ? config.pricing?.[model.id] : undefined;
  const [input, output, cachedInput] = [decimal(rates?.input), decimal(rates?.output), decimal(rates?.cache_read)];
  const price = model.price !== undefined ? { value: { ...model.price }, source: "provider" as const }
    : input === undefined || output === undefined ? undefined : { value: { input, output, ...(cachedInput === undefined ? {} : { cachedInput }) }, source: "mastra" as const };
  const reasoning = getModelReasoningOptions(routerId);
  const capabilities = Object.fromEntries(Object.entries({
    attachments: modelSupportsAttachments(routerId), structuredOutput: modelSupportsStructuredOutput(routerId),
    temperature: modelSupportsTemperature(routerId), reasoning: reasoning === undefined ? undefined : reasoning.length > 0,
  }).filter(([, value]) => value !== undefined)) as ModelLabels["capabilities"];
  return {
    kind: kindLabel,
    ...(released === undefined ? {} : { released }),
    ...(retires === undefined ? {} : { retires }),
    ...(model.window === undefined ? {} : { window: model.window }),
    ...(price === undefined ? {} : { price }),
    ...(model.extraFees === true ? { extraFees: true as const } : {}),
    capabilities,
    described: known,
  };
}
