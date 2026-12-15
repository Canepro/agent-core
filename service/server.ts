import { contractVersion } from "./contract/version.ts";
import type { UsageReport, UsageStatus } from "./usage.ts";
import type { AnswerFailures } from "./warnings.ts";
import type { FailureCategory } from "./failures.ts";
import { capabilityFacts, effectiveSet } from "./capabilities.ts";
import { agentIdPattern } from "./agent-id.ts";
import type { Team } from "./team.ts";
import type { Receipts } from "./receipts.ts";
import { type Context, Hono } from "hono";
import { choiceSchema, selectedStatusSchema, selectedQuestionSchema, questionSchema, namedVoteSchema, voteSchema } from "./contract/chat.ts";
export { selectedQuestionSchema, questionSchema, namedVoteSchema, voteSchema } from "./contract/chat.ts";
import type { Drain } from "./drain.ts";
import { classifyError } from "./failures.ts";
import type { Connection } from "./health.ts";
import { defaultQuestionLimits, disabledQuestionLimit, limitsFor, type QuestionLimits, type QuestionLog, type Refusal, userKey } from "./limits.ts";
import { memoryRunId, memoryThreadId, type Turns } from "./memory.ts";
import type { RequestLog } from "./requests.ts";
import { deliverReply } from "./reply.ts";
import type { z } from "zod";
import { answer, replyWithinMs, type RunDeps } from "./run.ts";
import { statusFacts } from "./status.ts";
import { signatureHeader, timestampHeader, verify } from "./signing.ts";
import type { VoteLog } from "./votes.ts";

// The service's HTTP surface on its port: a health check and the signed routes the
// Rocket.Chat app calls. Metrics are on a port of their own (metrics.ts). The Mastra HTTP API and Studio are not mounted, so
// nobody reaches the agent without the shared secret (ADR 0028).

export interface ServerDeps extends RunDeps {
  /** The agent this engine runs, team.json's agent.id; a request that names another is refused (ADR 0060). */
  agentId: string;
  health: Record<string, unknown>;
  usage?: () => Promise<UsageStatus | undefined>;
  usageSnapshot?: () => Promise<UsageReport>;
  /** Present in every deployed service; optional for older in-process consumers. */
  selection?: { team: Team; receipts: Receipts; release: string };
  /** The state of each connection, from cached probes (health.ts). */
  connections?: () => Promise<{ status: string; connections: Record<string, Connection> }>;
  /** Accepted request ids, kept across restarts (requests.ts). */
  requests: RequestLog;
  /** Each memory thread's turns, shared with the memory sweep, which takes a turn to delete a thread (memory.ts). */
  turns?: Turns;
  /** Each person's accepted questions of the last day, kept across restarts (limits.ts). */
  questions: QuestionLog;
  /** The run slots and each person's limits (ADR 0039); the defaults when absent. */
  limits?: QuestionLimits;
  /** The 👍 and 👎 votes, kept in Postgres (ADR 0043); without it the vote route answers 404. */
  votes?: VoteLog | undefined;
  /** The stop signal's drain (drain.ts): while it runs, questions are refused as restarting and /readyz answers 503. */
  drain?: Drain | undefined;
}

