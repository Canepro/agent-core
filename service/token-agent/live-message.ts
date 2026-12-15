import { randomUUID } from "node:crypto";
import type { Checked } from "../checks.ts";
import type { Rich } from "../contract/callbacks.ts";
import type { LiveHooks, LiveStep } from "../run.ts";
import { answeredBlocks, answeredText, type Working, workingBlocks, workingText } from "./blocks.ts";
import { maxUpdateBytes, type RelayUpdate, relayUpdateBody } from "./relay-update.ts";
import { type Block, type RocketChatTransport, TokenRefused } from "./transport.ts";

// One answer as one message that changes while it works (blocks.ts draws
// it). Through the relay app (relay-update.ts) the placeholder's steps,
// status, elapsed time and checked draft update in place, then become the
// answer with its sources, footer, thumbs and Retry. Without the relay, or
// once it fails, the same words go through chat.update as plain text. The
// pacing: never two edits closer than flushMs, a heartbeat that moves the
// elapsed time on while a tool or the model is slow, at most maxEdits, and
// the final edit always. Every write goes through one queue, so the final
// one lands last; once the turn's signal aborts, no new write starts.
//
// A draft shows only when it passes the final answer's own checks
// (checkAnswer) with nothing disarmed, removed or unverified: otherwise the
// last clean draft stays until a clean one comes. If the final in-place
// update fails, the answer is posted as a new plain message, so it is never
// lost.
//
// The final update must fit the relay's size limit whole, so before it is
// sent its exact body is measured, at the sequence number it goes with. When
// it does not fit, the sources the run added itself (service/sources.ts) go
// from the end, one at a time, from the text and the blocks alike, until it
// fits or none is left. The model's own sources, the answer, its drafts and
// a weather card are never touched, and no URL is ever cut.

export type Wrote = "ok" | "stopped" | "token-refused" | "failed";

export interface SurfaceOptions {
  transport: RocketChatTransport;
  agentId: string;
  roomId: string;
  /** The placeholder: the bot's own message this answer updates. */
  replyId: string;
  /** The placeholder's thread, where a fallback answer goes too. */
  tmid: string | undefined;
  /** The slash asker's question line, shown above the answer. */
  header: string | undefined;
  /** The relay's signed update; none means plain text all the way. */
  relay: RelayUpdate | undefined;
  /** The relay app's id, which the thumbs and Retry carry; no buttons without one. */
  relayAppId: string | undefined;
  /** The agent's own bot user, which every relay update names. */
  botUserId: string;
  retry: boolean;
  linkHosts: ReadonlySet<string>;
  /** The status shown before the first step. */
  working: string;
  flushMs: number;
  maxEdits: number;
  heartbeatMs?: number | undefined;
  /** The first update's seq less one: 0 for a new answer, the time for a resumed one, so the relay takes it after the card. */
  initialSeq?: number | undefined;
  signal: AbortSignal;
  onTokenRefused(): void;
  /** Called with the pre-assigned message id before a fallback plain-text send so chat-message taint persists first (ADR 0083). */
  onFallbackSend?: ((messageId: string) => Promise<void>) | undefined;
  /** Non-admin room lesson learned on this turn, shown with an Undo button in the final answer (ADR 0084). */
  learnedLesson?: (() => { readonly lessonId: string } | undefined) | undefined;
}

const maxDraft = 4000;
/** A nonce the size of the one relay-update.ts sends: a UUID. */
const sizedNonce = "00000000-0000-0000-0000-000000000000";

