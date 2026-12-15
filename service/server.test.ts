import { requestExamples } from "./test/request-examples.ts";
import { replyCallback } from "./contract/callbacks.ts";
import { effectiveSet } from "./capabilities.ts";
import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { describe, expect, it, vi } from "vitest";
import { createAgent } from "./agent.ts";
import { classifyError, failureText, ModelCallRefused, providerBusy } from "./failures.ts";
import { coreLines } from "./persona.ts";
import { createServer, type ServerDeps } from "./server.ts";
import { signedHeaders, signatureHeader, timestampHeader, verify } from "./signing.ts";
import { answerLinkHosts, toolNames } from "./tools/catalogue.ts";
import { HttpError } from "./tools/http.ts";
import { loadSkills, readPin } from "./skills.ts";
import { scriptedModel, type Step } from "./test/fake-model.ts";
import { openQuestionLog } from "./test/question-log.ts";
import { requestLog } from "./test/request-log.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { type MemoryLedger, memoryLedger } from "./test/ledger.ts";
import { teamTools } from "./tools/index.ts";
import type { VoteLog, VoteRecord } from "./votes.ts";

// The service end to end in-process: a signed request from the app, the real
// Mastra Agent with Memory, the pinned-skills workspace on a synthetic skill,
// the real tools against fake Jira and app HTTP, and a scripted model.

const secret = "synthetic-shared-value";
const appUrl = "http://app.invalid/api/apps/public/app-id";

function fakeHttp() {
  const replies: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url === `${appUrl}/reply`) {
      const body = typeof init?.body === "string" ? init.body : "";
      const headers = new Headers(init?.headers);
      // The reply is signed over its exact body with the shared secret.
      expect(verify(secret, headers.get(signatureHeader) ?? undefined, headers.get(timestampHeader) ?? undefined, body)).toBe(true);
      const reply = JSON.parse(body) as Record<string, unknown>;
      replies.push(reply);
      if (reply["done"] === true || reply["error"] !== undefined) waiters.shift()?.();
      return json({ ok: true });
    }
    if (url.startsWith("https://jira.invalid/rest/api/3/issue/SUP-4242?")) {
      return json({
        key: "SUP-4242",
        fields: {
          summary: "Push notifications stopped",
          status: { name: "Escalated", statusCategory: { name: "In Progress" } },
          priority: { name: "High" },
          assignee: { displayName: "Cobalt Harbor" },
          updated: "2026-11-05T00:00:00Z",
          issuetype: { name: "Bug" },
          project: { key: "SUP", name: "Support" },
          description: "Push notifications stopped for Cobalt Harbor.",
        },
      });
    }
    if (url.startsWith("https://jira.invalid/rest/api/3/issue/SUP-4242/comment")) return json({ total: 0, comments: [] });
    throw new Error(`unexpected request to ${url}`);
  };
  const nextAnswer = () => new Promise<void>((resolve) => { waiters.push(resolve); });
  return { fetchImpl, replies, nextAnswer };
}

const jira = { siteUrl: "https://jira.invalid", apiUrl: "https://jira.invalid", email: "bot@jira.invalid", apiToken: "synthetic-jira-token" };

