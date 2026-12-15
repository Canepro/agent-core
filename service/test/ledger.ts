import { RequestContext } from "@mastra/core/request-context";
import { type Actor, type Entry, type Ledger, ledgered, type Query } from "../ledger.ts";
import { type Conversation, conversationKey } from "../tools/rocketchat.ts";

// Test support for the access ledger (ADR 0047): a ledger in memory, with
// the same reads as the Postgres one, and the request context of a synthetic
// asker. Every id and name here is synthetic.

export interface MemoryLedger extends Ledger { rows: Entry[] }

/** A ledger in memory. `failing` makes every write throw, as a database that is down does. */
export function memoryLedger(options: { failing?: boolean } = {}): MemoryLedger {
  const rows: Entry[] = [];
  return {
    rows,
    write(entries) {
      if (options.failing === true) return Promise.reject(new Error("synthetic ledger failure"));
      rows.push(...entries);
      return Promise.resolve();
    },
    find(query: Query) {
      return Promise.resolve(rows.filter((row) => (query.record === undefined || (row.system === query.record.system && row.recordId === query.record.id && (query.record.type === undefined || row.recordType === query.record.type)))
        && (query.username === undefined || row.username.toLowerCase() === query.username.toLowerCase())
        && (query.from === undefined || row.at >= query.from) && (query.to === undefined || row.at < query.to)).reverse().slice(0, query.limit));
    },
    sweep() { return Promise.resolve(0); },
  };
}

export const asker: Required<Pick<Conversation, "roomId" | "threadId" | "replyId" | "userId" | "username">> = { roomId: "room1", threadId: "thread1", replyId: "reply1", userId: "user-asker-1", username: "asker.one" };

/** A request context whose conversation names the synthetic asker, with any extra keys. */
export function askedBy(conversation: Partial<Conversation> = {}, extra: Record<string, unknown> = {}): RequestContext {
  const requestContext = new RequestContext();
  requestContext.set(conversationKey, { ...asker, ...conversation } satisfies Conversation);
  for (const [key, value] of Object.entries(extra)) requestContext.set(key, value);
  return requestContext;
}

/** The access teamTools takes: a memory ledger and a log that keeps its lines. */
export function testAccess(ledger: Ledger = memoryLedger()): { ledger: Ledger; log: (line: Record<string, unknown>) => void; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  return { ledger, log: (line) => { lines.push(line); }, lines };
}

/** The synthetic asker as the ledger's actor. */
export const askerActor: Actor = { userId: asker.userId, username: asker.username, via: "asker", roomId: asker.roomId, threadId: asker.threadId };

/**
 * Runs `work` as one tool call for the synthetic asker, as teamTools runs a
 * tool, for a test that calls a tool module or a client directly.
 */
export function inToolCall<T>(work: () => Promise<T>, ledger: Ledger = memoryLedger(), tool = "test_call"): Promise<T> {
  return ledgered(tool, () => work(), ledger, () => askerActor, () => undefined)(undefined, undefined) as Promise<T>;
}
