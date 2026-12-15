import { beforeAll, describe, expect, it } from "vitest";
import { checkAnswer } from "../checks.ts";
import { loadConfig } from "../config.ts";
import { connectionProbes } from "../health.ts";
import { publishInstallation } from "../secrets/registered.ts";
import { askedBy, testAccess } from "../test/ledger.ts";
import { answerLinkHosts, requireSettings, type ToolName } from "./catalogue.ts";
import { teamTools } from "./index.ts";

// The Jira tools as the agent gets them (teamTools), against a fake Jira that
// answers like Jira Cloud's REST API v3. Every key, name and address is synthetic.

const base = {
  AGENT_CORE_DATABASE_URL: "postgres://agent@db.invalid/agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid/api/apps/public/app-id",
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
};
const site = "https://synthetic.atlassian.net";
const credentials = { AGENT_CORE_JIRA_URL: site, AGENT_CORE_JIRA_EMAIL: "svc-reader@agents.invalid", AGENT_CORE_JIRA_API_TOKEN: "synthetic-jira-value" };
const cloudId = "0b6e7a52-3c1d-4f8e-9a2b-5d4c3b2a1f00";

interface Seen { url: URL; method: string; authorization: string | null; redirect: RequestRedirect | undefined }

/** Answers by origin and path; a number is an HTTP status with a body Jira might send. Anything else is a test error. */
function fakeJira(routes: Record<string, unknown>) {
  const seen: Seen[] = [];
  const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    seen.push({ url, method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
    const route = routes[`${url.origin}${url.pathname}`];
    if (route === undefined) return Promise.reject(new Error(`unexpected request to ${url.toString()}`));
    return Promise.resolve(typeof route === "number" ? Response.json({ errorMessages: ["Field 'secretfield' echoed from the query"] }, { status: route }) : Response.json(route));
  };
  return { fetchImpl, seen };
}

async function call(env: Record<string, string>, http: ReturnType<typeof fakeJira>, name: ToolName, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = teamTools([name], loadConfig({ ...base, ...env }), http.fetchImpl, testAccess())[name] as unknown as { execute: (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>> };
  return tool.execute(input, { requestContext: askedBy() });
}

const issue = (key: string, extra: Record<string, unknown> = {}) => ({
  id: "10001", key,
  fields: {
    summary: "Push notifications stop after upgrade", status: { name: "In Progress", statusCategory: { name: "In Progress" } }, priority: { name: "High" },
    assignee: { displayName: "Dana Reyes", emailAddress: "dana.reyes@agents.invalid" }, updated: "2026-11-04T10:00:00.000+0000",
    issuetype: { name: "Bug" }, project: { key: "SUP", name: "Support" }, ...extra,
  },
});

const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const text = (value: string, marks?: unknown[]) => ({ type: "text", text: value, ...(marks === undefined ? {} : { marks }) });
const doc = (...content: unknown[]) => ({ type: "doc", version: 1, content });

describe("jira_search", () => {
  it("asks the configured site for at most the limit with the summary fields, and returns each issue's state and link", async () => {
    // A third issue past the limit is not returned, whatever Jira sends.
    const jira = fakeJira({ [`${site}/rest/api/3/search/jql`]: { issues: [issue("SUP-7"), issue("SUP-9"), issue("SUP-11")], nextPageToken: "next", isLast: false } });
    const result = await call(credentials, jira, "jira_search", { jql: "project = SUP AND text ~ \"push\" ORDER BY updated DESC", limit: 2 });
    expect(jira.seen).toHaveLength(1);
    const query = jira.seen[0]?.url.searchParams;
    expect(query?.get("jql")).toBe("project = SUP AND text ~ \"push\" ORDER BY updated DESC");
    expect(query?.get("maxResults")).toBe("2");
    expect(query?.get("fields")).toBe("summary,status,priority,assignee,updated,issuetype,project");
    expect(result).toEqual({
      moreResults: true,
      issues: ["SUP-7", "SUP-9"].map((key) => ({
        key, url: `${site}/browse/${key}`, summary: "Push notifications stop after upgrade", status: "In Progress", statusCategory: "In Progress",
        priority: "High", assignee: "Dana Reyes", updated: "2026-11-04T10:00:00.000+0000", issueType: "Bug", project: { key: "SUP", name: "Support" },
      })),
    });
  });

  it("refuses more than 20 results without asking Jira", async () => {
    const jira = fakeJira({});
    const result = await call(credentials, jira, "jira_search", { jql: "project = SUP", limit: 50 });
    expect(result["error"]).toBeTruthy();
    expect(jira.seen).toEqual([]);
  });

  it("explains a refused query without passing on what Jira said", async () => {
    const jira = fakeJira({ [`${site}/rest/api/3/search/jql`]: 400 });
    const result = await call(credentials, jira, "jira_search", { jql: "order by key desc" });
    expect(String(result["error"])).toMatch(/^Jira refused the query \(HTTP 400\)/);
    expect(JSON.stringify(result)).not.toContain("secretfield");
  });
});

describe("jira_read_issue", () => {
  it("gives the description and the newest comments as plain text, without marking the issue viewed", async () => {
    const description = doc(
      { type: "heading", attrs: { level: 2 }, content: [text("Steps")] },
      paragraph(text("Seen by "), { type: "mention", attrs: { id: "abc", text: "@Dana Reyes" } }, text(" on "), { type: "date", attrs: { timestamp: "1762300800000" } }, { type: "hardBreak" }, text("see "), text("the ticket", [{ type: "link", attrs: { href: "https://example.invalid/t/1" } }])),
      { type: "orderedList", attrs: { order: 1 }, content: [
        { type: "listItem", content: [paragraph(text("Upgrade to 8.9"))] },
        { type: "listItem", content: [paragraph(text("Send a message")), { type: "bulletList", content: [{ type: "listItem", content: [paragraph(text("on iOS"))] }] }] },
      ] },
      { type: "codeBlock", attrs: { language: "yaml" }, content: [text("push:\n  gateway: timeout  \n\n\n  retries: 3")] },
      { type: "table", content: [
        { type: "tableRow", content: [{ type: "tableHeader", content: [paragraph(text("Version"))] }, { type: "tableHeader", content: [paragraph(text("Works"))] }] },
        { type: "tableRow", content: [{ type: "tableCell", content: [paragraph(text("8.8"))] }, { type: "tableCell", content: [paragraph({ type: "status", attrs: { text: "YES" } })] }] },
      ] },
      { type: "mediaSingle", content: [{ type: "media", attrs: { id: "m1", type: "file" } }] },
      { type: "expand", attrs: { title: "Logs" }, content: [paragraph(text("timeout at 10:02"))] },
    );
    const jira = fakeJira({
      [`${site}/rest/api/3/issue/SUP-7`]: issue("SUP-7", { description, created: "2026-11-01T09:00:00.000+0000" }),
      [`${site}/rest/api/3/issue/SUP-7/comment`]: { total: 12, comments: [
        { author: { displayName: "Lee Park" }, created: "2026-11-04T09:00:00.000+0000", body: doc(paragraph(text("Fixed in "), { type: "inlineCard", attrs: { url: `${site}/browse/SUP-8` } })) },
        { author: { displayName: "Dana Reyes" }, created: "2026-11-03T09:00:00.000+0000", body: doc(paragraph(text("Reproduced."))) },
        // One past the count asked for is not returned, whatever Jira sends.
        { author: { displayName: "Sam Ortiz" }, created: "2026-11-02T09:00:00.000+0000", body: doc(paragraph(text("Opened."))) },
      ] },
    });
    const result = await call(credentials, jira, "jira_read_issue", { key: "sup-7", comments: 2 });
    expect(result["description"]).toBe([
      "Steps",
      "Seen by @Dana Reyes on 2025-11-05\nsee the ticket (https://example.invalid/t/1)",
      "1. Upgrade to 8.9\n2. Send a message\n  - on iOS",
      "```\npush:\n  gateway: timeout  \n\n\n  retries: 3\n```",
      "Version | Works\n8.8 | [YES]",
      "[attachment]",
      "Logs\ntimeout at 10:02",
    ].join("\n\n"));
    expect(result).toMatchObject({ key: "SUP-7", url: `${site}/browse/SUP-7`, status: "In Progress", created: "2026-11-01T09:00:00.000+0000", commentsTotal: 12 });
    expect(result["latestComments"]).toEqual([
      { author: "Lee Park", created: "2026-11-04T09:00:00.000+0000", body: `Fixed in ${site}/browse/SUP-8` },
      { author: "Dana Reyes", created: "2026-11-03T09:00:00.000+0000", body: "Reproduced." },
    ]);
    const [read, comments] = jira.seen;
    expect(read?.url.searchParams.get("updateHistory")).toBe("false");
    expect(comments?.url.searchParams.get("orderBy")).toBe("-created");
    expect(comments?.url.searchParams.get("maxResults")).toBe("2");
  });

  it("redacts every address and cuts a long issue to the Zoho caps, saying it did", async () => {
    const long = (who: string) => doc(paragraph(text(`Contact ${who}@cobalt.invalid. ${"The push gateway times out again. ".repeat(400)}`)));
    const jira = fakeJira({
      [`${site}/rest/api/3/issue/SUP-7`]: issue("SUP-7", { summary: "Escalation for ops@cobalt.invalid", description: long("ana.lima") }),
      [`${site}/rest/api/3/issue/SUP-7/comment`]: { total: 10, comments: Array.from({ length: 10 }, (_, index) => ({ author: { displayName: `Agent ${String(index)}` }, body: long(`agent${String(index)}`) })) },
    });
    const result = await call(credentials, jira, "jira_read_issue", { key: "SUP-7", comments: 10 });
    const json = JSON.stringify(result);
    expect(json).not.toMatch(/@cobalt|ana\.lima|agents\.invalid/);
    expect(result["summary"]).toBe("Escalation for [redacted_email]");
    // The Zoho caps, 32768 bytes since 6 November 2026 (ADR 0035).
    expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(32_768);
    expect(result["cut"]).toMatchObject({ note: expect.stringContaining("partial") as unknown });
    expect(result["emailAddressesRedacted"]).toBe(12);
  });
});

describe("a registered value in an issue's summary fields", () => {
  // The summary, the assignee's name and the project's name are redacted whole before recordLimits can cut them
  // (source-text.ts): a registered value there withholds the result rather than leaving a cut fragment. The value is
  // built at run time and is no secret shape, so only the registered check can catch it.
  const value = ["regval", "2synthetic", "jirafixture", "notasecret42"].join("");
  beforeAll(() => { publishInstallation([{ source: "agent:fixture", values: [value] }], true); });

  it("withholds jira_search and jira_read_issue whole, including a summary long enough for the caps to cut", async () => {
    const long = `${"Push gateway times out after the upgrade. ".repeat(900)}${value}`;
    for (const fields of [{ summary: long }, { assignee: { displayName: value } }, { project: { key: "SUP", name: value } }]) {
      const jira = fakeJira({
        [`${site}/rest/api/3/search/jql`]: { issues: [issue("SUP-9", fields)], isLast: true },
        [`${site}/rest/api/3/issue/SUP-9`]: issue("SUP-9", fields),
      });
      const field = Object.keys(fields).join("");
      expect(await call(credentials, jira, "jira_search", { jql: "project = SUP", limit: 10 }), `jira_search ${field}`).toEqual({ error: "content-withheld" });
      expect(await call(credentials, jira, "jira_read_issue", { key: "SUP-9", comments: 0 }), `jira_read_issue ${field}`).toEqual({ error: "content-withheld" });
    }
  });

  it("withholds jira_read_issue whole when a comment author's display name holds the value (G3-OPS-12)", async () => {
    const comments = { total: 2, comments: [
      { author: { displayName: "Lee Park" }, created: "2026-11-04T09:00:00.000+0000", body: doc(paragraph(text("Reproduced."))) },
      { author: { displayName: `Agent ${value}` }, created: "2026-11-03T09:00:00.000+0000", body: doc(paragraph(text("Opened."))) },
    ] };
    const jira = fakeJira({ [`${site}/rest/api/3/issue/SUP-9`]: issue("SUP-9"), [`${site}/rest/api/3/issue/SUP-9/comment`]: comments });
    expect(await call(credentials, jira, "jira_read_issue", { key: "SUP-9", comments: 5 })).toEqual({ error: "content-withheld" });
  });
});

describe("a Jira link in an answer", () => {
  it("stays clickable on the configured site, while a link elsewhere does not (ADR 0037)", async () => {
    const jira = fakeJira({ [`${site}/rest/api/3/search/jql`]: { issues: [issue("SUP-7")], isLast: true } });
    const results = [{ tool: "jira_search", result: await call(credentials, jira, "jira_search", { jql: "project = SUP" }) }];
    const hosts = answerLinkHosts(["jira_search", "jira_read_issue"], loadConfig({ ...base, ...credentials }));
    const checked = checkAnswer(`SUP-7 is In Progress: [SUP-7](${site}/browse/SUP-7). The customer's page is https://evil.invalid/x.`, results, JSON.stringify(results), hosts);
    expect(checked.text).toContain(`[SUP-7](${site}/browse/SUP-7).`);
    expect(checked.text).not.toContain(`${site}/browse/SUP-7) _(unverified)_`);
    expect(checked.text).toContain("`https://evil.invalid/x`");
    expect(checked.linksDisarmed).toBe(1);
  });
});

describe("a Jira issue that cannot be read", () => {
  it("is not found when Jira answers 404 for the issue", async () => {
    const jira = fakeJira({ [`${site}/rest/api/3/issue/SUP-404`]: 404 });
    expect(await call(credentials, jira, "jira_read_issue", { key: "SUP-404" })).toEqual({ found: false, key: "SUP-404", status: 404 });
  });

  it("keeps the issue and says the comments failed when only the comments do", async () => {
    const jira = fakeJira({ [`${site}/rest/api/3/issue/SUP-7`]: issue("SUP-7"), [`${site}/rest/api/3/issue/SUP-7/comment`]: 404 });
    const result = await call(credentials, jira, "jira_read_issue", { key: "SUP-7" });
    expect(result).toMatchObject({ key: "SUP-7", status: "In Progress", latestComments: [], commentsError: "Jira answered HTTP 404" });
    expect(result["found"]).toBeUndefined();
  });
});

describe("the Jira host", () => {
  it("is the configured one for every request, which is a GET with the token, and no key can change the path", async () => {
    const routes = { [`${site}/rest/api/3/search/jql`]: { issues: [], isLast: true }, [`${site}/rest/api/3/issue/SUP-1`]: issue("SUP-1"), [`${site}/rest/api/3/issue/SUP-1/comment`]: { comments: [] } };
    const jira = fakeJira(routes);
    for (const key of ["../../myself", "SUP-1/../../myself", "https://evil.invalid/SUP-1", "SUP-1?expand=x", "SUP-1#x", "evil.invalid", "SUP-1/comment"]) {
      expect((await call(credentials, jira, "jira_read_issue", { key }))["error"]).toBeTruthy();
    }
    expect(jira.seen).toEqual([]);
    await call(credentials, jira, "jira_search", { jql: "project = SUP AND text ~ \"https://evil.invalid/x\"" });
    await call(credentials, jira, "jira_read_issue", { key: "SUP-1" });
    expect(jira.seen.map((request) => `${request.method} ${request.url.origin}${request.url.pathname}`)).toEqual([
      `GET ${site}/rest/api/3/search/jql`, `GET ${site}/rest/api/3/issue/SUP-1`, `GET ${site}/rest/api/3/issue/SUP-1/comment`,
    ]);
    // A redirect could lead to another host, so every request refuses one.
    expect(new Set(jira.seen.map((request) => request.redirect))).toEqual(new Set(["error"]));
    expect(new Set(jira.seen.map((request) => request.authorization))).toEqual(new Set([`Basic ${Buffer.from("svc-reader@agents.invalid:synthetic-jira-value").toString("base64")}`]));
  });

  it("is Atlassian's gateway for a cloud id, while links stay on the site", async () => {
    const gateway = `https://api.atlassian.com/ex/jira/${cloudId}`;
    const jira = fakeJira({ [`${gateway}/rest/api/3/search/jql`]: { issues: [issue("SUP-7")], isLast: true } });
    const result = await call({ ...credentials, AGENT_CORE_JIRA_CLOUD_ID: cloudId.toUpperCase() }, jira, "jira_search", { jql: "project = SUP" });
    expect(jira.seen.map((request) => `${request.url.origin}${request.url.pathname}`)).toEqual([`${gateway}/rest/api/3/search/jql`]);
    expect(result).toMatchObject({ moreResults: false, issues: [{ key: "SUP-7", url: `${site}/browse/SUP-7` }] });
  });

  it.each([
    ["AGENT_CORE_JIRA_URL", "https://jira.evil.invalid", "AGENT_CORE_JIRA_URL must be an Atlassian Cloud site"],
    ["AGENT_CORE_JIRA_URL", "http://example.atlassian.net", "AGENT_CORE_JIRA_URL must be an Atlassian Cloud site"],
    ["AGENT_CORE_JIRA_URL", "https://example.atlassian.net.evil.invalid", "AGENT_CORE_JIRA_URL must be an Atlassian Cloud site"],
    ["AGENT_CORE_JIRA_URL", "https://reader@example.atlassian.net", "AGENT_CORE_JIRA_URL must be an Atlassian Cloud site"],
    ["AGENT_CORE_JIRA_URL", "https://example.atlassian.net/../x", "AGENT_CORE_JIRA_URL must be an Atlassian Cloud site"],
    ["AGENT_CORE_JIRA_CLOUD_ID", "../../evil", "AGENT_CORE_JIRA_CLOUD_ID must be the site's cloud id"],
  ])("refuses %s %s at start-up without printing it", (name, value, message) => {
    let error = "";
    try { loadConfig({ ...base, ...credentials, [name]: value }); } catch (thrown) { error = thrown instanceof Error ? thrown.message : String(thrown); }
    expect(error).toContain(message);
    expect(error).not.toContain(value);
  });
});

describe("without Jira credentials", () => {
  it("leaves the tools off, stops a team that turns them on, and reports the connection missing", async () => {
    const config = loadConfig(base);
    expect(config.jira).toBeUndefined();
    const jira = fakeJira({});
    expect(Object.keys(teamTools(["docs_read"], config, jira.fetchImpl, testAccess()))).toEqual(["docs_read"]);
    expect(() => { requireSettings(["docs_read", "jira_search", "jira_read_issue"], config); }).toThrow("AGENT_CORE_JIRA_URL and AGENT_CORE_JIRA_EMAIL and AGENT_CORE_JIRA_API_TOKEN must be set for jira_search, jira_read_issue, which the team turns on");
    expect(() => teamTools(["jira_search"], config, jira.fetchImpl, testAccess())).toThrow("AGENT_CORE_JIRA_URL and AGENT_CORE_JIRA_EMAIL and AGENT_CORE_JIRA_API_TOKEN must be set for jira_search");
    expect(await connectionProbes(config, jira.fetchImpl, { oneOrNone: () => Promise.resolve({}) }, { name: "support", tools: ["jira_search"] })["jira"]?.()).toEqual({ status: "missing", detail: "not set up, so its tools are off" });
    expect(jira.seen).toEqual([]);
  });

  it("refuses half of the credentials, naming the settings and not the value", () => {
    let error = "";
    try { loadConfig({ ...base, AGENT_CORE_JIRA_EMAIL: credentials.AGENT_CORE_JIRA_EMAIL }); } catch (thrown) { error = thrown instanceof Error ? thrown.message : String(thrown); }
    expect(error).toBe("AGENT_CORE_JIRA_EMAIL and AGENT_CORE_JIRA_API_TOKEN must be set together");
  });

  it("refuses Jira credentials when AGENT_CORE_JIRA_URL is omitted", () => {
    expect(() => loadConfig({ ...base, AGENT_CORE_JIRA_EMAIL: credentials.AGENT_CORE_JIRA_EMAIL, AGENT_CORE_JIRA_API_TOKEN: credentials.AGENT_CORE_JIRA_API_TOKEN })).toThrow("AGENT_CORE_JIRA_URL is required when Jira credentials are set");
  });
});

describe("the Jira health probe", () => {
  it("proves the token by asking who it belongs to, reads no issue, and reports a refused token", async () => {
    let status = 200;
    const seen: string[] = [];
    const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      seen.push(`${init?.method ?? "GET"} ${input instanceof Request ? input.url : input.toString()} ${new Headers(init?.headers).get("authorization") ?? ""}`);
      return Promise.resolve(status === 200 ? Response.json({ accountId: "svc", displayName: "Support reader" }) : new Response(null, { status }));
    };
    const probe = connectionProbes(loadConfig({ ...base, ...credentials }), fetchImpl, { oneOrNone: () => Promise.resolve({}) }, { name: "support", tools: ["jira_search"] })["jira"];
    expect(await probe?.()).toEqual({ status: "ok" });
    status = 401;
    expect(await probe?.()).toEqual({ status: "degraded", detail: "Jira refused the credential (HTTP 401)" });
    const authorization = `Basic ${Buffer.from("svc-reader@agents.invalid:synthetic-jira-value").toString("base64")}`;
    expect(seen).toEqual([`GET ${site}/rest/api/3/myself ${authorization}`, `GET ${site}/rest/api/3/myself ${authorization}`]);
  });
});
