import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { LanguageModel } from "@mastra/core/llm";
import type { Purpose, UsageRecorder } from "./usage.ts";
import { asRecord } from "./tools/http.ts";

type ModelV2 = Extract<LanguageModel, { specificationVersion: "v2" }>;
type Model = ModelV2 | LanguageModelV3;
declare const usageCounted: unique symbol;
type CountedModel<T extends Model = Model> = T & { readonly [usageCounted]: true };
export type UncountedModel = Model & { readonly [usageCounted]?: never };
const countedModels = new WeakSet<Model>();

export function isCountedModel(model: Model): model is CountedModel {
  return countedModels.has(model);
}

/** Marks a model proxy that already records usage so callers cannot wrap and double count it. */
export function markCountedModel<T extends Model>(model: T): CountedModel<T> {
  countedModels.add(model);
  return model as CountedModel<T>;
}

/**
 * The router declares v2, but providers also return the newer SDK's nested token details. A report of no input tokens
 * counts as unreported, as every model request sends input: a gateway that counts nothing reports zeros.
 */
export function usageTokens(usage: unknown) {
  const raw = asRecord(usage);
  const input = asRecord(raw["inputTokens"]), output = asRecord(raw["outputTokens"]);
  const count = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const inputTokens = count(raw["inputTokens"]) ?? count(input["total"]);
  const outputTokens = count(raw["outputTokens"]) ?? count(output["total"]);
  return { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0, cachedInputTokens: count(raw["cachedInputTokens"]) ?? count(input["cacheRead"]) ?? 0, unreported: inputTokens === undefined || inputTokens === 0 || outputTokens === undefined };
}

export function countedStream<T extends { type: string }>(stream: ReadableStream<T>, onUsage: (usage?: unknown) => void): ReadableStream<T> {
  let counted = false;
  const record = (usage?: unknown) => {
    if (counted) return;
    counted = true;
    onUsage(usage);
  };
  const reader = stream.getReader();
  return new ReadableStream<T>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) { record(); controller.close(); return; }
        if (chunk.value.type === "finish") record("usage" in chunk.value ? chunk.value.usage : undefined);
        controller.enqueue(chunk.value);
      } catch (error) { record(); controller.error(error); }
    },
    async cancel(reason) { record(); await reader.cancel(reason); },
  });
}

/** The router normalises every configured provider to v2. Count at its finish, before any answer/tool checks. */
export function countedModel(model: ModelV2, recorder: UsageRecorder, purpose: Purpose, id: string): CountedModel<ModelV2> {
  const wrapped = new Proxy(model, {
    get(target, property) {
      if (property === "doStream") return async (...args: Parameters<ModelV2["doStream"]>) => {
        const result = await target.doStream(...args);
        return { ...result, stream: countedStream(result.stream, usage => { recorder.record({ model: id, purpose, ...usageTokens(usage) }); }) };
      };
      // Router methods use private fields; preserve their receiver, including telemetry's safe serializer.
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) as unknown : value;
    },
  });
  countedModels.add(wrapped);
  return wrapped as CountedModel<ModelV2>;
}
