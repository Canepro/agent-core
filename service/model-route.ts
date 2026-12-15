import { routerModel } from "./consumers/model.ts";
import type { MastraModelConfig } from "@mastra/core/llm";
import { ModelCallRefused } from "./failures.ts";
import { type Config, defaultFirstContentSeconds, defaultModelBudget, type ModelBudget, type ModelRoute, modelConfig, modelProviderOptions, type PromptCaching, promptTokens } from "./config.ts";
import { countedModel, countedStream } from "./usage-model.ts";
import type { Purpose, UsageRecorder } from "./usage.ts";

// One model dispatch per purpose: the address,
// model id, key and headers, the provider options, the first-content time,
// the prompt budget and the usage purpose travel together, and a send uses
// all of them or none. A switch between purposes in one run (the planning
// route) replaces the whole dispatch, so no key, header or provider option
// of the previous model goes with the next one. Built once from the
// configuration and frozen; a request cannot choose another destination.

type ProviderOptions = NonNullable<ReturnType<typeof modelProviderOptions>>;

export interface Dispatch {
  readonly purpose: Purpose;
  /** The model id as the provider names it. Legacy usage and prices use the full route.id. */
  readonly modelId: string;
  /**
   * The catalogue route this dispatch serves, when it differs from `route.id`: an administrator's route
   * (`@<provider id>/<model id>`) sends under its Mastra id (`route.id`, `<provider kind>/<model id>`) but its usage,
   * prices and day rows are its own, so it never shares them with a file route on the same model.
   */
  readonly routeId?: string | undefined;
  /** The output tokens each provider request may ask for (an admin route's `budget.reservedTokens`); the provider's own limit when absent. */
  readonly maxOutputTokens?: number | undefined;
  readonly route: Readonly<ModelRoute>;
  readonly providerOptions?: ProviderOptions | undefined;
  readonly promptCaching: PromptCaching;
  readonly firstContentMs: number;
  readonly budget: Readonly<ModelBudget>;
}

/** Freezes a dispatch and everything in it. */
function frozen(dispatch: Dispatch): Dispatch {
  const deep = <T>(value: T): T => {
    if (typeof value === "object" && value !== null) {
      for (const inner of Object.values(value)) deep(inner);
      Object.freeze(value);
    }
    return value;
  };
  const copy = structuredClone(dispatch);
  return deep({ ...copy, route: { ...copy.route, credential: dispatch.route.credential } });
}

/** The configured answer dispatch. */
export function dispatches(config: Pick<Config, "model">, team: string, own: { readonly routeId?: string; readonly maxOutputTokens?: number } = {}): { answer: Dispatch } {
  const of = (purpose: Purpose, modelId: string): Dispatch => {
    const providerOptions = modelProviderOptions(config.model);
    return frozen({
      purpose,
      modelId,
      ...(own.routeId === undefined ? {} : { routeId: own.routeId }),
      ...(own.maxOutputTokens === undefined ? {} : { maxOutputTokens: own.maxOutputTokens }),
      route: modelConfig({ model: { ...config.model, id: modelId } }),
      ...(providerOptions === undefined ? {} : { providerOptions }),
      promptCaching: config.model.promptCaching ?? "off",
      firstContentMs: config.model.firstContentMs ?? defaultFirstContentSeconds * 1000,
      budget: config.model.budget ?? defaultModelBudget,
    });
  };
  return {
    answer: of("answer", config.model.id),
  };
}

/** The key a dispatch's usage is counted and priced under, on the legacy and the shared engine. */
export function usageModel(dispatch: Dispatch): string {
  return dispatch.routeId ?? dispatch.route.id;
}

/**
 * What every provider request of a model passes first (the token host's per-call route cap, token-agent/main.ts): a
 * pass whose `end` runs once the request is over, however it ended, or undefined, which refuses the request before
 * anything is sent (ModelCallRefused, failures.ts). A gate that cannot decide rejects, and the request fails with that.
 */
export type CallGate = () => Promise<{ end(): Promise<void> } | undefined>;

/** The model with each doStream and doGenerate behind `gate`: one pass per provider request, every step and retry. */
export function gatedModel<T extends object>(model: T, gate: CallGate): T {
  const ended = (pass: { end(): Promise<void> }) => () => { void pass.end().catch(() => undefined); };
  return new Proxy(model, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const method = (value as (...args: unknown[]) => unknown).bind(target);
      if (property === "doGenerate") return async (...args: unknown[]) => {
        const pass = await gate();
        if (pass === undefined) throw new ModelCallRefused();
        try { return await method(...args); } finally { ended(pass)(); }
      };
      if (property === "doStream") return async (...args: unknown[]) => {
        const pass = await gate();
        if (pass === undefined) throw new ModelCallRefused();
        let result: { stream: ReadableStream<{ type: string }> };
        try { result = await method(...args) as typeof result; } catch (error) { ended(pass)(); throw error; }
        // Over at the stream's finish, error or cancel.
        return { ...result, stream: countedStream(result.stream, ended(pass)) };
      };
      return method;
    },
  });
}

/** The model a dispatch sends with, counted under its purpose when a recorder is given, each request behind `gate` when one is. */
export function dispatchModel(dispatch: Dispatch, usage?: UsageRecorder, gate?: CallGate): MastraModelConfig {
  const routed = routerModel(dispatch.route);
  const model = gate === undefined ? routed : gatedModel(routed, gate);
  return usage === undefined ? model : countedModel(model, usage, dispatch.purpose, usageModel(dispatch));
}

/** What createAgent takes from a dispatch (agent.ts AgentParts). */
export function agentModelParts(dispatch: Dispatch, usage?: UsageRecorder, gate?: CallGate) {
  return {
    model: dispatchModel(dispatch, usage, gate),
    providerOptions: dispatch.providerOptions,
    promptCaching: dispatch.promptCaching,
    routeId: dispatch.route.id,
    routeUrl: dispatch.route.url,
    firstContentMs: dispatch.firstContentMs,
    promptTokens: promptTokens(dispatch.budget),
    maxOutputTokens: dispatch.maxOutputTokens,
  };
}
