// The end of one presence (presence.ts), in the order that keeps its
// promises: a stop moves the agent to a new generation, so work that was
// waiting when it landed sees the change and starts nothing more; it aborts
// every running answer; it waits a bounded time for the answers and their
// REST writes to end, then without a bound for the token state being
// stored; only then does it give up the lock and settle `finished`.

export interface Lifecycle {
  /** A check for work that started now: true once a stop has landed since. */
  epoch(): () => boolean;
  /** Counts work a stop waits for. */
  track: <T>(work: Promise<T>) => Promise<T>;
  /** Each running answer's controller, aborted by a stop. */
  readonly running: Set<AbortController>;
  /** The lock the presence holds, released once at the end. */
  hold(lock: { release(): Promise<void> }): void;
  /** A durable write the end must wait for, such as needs-token. */
  persist(write: Promise<void>): void;
  /** Stops at once; the drain, the release and `finished` follow. False when already stopped. */
  end(): boolean;
  /** Ends without having started anything: nothing to drain or release. */
  never(): void;
  readonly stopped: boolean;
  /** Work still counted: after `finished`, more than none means the bounded drain ended with work in flight. */
  readonly working: number;
  readonly finished: Promise<void>;
}

export function createLifecycle(drainMs = 15_000): Lifecycle {
  let generation = 0;
  let stopped = false;
  let held: { release(): Promise<void> } | undefined;
  let persisting: Promise<void> = Promise.resolve();
  const inflight = new Set<Promise<unknown>>();
  const running = new Set<AbortController>();
  let done: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => { done = resolve; });
  // Once only: a stop that lands while the lock is being taken releases it when it arrives (hold()).
  const release = async (): Promise<void> => {
    const lock = held;
    held = undefined;
    await lock?.release();
  };
  const drain = async (): Promise<void> => {
    const deadline = Date.now() + drainMs;
    while (inflight.size > 0 && Date.now() < deadline) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled([...inflight]), new Promise((resolve) => { timer = setTimeout(resolve, deadline - Date.now()); })]);
      clearTimeout(timer);
    }
    await persisting;
  };
  return {
    epoch() {
      const at = generation;
      return () => generation !== at;
    },
    track(work) {
      inflight.add(work);
      void work.catch(() => undefined).finally(() => { inflight.delete(work); });
      return work;
    },
    running,
    hold(lock) {
      held = lock;
      if (stopped) void release().catch(() => undefined);
    },
    persist(write) { const prev = persisting; persisting = Promise.allSettled([prev, write]).then(() => undefined); },
    end() {
      if (stopped) return false;
      stopped = true;
      generation += 1;
      for (const controller of running) controller.abort();
      void drain().then(release).catch(() => undefined).finally(done);
      return true;
    },
    never() { stopped = true; done(); },
    get stopped() { return stopped; },
    get working() { return inflight.size; },
    finished,
  };
}
