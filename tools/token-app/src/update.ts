import { HttpStatusCode, type ILogger, type IMessageBuilder, type IModify, type IRead } from "@rocket.chat/apps-engine/definition/accessors";
import type { IApiEndpoint } from "@rocket.chat/apps-engine/definition/api";
import { isBot } from "./notify.ts";
import { agentPattern, idPattern, lessonUndoBlockId, retryBlockId } from "./relay.ts";
import { answer, maxNonces, signedEndpoint, ttlMs } from "./signed-endpoint.ts";

// POST /update: the one thing the engine asks of the relay, replacing the
// text and blocks of a token agent's own answer while it works and when it is
// done (service/token-agent/relay-update.ts). Rocket.Chat's REST cannot change
// a message's blocks; an app can. The request must carry the relay secret's
// signature and a fresh timestamp, and a nonce taken once. The message must be
// written by the bot user the signed body names, and that user must hold the
// bot role, in the named room and thread. Only its text and blocks change, URLs unparsed: never
// its author, room or thread. The route creates nothing, reads no room or
// history, and answers with a fixed word, never message content.

// A block field that loads a remote image, or an image block: never accepted, whatever the engine sends.
const forbiddenImageKeys = new Set(["image_url", "imageUrl", "thumb_url", "author_icon", "hero_image", "icon"]);

/** True when any nested block or object is an image or carries a remote-image field. */
function hasForbiddenImage(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item: unknown) => hasForbiddenImage(item));
  if (typeof value !== "object" || value === null) return false;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (forbiddenImageKeys.has(key) || (key === "type" && nested === "image")) return true;
    if (hasForbiddenImage(nested)) return true;
  }
  return false;
}

interface Update { seq: number; final?: boolean; agentId: string; botUserId: string; messageId: string; roomId: string; threadId?: string; msg: string; blocks: Record<string, unknown>[] }

/** The body, exactly these fields and nothing else, or undefined. */
function shape(body: Record<string, unknown>): Update | undefined {
  const keys = Object.keys(body);
  if (keys.some((key) => !["nonce", "seq", "final", "agentId", "botUserId", "messageId", "roomId", "threadId", "msg", "blocks"].includes(key))) return undefined;
  const { seq, final, agentId, botUserId, messageId, roomId, threadId, msg, blocks } = body;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return undefined;
  if (final !== undefined && typeof final !== "boolean") return undefined;
  if (typeof agentId !== "string" || !agentPattern.test(agentId) || typeof botUserId !== "string" || !idPattern.test(botUserId)) return undefined;
  if (typeof messageId !== "string" || !idPattern.test(messageId) || typeof roomId !== "string" || !idPattern.test(roomId)) return undefined;
  if (threadId !== undefined && (typeof threadId !== "string" || !idPattern.test(threadId))) return undefined;
  if (typeof msg !== "string" || !Array.isArray(blocks) || blocks.length > 50 || blocks.some((block) => typeof block !== "object" || block === null || Array.isArray(block))) return undefined;
  if (hasForbiddenImage(blocks)) return undefined;
  return { seq, ...(final === undefined ? {} : { final }), agentId, botUserId, messageId, roomId, ...(threadId === undefined ? {} : { threadId }), msg, blocks: blocks as Record<string, unknown>[] };
}

const perMessageLock = new Map<string, Promise<void>>();

/** Serializes mutations of one message so concurrent updates and Retry cleanup never interleave. */
async function withMessageLock<T>(messageId: string, work: () => Promise<T>): Promise<T> {
  const previous = perMessageLock.get(messageId) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  perMessageLock.set(messageId, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (perMessageLock.get(messageId) === tail) perMessageLock.delete(messageId);
  }
}

const idOf = (value: unknown): unknown => typeof value === "object" && value !== null ? (value as { id?: unknown }).id : undefined;

/** The answer message as a builder, when that bot wrote it, in that room and thread; otherwise why not. */
async function ownAnswer(read: IRead, modify: IModify, messageId: string, botUserId: string, roomId: string, threadId: string | undefined | null): Promise<IMessageBuilder | "no-app-user" | "unknown-message" | "author" | "room" | "thread"> {
  const appUser = await read.getUserReader().getAppUser();
  if (appUser === undefined) return "no-app-user";
  let builder: IMessageBuilder;
  try { builder = await modify.getUpdater().message(messageId, appUser); } catch { return "unknown-message"; }
  if (!isBot(builder.getSender(), botUserId)) return "author";
  if (idOf(builder.getRoom()) !== roomId) return "room";
  // Outside a thread the stored thread id is absent; null stands for "do not check" (a click names no thread).
  const thread: unknown = builder.getThreadId();
  if (threadId !== null && (typeof thread === "string" && thread !== "" ? thread : undefined) !== threadId) return "thread";
  return builder;
}

