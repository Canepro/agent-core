import { questionText } from "./question.ts";
import { z } from "zod";
import { fingerprint } from "./choice.ts";
import { agentIdPattern } from "../agent-id.ts";

const fingerprintRule = "Lowercase hexadecimal SHA-256 of the UTF-8 bytes of JSON.stringify([toolsOff, skillsOff, extraSkills]), "
  + "each list sorted in JavaScript's default order (by UTF-16 code unit), with no spaces, for example [[\"docs_read\"],[],[]]. "
  + "observedAt is not part of it. The empty choice gives 5ae1625b488b3935122d8dd627fe575b388a5aa360378fa4407aad08baaed1e2.";
const ids = (pattern: RegExp) => z.array(z.string().regex(pattern)).max(128).refine((ids) => new Set(ids).size === ids.length).meta({ uniqueItems: true });
export const choiceSchema = z.object({
  toolsOff: ids(/^[a-z][a-z0-9_]{0,63}$/), skillsOff: ids(/^[a-z0-9][a-z0-9-]{0,63}$/), extraSkills: ids(/^[a-z0-9][a-z0-9-]{0,63}$/),
  // The rule is fingerprint() in ./choice.ts, which the app sends and this check recomputes.
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/).meta({ description: fingerprintRule }), observedAt: z.iso.datetime(),
}).strict().refine((choice) => { try { return fingerprint(choice) === choice.fingerprint; } catch { return false; } }, { error: "choice fingerprint does not match" });

export const chatId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/**
 * The agent a request is for (ADR 0060). Optional for apps from before release 0.4.30: a request
 * without it is for the engine's one agent. An engine that accepts it names its agent in its status answer.
 */
const agentId = z.string().regex(agentIdPattern).optional();
export const questionSchema = z.object({
  agentId,
  replyId: chatId,
  roomId: chatId,
  threadId: chatId,
  question: questionText,
  user: z.object({ id: chatId, username: z.string().min(1).max(120) }),
  title: z.string().max(200).optional(),
  /** Set by the Confirm plan button: the plan's message, which must be the thread's open proposal (ADR 0043). */
  confirms: chatId.optional(),
});

export const selectedQuestionSchema = questionSchema.extend({ user: z.object({ id: chatId, username: z.string().min(1).max(120) }).strict(), choice: choiceSchema }).strict();
export const selectedStatusSchema = z.object({ status: z.literal(true), choice: choiceSchema, agentId }).strict();

/** A 👍 or 👎 click (ADR 0043). requestId is fresh per click, for the replay check. */
export const voteSchema = z.object({
  agentId,
  recover: z.literal(true).optional(),
  requestId: chatId,
  replyId: chatId,
  roomId: chatId,
  threadId: chatId,
  vote: z.enum(["up", "down"]),
  user: z.object({ id: chatId }),
});

export const namedVoteSchema = voteSchema.required({ agentId: true }).strict();

/**
 * A refused vote's reason (decision 114): closed and enumerated, never free text. `vote-uncountable`
 * means the vote can never be counted (a receipt with no recoverable duty epoch, or a revision-0
 * receipt once a real row exists). Every other reason is temporary.
 */
export const temporaryVoteReasons = ["vote-unavailable", "vote-timeout", "vote-limited"] as const;
export const voteRefusalReason = z.enum(["vote-uncountable", ...temporaryVoteReasons]);
export const voteRefusal = z.strictObject({ recorded: z.literal(false), reason: voteRefusalReason });

/** Object sent by legacy clients. The v1 route also tolerates an absent or non-object body. */
export const legacyStatusSchema = z.looseObject({ agentId });
