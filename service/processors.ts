import { checkJson } from "./secrets/handoff.ts";
import { defaultStabilityErrorProcessors, type ErrorProcessorOrWorkflow, type InputProcessorOrWorkflow, type ProcessAPIErrorArgs, type ProcessLLMRequestArgs, type ProcessToolResultArgs, type ProcessOutputResultArgs, StreamErrorRetryProcessor } from "@mastra/core/processors";
import type { RequestContext } from "@mastra/core/request-context";
import { isSilent, PromptRefused, providerBusy } from "./failures.ts";
import { currentMatcher, fence, fenceHolds } from "./secrets/registered.ts";
import { activeImages, withheldFile } from "./secrets/attachments.ts";
import { imageSourceKey } from "./tools/visible.ts";
import { redactPrompt } from "./tools/visible.ts";

/** The run supplies its own ids and log; processors never log provider text. */
export const retryLogKey = "agent-core-retry-log";
export type RetryLog = (attempt: number) => void;

const retryEvent = {
  id: "model-retry-event",
  processLLMRequest({ retryCount, requestContext }: ProcessLLMRequestArgs): void {
    if (retryCount > 0 && requestContext?.has(retryLogKey)) requestContext.get<string, RetryLog>(retryLogKey)(retryCount);
  },
};

/**
 * The prompt exit (design 2b section 1): the last step before Mastra hands each request to the provider, after
 * memory recall and every other processor. A registered value anywhere in the prompt, in any registered form and
 * in any role (instructions, recalled history, tool results, the user's own text), refuses the turn with the
 * fixed PromptRefused before anything is sent or saved. The value is never copied into the error, the log or
 * the request.
 */
const refuse = (content: unknown) => {
  if (currentMatcher().has(Buffer.from(JSON.stringify(content)))) throw new PromptRefused();
};
export const scanPrompt = {
  id: "registered-value-scan",
  processLLMRequest({ prompt }: ProcessLLMRequestArgs) {
    const images = activeImages();
    const scope = images ? JSON.stringify(["prompt", images.scope.pairing, images.scope.run, images.scope.purpose]) : "prompt";
    const checked = fence(scope);
    const withheld = { type: "text" as const, text: withheldFile.note };
    const released = prompt.map(message => {
      if (message.role !== "user") return message;
      return { ...message, content: message.content.map(part => {
        if (part.type !== "file" || !part.mediaType.startsWith("image/")) return part;
        if (!images) return part;
        const bytes = typeof part.data === "string" ? Buffer.from(part.data, "base64") : part.data;
        const source = part.providerOptions?.[imageSourceKey]?.["source"] === "file-tool" ? "file-tool" : "callback";
        return bytes instanceof Uint8Array && images.accepts(bytes, part.mediaType, source) ? part : withheld;
      }) };
    });
    refuse(released);
    if (!fenceHolds(checked, scope)) throw new PromptRefused();
    return { prompt: released };
  },
};

/** The shared agent binds these released Mastra output hooks to the run's original grant. */
export function sharedOutputScan(checkGrant: () => void) {
  return {
    id: "shared-content-scan",
    processToolResult({ result, modelOutput, toolName, toolCallId, messageList, abort }: ProcessToolResultArgs) {
      try {
        checkJson(JSON.stringify([result, modelOutput]));
        checkGrant();
      } catch {
        messageList.updateToolInvocation({ type: "tool-invocation", toolInvocation: {
          state: "result", toolName, toolCallId, args: {}, result: { error: "content-withheld" },
        }, providerMetadata: { mastra: { modelOutput: null } } });
        abort("content-withheld");
      }
    },
    processOutputResult({ messageList, result, abort }: ProcessOutputResultArgs) {
      try {
        checkJson(JSON.stringify([messageList.get.response.db(), result.text]));
        checkGrant();
      } catch { abort("content-withheld"); }
      return messageList;
    },
  };
}

const retryProcessorId = "stream-error-retry-processor";

/** The request context key of the model steps of this run that have had their one silent retry. */
const silentStepsKey = "agent-core-silent-steps";