export function liveSurface(options: SurfaceOptions) {
  let finalMessage: { id: string; msg: string } | undefined;
  const started = Date.now();
  const steps = new Map<string, LiveStep>();
  const counts = { edits: 0, skipped: 0, held: 0, fallback: false };
  let status = options.working, draft = "", read: (() => Checked) | undefined;
  let lastEditAt = 0, seq = options.initialSeq ?? 0, dirty = false, inFlight = false, closed = false, unsure = false;
  let relayDown = options.relay === undefined;
  // How many of the final reply's last sources the run added itself (run.ts): the only ones a size limit may drop.
  let engineSources = 0;
  let timer: NodeJS.Timeout | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  // Read through a function: a stop can land during any await, which narrowing cannot see.
  const stopped = (): boolean => options.signal.aborted;
  const write = async (work: () => Promise<unknown>): Promise<Wrote> => {
    // A write waiting in the queue when the turn stops never starts, the final one included.
    const run = queue.then(() => stopped() ? Promise.reject(new Error("turn stopped")) : work());
    queue = run.catch(() => undefined);
    try {
      await run;
      return "ok";
    } catch (error) {
      if (stopped()) return "stopped";
      if (error instanceof TokenRefused) { options.onTokenRefused(); return "token-refused"; }
      return "failed";
    }
  };

  /** The newest draft that passed every check, or the last one that did. */
  const cleanDraft = (): string => {
    if (read === undefined) return draft;
    let checked: Checked;
    try { checked = read(); } catch { counts.held += 1; return draft; }
    read = undefined;
    if (checked.linksDisarmed + checked.imagesRemoved + checked.unverified > 0 || checked.text.includes("![")) { counts.held += 1; return draft; }
    draft = checked.text.length > maxDraft ? `${checked.text.slice(0, maxDraft)}…` : checked.text;
    return draft;
  };
  const seconds = (): number => Math.max(1, Math.round((Date.now() - started) / 1000));
  const view = (): Working => {
    const active = [...steps.values()].reverse().find((step) => !step.done);
    return { header: options.header, steps: [...steps.values()], status: active?.title ?? status, seconds: seconds(), draft: cleanDraft() };
  };
  const target = { messageId: options.replyId, roomId: options.roomId, threadId: options.tmid };
  const plain = (text: string) => () => options.transport.update({ roomId: options.roomId, msgId: options.replyId, text });
  const progress = (now: Working) => relayDown ? plain(workingText(now, options.linkHosts))
    : async () => { await options.relay?.({ ...target, seq: ++seq, msg: workingText(now, options.linkHosts), blocks: workingBlocks(now, options.linkHosts) }, options.signal); };

  const kick = (): void => {
    if (closed || stopped() || inFlight || timer !== undefined || !dirty) return;
    const wait = lastEditAt + options.flushMs - Date.now();
    if (wait > 0) { (timer = setTimeout(() => { timer = undefined; kick(); }, wait)).unref(); return; }
    dirty = false;
    if (counts.edits >= options.maxEdits) { counts.skipped += 1; return; }
    counts.edits += 1;
    lastEditAt = Date.now();
    inFlight = true;
    const viaRelay = !relayDown;
    void write(progress(view())).then((wrote) => {
      // Without the relay, an unanswered plain-text edit may still land late; final() checks getMessage and rewrites if needed.
      if (wrote === "failed") { unsure = true; if (viaRelay) relayDown = true; }
    }).finally(() => { inFlight = false; kick(); });
  };
  const changed = (): void => { dirty = true; kick(); };

  /**
   * The final text and blocks for the relay at sequence `at`: whole when they fit maxUpdateBytes, else with
   * the run's own sources dropped from the end, from both, until they fit or none is left.
   */
  const fittedFinal = (done: Parameters<typeof answeredText>[0], at: number): { msg: string; blocks: Block[] } => {
    const drawn = (shown: typeof done) => ({ msg: answeredText(shown, options.linkHosts), blocks: answeredBlocks(shown, options.linkHosts) });
    const whole = drawn(done);
    const rich = done.reply.rich;
    if (rich === undefined || engineSources <= 0) return whole;
    const fits = (update: { msg: string; blocks: Block[] }) => Buffer.byteLength(relayUpdateBody(
      { nonce: sizedNonce, agentId: options.agentId, botUserId: options.botUserId }, { ...target, seq: at, final: true, ...update },
    ), "utf8") <= maxUpdateBytes;
    if (fits(whole)) return whole;
    const own = rich.sources.length - Math.min(engineSources, rich.sources.length);
    let fitted = whole;
    for (let keep = rich.sources.length - own - 1; keep >= 0; keep -= 1) {
      fitted = drawn({ ...done, reply: { ...done.reply, rich: { ...rich, sources: rich.sources.slice(0, own + keep) } } });
      if (fits(fitted)) break;
    }
    return fitted;
  };
  const heartbeat = setInterval(changed, options.heartbeatMs ?? 2500);
  heartbeat.unref();
  const close = (): void => { closed = true; clearInterval(heartbeat); clearTimeout(timer); };
  options.signal.addEventListener("abort", close, { once: true });

  const hooks: LiveHooks = {
    step(step) {
      // Thinking ends when the run first calls a tool or writes.
      const thinking = steps.get("thinking");
      if (step.id !== "thinking" && thinking !== undefined && !thinking.done) steps.set("thinking", { ...thinking, done: true });
      steps.set(step.id, step);
      changed();
    },
    draft(reader) { read = reader; changed(); },
    engineSources(count) { engineSources = count; },
  };

  return {
    hooks,
    finalMessage: () => finalMessage,
    /** A status line from run.ts: shown until a live step names what the run does. */
    status(text: string): void { if (closed) return; status = text; changed(); },
    /** The final reply, in place; through the relay, or a new plain message when it fails, so it is never lost. */
    async final(reply: { text?: string | undefined; error?: string | undefined; rich?: Rich | undefined; done?: boolean | undefined }): Promise<Wrote> {
      close();
      const learnedLesson = options.learnedLesson?.();
      const done = { header: options.header, steps: [...steps.values()], reply, agentId: options.agentId, replyId: options.replyId, appId: options.relayAppId, retry: options.retry, ...(learnedLesson === undefined ? {} : { learnedLesson }) };
      let msg = answeredText(done, options.linkHosts);
      // The placeholder has blocks once the relay is set, so only the relay can show the answer in it, even after a failed edit.
      if (options.relay !== undefined) {
        const relay = options.relay;
        const wrote = await write(() => {
          // Measured here, in the queue, at the sequence number this write takes once every earlier one has settled.
          const at = ++seq;
          const update = fittedFinal(done, at);
          msg = update.msg;
          return relay({ ...target, seq: at, final: true, ...update }, options.signal);
        });
        if (wrote === "ok") finalMessage = { id: options.replyId, msg };
        if (wrote !== "failed") return wrote;
        relayDown = true;
        counts.fallback = true;
        return write(async () => {
          const id = randomUUID().replaceAll("-", "").slice(0, 17);
          await options.onFallbackSend?.(id);
          const sent = await options.transport.send({ id, rid: options.roomId, tmid: options.tmid, msg });
          finalMessage = { id: sent.id, msg };
        });
      }
      finalMessage = { id: options.replyId, msg };
      const wrote = await write(plain(msg));
      if (wrote === "ok" && unsure && !stopped()) {
        const shown = await options.transport.getMessage(options.replyId).catch(() => undefined);
        if (shown?.msg !== msg) return write(plain(msg));
      }
      return wrote;
    },
    /**
     * The run paused on a card: its steps and the card replace the working view, and the message stays open (no final).
     * It reports no engine sources: a paused run sends no final reply. A card that closes for good instead (`final`,
     * such as one cancelled as it was posted) ends the message, at a seq above every earlier write and above the time a
     * resumed turn's first update started from, so it lands last whatever came before it.
     */
    async paused(card: (steps: readonly LiveStep[]) => { msg: string; blocks: Block[]; final?: boolean | undefined }): Promise<Wrote> {
      close();
      const relay = options.relay;
      if (relay === undefined) return "failed";
      return write(() => {
        const { final, ...shown } = card([...steps.values()]);
        if (final !== true) return relay({ ...target, seq: ++seq, ...shown }, options.signal);
        seq = Math.max(seq + 1, Date.now());
        return relay({ ...target, seq, final: true, ...shown }, options.signal);
      });
    },
    counts: () => ({ ...counts }),
    settled: () => queue.then(() => undefined),
  };
}
