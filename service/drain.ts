// The answers a stopping service still owes (docs/operating.md#stopping). On
// SIGTERM or SIGINT the service drains: the question route refuses new
// questions as restarting, /readyz turns false, and every question it already
// admitted ends with its answer or its failure message before the process
// exits, up to the drain deadline. A reproduction run is not counted here: it
// lives in a Mastra workflow in Postgres, and the next start-up sweep takes it
// over (ADR 0034).

/** How long the service may take to close its ports, sweeps and database after the drain, before it exits anyway. */
export const closingMs = 10_000;

export interface DrainResult {
  /** Runs that ended during the drain, their reply sent or given up on. */
  finished: number;
  /** Questions still being admitted or run when the deadline passed. */
  abandoned: number;
  durationMs: number;
}

/**
 * One question's hold on the drain, from before its first database call to
 * the end of its run. `settle` ends it: with the run the question started,
 * which the drain then waits for, or with none when it was refused.
 */
export interface Reservation {
  settle(run: Promise<unknown> | undefined, replyId?: string): void;
}

export interface Drain {
  /** True from the stop signal on: new questions are refused and /readyz answers 503. */
  readonly draining: boolean;
  /** Questions being admitted or run. */
  readonly running: number;
  /**
   * Holds the drain for one question, or undefined once the drain has started, when the question must be refused.
   * Taken synchronously before any await, so admission and the drain's cutoff cannot interleave.
   */
  reserve(): Reservation | undefined;
  /** Starts the drain: resolves once every reservation has settled and its run ended, or at the deadline with the rest abandoned. */
  start(deadlineMs: number): Promise<DrainResult>;
}