async function service(steps: Step[], extra: Partial<ServerDeps> = {}, ledger: MemoryLedger = memoryLedger()) {
  const http = fakeHttp();
  const scripted = scriptedModel(steps);
  const skillsDir = join(import.meta.dirname, "test", "skills");
  const { workspace, names } = await loadSkills(skillsDir, readPin(skillsDir).skills);
  const logs: Record<string, unknown>[] = [];
  const tools = teamTools(["rocketchat_thread_read", "jira_read_issue"], {
    appUrl,
    appSecret: secret,
    jira,
    github: { repositories: ["RocketChat/Rocket.Chat"] },
  }, http.fetchImpl, { ledger, log: (line) => { logs.push(line); } });
  const base = loadTeam(teamsDir, "default-seat");
  const agent = createAgent({ team: base, model: scripted.model as unknown as MastraModelConfig, storage: new InMemoryStore(), workspace, tools, maxSteps: 10, today: () => "2026-11-05" });
  const deps: ServerDeps = { agentId: "support", capabilities: effectiveSet({ ...base, tools: Object.keys(tools) as ReturnType<typeof loadTeam>["tools"], skills: readPin(skillsDir), dependencies: [] }), agent, appUrl, secret, fetch: http.fetchImpl, maxSteps: 10, deadlineMs: 10_000, log: (line) => { logs.push(line); }, health: { skills: names.length }, flushMs: 0, requests: requestLog(), questions: openQuestionLog(), linkHosts: answerLinkHosts(["jira_read_issue"], { jira }), ...extra };
  const app = createServer(deps);
  const ask = (question: Record<string, unknown>, sign = true) => {
    const body = JSON.stringify(question);
    return app.request("/v1/rocketchat/ask", { method: "POST", body, headers: sign ? signedHeaders(secret, body) : { "content-type": "application/json" } });
  };
  return { ...http, ...scripted, app, ask, names, logs, ledger };
}

const first = { replyId: "reply1", roomId: "room1", threadId: "thread1", question: "What is the state of issue SUP-4242?", user: { id: "u1", username: "jade" }, title: "State of issue SUP-4242" };

/** The votes the route stored, in memory; a person over `limit` votes is refused as the Postgres log refuses (votes.test.ts). */
function voteLog(limit = 60): VoteLog & { rows: VoteRecord[] } {
  const rows: VoteRecord[] = [];
  return {
    rows,
    record: (vote) => {
      if (rows.filter((row) => row.userKey === vote.userKey).length >= limit) return Promise.resolve({ reason: "vote_limit", limit });
      const outcome = rows.some((row) => row.replyId === vote.replyId && row.userKey === vote.userKey) ? "changed" as const : "new" as const;
      rows.push(vote);
      return Promise.resolve({ outcome, up: rows.filter((row) => row.vote === "up").length, down: rows.filter((row) => row.vote === "down").length, revision: rows.length });
    },
    recover: (vote) => {
      const matching = rows.find((row) => row.replyId === vote.replyId && row.userKey === vote.userKey && row.roomId === vote.roomId && row.threadId === vote.threadId && row.vote === vote.vote);
      return Promise.resolve(matching === undefined ? undefined : { outcome: "same", up: rows.filter((row) => row.vote === "up").length, down: rows.filter((row) => row.vote === "down").length, revision: rows.length + 1 });
    },
    sweep: () => Promise.resolve(0),
  };
}


it("accepts and refuses the contract examples at the signed routes", async () => {
  const svc = await service([{ text: "Guide." }, { text: "Guide." }], {
    selection: { team: loadTeam(teamsDir, "default-seat"), release: "fixture", receipts: {
      write: async () => undefined, find: async () => undefined, firstUsed: async () => undefined, sweep: async () => 0,
    } },
    votes: voteLog(),
  });
  for (const example of requestExamples) {
    const answered = example.status === 202 ? svc.nextAnswer() : undefined;
    const body = JSON.stringify(example.body);
    const result = await svc.app.request(example.path, { method: "POST", body, headers: signedHeaders(secret, body) });
    expect(result.status, example.path).toBe(example.status);
    await answered;
  }
  expect(svc.replies.filter((reply) => reply["done"] === true)).toHaveLength(2);
  for (const reply of svc.replies) replyCallback.parse(reply);
});

const letters = (count: number) => "x".repeat(count);

async function signedAskService(answers: number) {
  return service(Array.from({ length: answers }, () => ({ text: "Guide." })), {
    selection: { team: loadTeam(teamsDir, "default-seat"), release: "fixture", receipts: {
      write: async () => undefined, find: async () => undefined, firstUsed: async () => undefined, sweep: async () => 0,
    } },
  });
}

function signedAsk(path: string, question: string) {
  const example = requestExamples.find((item) => item.path === path && item.status === 202)!;
  const request = { ...example.body, question, replyId: crypto.randomUUID(), user: { id: crypto.randomUUID(), username: "reader" } };
  const body = JSON.stringify(request);
  return { method: "POST", body, headers: signedHeaders(secret, body) };
}

