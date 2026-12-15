import { randomBytes } from "node:crypto";
import { replyCallback } from "../contract/callbacks.ts";
import type { LiveHooks } from "../run.ts";
import { signatureHeader, timestampHeader, verify } from "../signing.ts";
import type { Fetch } from "../tools/http.ts";
import { closedCard } from "./approval-blocks.ts";
import { turnScope } from "./authority.ts";
import { liveSurface, type SurfaceOptions, type Wrote } from "./live-message.ts";

// The engine's answer loop (service/run.ts) sends each progress status and its
// final reply as a signed POST to `<appUrl>/reply`, which the Rocket.Chat app
// answers by editing its placeholder (ADR 0028). For a token agent there is no
// app in between: this sink is that endpoint, in process, and hands each reply
// to the answer's live message (live-message.ts), which also takes run.ts's
// live steps and checked draft. run.ts, its checks (checkAnswer, ADR 0029 and
// 0037), its layout and its retries stay exactly as they are. A reply not
// signed by this turn's sink, or for another answer, is refused; after a stop
// or once the answer is delivered, nothing more reaches the room.

export const replyAppUrl = "http://token-agent.invalid";

export interface TurnSink {
  /** The RunDeps fields run.ts posts its replies with, and its live hooks. */
  appUrl: string;
  secret: string;
  fetch: Fetch;
  live: LiveHooks;
  /** Shows a paused run's approval card in place, leaving the message open for the decision (live-message.ts). */
  paused: ReturnType<typeof liveSurface>["paused"];
  /** What the answer did, for the turn's closing log line. */
  counts(): { edits: number; skipped: number; held: number; fallback: boolean };
  /** Settles once every write the answer queued has ended. */
  settled(): Promise<void>;
  /** The acknowledged final message, including a new message sent on fallback. */
  delivered(): { id: string; msg: string } | undefined;
}

const json = (status: number, body: Record<string, unknown> = {}): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const statuses: Record<Wrote, number> = { ok: 200, stopped: 409, "token-refused": 401, failed: 502 };

export function turnSink(options: SurfaceOptions): TurnSink {
  const secret = randomBytes(32).toString("hex");
  const surface = liveSurface(options);
  // A paused answer takes no further reply and is not delivered: its card waits for the decision.
  let closed = false, finished = false, paused = false;
  const fetchImpl: Fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    const headers = new Headers(init?.headers);
    if (url !== `${replyAppUrl}/reply` || !verify(secret, headers.get(signatureHeader) ?? undefined, headers.get(timestampHeader) ?? undefined, body)) return json(401, { error: "unsigned" });
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { return json(400, { error: "not JSON" }); }
    const checked = replyCallback.safeParse(parsed);
    if (!checked.success || checked.data.replyId !== options.replyId || "planState" in checked.data) return json(400, { error: "not a reply to this turn" });
    const reply = checked.data;
    // After a stop, nothing more reaches the room: a refusal, which run.ts does not retry.
    if (options.signal.aborted || finished || paused) return json(409, { error: "turn stopped" });
    if (reply.done !== true && reply.error === undefined) {
      if (reply.status === undefined) return json(200);
      if (closed) return json(409, { error: "final reply sent" });
      surface.status(reply.status);
      return json(200, { success: true });
    }
    closed = true;
    const turn = turnScope.getStore();
    const notice = turn?.personalDirect && turn.roomId === options.roomId ? turn.personalNotice : undefined;
    const msg = notice === "invalid" ? "Not run. Your sign-in for this connector is no longer valid. Sign in again, then ask once more."
      : notice === "unavailable" ? "This connector is not answering right now. Try again in a moment." : undefined;
    const wrote = msg === undefined ? await surface.final(reply)
      : await surface.paused(() => ({ msg, blocks: closedCard(msg, options.linkHosts), final: true }));
    if (wrote === "ok") finished = true;
    return json(statuses[wrote], wrote === "ok" ? { success: true } : { error: wrote });
  };
  const pause: TurnSink["paused"] = async (card) => { paused = true; return surface.paused(card); };
  return { appUrl: replyAppUrl, secret, fetch: fetchImpl, live: surface.hooks, paused: pause, counts: surface.counts, settled: surface.settled, delivered: () => finished ? surface.finalMessage() : undefined };
}
