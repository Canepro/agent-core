import { z } from "zod";
import { weatherCardSchema } from "../weather-card.ts";
import { chatId } from "./chat.ts";

// Shapes the engine sends. The app also checks the signature and room access.
const envelope = { nonce: z.uuid(), replyId: chatId };
const rich = z.object({
  answer: z.string(), drafts: z.array(z.string()),
  sources: z.array(z.object({ text: z.string(), label: z.string().optional(), url: z.string().optional() })),
  context: z.string(),
  weatherCard: weatherCardSchema.optional(),
});
const update = z.object({
  status: z.string().optional(), text: z.string().optional(), done: z.boolean().optional(),
  error: z.string().optional(), rich: rich.optional(), plan: z.boolean().optional(),
});
const closePlan = z.object({
  planState: z.enum(["confirmed", "queued", "running", "finished", "failed", "cancelled", "expired", "needs_info"]),
  roomId: chatId, threadId: chatId,
});
export const replyCallback = z.union([
  update.extend(envelope).strict(), closePlan.extend(envelope).strict(),
]);
export type Rich = z.infer<typeof rich>;
export type Reply = (z.infer<typeof update> & { planState?: never }) | z.infer<typeof closePlan>;

export const threadCallback = z.object({
  nonce: z.uuid(), roomId: chatId, threadId: chatId, limit: z.int().min(1).max(100),
});
export const fileCallback = threadCallback.omit({ limit: true }).extend({
  messageId: chatId, fileId: chatId, offset: z.int().nonnegative(), length: z.int().positive(),
});
export const threadProbe = threadCallback.pick({ nonce: true });
export type ThreadRead = Omit<z.infer<typeof threadCallback>, "nonce">;
export type FileRead = Omit<z.infer<typeof fileCallback>, "nonce">;

/** A room id, room name or `#name` selector for a listed room (ADR 0053). */
export const roomSelector = z.string().regex(/^#?[A-Za-z0-9._-]{1,127}$/);
export const roomSearchTerm = z.string().min(1).max(100);
export const roomAuthor = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
export const roomSince = z.iso.datetime();

/**
 * The rooms a seat may read now (decision 535): the engine sets it on every seat rooms callback from that callback's
 * own live read of the seat's record (the record's rooms inside the operator's), never from the model or a remembered
 * read. The app reads `sourceRoom` only when it resolves to one of these. A team's callback carries none.
 */
export const roomAllowedRooms = z.array(chatId).min(1).max(256);

export const roomReadInput = z.strictObject({
  mode: z.literal("read"),
  sourceRoom: roomSelector,
  limit: z.int().min(1).max(20),
  maxMessages: z.int().min(1).max(5000),
  aroundMessageId: chatId.optional(),
  allowedRooms: roomAllowedRooms.optional(),
});

export const roomSearchInput = z.strictObject({
  mode: z.literal("search"),
  sourceRoom: roomSelector,
  terms: z.array(roomSearchTerm).min(1).max(5),
  limit: z.int().min(1).max(20),
  maxMessages: z.int().min(1).max(5000),
  author: roomAuthor.optional(),
  since: roomSince.optional(),
  allowedRooms: roomAllowedRooms.optional(),
});

export const roomCallbackInput = z.discriminatedUnion("mode", [roomReadInput, roomSearchInput]);
export type RoomCallbackInput = z.infer<typeof roomCallbackInput>;
export type RoomCallbackRequest = RoomCallbackInput & { roomId: string };
