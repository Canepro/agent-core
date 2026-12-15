import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAgent } from "./agent.ts";
import { loadConfig, modelConfig } from "./config.ts";
import { answer } from "./run.ts";
import { writeLog } from "./log-line.ts";
import { agentRegistration, publishInstallation } from "./secrets/registered.ts";
import { coreLines } from "./persona.ts";
import { loadTeam, teamsDir } from "./team.ts";

// The prompt exit and the run log, through the real agent, its processors, the model transport and answer().
// Only fetch is fake: it is the provider and the app, and it keeps every byte it is sent. The registered
// values arrive the way they do in production: the model key when the agent's model is built, the Jira token
// from the loaded configuration. Memory is Mastra's InMemoryStore, a stand-in for the Postgres store.

const appUrl = "http://app.invalid/api/apps/public/app-id";
const completions = "https://openrouter.ai/api/v1/chat/completions";
const modelKey = "synthetic-router-value";
// Upper case and short enough for safeCode, so it passes today's error-code shape check.
const upstreamCode = "SYNTHETIC_UPSTREAM_CODE_7";
const env = {
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: appUrl,
  AGENT_CORE_OPENROUTER_API_KEY: modelKey,
  AGENT_CORE_JIRA_URL: "https://synthetic.atlassian.net",
  AGENT_CORE_JIRA_EMAIL: "fixture@example.invalid",
  AGENT_CORE_JIRA_API_TOKEN: upstreamCode,
};

afterEach(() => { vi.unstubAllGlobals(); });

const sse = (frames: unknown[]) => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "gen-synthetic", object: "chat.completion.chunk", created: 0, model: "openai/gpt-6-luna", choices: [{ index: 0, delta, finish_reason: finish }] });
const words = (text: string) => sse([chunk({ role: "assistant", content: text }, null), chunk({}, "stop")]);
const callsLookup = () => sse([chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] }, null), chunk({}, "tool_calls")]);

async function ask(question: string, replies: Response[], code: string, extra: { title?: string; instructions?: string; replyId?: string; appStatus?: number } = {}) {
  const provider: string[] = [];
  const app: Record<string, unknown>[] = [];
  const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    const body = typeof init?.body === "string" ? init.body : "";
    if (url === completions) { provider.push(body); return Promise.resolve(replies.shift() ?? words("Done.")); }
    if (url === `${appUrl}/reply`) { app.push(JSON.parse(body) as Record<string, unknown>); return Promise.resolve(Response.json({ ok: true }, { status: extra.appStatus ?? 200 })); }
    throw new Error("unexpected request");
  };
  vi.stubGlobal("fetch", fetchImpl);
  const config = loadConfig(env);
  publishInstallation([agentRegistration("fixture", config)], false);
  const loaded = loadTeam(teamsDir, "default-seat");
  const team = extra.instructions === undefined ? loaded : { ...loaded, instructionParts: [...loaded.instructionParts ?? [], { kind: "text" as const, text: "\n\n" + extra.instructions }] };
  // A tool that fails the way tools/http.ts's failure() reports an upstream error: a status and the provider's code.
  const lookup = createTool({ id: "lookup", description: "Looks up the synthetic record.", inputSchema: z.object({}), execute: () => Promise.resolve({ error: "The service answered HTTP 502.", status: 502, errorCode: code }) });
  const storage = new InMemoryStore();
  const agent = createAgent({ team, model: modelConfig(config), storage, tools: { lookup }, maxSteps: 4 });
  // Read the bytes the same writer sends to stdout in both engine entry points.
  const printed: string[] = [];
  const output = vi.spyOn(console, "log").mockImplementation((text: unknown) => { printed.push(String(text)); });
  const category = await answer({ agent, appUrl, secret: env.AGENT_CORE_ROCKETCHAT_APP_SECRET, fetch: fetchImpl, maxSteps: 4, deadlineMs: 8000, log: writeLog, flushMs: 0, retryDelaysMs: [], linkHosts: new Set() },
    { replyId: extra.replyId ?? "reply1", roomId: "room1", threadId: "thread1", question, user: { id: "u1", username: "jade" }, ...(extra.title === undefined ? {} : { title: extra.title }) }).finally(() => { output.mockRestore(); });
  const logs = printed.map(line => JSON.parse(line) as Record<string, unknown>);
  const memory = await agent.getMemory();
  // A refused title leaves no thread at all, so its messages are read only when the thread exists.
  const thread = await memory?.getThreadById({ threadId: "rc-thread1" });
  const recalled = thread ? await memory?.recall({ threadId: "rc-thread1", resourceId: "rc-room-room1", perPage: false }) : undefined;
  const rows = JSON.stringify([recalled?.messages ?? [], thread ?? null]);
  const appears = (value: string) => ({ wire: provider.filter(body => body.includes(value)).length, log: logs.filter(line => JSON.stringify(line).includes(value)).length, rows: rows.split(value).length - 1, app: app.filter(reply => JSON.stringify(reply).includes(value)).length });
  return { category, provider, final: app.at(-1), logs, rows, appears };
}