/** Reads at most maximum bytes of the body, refusing a larger declared or actual size without buffering it. */
async function readCapped(request: Request, maximum: number): Promise<string | undefined> {
  if (Number(request.headers.get("content-length") ?? "0") > maximum) return undefined;
  const reader = request.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maximum) { await reader.cancel(); return undefined; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The longest a question waits for the question log before it gets 503 (ADR 0039). */
export const admissionMs = 10_000;

type SelectedServer = Omit<ServerDeps, "agentId" | "selection"> & { selection: NonNullable<ServerDeps["selection"]> };

export function createServer(config: ServerDeps | SelectedServer): Hono {
  const deps: ServerDeps = "agentId" in config ? config : { ...config, agentId: config.selection.team.agent.id };
  const app = new Hono();
  let running = 0;
  let answerFailures: AnswerFailures = { count: 0 };
  const outcome = (category?: FailureCategory): void => { answerFailures = category === undefined ? { count: 0 } : { count: answerFailures.count + 1, category }; };
  // Each person's runs in this process. A restart ends every run, so the count starts again at zero.
  const runningFor = new Map<string, number>();
  const limits = deps.limits ?? defaultQuestionLimits;
  const turns: Turns = deps.turns ?? new Map<string, Promise<void>>();
  // Every line about a request, and about the run it starts, names the agent it was for (ADR 0060).
  const log = (line: Record<string, unknown>): void => { deps.log({ ...line, agentId: deps.agentId }); };
  /**
   * A request that names an agent this engine does not run is refused before it claims a request id or counts toward
   * a limit, with the agent this engine runs, so an app pointed at the wrong engine says so (ADR 0060).
   */
  const otherAgent = (c: Context, named: string | undefined, route: "ask" | "status" | "vote", ids: Record<string, string> = {}): Response | undefined => {
    if (named === undefined || named === deps.agentId) return undefined;
    log({ event: "agent-refused", route, ...ids, namedAgentId: named });
    return c.json({ error: "wrong agent", agentId: deps.agentId }, 403);
  };

  // ok means the process is up and serving; status and connections say what works.
  const health = async () => ({ ...deps.health, ...(deps.usage === undefined ? {} : { modelUsage: await deps.usage() }) });
  app.get("/healthz", async (c) => {
    const [facts, connections] = await Promise.all([health(), deps.connections?.()]);
    return c.json({ ok: true, ...facts, contractVersion, ...connections });
  });

  // Whether to send this process questions: false from the stop signal on, while /healthz stays ok and the
  // runs already accepted finish (drain.ts). A load balancer or a Kubernetes readiness probe reads it.
  app.get("/readyz", (c) => deps.drain?.draining === true ? c.json({ ready: false, draining: true }, 503) : c.json({ ready: true }, 200));

  // Operator-only read: no model or answer waits on this barrier. Replays are read-only.
  app.post("/v1/usage", async (c) => {
    const body = await readCapped(c.req.raw, 1000);
    if (body === undefined) return c.json({ error: "request too large" }, 413);
    if (!verify(deps.secret, c.req.header(signatureHeader), c.req.header(timestampHeader), body)) return c.json({ error: "bad signature" }, 401);
    if (deps.usageSnapshot === undefined) return c.json({ error: "usage unavailable" }, 503);
    try { return c.json(await deps.usageSnapshot()); }
    catch { return c.json({ error: "usage unavailable" }, 503); }
  });

  // The facts `/<command> status` shows, for the app only (ADR 0044). It reads the cached probes and writes nothing, so a
  // replay inside the signature's five minutes gets the same facts again and costs no provider call beyond /healthz's.
  app.post("/v1/rocketchat/status", async (c) => {
    const body = await readCapped(c.req.raw, 1000);
    if (body === undefined) return c.json({ error: "request too large" }, 413);
    if (!verify(deps.secret, c.req.header(signatureHeader), c.req.header(timestampHeader), body)) return c.json({ error: "bad signature" }, 401);
    // The legacy route reads no other field, but one that names another agent is refused as on v2 (ADR 0060).
    let input: unknown;
    try { input = JSON.parse(body); } catch { input = undefined; }
    const raw = typeof input === "object" && input !== null && "agentId" in input ? input.agentId : undefined;
    const named = typeof raw === "string" ? raw : undefined;
    if (raw !== undefined && (named === undefined || !agentIdPattern.test(named))) return c.json({ error: "invalid request" }, 400);
    const refused = otherAgent(c, named, "status");
    if (refused !== undefined) return refused;
    // The agent this engine runs: an app that reads it may name its agent in later requests (ADR 0060).
    const facts = { ...statusFacts(await health(), await deps.connections?.(), answerFailures), contractVersion, agentId: deps.agentId };
    if (deps.selection === undefined) return c.json(facts, 200);
    // Older apps cannot render a new capability field. Their existing status-row contract can show this warning.
    return c.json({ ...facts, connections: { ...facts.connections, settings: { status: "degraded", detail: "legacy mode: this older app uses defaults" } }, capabilities: capabilityFacts(effectiveSet(deps.selection.team)) }, 200);
  });

  app.post("/v2/rocketchat/status", async (c) => {
    const body = await readCapped(c.req.raw, 32_000);
    if (body === undefined) return c.json({ error: "request too large" }, 413);
    if (!verify(deps.secret, c.req.header(signatureHeader), c.req.header(timestampHeader), body)) return c.json({ error: "bad signature" }, 401);
    let input: unknown;
    try { input = JSON.parse(body); } catch { return c.json({ error: "body is not JSON" }, 400); }
    const parsed = selectedStatusSchema.safeParse(input);
    if (!parsed.success) return c.json({ error: "invalid choice", contractVersion }, 400);
    const refused = otherAgent(c, parsed.data.agentId, "status");
    if (refused !== undefined) return refused;
    if (deps.selection === undefined) return c.json({ error: "settings unavailable" }, 503);
    try {
      const set = effectiveSet(deps.selection.team, parsed.data.choice);
      const first = await deps.selection.receipts.firstUsed(parsed.data.choice.fingerprint);
      return c.json({ ...statusFacts(await health(), await deps.connections?.(), answerFailures), contractVersion, agentId: deps.agentId, capabilities: capabilityFacts(set, first) }, 200);
    } catch { return c.json({ error: "unavailable" }, 503); }
  });

  // A vote never reaches the agent, its memory or the model provider: it is a row in Postgres (ADR 0043).
  app.post("/v1/rocketchat/vote", (c) => handleVote(c, voteSchema));
  app.post("/v2/rocketchat/vote", (c) => handleVote(c, namedVoteSchema));

  async function handleVote(c: Context, schema: typeof voteSchema | typeof namedVoteSchema) {
    if (deps.votes === undefined) return c.json({ error: "not found" }, 404);
    const body = await readCapped(c.req.raw, 4000);
    if (body === undefined) return c.json({ error: "request too large" }, 413);
    if (!verify(deps.secret, c.req.header(signatureHeader), c.req.header(timestampHeader), body)) return c.json({ error: "bad signature" }, 401);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return c.json({ error: "body is not JSON" }, 400);
    }
    const result = schema.safeParse(parsed);
    if (!result.success) return c.json({ error: "invalid request", contractVersion, issues: result.error.issues.map((issue) => issue.path.join(".")) }, 400);
    const vote = result.data;
    const ids = { replyId: vote.replyId, roomId: vote.roomId, threadId: vote.threadId };
    const refused = otherAgent(c, vote.agentId, "vote", ids);
    if (refused !== undefined) return refused;
    return countVote(c, vote, ids);
  }

  async function countVote(c: Context, vote: z.infer<typeof voteSchema>, ids: { replyId: string; roomId: string; threadId: string }): Promise<Response> {
    const votes = deps.votes;
    if (votes === undefined) return c.json({ error: "not found" }, 404);
    let recorded: Awaited<ReturnType<VoteLog["record"]>> | undefined;
    try {
      if (!(await deps.requests.claim(vote.requestId))) return c.json({ error: "already counted" }, 409);
      const input = { ...ids, vote: vote.vote, userKey: userKey(deps.secret, vote.user.id) };
      recorded = vote.recover === true ? await votes.recover(input) : await votes.record(input);
    } catch (error) {
      log({ event: "vote-failed", ...ids, ...classifyError(error).log });
      return c.json({ error: "unavailable" }, 503);
    }
    if (recorded === undefined) return c.json({ recorded: false }, 200);
    if ("reason" in recorded) return c.json({ error: "limited", ...recorded }, 429);
    if (vote.recover !== true) log({ event: "voted", ...ids, vote: vote.vote });
    // The outcome and the answer's totals, for the voter's private note and the buttons' counts (ADR 0043).
    return c.json({ recorded: true, outcome: recorded.outcome, up: recorded.up, down: recorded.down, revision: recorded.revision }, 200);
  }

  app.post("/v1/rocketchat/ask", (c) => ask(c, false));
  app.post("/v2/rocketchat/ask", (c) => ask(c, true));

  async function ask(c: Context, selected: boolean) {
    const body = await readCapped(c.req.raw, 64_000);
    if (body === undefined) return c.json({ error: "request too large" }, 413);
    if (!verify(deps.secret, c.req.header(signatureHeader), c.req.header(timestampHeader), body)) return c.json({ error: "bad signature" }, 401);
    // The question holds the drain from here, before its first database call, until it is refused or its run has
    // delivered: a stop signal then waits for it, and one that came first refuses it (drain.ts). A refused question,
    // a reproduction reply included, claims no request id and counts toward no limit, so the person can ask again
    // once the service is back; the app shows its restarting line.
    const reservation = deps.drain === undefined ? undefined : deps.drain.reserve();
    if (deps.drain !== undefined && reservation === undefined) {
      log({ event: "question-restarting" });
      return c.json({ error: "restarting" }, 503);
    }
    let run: Promise<unknown> | undefined;
    let replyId: string | undefined;
    try {
      return await admit(c, body, selected, (started, id) => { run = started; replyId = id; });
    } finally {
      reservation?.settle(run, replyId);
    }
  }

  /** Admits one signed question: refuses it, or starts its run and hands that to `started`. */
  async function admit(c: Context, body: string, selected: boolean, started: (run: Promise<unknown>, replyId: string) => void): Promise<Response> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return c.json({ error: "body is not JSON" }, 400);
    }
    const result = (selected ? selectedQuestionSchema : questionSchema).safeParse(parsed);
    if (!result.success) return c.json({ error: "invalid request", contractVersion, issues: result.error.issues.map((issue) => issue.path.join(".")) }, 400);
    const question = result.data;
    const refused = otherAgent(c, question.agentId, "ask", { replyId: question.replyId, roomId: question.roomId, threadId: question.threadId });
    if (refused !== undefined) return refused;
    const { perHour, perDay } = limitsFor(limits, question.user.id);
    const disabled = disabledQuestionLimit(perHour, perDay);
    if (disabled) {
      log({ event: "question-limited", replyId: question.replyId, roomId: question.roomId, threadId: question.threadId,
        userKey: userKey(deps.secret, question.user.id), ...disabled });
      return c.json({ error: "limited", ...disabled }, 429);
    }
    return admitChecked(c, question, selected, started);
  }

  type Question = z.infer<typeof questionSchema> | z.infer<typeof selectedQuestionSchema>;
  /** The rest of a question's admission. */
  async function admitChecked(c: Context, question: Question, selected: boolean, started: (run: Promise<unknown>, replyId: string) => void): Promise<Response> {
    const { perHour, perDay } = limitsFor(limits, question.user.id);
    const admission = AbortSignal.timeout(Math.min(admissionMs, deps.deadlineMs));
    // A signed request stays valid for five minutes; refuse a replay of one
    // we already accepted, before or after a restart, rather than run it twice.
    let first: boolean;
    try {
      first = await withinAdmission(deps.requests.claim(question.replyId), admission);
    } catch {
      log({ event: "request-log-failed", replyId: question.replyId });
      return c.json({ error: "unavailable" }, 503);
    }
    if (!first) return c.json({ error: "already answered" }, 409);
    if (selected && deps.selection === undefined) return c.json({ error: "settings unavailable" }, 503);
    const choice = selected ? choiceSchema.parse("choice" in question ? question.choice : undefined) : undefined;
    const set = deps.selection === undefined ? deps.capabilities : effectiveSet(deps.selection.team, choice);
    if (set !== undefined && deps.selection !== undefined) {
      try {
        await withinAdmission(deps.selection.receipts.write({ replyId: question.replyId, runId: memoryRunId(question.threadId, question.replyId), release: deps.selection.release, skillsCommit: deps.selection.team.skills?.commit ?? null, effective: set }, admission), admission);
      } catch (error) {
        log({ event: "receipt-write-failed", replyId: question.replyId, ...classifyError(error).log });
        return c.json({ error: "unavailable" }, 503);
      }
    }
    // A Confirm plan click is a question for the person's limits (ADR 0043), though it holds no run slot and never reaches the model.
    if (question.confirms !== undefined) {
      const key = userKey(deps.secret, question.user.id);
      let counted: Refusal | "seen" | undefined;
      try {
        counted = await withinAdmission(deps.questions.record(key, question.replyId, perHour, perDay), admission);
      } catch (error) {
        log({ event: "question-log-failed", replyId: question.replyId, ...classifyError(error).log });
        return c.json({ error: "unavailable" }, 503);
      }
      if (counted === "seen") return c.json({ error: "already answered" }, 409);
      if (counted !== undefined) {
        log({ event: "question-limited", replyId: question.replyId, roomId: question.roomId, threadId: question.threadId, userKey: key, ...counted });
        return c.json({ error: "limited", ...counted }, 429);
      }
      started(deliverReply({ ...deps, log }, question.replyId, { text: "There's no plan waiting for a yes in this thread, so nothing started.", done: true }), question.replyId);
      return c.json({ accepted: true, replyWithinSeconds: Math.ceil(replyWithinMs(deps) / 1000) }, 202);
    }
    if (running >= limits.slots) {
      log({ event: "question-busy", replyId: question.replyId });
      return c.json({ error: "busy" }, 503);
    }
    // A question one person is over a limit for is refused, privately in the app, and costs nothing (ADR 0039).
    const key = userKey(deps.secret, question.user.id);
    const refuse = (refusal: Refusal) => {
      log({ event: "question-limited", replyId: question.replyId, roomId: question.roomId, threadId: question.threadId, userKey: key, ...refusal });
      return c.json({ error: "limited", ...refusal }, 429);
    };
    const mine = runningFor.get(key) ?? 0;
    if (mine >= limits.user.running) return refuse({ reason: "user_busy", limit: limits.user.running });
    // Both are taken before the wait for Postgres, so questions arriving meanwhile see them.
    running += 1;
    runningFor.set(key, mine + 1);
    const release = (): void => {
      running -= 1;
      const left = (runningFor.get(key) ?? 1) - 1;
      if (left > 0) runningFor.set(key, left); else runningFor.delete(key);
    };
    let refusal: Refusal | "seen" | undefined;
    try {
      // A database that never answers would hold the slot before the run deadline starts, so the wait is bounded too.
      refusal = await withinAdmission(deps.questions.record(key, question.replyId, perHour, perDay), admission);
    } catch (error) {
      release();
      log({ event: "question-log-failed", replyId: question.replyId, ...classifyError(error).log });
      return c.json({ error: "unavailable" }, 503);
    }
    if (refusal === "seen") { release(); return c.json({ error: "already answered" }, 409); }
    if (refusal !== undefined) { release(); return refuse(refusal); }
    // Turns of one thread run in the order they arrive, each after the one
    // before has ended, so a follow-up always sees the earlier answer.
    // answer() settles by its deadline, so the slot always comes back.
    // The deadline counts from now, so a turn waiting behind another ends within the same window.
    const acceptedAt = Date.now();
    // It waits for the model run of the turn before it, for no longer than
    // its own deadline; a turn that waited that long ends as a queue timeout.
    const thread = memoryThreadId(question.threadId);
    const ahead = turns.get(thread);
    let ranOut = (): void => undefined;
    const runEnded = new Promise<void>((resolve) => { ranOut = resolve; });
    const ready = ahead === undefined ? Promise.resolve() : Promise.race([ahead, new Promise<void>((resolve) => { setTimeout(resolve, deps.deadlineMs).unref(); })]);
    // The thread is free for the next turn once this turn's run and every run before it have ended,
    // so a turn that timed out in the queue never lets a later one overtake a run still going.
    const barrier = (ahead ?? Promise.resolve()).then(() => runEnded);
    const run = ready
      .then(() => answer({ ...deps, log, capabilities: set }, question, acceptedAt, ranOut))
      .then(outcome)
      .catch((error: unknown) => { ranOut(); outcome(classifyError(error).category); log({ event: "run-crashed", replyId: question.replyId, ...classifyError(error).log }); })
      .finally(() => { release(); void barrier.then(() => { if (turns.get(thread) === barrier) turns.delete(thread); }); });
    // A stop signal waits for it: the run ends with its answer or its failure message, delivered (drain.ts).
    started(run, question.replyId);
    turns.set(thread, barrier);
    // A run that will end as answered, failed or crashed; the metrics count it as received (metrics.ts).
    log({ event: "question-accepted", replyId: question.replyId });
    // The app marks the placeholder as failed if no final reply arrives by then.
    return c.json({ accepted: true, replyWithinSeconds: Math.ceil(replyWithinMs(deps) / 1000) }, 202);
  }

  return app;
}

/** A late acknowledgement never resumes the request that already refused admission. */
function withinAdmission<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => { reject(Object.assign(new Error("request admission expired"), { code: "TIMEOUT" })); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void work.then(resolve, reject).finally(() => { signal.removeEventListener("abort", abort); });
  });
}
