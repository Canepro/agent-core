import type { Agent } from "@mastra/core/agent";
import { type EffectiveSet, effectiveSet } from "../capabilities.ts";
import { classifyError, type FailureCategory } from "../failures.ts";
import { answer, type RunSummary } from "../run.ts";
import type { Lines } from "../persona.ts";
import type { Team } from "../team.ts";
import { turnScope } from "./authority.ts";
import type { ApprovalDesk } from "./approval.ts";
import { initTurnTaint, type TaintStore } from "./data-guard.ts";
import { noteAnswer, noteAnswerFailure, observeAnswerDuration } from "./metrics.ts";
import type { QualityRecorder } from "./quality-store.ts";
import type { TokenAgent } from "./model.ts";
import { askedLine } from "./blocks.ts";
import { tokenMemoryThread, type Turn } from "./presence.ts";
import type { RelayUpdate } from "./relay-update.ts";
import { turnSink } from "./reply-sink.ts";
import type { RocketChatTransport } from "./transport.ts";

// The engine side of one answer: Buddy's own Mastra agent, tools, memory,
// spend, checks (checkAnswer, ADR 0029 and 0037) and layout, run by
// service/run.ts exactly as for the app seat. The only change is where the
// replies go: the turn's sink shows them in the bot's one answer message,
// live through the relay app or as plain text through its token
// (live-message.ts), and where it remembers: each agent's own memory threads and resources, so
// two agents answering in one thread never read or write each other's. One
// conversation is one thread whatever the agent's data zone (decision 654).

export const personalRefusal = Symbol("personal-refusal");

export interface EngineParts {
  agent: Agent;
  /** The team's effective tools and skills, set on every run's context: without it run.ts gives the closed set. */
  capabilities: EffectiveSet;
  /** This agent's own limits (model.ts effectiveRunLimits), within the host's run deadline, `ceilingMs`. */
  maxSteps: number;
  deadlineMs: number;
  ceilingMs?: number | undefined;
  partialOnTimeout?: boolean | undefined;
  linkHosts: ReadonlySet<string>;
  lines?: Lines | undefined;
  names?: Readonly<Record<string, string>> | undefined;
  retryDelaysMs?: number[] | undefined;
  log(line: Record<string, unknown>): void;
}

/** An answer's run id under its exact memory thread, so forgetting that thread finds its snapshots and fences (memory.ts). */
export const tokenRunId = (agentId: string, rcThreadId: string, replyId: string): string => `${tokenMemoryThread(agentId, rcThreadId)}/${replyId}`;

/**
 * The set every answer runs with: the team's tools less AGENT_CORE_TOOLS_OFF, as the dedicated engine computes it.
 */
export function tokenCapabilities(team: Team): EffectiveSet {
  return effectiveSet(team);
}

