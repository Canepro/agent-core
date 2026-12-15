// Credentials reach only their intended receivers: every captured delivery of a key header is compared as a whole
// multiset, and a wrong destination is refused on the production send path before any key is read. Synthetic inputs only.
import { expect, it, vi } from "vitest";
import { loadConfig } from "../config.ts";
import { connectionProbes } from "../health.ts";
import { dispatches } from "../model-route.ts";
import { signatureHeader, timestampHeader, verify } from "../signing.ts";
import { inToolCall } from "../test/ledger.ts";
import { githubReader } from "./github.ts";
import { jiraReader } from "./jira.ts";
import { routerModel } from "./model.ts";
import type * as revealModule from "../secrets/reveal.ts";

// Every key the model path reads goes through reveal(); the count shows a refused send read none.
const keyReads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../secrets/reveal.ts", async (actual) => {
  const real = await actual<typeof revealModule>();
  return { ...real, reveal: (...args: Parameters<typeof real.reveal>) => { keyReads.count += 1; return real.reveal(...args); } };
});
/** The innermost message of an error, through the SDK's wrapping causes. */
const refusal = async (send: PromiseLike<unknown>) => {
  let error: unknown = await Promise.resolve(send).then(() => undefined, (thrown: unknown) => thrown);
  while (error instanceof Error && error.cause instanceof Error) error = error.cause;
  return error instanceof Error ? error.message : String(error);
};
const actor = "synthetic@unit.invalid";
const config = (key: string, modelUrl?: string) => loadConfig({
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/synthetic",
  AGENT_CORE_ROCKETCHAT_APP_URL: "https://chat.invalid/app",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-chat",
  AGENT_CORE_OPENROUTER_API_KEY: key,
  AGENT_CORE_GITHUB_TOKEN: "synthetic-github",
  AGENT_CORE_JIRA_URL: "https://fixture.atlassian.net",
  AGENT_CORE_JIRA_EMAIL: actor,
  AGENT_CORE_JIRA_API_TOKEN: "synthetic-jira",
  ...(modelUrl && { AGENT_CORE_MODEL_PROVIDER: "openrouter", AGENT_CORE_MODEL: "openai/gpt-6-luna", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100", AGENT_CORE_MODEL_URL: modelUrl }),
});

it("receives tool, connection-health and answer credentials only at their intended destination", async () => {
  const seen: { url: string; method: string; redirect: RequestRedirect | undefined; body: string; headers: Headers }[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    seen.push({ url, method: init?.method ?? "GET", redirect: init?.redirect,
      body: await new Response(init?.body).text(), headers });
    if (url.endsWith("/oauth/v2/token")) return Response.json({ access_token: "synthetic-"+new URL(url).hostname });
    if (url.startsWith("https://answer.invalid/")) return new Response(null, { status: 400 });
    return Response.json({});
  };
  const settings = config("synthetic-health");
  const jira = settings.jira!;
  const gitAuth = "Bearer synthetic-github";
  const jiraAuth = "Basic "+Buffer.from(actor+":synthetic-jira").toString("base64");
  const gh = githubReader(settings.github.credential, transport);
  const jr = jiraReader(jira, transport);
  await expect(gh("/rate_limit")).rejects.toThrow();
  await expect(jr("/myself", {})).rejects.toThrow();
  expect(seen).toHaveLength(0);
  await inToolCall(() => gh("/user"));
  await inToolCall(() => jr("/myself", { fixture: "1" }));
  const health = connectionProbes(settings, transport, { oneOrNone: () => Promise.resolve(null) },
    { name: "fixture", tools: ["github_search_issues", "jira_search"] });
  await Promise.all([health["github"]!(), health["jira"]!(), health["model"]!()]);
  const original = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
  try {
    globalThis.fetch = transport;
    const answer = dispatches(config("synthetic-answer", "https://answer.invalid/v1"), "fixture").answer;
    const model = routerModel(answer.route);
    await expect(model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "synthetic question" }] }] })).rejects.toThrow();
  } finally { Object.defineProperty(globalThis, "fetch", original); }
  const publicApi = "https://api.github.com";
  const jiraApi = "https://fixture.atlassian.net/rest/api/3";
  const router = "https://openrouter.ai/api/v1";
  const expected: [string, string, string][] = [
    [publicApi+"/user", "GET", gitAuth], [jiraApi+"/myself?fixture=1", "GET", jiraAuth],
    [publicApi+"/rate_limit", "GET", gitAuth], [jiraApi+"/myself", "GET", jiraAuth],
    [router+"/key", "GET", "Bearer synthetic-health"],
    ["https://answer.invalid/v1/chat/completions", "POST", "Bearer synthetic-answer"],
  ];
  // Compare the complete observed multiset, including unexpected and duplicate deliveries.
  const keyHeaders = new Set(["authorization", "x-api-key", "api-key", "x-goog-api-key"]);
  const deliveries = seen.flatMap(s => [...keyHeaders].filter(name => s.headers.has(name))
    .map(name => [s.url,s.method,name,s.headers.get(name)]));
  const required = expected.map(([url,method,value]) => [url,method,"authorization",value]);
  expect(deliveries.map(row => JSON.stringify(row)).sort()).toEqual(required.map(row => JSON.stringify(row)).sort());
  expect(seen.every(s => s.redirect === "error")).toBe(true);
  expect(seen.filter(s => ![...keyHeaders].some(name => s.headers.has(name)))).toEqual([]);
});

