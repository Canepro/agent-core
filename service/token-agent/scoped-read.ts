import type { AskedFiles } from "../run.ts";
import type { ScopedAppRead } from "../tools/rocketchat.ts";
import { fileKind, maxDocumentBytes, maxImageBytes, maxTextFileBytes } from "../tools/files.ts";
import { sourceBusy } from "../tools/source-text.ts";
import { turnScope } from "./authority.ts";
import type { TokenAgent } from "./model.ts";
import type { Refusal } from "./policy.ts";
import { readRoom, stopped } from "./room-read.ts";
import { type RcMessage, RocketChatError, type RocketChatTransport, TokenRefused } from "./transport.ts";

// The thread and file reads of service/tools/rocketchat.ts, served through the
// bot's token instead of the app (its `scopedRead` hook). The tool still takes
// the room from the run's Conversation, set by code, and the access ledger
// still records each read (ADR 0030, ADR 0047). Here the engine's room check
// and the asker's checks run again, fresh, on every read (authority.ts), only
// inside an answer and with its stop signal, and a thread or file must belong to that room:
// with a token, chat.getThreadMessages and the file URLs would serve any
// public channel the bot never joined (spike row 9). A thread longer than one
// page is read page by page, newest first, up to `threadScanCap` replies; past
// that the answer says it is partial, as the app's does. A listed-room read
// or search goes through the room fence of room-read.ts. A message's text and a
// text file come back whole, never cut here: the tool redacts each whole
// before it cuts it (service/tools/source-text.ts).

const filesPerMessage = 10;
const threadPage = 100;
/** The most replies one thread read scans, as the app's fallback scan (rc-app/src/ThreadEndpoint.ts). */
export const threadScanCap = 2000;

const answer = (status: number, body: Record<string, unknown>): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notFound = () => answer(404, { error: "No such thread or file in this room" });

const readableId = /^[A-Za-z0-9_-]{1,64}$/;

/** How long after a question its asker's file-only messages still belong to it. */
export const followOnWindowMs = 60_000;

/**
 * The asker's file-only messages posted right after an ask that carries files: Rocket.Chat's composer posts one file
 * per message, the text and first file together, so an ask without files has none and costs no read. Each is by the same author, in the same room and thread position (the same thread, or both
 * top-level), carries files and no text, and comes within the window; the first message that is not, by anyone but
 * this bot, ends them. This bot's own messages (a DM placeholder) are skipped.
 */
export async function followOns(transport: RocketChatTransport, ask: RcMessage, botId: string): Promise<RcMessage[]> {
  if (ask.files.length === 0) return [];
  const later = (await transport.syncMessages(ask.rid, new Date(ask.ts)))
    .filter((message) => message.rid === ask.rid && message.ts > ask.ts && message.ts <= ask.ts + followOnWindowMs && message.tmid === ask.tmid && message.u._id !== botId)
    .sort((a, b) => (a.ts - b.ts) || a._id.localeCompare(b._id));
  const found: RcMessage[] = [];
  for (const message of later) {
    const joins = message.u._id === ask.u._id && message.t === undefined && message.msg.trim() === "" && message.files.length > 0 && message.editedAt === undefined && message.integration !== true;
    if (!joins) break;
    found.push(message);
  }
  return found;
}

/**
 * The question's files as the model is told of them, for a heard question and its Retry alike, and the only ones a
 * file read takes beyond the thread: the ask's and its follow-ons', at most ten in all, by message, id, name and type,
 * only those a file read can take (a valid id and the message's own download link, so never an image's thumbnail).
 * Undefined when there are none.
 */
export function askedFiles(ask: RcMessage, more: readonly RcMessage[]): AskedFiles | undefined {
  if (!readableId.test(ask._id)) return undefined;
  const messages = [ask, ...more].filter((message) => readableId.test(message._id));
  const readable = messages.flatMap((message) => message.files.filter((file) => readableId.test(file._id) && message.links[file._id] !== undefined)
    .map((file) => ({ messageId: message._id, id: file._id, name: file.name, type: file.type })));
  const files = readable.slice(0, filesPerMessage);
  if (files.length === 0) return undefined;
  return { messageId: ask._id, files, ...(readable.length > filesPerMessage ? { notListed: readable.length - filesPerMessage } : {}) };
}

function shown(message: RcMessage, botId: string) {
  const files = message.files.slice(0, filesPerMessage).map((file) => ({ id: file._id, name: file.name, type: file.type, ...(file.size === undefined ? {} : { size: file.size }) }));
  return {
    id: message._id, author: message.u.username, fromBot: message.u._id === botId, createdAt: new Date(message.ts).toISOString(), text: message.msg,
    ...(files.length === 0 ? {} : { files }), ...(message.files.length > filesPerMessage ? { filesNotListed: message.files.length - filesPerMessage } : {}),
  };
}

/**
 * A thread's replies in its room, page by page newest first up to the cap, once each and oldest first (time, then id,
 * as rc-app/src/ThreadEndpoint.ts sorts them): a reply posted between pages shifts the offsets and repeats one already
 * seen, so a repeat counts once. A page that fails after the first ends it as partial. Whether the thread ended is
 * read from the page's raw size, before parsing or the room filter drop anything; a reply deleted between pages can
 * still be missed, so a whole read is bounded coverage, not a snapshot.
 */