it("refuses a lone U+00A0 or >8,000 letters and accepts 8,000 letters followed by U+00A0 on both signed ask routes", async () => {
  for (const path of ["/v1/rocketchat/ask", "/v2/rocketchat/ask"]) {
    const svc = await signedAskService(1);
    const blank = await svc.app.request(path, signedAsk(path, "\u00A0"));
    expect(blank.status, path).toBe(400);
    expect(await blank.json(), path).toMatchObject({ error: "invalid request", issues: ["question"] });
    expect((await svc.app.request(path, signedAsk(path, letters(8001)))).status, path).toBe(400);
    const answered = svc.nextAnswer();
    const full = await svc.app.request(path, signedAsk(path, letters(8000) + "\u00A0"));
    expect(full.status, path).toBe(202);
    await answered;
    const prompt = JSON.stringify(svc.prompts.at(-1));
    expect(prompt).toContain(letters(8000));
    expect(prompt).not.toContain(letters(8000) + "\u00A0");
  }
});

describe("the Support service", () => {
  it("answers a signed question with a skill, a typed tool and a cited answer, then remembers the thread", async () => {
    const svc = await service([
      { toolCalls: [{ name: "skill", input: { name: "support-fixture" } }] },
      { toolCalls: [{ name: "jira_read_issue", input: { key: "SUP-4242" } }] },
      { text: "Issue SUP-4242 is Escalated (https://jira.invalid/browse/SUP-4242)." },
      { text: "It belongs to Cobalt Harbor, as I said for issue SUP-4242." },
    ]);
    expect(svc.names).toEqual(["support-fixture"]);

    const answered = svc.nextAnswer();
    const response = await svc.ask(first);
    expect(response.status).toBe(202);
    await answered;

    // The skill's instructions and the Jira issue reached the model.
    const prompts = JSON.stringify(svc.prompts);
    expect(prompts).toContain("amber-falcon");
    expect(prompts).toContain("Push notifications stopped");
    const final = svc.replies.at(-1);
    expect(final).toMatchObject({ replyId: "reply1", done: true });
    expect(String(final?.["text"])).toContain("Issue SUP-4242 is Escalated");
    // An id with no name shows as its words.
    expect(String(final?.["text"])).toMatch(/_✅ Done · \d+ s · Support fixture · Jira read issue_$/);

    // A follow-up in the same thread sees the earlier turn through Memory.
    const followed = svc.nextAnswer();
    expect((await svc.ask({ ...first, replyId: "reply2", question: "Which customer is that?", title: undefined })).status).toBe(202);
    await followed;
    const followUpPrompt = JSON.stringify(svc.prompts.at(-1));
    expect(followUpPrompt).toContain("What is the state of issue SUP-4242?");
    expect(followUpPrompt).toContain("Issue SUP-4242 is Escalated");
    expect(svc.replies.at(-1)).toMatchObject({ replyId: "reply2", done: true });
  });

  // The access ledger (ADR 0047): who asked, which tool ran, which records it read and which credential it used.
  it("records who read issue SUP-4242 through the bot, by reference only, and finds the row by the record and by the asker", async () => {
    const svc = await service([
      { toolCalls: [{ name: "jira_read_issue", input: { key: "SUP-4242" } }] },
      { text: "Issue SUP-4242 is Escalated (https://jira.invalid/browse/SUP-4242)." },
    ]);
    const answered = svc.nextAnswer();
    expect((await svc.ask(first)).status).toBe(202);
    await answered;
    const rows = await svc.ledger.find({ record: { system: "jira", id: "SUP-4242" }, limit: 10 });
    expect(rows).toEqual([expect.objectContaining({
      tool: "jira_read_issue", system: "jira", identity: "Jira account (AGENT_CORE_JIRA_EMAIL and AGENT_CORE_JIRA_API_TOKEN)", recordType: "issue", recordId: "SUP-4242",
      outcome: "ok", status: null, excluded: 0, userId: "u1", username: "jade", via: "asker", roomId: "room1", threadId: "thread1", runId: "rc-thread1/reply1",
    })]);
    expect(await svc.ledger.find({ username: "JADE", limit: 10 })).toEqual(expect.arrayContaining([expect.objectContaining({ recordType: "issue", recordId: "SUP-4242" })]));
    // References only: no question, answer or record text.
    expect(JSON.stringify(svc.ledger.rows)).not.toMatch(/Push notifications|Cobalt Harbor|Escalated|state of issue/);
  });

  it("withholds a tool's result when its ledger rows cannot be written, and logs the failure", async () => {
    const svc = await service([
      { toolCalls: [{ name: "jira_read_issue", input: { key: "SUP-4242" } }] },
      { text: "I could not read that issue right now." },
    ], {}, memoryLedger({ failing: true }));
    const answered = svc.nextAnswer();
    expect((await svc.ask(first)).status).toBe(202);
    await answered;
    const prompts = JSON.stringify(svc.prompts);
    expect(prompts).toContain("The access ledger could not record this read");
    expect(prompts).not.toMatch(/Push notifications stopped|Cobalt Harbor/);
    expect(svc.logs).toContainEqual(expect.objectContaining({ event: "ledger-write-failed", tool: "jira_read_issue", rows: 1 }));
    expect(JSON.stringify(svc.logs.filter((line) => line["event"] === "ledger-write-failed"))).not.toMatch(/jade|u1|4242|synthetic ledger failure/);
  });

  it("refuses an unsigned, badly signed, stale or replayed request without calling the model", async () => {
    const svc = await service([{ text: "unused" }]);
    expect((await svc.ask(first, false)).status).toBe(401);

    const body = JSON.stringify(first);
    const forged = await svc.app.request("/v1/rocketchat/ask", { method: "POST", body, headers: signedHeaders("another-value", body) });
    expect(forged.status).toBe(401);
    const stale = await svc.app.request("/v1/rocketchat/ask", { method: "POST", body, headers: signedHeaders(secret, body, Date.now() - 10 * 60_000) });
    expect(stale.status).toBe(401);
    const tampered = await svc.app.request("/v1/rocketchat/ask", { method: "POST", body: body.replace("4242", "4243"), headers: signedHeaders(secret, body) });
    expect(tampered.status).toBe(401);
    expect(svc.calls()).toBe(0);

    const answered = svc.nextAnswer();
    const captured = { body: JSON.stringify(first), headers: signedHeaders(secret, JSON.stringify(first)) };
    expect((await svc.app.request("/v1/rocketchat/ask", { method: "POST", ...captured })).status).toBe(202);
    await answered;
    // The same signed bytes again, still inside the five-minute window.
    expect((await svc.app.request("/v1/rocketchat/ask", { method: "POST", ...captured })).status).toBe(409);
    expect(svc.calls()).toBe(1);
  });

  it.each([
    ["fails with a Postgres SQLSTATE", () => Promise.reject(Object.assign(new Error("synthetic database text"), { code: "40001" })), "40001"],
    ["never answers", () => new Promise<undefined>(() => undefined), "TIMEOUT"],
  ])("answers 503 when the question log %s, without running the model or keeping the slot", async (_case, failing, code) => {
    let broken = true;
    const questions = { record: () => broken ? failing() : Promise.resolve(undefined) };
    // The wait for the log is bounded by the run deadline, short here.
    const svc = await service([{ text: "Synthetic answer." }], { questions, deadlineMs: 300, limits: { slots: 1, user: { running: 1, perHour: 20, perDay: 100 } } });
    expect((await svc.ask(first)).status).toBe(503);
    expect(svc.calls()).toBe(0);
    expect(svc.logs).toContainEqual(expect.objectContaining({ event: "question-log-failed", replyId: "reply1", errorCode: code }));
    expect(JSON.stringify(svc.logs)).not.toContain("synthetic database text");
    // With one slot and one run per person, the next question is accepted only if the failure gave both back.
    broken = false;
    const answered = svc.nextAnswer();
    expect((await svc.ask({ ...first, replyId: "reply2" })).status).toBe(202);
    await answered;
  });

  it("refuses a body over the size limit without reading it into a run", async () => {
    const svc = await service([]);
    const body = JSON.stringify({ ...first, question: "x".repeat(70_000) });
    expect((await svc.app.request("/v1/rocketchat/ask", { method: "POST", body, headers: signedHeaders(secret, body) })).status).toBe(413);
    expect(svc.calls()).toBe(0);
  });

  it("rejects a signed request that is not a valid question", async () => {
    const svc = await service([]);
    expect((await svc.ask({ ...first, roomId: "../../etc" })).status).toBe(400);
    expect((await svc.ask({ ...first, question: "  " })).status).toBe(400);
    expect(svc.calls()).toBe(0);
  });
});