/** The POST /update endpoint, with its replay cache and per-message ordering table within twice the signature's skew. */
export function updateEndpoint(logger: () => ILogger): IApiEndpoint {
  const latest = new Map<string, { seq: number; final: boolean; at: number }>();
  return signedEndpoint("update", logger, 128 * 1024, shape, async (update, read, refused, modify) => {
    return withMessageLock(update.messageId, async () => {
      const prev = latest.get(update.messageId);
      if (prev !== undefined && (prev.final || update.seq <= prev.seq)) return refused(HttpStatusCode.CONFLICT, "stale");
      const builder = await ownAnswer(read, modify, update.messageId, update.botUserId, update.roomId, update.threadId);
      if (typeof builder === "string") return refused(builder === "unknown-message" ? HttpStatusCode.NOT_FOUND : HttpStatusCode.FORBIDDEN, builder);
      builder.setText(update.msg);
      builder.setBlocks(update.blocks as never);
      builder.setParseUrls(false);
      await modify.getUpdater().finish(builder);
      const now = Date.now();
      if (!latest.has(update.messageId) && latest.size >= maxNonces) {
        for (const [id, entry] of latest) if (now - entry.at > ttlMs) latest.delete(id);
        if (latest.size >= maxNonces) {
          const oldest = latest.keys().next().value;
          if (oldest !== undefined) latest.delete(oldest);
        }
      }
      latest.delete(update.messageId);
      latest.set(update.messageId, { seq: update.seq, final: update.final === true, at: now });
      return answer(HttpStatusCode.OK, { updated: true });
    });
  }, (update, now) => {
    for (const [id, entry] of latest) if (now - entry.at > ttlMs) latest.delete(id);
    return !latest.has(update.messageId) && latest.size >= maxNonces;
  });
}

/** Edits one bot answer's blocks under its per-message lock, returning true when `transform` changed them. */
function editOwnBlocks(
  read: IRead,
  modify: IModify,
  messageId: string,
  botUserId: string,
  roomId: string,
  transform: (blocks: unknown[]) => unknown[] | undefined,
): Promise<boolean> {
  return withMessageLock(messageId, async () => {
    const builder = await ownAnswer(read, modify, messageId, botUserId, roomId, null);
    if (typeof builder === "string") return false;
    const next = transform(builder.getBlocks());
    if (next === undefined) return false;
    builder.setBlocks(next as never);
    builder.setParseUrls(false);
    await modify.getUpdater().finish(builder);
    return true;
  });
}

/** Drops the Retry row from an answer once its click is taken; the answer, its steps, footer and thumbs stay. */
export function stripRetry(read: IRead, modify: IModify, messageId: string, botUserId: string, roomId: string): Promise<boolean> {
  return editOwnBlocks(read, modify, messageId, botUserId, roomId, (blocks) => {
    const kept = blocks.filter((block) => !((block as { type?: unknown }).type === "actions" && (block as { blockId?: unknown }).blockId === retryBlockId));
    return kept.length === blocks.length ? undefined : kept;
  });
}

/** Drops the Undo button after a channel lesson is undone and updates its note line in place (ADR 0084). */
export function stripLessonUndo(read: IRead, modify: IModify, messageId: string, botUserId: string, roomId: string): Promise<boolean> {
  return editOwnBlocks(read, modify, messageId, botUserId, roomId, (blocks) => {
    let changed = false;
    const textId = `${lessonUndoBlockId}-text`;
    const next: unknown[] = [];
    for (const block of blocks) {
      const record = block as { type?: unknown; blockId?: unknown };
      if (record.type === "actions" && record.blockId === lessonUndoBlockId) { changed = true; continue; }
      if (record.type === "context" && record.blockId === textId) {
        changed = true;
        next.push({ type: "context", blockId: textId, elements: [{ type: "mrkdwn", text: "Undone. Removed from this channel's lessons." }] });
        continue;
      }
      next.push(block);
    }
    return changed ? next : undefined;
  });
}

/**
 * Retries `stripLessonUndo` after transient message-updater failures so an already-deleted channel lesson's Undo
 * button converges without another click. Returns true once updated (or already clean), false if every attempt threw.
 */
export async function retryStripLessonUndo(
  read: IRead,
  modify: IModify,
  messageId: string,
  botUserId: string,
  roomId: string,
  delaysMs: readonly number[] = [50, 200],
): Promise<boolean> {
  for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
    try {
      await stripLessonUndo(read, modify, messageId, botUserId, roomId);
      return true;
    } catch {
      const wait = delaysMs[attempt];
      if (wait === undefined) return false;
      if (wait > 0) await new Promise<void>((resolve) => { setTimeout(resolve, wait); });
    }
  }
  return false;
}
