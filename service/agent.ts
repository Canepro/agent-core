import { configuredModel } from "./consumers/model.ts";
import { capabilitiesKey, requestCapabilities, type EffectiveSet } from "./capabilities.ts";
import { disableEngineTelemetry } from "./telemetry.ts";
import { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import type { IMastraLogger } from "@mastra/core/logger";
import type { OutputProcessor } from "@mastra/core/processors";
import { Mastra } from "@mastra/core/mastra";
import type { RequestContext } from "@mastra/core/request-context";
import type { MastraCompositeStore } from "@mastra/core/storage";
import type { ToolsInput } from "@mastra/core/agent";
import type { AnyWorkflow } from "@mastra/core/workflows";
import type { Workspace } from "@mastra/core/workspace";
import { Memory } from "@mastra/memory";
import { defaultFirstContentSeconds, ephemeralCacheOptions, type LessonsSettings, type ModelProviderOptions, type PromptCaching, promptCacheKey, promptTokens } from "./config.ts";
import { lessonsProcessor, type LessonsStore } from "./lessons.ts";
import { historyLimit, questionBudget } from "./model-budget.ts";
import { providerProcessors } from "./processors.ts";
import { instructions } from "./instructions.ts";
import { bareProviderErrors, imagesAsUserParts, sendImagesAtHighDetail, withoutMemoryIds } from "./tools/visible.ts";
import type { Team } from "./team.ts";

export interface AgentParts {
  team: Pick<Team, "agent" | "instructions" | "persona"> & Partial<Pick<Team, "name" | "skills" | "skillCatalogue">>;
  model: MastraModelConfig;
  storage: MastraCompositeStore;
  /** The team's pinned skills; a team with no skills has none, and the agent no skill tools. */
  workspace?: Workspace | undefined;
  /** A function is read on every run, with the run's own context: a token agent compiles its connector tools from it (token-agent/connectors.ts). */
  tools: ToolsInput | ((set: EffectiveSet, requestContext: RequestContext) => ToolsInput | Promise<ToolsInput>);
  /** A fixed engine sentence for this run's instructions, read with the run's own context (token-agent/connectors.ts notice). */
  notice?: ((requestContext: RequestContext) => string | undefined) | undefined;
  toolWords?: ((requestContext: RequestContext) => string) | undefined;
  /** How far the agent's working files reach now, read on every run (token-agent/host.ts); absent, it keeps none. */
  filesReach?: ((requestContext: RequestContext) => "none" | "thread" | "room") | undefined;
  /** Whether a connector tool on it may change something now, behind its approval card (ADR 0072 P3), read on every run. */
  connectorActions?: (() => boolean) | undefined;
  /** More steps on each tool result and the saved turn, after bareProviderErrors, such as a token agent's workspace results. */
  outputProcessors?: OutputProcessor[] | undefined;
  maxSteps: number;
  log?: ((line: Record<string, unknown>) => void) | undefined;
  /** Sent with every model call; on OpenRouter, the data policy (config.ts modelProviderOptions, ADR 0035). */
  providerOptions?: ModelProviderOptions | undefined;
  /** Per-route prompt caching mode (config.ts PromptCaching); default "off". */
  promptCaching?: PromptCaching | undefined;
  /** Canonical `<provider>/<modelId>` route id, used to scope prompt caching per route and agent. */
  routeId?: string | undefined;
  /** The route's own address when it has one: an ephemeral breakpoint applies only on the provider's own (config.ts ephemeralCacheOptions). */
  routeUrl?: string | undefined;
  today?: () => string;
  /** Long runs registered beside the agent, and the agents their steps call. */
  workflows?: Record<string, AnyWorkflow> | undefined;
  agents?: Record<string, Agent> | undefined;
  /** Mastra's logger, which must keep every line's text out of the log, or none. */
  logger?: IMastraLogger | undefined;
  /** The waits before each retry of a model call the provider was too busy for (config.ts modelRetryWaitsMs); Mastra's own retries when absent. */
  modelRetryWaitsMs?: readonly number[] | undefined;
  /** The tokens instructions, remembered history and the question may take (config.ts promptTokens); the default budget's when absent. */
  promptTokens?: number | undefined;
  /** How long a model call may send nothing before its one retry (config.ts); the default when absent (#210). */
  firstContentMs?: number | undefined;
  /** The output tokens every model request asks for at most (an administrator's route, ADR 0079 section 5); none when absent. */
  maxOutputTokens?: number | undefined;
  /** Whether to keep conversation memory for this agent (default true); false omits Mastra Memory. */
  memoryEnabled?: boolean | undefined;
  /** Per-agent behavioural lessons store, limits, and live enable check (ADR 0084); omitted when lessons are not wired. */
  lessons?: { readonly store: LessonsStore; readonly settings?: LessonsSettings | undefined; readonly enabled?: (() => boolean) | undefined } | undefined;
}

/**
 * The one Mastra instance and its team's agent. Memory keeps each
 * Rocket.Chat thread as one memory thread; the step limit leaves room for
 * questions that need several skill reads and tool calls.
 */
export function createAgent(parts: AgentParts): Agent {
  const today = parts.today ?? (() => new Date().toISOString().slice(0, 10));
  const { id, name, description } = parts.team.agent;
  // Images reach the model at high detail, so a screenshot's small text is read whole (ADR 0035).
  sendImagesAtHighDetail();
  const runTools = parts.tools;
  const prompt = parts.promptTokens ?? promptTokens();
  const routeId = parts.routeId;
  const slash = routeId?.indexOf("/") ?? -1;
  const provider = slash > 0 && routeId !== undefined ? routeId.slice(0, slash) : undefined;
  const modelId = slash > 0 && routeId !== undefined ? routeId.slice(slash + 1) : undefined;
  const cacheMode = parts.promptCaching ?? "off";
  const openaiOptions = cacheMode === "auto" && provider === "openai" && routeId !== undefined
    ? { promptCacheKey: promptCacheKey(parts.team.name ?? id, routeId, id) }
    : undefined;
  const requestProviderOptions: Record<string, Record<string, string | boolean | Record<string, string | boolean>>> | undefined =
    parts.providerOptions?.openrouter === undefined && openaiOptions === undefined ? undefined : {
      ...(parts.providerOptions?.openrouter === undefined ? {} : { openrouter: parts.providerOptions.openrouter }),
      ...(openaiOptions === undefined ? {} : { openai: openaiOptions }),
    };
  const ephemeral = cacheMode === "ephemeral" && provider !== undefined && modelId !== undefined ? ephemeralCacheOptions(provider, modelId, parts.routeUrl) : undefined;
  disableEngineTelemetry();
  const agent = new Agent({
    id,
    name,
    description,
    instructions: ({ requestContext }) => {
      const standing = instructions(parts.team, today(), requestContext.get<string, EffectiveSet | undefined>(capabilitiesKey), parts.filesReach?.(requestContext), parts.connectorActions?.() === true, parts.toolWords?.(requestContext));
      const notice = parts.notice?.(requestContext);
      const content = notice === undefined ? standing : `${standing}\n\n${notice}`;
      if (ephemeral === undefined) return content;
      return { role: "system" as const, content, providerOptions: { [ephemeral]: { cacheControl: { type: "ephemeral" } } } };
    },
    model: configuredModel(parts.model),
    ...(parts.workspace === undefined ? {} : { workspace: parts.workspace }),
    tools: typeof runTools === "function" ? ({ requestContext }) => runTools(requestCapabilities(requestContext, parts.log), requestContext) : runTools,
    ...(parts.memoryEnabled === false ? {} : {
      // Remembered history is trimmed oldest-first to the prompt budget, a tool call and its result together (#209).
      // Mastra deprecates lastMessages for messageHistory, which counts only tokens; lastMessages keeps the 40-message cap.
      memory: new Memory({ storage: parts.storage, options: { lastMessages: 40, messageHistory: historyLimit(prompt), semanticRecall: false, generateTitle: false } }),
    }),
    // A question that does not fit with the instructions is refused before any model call (#209). The last steps
    // before every model request: this turn's images go as image parts, and no address but the user's own reaches
    // the model (ADR 0035, ADR 0067). Lessons run first so they count toward questionBudget and pass redactPrompt and scanPrompt (ADR 0084).
    ...providerProcessors([
      ...(parts.lessons === undefined ? [] : [lessonsProcessor({ store: parts.lessons.store, settings: parts.lessons.settings, enabled: parts.lessons.enabled, log: parts.log })]),
      questionBudget(prompt),
      imagesAsUserParts,
    ], parts.modelRetryWaitsMs),
    // Runs before Mastra's memory saves the turn: a failed call keeps only its class and status (ADR 0035).
    outputProcessors: [
      bareProviderErrors,
      ...parts.outputProcessors ?? [],
    ],
    // Every call goes through agent.stream with these defaults, so every model request carries the provider options
    // and none carries the memory's Rocket.Chat ids in its headers (ADR 0035). The transport never retries; the
    // processors own every retry, including the one after a call that sent nothing in time (#210).
    defaultOptions: { maxProcessorRetries: Math.max(3, parts.modelRetryWaitsMs?.length ?? 0), maxSteps: parts.maxSteps, modelSettings: { ...withoutMemoryIds, maxRetries: 0, timeout: { firstChunkMs: parts.firstContentMs ?? defaultFirstContentSeconds * 1000 }, ...(parts.maxOutputTokens === undefined ? {} : { maxOutputTokens: parts.maxOutputTokens }) }, ...(requestProviderOptions === undefined ? {} : { providerOptions: requestProviderOptions }) },
  });
  // The SDK's own logger prints provider errors with their bodies, which can
  // echo customer text; the service logs ids and counts itself (run.ts).
  const mastra = new Mastra({ agents: { ...parts.agents, [id]: agent }, workflows: parts.workflows ?? {}, storage: parts.storage, logger: parts.logger ?? false });
  return mastra.getAgent(id);
}