it("refuses a question, a thread title or standing instructions that hold a registered value before any model request, with the fixed refusal", async () => {
  const cases = [
    await ask(`Is ${modelKey} still valid?`, [words("It is.")], "FORBIDDEN"),
    await ask("Is the synthetic gateway still valid?", [words("It is.")], "FORBIDDEN", { title: `Gateway ${modelKey}` }),
    // The input hook never sees standing instructions: only the request hook does, so this case proves it alone.
    await ask("Is the synthetic gateway still valid?", [words("It is.")], "FORBIDDEN", { instructions: `The upstream code is ${upstreamCode}.` }),
  ];
  for (const [index, refused] of cases.entries()) {
    const value = index === 2 ? upstreamCode : modelKey;
    expect(refused.appears(value)).toEqual({ wire: 0, log: 0, rows: 0, app: 0 });
    expect(refused.provider).toEqual([]);
    expect(refused.category).toBe("question refused");
    expect(refused.final).toMatchObject({ error: coreLines.questionRefused });
  }
  // The neighbour: ordinary text, title and instructions reach the provider as typed and are answered.
  const answered = await ask("Is the synthetic gateway still valid?", [words("It is.")], "FORBIDDEN", { title: "Gateway check", instructions: "Answer briefly." });
  expect(answered.category).toBeUndefined();
  expect(answered.appears("Is the synthetic gateway still valid?").wire).toBeGreaterThan(0);
  expect(answered.appears("Gateway check").rows).toBeGreaterThan(0);
});

it("withholds a registered value that passes the error-code shape from the run log and the next request, and keeps an ordinary code", async () => {
  const withheld = await ask("Look up the record.", [callsLookup(), words("The lookup failed.")], upstreamCode);
  expect(withheld.appears(upstreamCode)).toEqual({ wire: 0, log: 0, rows: 0, app: 0 });
  expect(withheld.provider).toHaveLength(1);
  expect(withheld.logs.find(line => line["event"] === "tool-failed")).toMatchObject({ tool: "lookup", status: 502, errorCode: "withheld" });
  expect(withheld.category).toBe("question refused");
  const kept = await ask("Look up the record.", [callsLookup(), words("The lookup failed.")], "FORBIDDEN");
  expect(kept.logs.find(line => line["event"] === "tool-failed")).toMatchObject({ tool: "lookup", status: 502, errorCode: "FORBIDDEN" });
  expect(kept.category).toBeUndefined();
});

it("withholds a registered value from the legacy reply's own refused line, and keeps an ordinary reply id", async () => {
  const refused = await ask("Is the synthetic gateway still valid?", [words("It is.")], "FORBIDDEN", { replyId: upstreamCode, appStatus: 400 });
  expect(refused.appears(upstreamCode).log).toBe(0);
  expect(refused.logs.filter(line => line["event"] === "reply-refused")).not.toEqual([]);
  for (const line of refused.logs.filter(entry => entry["event"] === "reply-refused")) expect(line).toMatchObject({ replyId: "withheld", status: 400 });
  const kept = await ask("Is the synthetic gateway still valid?", [words("It is.")], "FORBIDDEN", { appStatus: 400 });
  expect(kept.logs.find(line => line["event"] === "reply-refused")).toMatchObject({ replyId: "reply1", status: 400 });
});
