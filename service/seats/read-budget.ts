import { strictWhole } from "../token-agent/places.ts";
import { SeatTransportError } from "./transport.ts";

// How the engine paces its reads of the workspace's ai-agents.engine routes.
// Rocket.Chat limits each engine user to a number of reads a minute across
// those routes and answers 429 with Retry-After past it. One backoff serves
// every reader (grant-join.ts, definitions-upload.ts), and the token runner's
// page reads (token-agent/page-source.ts heads and records,
// token-agent/token-claim.ts claim listings) share one budget: at most
// `readsPerMinute` in any 60 seconds, and one pause for all of them once any
// read is answered 429. The pause logs `page-source-reads-paused` once when
// it starts; a 429 that lands during it only extends it.

/**
 * Per-seat backoff after a read whose transport failed with no decision (a timeout, a connection error, an HTTP
 * status that decides nothing): 5, 10, 20, then every 60 seconds, and at least the server's `Retry-After` on a 429.
 */
export const SEAT_READ_BACKOFF_MS: readonly number[] = Object.freeze([5_000, 10_000, 20_000, 60_000]);
const MAX_PAUSE_MS = 600_000;
const WINDOW_MS = 60_000;

/** The wait after `failures` failures in a row: the backoff's step, or the server's Retry-After when longer (600 s at most). */
export function backoffDelayMs(failures: number, retryAfterMs = 0): number {
  const step = SEAT_READ_BACKOFF_MS[Math.min(Math.max(failures, 1), SEAT_READ_BACKOFF_MS.length) - 1] ?? 60_000;
  return Math.max(step, Math.min(Math.max(retryAfterMs, 0), MAX_PAUSE_MS));
}

/** A read the workspace refused for its rate limit (`source-http-429`, `http-429`). */
export const rateLimited = (error: unknown): error is SeatTransportError => error instanceof SeatTransportError && /(^|-)http-429$/.test(error.code);

/**
 * TOKEN_AGENT_PAGE_READS_PER_MINUTE: whole reads a minute, 6 to 180, 60 when unset or empty.
 * An empty string used to be refused (`Number("") === 0`); it now uses the default, like the other whole-number settings.
 */
export function pageReadsPerMinute(raw: string | undefined): number {
  return strictWhole(raw, "TOKEN_AGENT_PAGE_READS_PER_MINUTE", 6, 180, 60);
}

/**
 * Who asks: `priority` for a new, reloaded or hinted agent and the startup read, `claims` for the claim listing,
 * `sweep` for the slow background read that heals a missed hint. A sweep read leaves a quarter of the minute free.
 */
export type PageReadLane = "priority" | "claims" | "sweep";
/** The read a 429 answered, as `page-source-reads-paused` names it. */
export type PageRead = "head" | "record" | "claims";

export interface PageReadBudget {
  readonly readsPerMinute: number;
  /** How often the claim listing and the sweep go when nothing else asks: claims take at most a fifth of the minute. */
  readonly pace: { readonly claimsMs: number; readonly sweepMs: number };
  /** Milliseconds until a read in this lane may go: 0 now, or until the pause ends or the window has room. */
  waitMs(lane: PageReadLane): number;
  /** Waits for room and takes one read; false, with nothing taken, once `signal` aborts. */
  acquire(lane: PageReadLane, signal?: AbortSignal): Promise<boolean>;
  /** A 429: every lane pauses until Retry-After has passed, or the backoff's next step when it gave none. */
  paused(read: PageRead, retryAfterSeconds?: number): void;
  /** A read the workspace answered: the next pause without Retry-After starts again at the backoff's first step. */
  answered(): void;
}

export function createPageReadBudget(options: { readsPerMinute: number; log: (line: Record<string, unknown>) => void }): PageReadBudget {
  const limit = options.readsPerMinute;
  const sweepCeiling = Math.max(1, limit - Math.ceil(limit / 4));
  const taken: number[] = [];
  let pausedUntil = 0;
  let episodes = 0;
  const waitMs = (lane: PageReadLane): number => {
    const now = Date.now();
    if (now < pausedUntil) return pausedUntil - now;
    while (taken.length > 0 && (taken[0] ?? 0) <= now - WINDOW_MS) taken.shift();
    const ceiling = lane === "sweep" ? sweepCeiling : limit;
    // Room once enough of the oldest reads have left the window.
    return taken.length < ceiling ? 0 : Math.max(1, (taken[taken.length - ceiling] ?? now) + WINDOW_MS - now);
  };
  const rest = (ms: number, signal: AbortSignal | undefined) => new Promise<boolean>((resolve) => {
    const done = (ok: boolean) => (): void => { clearTimeout(timer); signal?.removeEventListener("abort", stop); resolve(ok); };
    const stop = done(false);
    const timer = setTimeout(done(true), ms);
    signal?.addEventListener("abort", stop);
  });
  return {
    readsPerMinute: limit,
    pace: {
      claimsMs: Math.max(5_000, Math.ceil(WINDOW_MS / Math.max(1, Math.floor(limit / 5)))),
      sweepMs: Math.max(1_000, Math.ceil(WINDOW_MS / Math.max(1, Math.floor(limit / 2)))),
    },
    waitMs,
    async acquire(lane, signal) {
      for (;;) {
        if (signal?.aborted === true) return false;
        const wait = waitMs(lane);
        if (wait === 0) { taken.push(Date.now()); return true; }
        if (!await rest(wait, signal)) return false;
      }
    },
    paused(read, retryAfterSeconds) {
      const now = Date.now();
      const fresh = now >= pausedUntil;
      if (fresh) episodes += 1;
      const ms = retryAfterSeconds === undefined ? backoffDelayMs(episodes) : Math.min(Math.max(retryAfterSeconds * 1000, 1_000), MAX_PAUSE_MS);
      pausedUntil = Math.max(pausedUntil, now + ms);
      if (fresh) options.log({ event: "page-source-reads-paused", read, seconds: Math.ceil((pausedUntil - now) / 1000) });
    },
    answered() { episodes = 0; },
  };
}
