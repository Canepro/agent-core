// A scripted language model in the AI SDK v2 shape the Mastra Agent calls.
// Each call to doStream plays the next step of the script and records the
// prompt and the tools it was given, so tests can check what the agent sent
// the model.

export interface Step {
  toolCalls?: { name: string; input: Record<string, unknown> }[];
  text?: string;
  /** Reasoning the step streams before any text. */
  reasoning?: string;
  /** How the step finished; by default tool-calls with a tool call, else stop. */
  finishReason?: "stop" | "length" | "tool-calls";
  /** A provider error part carrying this text. */
  error?: string | { message: string; isRetryable: boolean; statusCode: number };
  /** Thrown by the call itself, as the AI SDK throws a refused request's APICallError. */
  throws?: Error;
  /** How long the provider takes before it answers; the call's abort ends the wait with an error. */
  delayMs?: number;
  /** A stream that ignores the call's abort: it starts a text and writes the rest only when this settles, if still read. */
  hold?: Promise<string>;
  /** Writes back the text of every message it was sent but the system's, as a model that repeats what it saw. */
  echo?: boolean;
}

type Part = Record<string, unknown>;

/** A step may be planned from the prompt it is given, as a model acts on ids it was told. */
export type Scripted = Step | ((prompt: string) => Step);

export function scriptedModel(steps: Scripted[]) {
  const prompts: unknown[] = [];
  const tools: unknown[] = [];
  const providerOptions: unknown[] = [];
  let next = 0;
  const model = {
    specificationVersion: "v2" as const,
    provider: "synthetic",
    modelId: "scripted",
    supportedUrls: {},
    doGenerate(): Promise<never> {
      return Promise.reject(new Error("the scripted model only streams"));
    },
    async doStream(options: { prompt: unknown; tools?: unknown; providerOptions?: unknown; abortSignal?: AbortSignal }): Promise<{ stream: ReadableStream<Part> }> {
      prompts.push(options.prompt);
      tools.push(options.tools);
      providerOptions.push(options.providerOptions);
      const scripted = steps[next] ?? { text: "script exhausted" };
      const step = typeof scripted === "function" ? scripted(JSON.stringify(options.prompt)) : scripted;
      next += 1;
      const { delayMs } = step;
      if (delayMs !== undefined) {
        await new Promise<void>((resolve, reject) => {
          if (options.abortSignal?.aborted === true) { reject(new Error("aborted")); return; }
          const timer = setTimeout(resolve, delayMs);
          options.abortSignal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
        });
      }
      if (step.throws !== undefined) throw step.throws;
      const { hold } = step;
      if (hold !== undefined) {
        const id = `text-${String(next)}`;
        return { stream: new ReadableStream<Part>({ start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id });
          void hold.then((late) => {
            try {
              for (const part of [{ type: "text-delta", id, delta: late }, { type: "text-end", id }, { type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }]) controller.enqueue(part);
              controller.close();
            } catch { /* cancelled before it wrote */ }
          });
        } }) };
      }
      const parts: Part[] = [{ type: "stream-start", warnings: [] }];
      if (step.error !== undefined) parts.push({ type: "error", error: step.error });
      if (step.reasoning !== undefined) {
        parts.push({ type: "reasoning-start", id: `reasoning-${String(next)}` }, { type: "reasoning-delta", id: `reasoning-${String(next)}`, delta: step.reasoning }, { type: "reasoning-end", id: `reasoning-${String(next)}` });
      }
      for (const [index, call] of (step.toolCalls ?? []).entries()) {
        parts.push({ type: "tool-call", toolCallId: `call-${String(next)}-${String(index)}`, toolName: call.name, input: JSON.stringify(call.input) });
      }
      const said = step.echo === true ? (options.prompt as { role: string; content: unknown }[]).filter((message) => message.role !== "system")
        .flatMap((message) => (Array.isArray(message.content) ? message.content as { type: string; text?: string }[] : []).map((part) => part.text ?? "")).join("\n") : step.text;
      if (said !== undefined) {
        parts.push({ type: "text-start", id: `text-${String(next)}` }, { type: "text-delta", id: `text-${String(next)}`, delta: said }, { type: "text-end", id: `text-${String(next)}` });
      }
      parts.push({ type: "finish", finishReason: step.finishReason ?? ((step.toolCalls?.length ?? 0) > 0 ? "tool-calls" : "stop"), usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
      return { stream: new ReadableStream<Part>({ start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); } }) };
    },
  };
  return { model, prompts, tools, providerOptions, calls: () => next };
}