it("refuses a wrong destination on the send path, and signs app, health and executor requests only for their receivers", async () => {
  const seen: { url: string; method: string; headers: Headers; body: string }[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    seen.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: await new Response(init?.body).text() });
    if (url.includes("executor.invalid")) return new Response(JSON.stringify({}), { status: 500 });
    return new Response(null, { status: 400 });
  };
  // An answer turned to another host is refused before its key is read: no delivery and no key read.
  // The allowed send reads the key once.
  const answer = dispatches(config("synthetic-answer", "https://answer.invalid/v1"), "fixture").answer;
  const original = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  try {
    globalThis.fetch = transport;
    const model = routerModel(answer.route);
    const prompt = { prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "synthetic question" }] }] };
    let reads = keyReads.count;
    await expect(model.doGenerate(prompt)).rejects.toThrow();
    expect(keyReads.count - reads).toBe(1);
    const installed = globalThis.fetch;
    // A send turned to another host, or carrying a key header the engine did not fill beside its own, is refused.
    const rows: [(url: string, headers: Headers) => string, string][] = [
      [(url) => url.replace("answer.invalid", "elsewhere.invalid"), "model-destination-refused"],
      [(url, headers) => { headers.set("proxy-authorization", "Bearer synthetic-ambient"); return url; }, "model-credential-unsupported"],
    ];
    for (const [turn, expected] of rows) {
      const turned: typeof fetch = (input, init) => {
        const headers = new Headers(init?.headers);
        return installed(turn(input instanceof Request ? input.url : input instanceof URL ? input.href : input, headers), { ...init, headers });
      };
      Object.defineProperty(globalThis, "fetch", { configurable: true, get: () => turned, set: () => undefined });
      reads = keyReads.count;
      expect(await refusal(model.doGenerate(prompt))).toBe(expected);
      expect(keyReads.count).toBe(reads);
    }
  } finally { if (original) Object.defineProperty(globalThis, "fetch", original); }
  expect(seen.map(s => s.url)).toEqual(["https://answer.invalid/v1/chat/completions"]);
  // A GitHub path that does not start at the API root is refused before a send.
  await expect(inToolCall(() => githubReader("synthetic-github", transport)("evil.invalid/x"))).rejects.toThrow("github-path-refused");
  expect(seen).toHaveLength(1);
  // The Rocket.Chat health probe signs for the configured app only, over the exact body it sends.
  const settings = config("synthetic-health");
  await connectionProbes(settings, transport, { oneOrNone: () => Promise.resolve(null) }, { name: "fixture", tools: [] })["rocketchat"]?.();
  const probe = seen.at(-1);
  expect([seen.length, probe?.url, probe?.method]).toEqual([2, "https://chat.invalid/app/thread", "POST"]);
  expect(probe && verify("synthetic-chat", probe.headers.get(signatureHeader) ?? undefined, probe.headers.get(timestampHeader) ?? undefined, probe.body)).toBe(true);
  expect(probe && verify("synthetic-chat", probe.headers.get(signatureHeader) ?? undefined, probe.headers.get(timestampHeader) ?? undefined, probe.body + " ")).toBe(false);
});
