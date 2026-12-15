import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "./config.ts";
import { connectionHealth, connectionProbes } from "./health.ts";

// Which connections the health check probes for a team (issue #90): the
// model, the app and the database always, and GitHub and Jira only when one
// of the team's tools uses them. Every upstream is a fake that answers as a
// working service does and records what was asked; every value is synthetic.

const appUrl = "http://app.invalid/api/apps/public/app-id";
const base = {
  AGENT_CORE_DATABASE_URL: "postgres://agent@db.invalid/agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: appUrl,
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
};
const everything = {
  ...base,
  AGENT_CORE_GITHUB_TOKEN: "synthetic-github-value",
  AGENT_CORE_JIRA_URL: "https://synthetic.atlassian.net",
  AGENT_CORE_JIRA_EMAIL: "svc-reader@agents.invalid", AGENT_CORE_JIRA_API_TOKEN: "synthetic-jira-value",
};
const off = { status: "off", detail: "no tool of this team uses it" };

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** Runs the health check once for a team, and returns what it reported and each request it sent, as "host/path" and whether it carried an authorization header. */
async function check(env: Record<string, string>, team: { name: string; tools: readonly string[] }) {
  const sent: string[] = [];
  const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    sent.push(`${url.host}${url.pathname}${new Headers(init?.headers).has("authorization") ? " authorized" : ""}`);
    if (url.pathname === "/api/v1/key") return Promise.resolve(Response.json({ data: { limit_remaining: 5 } }));
    if (url.pathname === "/api/v1/chat/completions") return Promise.resolve(Response.json({ choices: [{ message: { content: "OK" } }] }));
    // The app accepts the signature and refuses a request without a room.
    if (url.href === `${appUrl}/thread`) return Promise.resolve(Response.json({ error: "roomId and threadId are required" }, { status: 400 }));
    if (url.host === "api.github.com") return Promise.resolve(Response.json({ resources: {} }));
    if (url.pathname === "/rest/api/3/myself") return Promise.resolve(Response.json({ accountId: "svc" }));
    return Promise.reject(new Error(`unexpected request to ${url.host}`));
  };
  const config = loadConfig(env);
  const probes = connectionProbes(config, fetchImpl, { oneOrNone: () => Promise.resolve({ ok: 1 }) }, team);
  return { health: await connectionHealth(probes)(), sent: sent.sort() };
}

describe("the connections the health check probes", () => {
  it("checks OpenRouter via GET /api/v1/key without sending a paid completion probe, and rejects exhausted or oversized key replies", async () => {
    const config = loadConfig(base);
    const seen: string[] = [];
    let body: Response = Response.json({ data: { limit_remaining: 5 } });
    const fetchImpl: typeof fetch = async (input) => {
      const url = input instanceof Request ? input.url : input.toString();
      seen.push(url);
      return body.clone();
    };
    const probes = connectionProbes(config, fetchImpl, { oneOrNone: async () => ({ ok: 1 }) }, { name: "docs", tools: [] });
    expect(await probes["model"]!()).toEqual({ status: "ok" });
    body = Response.json({ data: { limit_remaining: 0 } });
    expect(await probes["model"]!()).toEqual({ status: "degraded", detail: "the key has no credit left" });
    body = new Response(null, { status: 401 });
    expect(await probes["model"]!()).toEqual({ status: "degraded", detail: "OpenRouter refused the credential (HTTP 401)" });
    body = new Response("x".repeat(17 * 1024), { status: 200 });
    await expect(probes["model"]!()).rejects.toThrow();
    expect((await connectionHealth({ model: probes["model"]! }, { okMs: 0, degradedMs: 0 })()).connections["model"]).toMatchObject({ status: "degraded" });
    expect(seen.every((u) => u === "https://openrouter.ai/api/v1/key")).toBe(true);
  });

  it("reads the meter's last key result without sending any HTTP request when supplied", async () => {
    const config = loadConfig(base);
    const fetchImpl: typeof fetch = () => Promise.reject(new Error("should not call fetch"));
    const okProbes = connectionProbes(
      config,
      fetchImpl,
      { oneOrNone: async () => ({ ok: 1 }) },
      { name: "docs", tools: [] },
      undefined,
      { meterKeyResult: () => ({ status: "ok" }) },
    );
    expect(await okProbes["model"]!()).toEqual({ status: "ok" });
    const exhaustedProbes = connectionProbes(
      config,
      fetchImpl,
      { oneOrNone: async () => ({ ok: 1 }) },
      { name: "docs", tools: [] },
      undefined,
      { meterKeyResult: () => ({ status: "degraded", detail: "the key has no credit left" }) },
    );
    expect(await exhaustedProbes["model"]!()).toEqual({ status: "degraded", detail: "the key has no credit left" });
  });

  it("leaves GitHub and Jira off for a docs-only team with none of their settings, and stays ok", async () => {
    const { health, sent } = await check(base, { name: "docs", tools: ["docs_search", "docs_read"] });
    expect(health).toEqual({
      status: "ok",
      connections: { model: { status: "ok" }, rocketchat: { status: "ok" }, github: off, jira: off, database: { status: "ok" } },
    });
    expect(sent).toEqual(["app.invalid/api/apps/public/app-id/thread", "openrouter.ai/api/v1/key authorized"]);
  });

  it("leaves them off even when their settings are there, and sends them nothing", async () => {
    const { health, sent } = await check(everything, { name: "docs", tools: ["docs_search"] });
    expect(health.connections).toMatchObject({ github: off, jira: off });
    expect(sent.filter((request) => !request.startsWith("openrouter.ai/") && !request.startsWith("app.invalid/"))).toEqual([]);
  });

  it("probes every connection for a team that uses GitHub and Jira", async () => {
    const { health, sent } = await check(everything, { name: "all", tools: ["github_search_issues", "jira_search"] });
    expect(health).toEqual({
      status: "ok",
      connections: { model: { status: "ok" }, rocketchat: { status: "ok" }, github: { status: "ok" }, jira: { status: "ok" }, database: { status: "ok" } },
    });
    expect(sent).toEqual(expect.arrayContaining(["api.github.com/rate_limit authorized", "synthetic.atlassian.net/rest/api/3/myself authorized"]));
  });

  it("still reports Jira missing for a team that turns a Jira tool on without its settings", async () => {
    const { health } = await check(base, { name: "escalations", tools: ["jira_search"] });
    expect(health.status).toBe("ok");
    expect(health.connections).toEqual({
      model: { status: "ok" }, rocketchat: { status: "ok" }, github: off,
      jira: { status: "missing", detail: "not set up, so its tools are off" }, database: { status: "ok" },
    });
  });

  it("asks GitHub without a token for a team whose GitHub tools need none, and reports code search missing without one", async () => {
    const releases = await check(base, { name: "qa", tools: ["docs_search", "github_search_releases", "github_latest_releases"] });
    expect(releases.health.connections["github"]).toEqual({ status: "ok" });
    expect(releases.sent).toContain("api.github.com/rate_limit");
    const code = await check(base, { name: "code", tools: ["github_search_code"] });
    expect(code.health.connections["github"]).toEqual({ status: "missing", detail: "no token: code search, compare and folder listing are off" });
    expect(code.sent.filter((request) => request.startsWith("api.github.com"))).toEqual([]);
  });
});
