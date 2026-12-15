import { randomUUID } from "node:crypto";
import type { Fetch } from "../tools/http.ts";
import type { Block } from "./transport.ts";

// The engine's one call into the relay app (tools/token-app/src/update.ts):
// replace the text and blocks of one of an agent's own answer messages.
// Rocket.Chat's REST chat.update cannot change blocks, and keeps the old ones
// over a new text, so only an app can update an answer's live steps in
// place. The body is signed with the relay secret (service/signing.ts) and
// carries a nonce the app takes once, a per-message monotonic seq, and
// final: true on the terminal answer, and names the agent's bot user; the app
// serializes updates per message, checks that the message is that bot's own,
// that its author holds the bot role, and that it is in the room and thread
// named here, and changes only its text and blocks. The body never goes
// anywhere else.

/** The update for one answer message; `threadId` is the message's own thread, or none. */
export interface Update { seq: number; final?: boolean | undefined; messageId: string; roomId: string; threadId?: string | undefined; msg: string; blocks: Block[] }
export type RelayUpdate = (update: Update, signal: AbortSignal) => Promise<void>;

/** The relay's answer when it does not apply an update: its status only. */
class RelayRefused extends Error {
  readonly status: number;
  constructor(status: number) { super(`relay-update-${String(status)}`); this.name = "RelayRefused"; this.status = status; }
}

/** The relay app's own limit on an update body, in UTF-8 bytes; a bigger one is not sent, and the answer falls back to plain text. */
export const maxUpdateBytes = 128 * 1024;

/** What every update body carries besides the update: its one-time nonce, the agent and the agent's bot user. */
export interface UpdateEnvelope { nonce: string; agentId: string; botUserId: string }

/** The signed JSON body of one update, exactly as it is sent, so its size can be measured before it is. */
export function relayUpdateBody(envelope: UpdateEnvelope, update: Update): string {
  return JSON.stringify({ nonce: envelope.nonce, seq: update.seq, ...(update.final === undefined ? {} : { final: update.final }), agentId: envelope.agentId, botUserId: envelope.botUserId, messageId: update.messageId, roomId: update.roomId, ...(update.threadId === undefined ? {} : { threadId: update.threadId }), msg: update.msg, blocks: update.blocks });
}

/** Posts signed updates for one agent to the relay's POST /update; any answer but 200 is a RelayRefused. */
export function relayUpdater(options: { url: string; agentId: string; botUserId: string; sign(body: string): Record<string, string>; fetch: Fetch }): RelayUpdate {
  if (!/^https?:\/\/[^/]+\/.+/.test(options.url)) throw new Error("token-agent-relay-update-url-invalid");
  return async (update, signal) => {
    const body = relayUpdateBody({ nonce: randomUUID(), agentId: options.agentId, botUserId: options.botUserId }, update);
    if (Buffer.byteLength(body, "utf8") > maxUpdateBytes) throw new RelayRefused(413);
    const response = await options.fetch(options.url, { method: "POST", headers: options.sign(body), body, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    await response.body?.cancel();
    if (response.status !== 200) throw new RelayRefused(response.status);
  };
}