describe("failure descriptions", () => {
  it("keep a provider error's type and status but not its bodies", () => {
    const provider = Object.assign(new Error("Bad request: customer said hello"), { name: "AI_APICallError", statusCode: 400, responseBody: "customer said hello" });
    expect(classifyError(provider)).toMatchObject({ category: "provider error", detail: "HTTP 400", log: { errorClass: "AI_APICallError", status: 400 } });
    const retried = classifyError(Object.assign(new Error("echo customer text"), { name: "AI_RetryError", lastError: provider }));
    expect(retried).toMatchObject({ category: "provider error", detail: "HTTP 400", log: { errorClass: "AI_RetryError", causeClass: "AI_APICallError", status: 400 } });
    const reset = classifyError(new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up near customer"), { code: "ECONNRESET" }) }));
    expect(reset).toMatchObject({ category: "provider error", detail: "ECONNRESET", log: { errorClass: "TypeError", causeCode: "ECONNRESET" } });
    expect(classifyError(new HttpError("Jira", 503))).toMatchObject({ category: "tool error", detail: "Jira answered HTTP 503" });
    expect(classifyError(new Error("customer said hello"))).toMatchObject({ category: "unexpected error" });
    expect(JSON.stringify([provider, retried, reset].map((error) => classifyError(error)))).not.toContain("customer");
  });

  it("log a refused model request's error type, code and the field it names on the failed event, and never its message or output", async () => {
    // An OpenAI-compatible 400 (Groq, OpenAI, OpenRouter): its message and failed_generation can quote the request.
    const error = { message: "Synthetic refusal quoting Cobalt Harbor", type: "invalid_request_error", code: "tool_use_failed", param: "tools.0.function.parameters.properties.timeout", failed_generation: "Synthetic generation from Saffron Quay" };
    const refused = Object.assign(new Error("Bad request: Cobalt Harbor"), { name: "AI_APICallError", statusCode: 400, isRetryable: false, data: { error } });
    // A raw 422 body: a numeric code stays, a host-shaped type and a param that is not a plain field path are dropped.
    const raw = Object.assign(new Error("Unprocessable"), { name: "AI_APICallError", statusCode: 422, isRetryable: false, responseBody: JSON.stringify({ error: { ...error, type: "db-01.internal:5432", code: 422, param: "messages[2].content Cobalt Harbor" } }) });
    const failedEvents: Record<string, unknown>[] = [];
    for (const thrown of [Object.assign(new Error("Retry failed: Cobalt Harbor"), { name: "AI_RetryError", lastError: refused }), raw]) {
      const svc = await service([{ throws: thrown }]);
      const answered = svc.nextAnswer();
      expect((await svc.ask(first)).status).toBe(202);
      await answered;
      expect(JSON.stringify(svc.logs)).not.toMatch(/Cobalt Harbor|Saffron Quay|db-01/);
      expect(JSON.stringify(svc.replies)).not.toMatch(/Cobalt Harbor|Saffron Quay/);
      failedEvents.push(...svc.logs.filter((line) => line["event"] === "failed"));
    }
    expect(failedEvents).toEqual([
      expect.objectContaining({ status: 400, providerErrorType: "invalid_request_error", providerErrorCode: "tool_use_failed", providerErrorParam: "tools.0.function.parameters.properties.timeout" }),
      expect.objectContaining({ status: 422, providerErrorCode: 422 }),
    ]);
    expect(failedEvents[1]).not.toHaveProperty("providerErrorType");
    expect(failedEvents[1]).not.toHaveProperty("providerErrorParam");
    // A refused call that is not a model request (a connector's or a sign-in's HTTP API) carries none of the fields.
    const other = classifyError(Object.assign(new Error("Bad request"), { name: "HTTPError", statusCode: 400, data: { error } }));
    expect(Object.keys(other.log).filter((key) => key.startsWith("providerError"))).toEqual([]);
  });

  it("name a provider limit sent inside a 200 response by its code, streamed or not, and only a limit or a provider failure as busy", () => {
    const body = (code: unknown) => ({ code, message: "Synthetic upstream text about a customer", type: null, param: null });
    // Streamed, Mastra's loop hands the run the provider's error object as an Error with its fields.
    const streamed = (code: unknown) => Object.assign(new Error("Synthetic upstream text about a customer"), body(code));
    const whole = Object.assign(new Error("Synthetic upstream text about a customer"), { name: "AI_APICallError", statusCode: 200, data: body(429) });
    expect(classifyError(streamed(429))).toEqual({ category: "provider error", detail: "HTTP 429", log: { errorClass: "Error", status: 429 } });
    expect(classifyError(whole)).toEqual({ category: "provider error", detail: "HTTP 429", log: { errorClass: "AI_APICallError", status: 429 } });
    expect(classifyError(streamed("503"))).toMatchObject({ category: "provider error", detail: "HTTP 503" });
    expect([streamed(429), whole, streamed(503), body(502), Object.assign(new Error("x"), { name: "AI_APICallError", statusCode: 429 })].map(providerBusy)).toEqual([true, true, true, true, true]);
    expect([streamed(400), streamed(401), streamed("rate_limited"), streamed(undefined), new Error("x"), "429", Object.assign(new Error("x"), { name: "AI_APICallError", statusCode: 200 })].map(providerBusy)).toEqual([false, false, false, false, false, false, false]);
    const limits = { deadlineSeconds: 240, maxSteps: 40 };
    expect(failureText(classifyError(streamed(429)), limits)).toBe("I failed: provider error (HTTP 429). The model provider is busy right now, so ask again in a minute.");
    expect(failureText(classifyError(streamed(400)), limits)).toBe("I failed: provider error (HTTP 400). That's on the model's side; ask again in a minute.");
    // A time or step limit says what happened and what helps, never a bare "ask again" (Decision 1191).
    expect([failureText({ category: "model timeout", log: {} }, limits), failureText({ category: "step limit", log: {} }, limits)]).toEqual([
      "This question needs more time than the 240 seconds I'm allowed. An administrator can raise my time limit, or you can ask a narrower question.",
      "This question needs more steps than the 40 I'm allowed. An administrator can raise my step limit, or you can ask a narrower question.",
    ]);
    expect(JSON.stringify([streamed(429), whole].map((error) => classifyError(error)))).not.toContain("customer");
  });

  it("name a model request the route's call cap refused as the day's limit, however the SDK wrapped it, and a storage fault as unexpected", () => {
    const limits = { deadlineSeconds: 240, maxSteps: 40 };
    const refused = new ModelCallRefused();
    const wrapped = [
      refused,
      new Error("outer", { cause: refused }),
      Object.assign(new Error("outer", { cause: refused }), { name: "AI_APICallError" }),
      Object.assign(new Error("outer"), { name: "AI_RetryError", lastError: refused }),
    ];
    for (const error of wrapped) expect(failureText(classifyError(error), limits)).toBe(coreLines.spendLimit);
    // A Postgres fault while taking the call is not a used-up day, and a cause chain that loops ends the walk.
    const storage = Object.assign(new Error("synthetic storage fault"), { name: "error", code: "57P01" });
    const looped = new Error("outer");
    Object.assign(looped, { cause: new Error("inner", { cause: looped }) });
    for (const error of [storage, new Error("outer", { cause: storage }), looped]) {
      expect(classifyError(error).category).toBe("unexpected error");
      expect(failureText(classifyError(error), limits)).not.toBe(coreLines.spendLimit);
    }
  });

  it("keep upstream text out of the thread and the log when the model stream fails", async () => {
    const svc = await service([{ error: "upstream echoed: Cobalt Harbor says the server is down" }]);
    const answered = svc.nextAnswer();
    expect((await svc.ask(first)).status).toBe(202);
    await answered;
    const final = svc.replies.at(-1);
    expect(String(final?.["error"])).toMatch(/^I failed: (provider|unexpected) error/);
    expect(JSON.stringify(svc.replies)).not.toContain("Cobalt Harbor");
    expect(JSON.stringify(svc.logs)).not.toContain("Cobalt Harbor");
    expect(svc.logs.some((line) => line["event"] === "failed")).toBe(true);
  });
});

describe("the answer's parts (ADR 0042)", () => {
  it("come with the final reply: the answer with its table, each draft, the sources through the link rule, and the status with the time taken", async () => {
    const answer = [
      "Issue SUP-4242 is Escalated.",
      "",
      "| Status | Issues |",
      "| --- | --- |",
      "| ESCALATED | 1 |",
      "",
      "```draft",
      "Hi, we are looking at issue SUP-4242 now.",
      "```",
      "",
      "Sources",
      "- [Jira issue SUP-4242](https://jira.invalid/browse/SUP-4242)",
      "- [Attacker page](https://attacker.invalid/x)",
      // A reference link and its definition, which Rocket.Chat's attachment renderer would join into a link with an attribute.
      "- [Details][r]",
      '- [r]: https\\://attacker.invalid/"style="background-image:url(https\\://attacker.invalid/pixel)',
    ].join("\n");
    const svc = await service([{ toolCalls: [{ name: "jira_read_issue", input: { key: "SUP-4242" } }] }, { text: answer }], { names: toolNames });
    const answered = svc.nextAnswer();
    expect((await svc.ask(first)).status).toBe(202);
    await answered;
    const final = svc.replies.at(-1) as { text: string; rich: { answer: string; drafts: string[]; sources: { text: string; label?: string; url?: string }[]; context: string } };
    // The text is still the whole answer, for notifications, search and copy.
    expect(final.text).toContain("```draft\nHi, we are looking at issue SUP-4242 now.\n```");
    // The footer names the tool by its catalogue name.
    expect(final.text).toMatch(/\n\n_✅ Done · \d+ s · Jira issue_$/);
    // The off-host link is its label alone, so no URL is left to mark unverified, and no note follows.
    expect(final.rich.answer).toBe("Issue SUP-4242 is Escalated.\n\n| Status | Issues |\n| --- | --- |\n| ESCALATED | 1 |");
    expect(final.rich.drafts).toEqual(["Hi, we are looking at issue SUP-4242 now."]);
    // Only a link on the team's hosts comes as a link; everything else is words for the app to show as text.
    expect(final.rich.sources).toEqual([
      { label: "Jira issue SUP-4242", url: "https://jira.invalid/browse/SUP-4242", text: "" },
      // A link off the team's hosts is its label alone (ADR 0037).
      { text: "Attacker page" },
      { text: "[Details][r]" },
      // A host after "//" that no scheme starts is a bare host: its dots are escaped, so nothing in it links.
      { text: '[r]: https\\://attacker\\.invalid/"style="background-image:url(https\\://attacker\\.invalid/pixel)' },
    ]);
    // The context line is small text, so it has a text check mark; the message text keeps "✅ Done" for the release eval.
    expect(final.rich.context).toMatch(/^✓ Done · \d+ s · Jira issue$/);
  });

  // The instructions ask for citations in the Sources list and few links in the text (#98).
  it("take an answer that cites only in its Sources list: the citation check verifies each source, and the text keeps no link", async () => {
    const answer = [
      "Issue SUP-4242 is Escalated, so it is still active.",
      "",
      "Sources",
      "- [Issue SUP-4242](https://jira.invalid/browse/SUP-4242) · Escalated",
      // On the team's host, but no tool returned it: the list is checked before it is cut out.
      "- [Jira issue page](https://jira.invalid/browse/SUP-9999) · Open",
    ].join("\n");
    const svc = await service([{ toolCalls: [{ name: "jira_read_issue", input: { key: "SUP-4242" } }] }, { text: answer }], { names: toolNames });
    const answered = svc.nextAnswer();
    expect((await svc.ask(first)).status).toBe(202);
    await answered;
    const final = svc.replies.at(-1) as { text: string; rich: { answer: string; sources: { text: string; label?: string; url?: string }[] } };
    expect(final.text).toContain("[Issue SUP-4242](https://jira.invalid/browse/SUP-4242) · Escalated\n");
    expect(final.text).toContain("[Jira issue page](https://jira.invalid/browse/SUP-9999) _(unverified)_ · Open");
    // The run logs after it delivers the reply.
    await vi.waitFor(() => { expect(svc.logs.find((line) => line["event"] === "answered")).toMatchObject({ unverified: 1, linksDisarmed: 0 }); });
    expect(final.rich.answer).toMatch(/^Issue SUP-4242 is Escalated, so it is still active\.\n\n_Sources marked unverified did not come from any tool/);
    expect(final.rich.sources).toHaveLength(2);
    expect(final.rich.sources[0]).toEqual({ label: "Issue SUP-4242", url: "https://jira.invalid/browse/SUP-4242", text: "Escalated" });
    expect(final.rich.sources[1]).toMatchObject({ label: "Jira issue page", url: "https://jira.invalid/browse/SUP-9999" });
    expect(final.rich.sources[1]?.text).toContain("_(unverified)_");
  });
});

describe("a team's fixed lines", () => {
  // Behaviour: before ADR 0041 the footer and the failure lines were the core's words for every team.
  it("are what the thread shows: the team's override where it has one, with the status marker and the category kept", async () => {
    const lines = loadTeam(join(import.meta.dirname, "test", "teams"), "ledger").persona.lines;
    // A blank answer gets the team's own line; the footer keeps "✅ Done", which the release eval reads.
    const answering = await service([{ text: "  " }], { lines });
    const answered = answering.nextAnswer();
    expect((await answering.ask(first)).status).toBe(202);
    await answered;
    expect(String(answering.replies.at(-1)?.["text"])).toMatch(/^Nothing balanced: ask it another way\.\n\n_✅ Done · \d+ s_$/);

    const failing = await service([{ error: "upstream" }], { lines });
    const failed = failing.nextAnswer();
    expect((await failing.ask(first)).status).toBe(202);
    await failed;
    expect(String(failing.replies.at(-1)?.["error"])).toBe("The books didn't balance: unexpected error (Error).");
  });
});

describe("a model step that spends its whole output budget", () => {
  // Review of the Mastra 1.85 upgrade: core 1.85 turns a step that ends at its output limit with no text and no tool
  // call into an error chunk, and the thread got "unexpected error". Before it, that turn ended with no text, and the
  // thread got the team's no-answer line. It still does.
  it("ends the turn with the team's no-answer line, not a failure", async () => {
    const lines = loadTeam(join(import.meta.dirname, "test", "teams"), "ledger").persona.lines;
    const svc = await service([{ reasoning: "Weighing every ledger entry at length.", finishReason: "length" }], { lines });
    const answered = svc.nextAnswer();
    expect((await svc.ask(first)).status).toBe(202);
    await answered;
    const final = svc.replies.at(-1);
    expect(final).not.toHaveProperty("error");
    expect(String(final?.["text"])).toMatch(/^Nothing balanced: ask it another way\.\n\n_✅ Done · \d+ s_$/);
    // The run logs its end just after the final reply.
    await vi.waitFor(() => { expect(svc.logs.find((line) => line["event"] === "answered")).toMatchObject({ finishReason: "length" }); });
    expect(svc.logs.filter((line) => line["event"] === "failed")).toEqual([]);
    expect(svc.calls()).toBe(1);
  });
});
