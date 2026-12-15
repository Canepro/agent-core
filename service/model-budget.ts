import type { MastraDBMessage } from "@mastra/core/agent";
import type { MessageHistoryConfig } from "@mastra/core/memory";
import { type ProcessInputArgs, TokenLimiterProcessor } from "@mastra/core/processors";
import { QuestionTooLong } from "./failures.ts";

// How much of the model's context window a question may use (#209). Mastra
// trims remembered history oldest-first to fit messageHistory.maxTokens and
// stores where it cut in the thread's metadata (memoryTokenLimiter); it never
// trims the instructions or the current question. A question that alone does
// not fit is refused here, before any model call, with its own failure.

/** Mastra's history budget for a prompt of this size: it frees a quarter of it whenever it is passed. */
export function historyLimit(tokens: number): MessageHistoryConfig {
  return { maxTokens: tokens };
}

/** Mastra's fixed allowance for a conversation, as its token limiter counts one. */
const conversationTokens = 24;

/**
 * An input processor that refuses the run before its first model call when the
 * instructions and this turn's input exceed the prompt budget. It counts with
 * Mastra's own token limiter, the counter its history trim uses, so the two
 * agree on what fits. History is not counted: Mastra trims it to fit.
 */
export function questionBudget(tokens: number) {
  const counter = new TokenLimiterProcessor({ limit: tokens, trimMode: "memory-only" });
  const asMessage = (text: string): MastraDBMessage => ({ id: "system", role: "system", createdAt: new Date(0), content: { format: 2, parts: [{ type: "text", text }] } });
  return {
    id: "question-budget",
    async processInput({ messageList }: ProcessInputArgs) {
      const sources = messageList.makeMessageSourceChecker();
      let total = conversationTokens;
      for (const message of messageList.getAllSystemMessages()) {
        total += await counter.countMessage(asMessage(typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
      }
      for (const message of messageList.get.all.db()) {
        if (sources.input.has(message.id)) total += await counter.countMessage(message);
      }
      if (total > tokens) throw new QuestionTooLong();
      return messageList;
    },
  };
}