/** The presence's `answer`: one run of the engine whose replies the sink paces and posts as the bot. */
export function engineAnswer(engine: EngineParts, options: { agent: () => TokenAgent; transport: RocketChatTransport; relayAppId: string | undefined; relay: RelayUpdate | undefined; working: string; onTokenRefused: () => void; onAnswered?: (() => void | Promise<void>) | undefined; afterAnswer?: ((turn: Turn, delivered: { id: string; msg: string }) => Promise<void>) | undefined; desk?: ApprovalDesk | undefined; quality?: QualityRecorder | undefined; personKey?: ((userId: string) => string) | undefined; lessonsEnabled?: (() => boolean) | undefined; taint?: { store: TaintStore; memoryEnabled: () => boolean; onDelivered?: ((where: { roomId: string; messageId: string }) => Promise<void>) | undefined } | undefined }) {
  return async (turn: Turn): Promise<void> => {
    const { behaviour, agentId, userId } = options.agent();
    const { user, question } = turn.question;
    const resumed = turn.resume === undefined ? undefined : turn.resume.approved ? "Approved, continuing…" : "Denied, continuing…";
    // A resumed turn claims its card's decision first; one decided or expired meanwhile runs nothing (approval.ts).
    const plan = await options.desk?.forTurn(turn, () => sink, engine.linkHosts);
    if (resumed !== undefined && plan === undefined) return;
    // Every REST call of the answer carries its signal: a stop ends them at once instead of waiting out their timeout.
    // A resumed answer's updates start past the card's, even after a restart, so the relay takes them (relay-update.ts).
    const onDelivered = options.taint?.onDelivered;
    const lessonsEnabled = options.lessonsEnabled ?? (() => true);
    let learnedLesson: { readonly lessonId: string } | undefined;
    const sink = turnSink({
      transport: options.transport.withSignal(turn.signal), agentId, roomId: turn.question.roomId, replyId: turn.question.replyId, tmid: turn.tmid,
      header: turn.via === "slash" ? askedLine(user.username, question, engine.linkHosts) : undefined, relay: options.relay, relayAppId: options.relayAppId, botUserId: userId,
      retry: turn.retry, linkHosts: engine.linkHosts, working: resumed ?? options.working, flushMs: behaviour.flushMs, maxEdits: behaviour.maxEditsPerTurn,
      signal: turn.signal, onTokenRefused: options.onTokenRefused, initialSeq: resumed === undefined ? undefined : Date.now(),
      onFallbackSend: onDelivered === undefined ? undefined : (messageId) => onDelivered({ roomId: turn.question.roomId, messageId }),
      learnedLesson: () => (lessonsEnabled() ? learnedLesson : undefined),
    });
    // The first edit takes the buttons off at once.
    if (resumed !== undefined) sink.live.step({ id: "thinking", title: resumed, done: false });
    const log = (line: Record<string, unknown>) => { engine.log({ ...line, agentId }); };
    // run.ts reads `signal` when present, as server.ts passes it for a cut run: a stop aborts the model call at once.
    const { threadId, roomId, replyId } = turn.question;
    const memoryScope = { thread: tokenMemoryThread(agentId, threadId), resource: `token-${agentId}-rc-room-${roomId}`, runId: plan?.runId ?? tokenRunId(agentId, threadId, replyId) };
    // Load durable run taint (on resume) and thread taint (when conversation memory is enabled) before the first model step (ADR 0083).
    if (options.taint !== undefined) {
      await initTurnTaint({
        store: options.taint.store,
        agentId,
        roomId,
        threadId,
        replyId,
        runId: memoryScope.runId,
        memoryEnabled: options.taint.memoryEnabled(),
        resuming: turn.resume !== undefined,
      });
    }
    // Stop further model work on a personal refusal without aborting delivery of its fixed final reply.
    const scope = turnScope.getStore();
    const personalStop = new AbortController();
    if (scope && turn.question.dm) scope.personalStop = () => { personalStop.abort(personalRefusal); };
    const fixedRefusal = (reason: unknown) => reason !== personalRefusal ? undefined
      : scope?.personalNotice === "invalid" ? "approval refused" as const : "tool error" as const;
    const signal = AbortSignal.any([turn.signal, personalStop.signal]);
    let failure: FailureCategory | undefined;
    let settled: RunSummary | undefined;
    const lessonsContext = {
      agentId,
      dm: turn.lessonDm ?? true,
      confirmedDm: turn.question.dm === true,
      userKey: options.personKey?.(user.id),
      skipLearn: turn.via === "retry" || turn.via === "approval" || turn.resume !== undefined,
      enabled: lessonsEnabled,
      onLearned: (saved: { readonly lessonId: string; readonly scope: string }) => {
        if (saved.scope === "room" && lessonsEnabled()) learnedLesson = { lessonId: saved.lessonId };
      },
    };
    try {
      failure = await answer({ ...engine, log, flushMs: behaviour.flushMs, appUrl: sink.appUrl, secret: sink.secret, fetch: sink.fetch, live: sink.live, memoryScope, signal, fixedRefusal, approvals: plan?.approvals, lessonsContext, onRunSettled: (summary) => { settled = summary; } }, turn.question, turn.acceptedAt);
    } finally {
      // run.ts does not wait for a progress edit; the turn ends only once every edit it queued has ended.
      await sink.settled();
    }
    // Start durable admitted-question persistence before releasing the turn so a stop landing
    // during cleanup cannot drop proof of an already-delivered answer; do not await it so slots
    // and running limits free immediately, while lifecycle drain still awaits it via life.persist.
    if (failure === undefined && !turn.signal.aborted && sink.delivered() && options.onAnswered !== undefined) {
      try {
        // Guard against an unexpected throw or rejection; store write failures are caught and logged in admitted.ts.
        const done = options.onAnswered();
        if (done !== undefined) void done.catch((error: unknown) => { log({ event: "token-agent-admitted-state-failed", error: error instanceof Error ? error.name : "unknown" }); });
      } catch (error: unknown) {
        log({ event: "token-agent-admitted-state-failed", error: error instanceof Error ? error.name : "unknown" });
      }
    }
    // Work the engine adds below a delivered answer, such as a Connect card: never part of what the model read.
    const delivered = sink.delivered();
    // ADR 0083: persist message-level chat taint synchronously before releasing the turn so a follow-up read sees it immediately.
    if (delivered && options.taint?.onDelivered !== undefined) {
      await options.taint.onDelivered({ roomId, messageId: delivered.id });
    }
    if (failure === undefined && !turn.signal.aborted && delivered && options.afterAnswer !== undefined) {
      void options.afterAnswer(turn, delivered).catch((error: unknown) => { log({ event: "token-agent-after-answer-failed", ...classifyError(error).log }); });
    }
    // Log completion only once slots and running limits are free, so a follow-up observed right
    // after token-agent-answer-posted is never refused as busy.
    const posted = (): void => {
      const counts = sink.counts();
      log({ event: "token-agent-answer-posted", via: turn.via, replyId: turn.question.replyId, ...counts });
      const outcome = turn.signal.aborted ? "aborted" : failure !== undefined ? "failed" : counts.fallback ? "fallback_plain" : "ok";
      noteAnswer(turn.via, outcome);
      if (failure !== undefined) noteAnswerFailure(failure);
      const summary = settled ?? (turn.signal.aborted ? { paused: false as const, durationMs: Math.max(0, Date.now() - turn.acceptedAt), capabilities: [], known: { tools: new Set<string>(), skills: new Set<string>() } } : undefined);
      // A paused leg records the calls it finished before its card; only the terminal leg counts the answer and its duration.
      if (summary?.paused === true) options.quality?.record({ agentId, via: turn.via, capabilities: summary.capabilities, known: summary.known });
      else if (summary !== undefined) {
        observeAnswerDuration(turn.via, outcome, summary.durationMs / 1000);
        options.quality?.record({ agentId, via: turn.via, outcome, durationMs: summary.durationMs, capabilities: summary.capabilities, known: summary.known });
      }
    };
    if (turn.after !== undefined) turn.after(posted);
    else posted();
  };
}