function silentSteps(context: RequestContext | undefined): Set<number> | undefined {
  if (context === undefined) return undefined;
  if (!context.has(silentStepsKey)) context.set(silentStepsKey, new Set<number>());
  return context.get<string, Set<number>>(silentStepsKey);
}

/**
 * A model step whose call sent nothing before the first-content timeout gets
 * one more call, and only as the step's first retry: one initial attempt and
 * at most one silent retry in total (#210). After that retry no processor
 * retries the step again, so a step never takes a third call for silence.
 * A busy provider keeps its configured waits (ADR 0051) until a silence.
 */
function stepGuard(processor: ErrorProcessorOrWorkflow): ErrorProcessorOrWorkflow {
  if (!("processAPIError" in processor)) return processor;
  const inner = processor.processAPIError.bind(processor);
  return {
    id: processor.id,
    processAPIError(args: ProcessAPIErrorArgs) {
      const steps = silentSteps(args.requestContext);
      if (isSilent(args.error)) {
        // Without a run's context there is no owner to count the retry, so the silence is final.
        if (steps === undefined || args.retryCount > 0 || steps.has(args.stepNumber)) return { retry: false };
        steps.add(args.stepNumber);
        return { retry: true };
      }
      if (steps?.has(args.stepNumber) === true) return { retry: false };
      return inner(args);
    },
  };
}

/**
 * Mastra's retry processor, with the configured waits for a busy provider: a
 * rate limit or a provider-side failure, whether the response says so in its
 * status or, as OpenRouter does, inside a 200 response, which Mastra's own
 * matchers do not recognise. The waits are minimums: a longer Retry-After
 * still applies, up to Mastra's 30 s cap, and every wait ends at the run's
 * deadline. Mastra's retryCount counts every retry in the model step, so a
 * repair earlier in the step uses up one wait (ADR 0051). Every other error
 * keeps Mastra's own policy.
 */
function busyRetry(stock: ErrorProcessorOrWorkflow, waitsMs: readonly number[]): ErrorProcessorOrWorkflow {
  const busy = new StreamErrorRetryProcessor({
    maxRetries: waitsMs.length,
    matchers: [{ match: providerBusy, delayMs: ({ retryCount }) => waitsMs[Math.min(retryCount, waitsMs.length - 1)] ?? 0 }],
  });
  return {
    id: retryProcessorId,
    processAPIError(args: ProcessAPIErrorArgs) {
      return providerBusy(args.error) ? busy.processAPIError(args) : stock.processAPIError(args);
    },
  };
}

/**
 * Explicit stability processors for both agents (ADR 0035). Mastra appends
 * error-only processors after input processors. Bind their request hooks in the
 * input lane with the same ids, so request deduplication keeps redaction last.
 * Keep error hooks only in the error lane, where they run once in policy order.
 * With busyWaitsMs, a busy provider gets those waits instead of Mastra's. A
 * call that sends nothing before the first-content timeout is retried once.
 */
export function providerProcessors(promptProcessors: InputProcessorOrWorkflow[], busyWaitsMs?: readonly number[]) {
  // The pinned SDK factory includes compatibility, prefill, unsupported-file
  // repair and bounded transient retries, including reset/malformed-call backoff.
  const defaults = defaultStabilityErrorProcessors({ retryUnknownErrors: false, retryBadRequests: false });
  const stability = busyWaitsMs === undefined ? defaults : defaults.map((processor) => processor.id === retryProcessorId ? busyRetry(processor, busyWaitsMs) : processor);
  const requestHooks: InputProcessorOrWorkflow[] = [];
  for (const processor of stability) {
    const hook = processor.processLLMRequest?.bind(processor);
    if (hook !== undefined) requestHooks.push({ id: processor.id, processLLMRequest: hook });
  }
  return {
    errorProcessorDefaults: false,
    // Only the error lane is guarded, so a silent step's one retry is its last (stepGuard); the request hooks above
    // stay the processors' own.
    errorProcessors: stability.map(stepGuard),
    inputProcessors: [...requestHooks, ...promptProcessors, retryEvent, redactPrompt, scanPrompt],
  };
}
