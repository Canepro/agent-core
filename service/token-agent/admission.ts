import { disabledQuestionLimit, type LimitReason, limitsFor, type QuestionLimits, type QuestionLog } from "../limits.ts";

// Who may start an answer now, decided before the event is claimed or
// anything is posted. Each agent runs at most maxInFlight answers and keeps
// at most maxQueued more waiting; the host runs at most its own number
// across every agent; anything beyond is refused "busy" at once, so a flood
// holds no unbounded queue. Each person has at most `running` questions with
// an agent at once and the hour and day limits of ADR 0039, counted in
// Postgres per agent. Last, the day's spend: a hold of the answer's worst
// case on the agent's and the host's budgets, taken before the first model
// call and given back when the answer ends (accounting.ts).

/** First come, first served places: at most `limit` held at once; a waiter whose signal aborts leaves the line. */
export interface Slots { take(signal: AbortSignal, onWait?: () => void): Promise<() => void> }

/** A waiter's rejection: the signal's own reason when it is an Error. */
const abortReason = (signal: AbortSignal): Error => signal.reason instanceof Error ? signal.reason : new Error("aborted");

export function slots(limit: number): Slots {
  let used = 0;
  const waiting: (() => void)[] = [];
  return {
    take: (signal, onWait) => new Promise((resolve, reject) => {
      const abandon = (): void => {
        const at = waiting.indexOf(grant);
        if (at >= 0) waiting.splice(at, 1);
        reject(abortReason(signal));
      };
      function grant(): void {
        signal.removeEventListener("abort", abandon);
        used += 1;
        let held = true;
        resolve(() => {
          if (!held) return;
          held = false;
          used -= 1;
          if (used < limit) waiting.shift()?.();
        });
      }
      if (signal.aborted) { reject(abortReason(signal)); return; }
      signal.addEventListener("abort", abandon, { once: true });
      if (used < limit && waiting.length === 0) grant();
      else { waiting.push(grant); onWait?.(); }
    }),
  };
}

/** The day's spend held for one answer, given back once its cost is settled. */
export interface Hold {
  release(): Promise<void>;
  /**
   * Called once the answer's slot comes, before anything is posted or sent: this hold while it still covers what the
   * answer will run on, else a new one taken for that, with this one given back first, or why there is none, as
   * `reserve` answers. Absent, the hold covers the answer whatever changed while it waited.
   */
  renew?(): Promise<Hold | "spend-unavailable" | undefined>;
}

/** One admitted answer's place: it runs once the agent and the host each have a free slot, and leaves once. */
export interface Ticket {
  run(signal: AbortSignal, work: () => Promise<void>, onWait?: () => void): Promise<void>;
  leave(): void;
}

export interface Admission {
  enter(userId: string): Ticket | "busy" | "user_busy";
  /** The zero-limit off switch, read without counting a question. */
  disabled(userId: string): "questions-disabled" | undefined;
  /** Counts the question against the person's hour and day; "seen" when this event was counted before. */
  record(userId: string, eventId: string): Promise<LimitReason | "seen" | undefined>;
  /** The answer's spend hold; undefined when a day budget has no room, "spend-unavailable" when spend cannot be checked. */
  reserve(): Promise<Hold | "spend-unavailable" | undefined>;
}

export interface AdmissionOptions {
  agentId: string;
  /** The host's slots, shared by every agent. */
  engine: Slots;
  maxInFlight: number;
  maxQueued: number;
  limits: QuestionLimits;
  questions?: QuestionLog | undefined;
  /** The person's key in the question log: an HMAC of their id, never the id (service/limits.ts). */
  personKey(userId: string): string;
  reserve?: (() => Promise<Hold | "spend-unavailable" | undefined>) | undefined;
}

const free: Hold = { release: () => Promise.resolve() };

export function agentAdmission(options: AdmissionOptions): Admission {
  const own = slots(options.maxInFlight);
  const people = new Map<string, number>();
  let admitted = 0;
  return {
    enter(userId) {
      const mine = people.get(userId) ?? 0;
      if (admitted >= options.maxInFlight + options.maxQueued) return "busy";
      if (mine >= options.limits.user.running) return "user_busy";
      admitted += 1;
      people.set(userId, mine + 1);
      let left = false;
      return {
        async run(signal, work, onWait) {
          const releaseOwn = await own.take(signal, onWait);
          try {
            const releaseEngine = await options.engine.take(signal, onWait);
            try { await work(); } finally { releaseEngine(); }
          } finally { releaseOwn(); }
        },
        leave() {
          if (left) return;
          left = true;
          admitted -= 1;
          const count = (people.get(userId) ?? 1) - 1;
          if (count === 0) people.delete(userId);
          else people.set(userId, count);
        },
      };
    },
    disabled(userId) {
      const { perHour, perDay } = limitsFor(options.limits, userId);
      return disabledQuestionLimit(perHour, perDay)?.reason;
    },
    async record(userId, eventId) {
      if (options.questions === undefined) return undefined;
      const { perHour, perDay } = limitsFor(options.limits, userId);
      // reply_id is the log's key across every agent in the schema: two bots hearing one message count it once each.
      const refused = await options.questions.record(options.personKey(userId), `${options.agentId}:${eventId}`, perHour, perDay);
      return refused === "seen" ? "seen" : refused?.reason;
    },
    reserve: () => options.reserve?.() ?? Promise.resolve(free),
  };
}