async function threadReplies(transport: RocketChatTransport, threadId: string, roomId: string, rootId: string) {
  const replies = new Map<string, RcMessage>();
  const done = (scanned: number, complete: boolean, stopReason: "complete" | "cap" | "accessor_error") =>
    ({ replies: [...replies.values()].sort((a, b) => (a.ts - b.ts) || a._id.localeCompare(b._id)), scanned, complete, stopReason });
  for (let offset = 0; ; offset += threadPage) {
    let page: { messages: RcMessage[]; raw: number };
    try {
      page = await transport.threadMessages(threadId, threadPage, offset);
    } catch (error) {
      if (offset === 0 || error instanceof TokenRefused) throw error;
      return done(offset, false, "accessor_error");
    }
    for (const message of page.messages) if (message.rid === roomId && message._id !== rootId && !replies.has(message._id)) replies.set(message._id, message);
    if (page.raw < threadPage) return done(offset + page.raw, true, "complete");
    if (offset + threadPage >= threadScanCap) return done(offset + threadPage, false, "cap");
  }
}

export interface ScopedReadOptions {
  transport: RocketChatTransport;
  botId: string;
  /** The engine's room and asker check now (presence.readAllowed). */
  allowed(roomId: string): Promise<Refusal | undefined>;
  /** The agent's record now: a room read names only its rooms. */
  roomCeiling?: (() => readonly string[] | undefined) | undefined;
  agent(): TokenAgent;
  /** The workspace's web host, for a room message's permalink; none leaves permalinks out. */
  webHost?: string | undefined;
  /** The Rocket.Chat versions a room read is verified on (room-read.ts); the built-in list when unset. */
  verifiedVersions?: readonly string[] | undefined;
  /** The 401 stop. */
  onTokenRefused(): void;
}

/** The scoped reader of the thread, file and room reads. An answer that stops meanwhile gets its stop thrown, never a
 * 200 with partial coverage or a 502: the tool call ends with the answer. */
export function tokenScopedRead(options: ScopedReadOptions): ScopedAppRead {
  const serve = scopedRead(options);
  return async (...args) => {
    const signal = turnScope.getStore()?.signal;
    let response: Response;
    try { response = await serve(...args); }
    catch (error) { stopped(signal); throw error; }
    stopped(signal);
    return response;
  };
}

function scopedRead(options: ScopedReadOptions): ScopedAppRead {
  return async (...args) => {
    const [path, request] = args;
    try {
      const refusal = await options.allowed(request.roomId);
      if (refusal !== undefined) return answer(403, { error: "This room is outside where the agent works" });
      // allowed() refuses outside an answer, so the answer's signal is always there; a stop ends the read's calls.
      const signal = turnScope.getStore()?.signal;
      const transport = signal === undefined ? options.transport : options.transport.withSignal(signal);
      if (path === "rooms") return answer(200, await readRoom({ transport, roomCeiling: options.roomCeiling, botId: options.botId, agent: options.agent(), webHost: options.webHost, signal, verifiedVersions: options.verifiedVersions }, request));
      const root = await transport.getMessage(request.threadId);
      if (root?.rid !== request.roomId) return notFound();
      if (path === "thread") {
        const read = await threadReplies(transport, request.threadId, request.roomId, root._id);
        const all = [root, ...read.replies];
        const messages = all.slice(-request.limit).map((message) => shown(message, options.botId));
        const coverage = { complete: read.complete, stopReason: read.stopReason, path: "thread", scanned: read.scanned };
        const base = { roomId: request.roomId, threadId: request.threadId };
        return answer(200, read.complete ? { ...base, total: all.length, coverage, messages } : { ...base, observedTotal: all.length, partial: true, coverage, messages });
      }
      const { messageId, fileId } = request;
      const message = messageId === root._id ? root : await transport.getMessage(messageId);
      const file = message?.files.find((candidate) => candidate._id === fileId);
      const link = message?.links[fileId];
      if (message?.rid !== request.roomId || file === undefined || link === undefined) return notFound();
      // Beyond the root's thread, only a follow-on the asked question listed, never one of another message.
      const scope = turnScope.getStore();
      if (message._id !== root._id && message.tmid !== root._id && !(root._id === scope?.askedId && scope.askedMessages?.includes(message._id) === true)) return notFound();
      const meta = { name: file.name, type: file.type, size: file.size ?? 0 };
      const kind = fileKind(file.name);
      if (kind === undefined) return answer(415, { error: "This file's type is refused.", ...meta });
      const limit = kind === "image" ? maxImageBytes : kind === "document" ? maxDocumentBytes : maxTextFileBytes;
      if (meta.size > limit) return answer(413, { error: "The file is larger than a file read takes.", ...meta });
      const bytes = await transport.download(link, limit, fileId);
      // Every file comes back whole. A text file whose bytes differ from its listed size did not arrive whole, and is
      // refused rather than redacted as if it were.
      if (kind === "text" && file.size !== undefined && bytes.byteLength !== file.size) return answer(502, { error: "The file did not arrive whole.", ...meta });
      return answer(200, { ...meta, size: bytes.byteLength, offset: 0, data: Buffer.from(bytes).toString("base64") });
    } catch (error) {
      if (error instanceof TokenRefused) {
        options.onTokenRefused();
        return answer(401, { error: "The agent's token was refused" });
      }
      // A large message a room search had to redact while the heavy slot's queue was full: the read is busy, not failed.
      if (error instanceof Error && error.message === sourceBusy) return answer(503, { error: sourceBusy });
      // A file that grew past its cap while it streamed stops at the cap, whatever its listed size said.
      if (error instanceof RocketChatError && error.code === "file-too-large") return answer(413, { error: "The file is larger than a file read takes." });
      return answer(502, { error: "Rocket.Chat did not answer the read" });
    }
  };
}
