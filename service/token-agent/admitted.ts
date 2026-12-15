import type { PresenceStore } from "./state.ts";

// Durable admitted-question proof for one token agent's presence (presence.ts).
// Hydrates from the store at startup, coalesces writes with bounded backoff on
// transient failures, flips `seen` and fires `onAdmitted` only after the store
// commit resolves, and flushes any pending write into the lifecycle drain on
// close.

export interface AdmittedTracker {
  /** Hydrates `seen` from the store when the presence starts. */
  hydrate(): Promise<void>;
  /** Records a completed real answer; coalesces and retries with bounded backoff on failure. */
  note(): Promise<void>;
  /** Cancels any pending retry timer and flushes an uncommitted write before shutdown drain. */
  flush(): void;
  /** Whether a real answer has been durably recorded for this presence. */
  readonly seen: boolean;
}

export interface AdmittedDeps {
  agentId: string;
  store: Pick<PresenceStore, "admittedQuestionSeen" | "noteAdmittedQuestion">;
  persist: (write: Promise<void>) => void;
  isStopped: () => boolean;
  backoff: (attempt: number) => number;
  log: (line: Record<string, unknown>) => void;
  onAdmitted?: (() => void) | undefined;
}

export function createAdmitted(deps: AdmittedDeps): AdmittedTracker {
  const { agentId, store, persist, isStopped, backoff, log, onAdmitted } = deps;
  let seen = false, pending = false, writing = false;
  let retry: NodeJS.Timeout | undefined;
  const clearRetry = (): void => { clearTimeout(retry); retry = undefined; };
  const write = (attempt: number): Promise<void> => {
    if (seen || !pending || writing) return Promise.resolve();
    clearRetry();
    writing = true;
    const done = store.noteAdmittedQuestion(agentId).then(() => {
      writing = false; pending = false; clearRetry();
      if (!seen) { seen = true; if (!isStopped()) onAdmitted?.(); }
    }, (error: unknown) => {
      writing = false;
      log({ event: "token-agent-admitted-state-failed", agentId, error: error instanceof Error ? error.name : "unknown" });
      if (!isStopped()) { clearRetry(); (retry = setTimeout(() => { retry = undefined; void write(attempt + 1); }, backoff(attempt))).unref(); }
    });
    persist(done);
    return done;
  };
  return {
    async hydrate() {
      seen = await store.admittedQuestionSeen(agentId);
    },
    note() {
      if (isStopped() || seen) return Promise.resolve();
      pending = true;
      return write(0);
    },
    flush() {
      clearRetry();
      if (pending && !writing) void write(0);
    },
    get seen() { return seen; },
  };
}
