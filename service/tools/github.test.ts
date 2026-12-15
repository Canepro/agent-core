import { describe, expect, it } from "vitest";
import { inToolCall } from "../test/ledger.ts";
import { githubTools, scopedQuery } from "./github.ts";

// GitHub reads stay inside the allowed repository and return the newest comments.

async function run(tool: unknown, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const execute = (tool as { execute: (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>> }).execute;
  return inToolCall(() => execute(input, {}));
}

function fakeGithub(routes: Record<string, unknown>) {
  const requested: string[] = [];
  const fetchImpl = (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    requested.push(url);
    const match = Object.keys(routes).find((key) => url === key);
    return Promise.resolve(match === undefined ? new Response("missing", { status: 404 }) : typeof routes[match] === "string" ? new Response(routes[match]) : Response.json(routes[match]));
  };
  return { tools: githubTools({ repositories: ["RocketChat/Rocket.Chat"], fetch: fetchImpl }), requested };
}

describe("search scope", () => {
  it("refuses scope qualifiers in any case and drops boolean operators", () => {
    expect(scopedQuery("ORG:SomeOrg OR outage")).toBeUndefined();
    expect(scopedQuery("crash Repo:other/x")).toBeUndefined();
    expect(scopedQuery("-user:someone crash")).toBeUndefined();
    expect(scopedQuery("push OR notification NOT ios label:bug")).toBe("push notification ios label:bug");
    expect(scopedQuery("outage OR(timeout)")).toBe("outage timeout");
    expect(scopedQuery("(org:x)")).toBeUndefined();
  });

  it("keeps qualifier values and quoted phrases as written", () => {
    expect(scopedQuery("label:NOT outage")).toBe("label:NOT outage");
    expect(scopedQuery("filename:OR.ts")).toBe("filename:OR.ts");
    expect(scopedQuery("\"OR\" crash")).toBe("\"OR\" crash");
    expect(scopedQuery("\"repo:x is a word\" crash")).toBe("\"repo:x is a word\" crash");
    expect(scopedQuery("label:\"help wanted\" outage")).toBe("label:\"help wanted\" outage");
    expect(scopedQuery("-label:\"help wanted\" outage")).toBe("-label:\"help wanted\" outage");
    expect(scopedQuery("(label:\"help wanted\") outage")).toBe("label:\"help wanted\" outage");
    expect(scopedQuery("(-label:\"help wanted\" OR crash)")).toBe("-label:\"help wanted\" crash");
    expect(scopedQuery("(repo:\"x/y\")")).toBeUndefined();
  });

  it("refuses a quoted scope value and any escape", () => {
    expect(scopedQuery("repo:\"octocat/Hello-World\" crash")).toBeUndefined();
    expect(scopedQuery("-ORG:\"x\"")).toBeUndefined();
    expect(scopedQuery("\"a\\\" repo:x \"")).toBeUndefined();
  });
});

describe("githubTools empty repository refusal", () => {
  it("refuses to build GitHub tools when the allowed repository list is empty", () => {
    expect(() => githubTools({ repositories: [], fetch: () => Promise.reject(new Error("unused")) })).toThrow("AGENT_CORE_GITHUB_REPOSITORIES");
  });
});

describe("github_read_file", () => {
  it("never leaves the allowed repository through the ref or the path", async () => {
    const gh = fakeGithub({});
    for (const input of [{ ref: "../../octocat/Hello-World/master", path: "README.md" }, { ref: "develop", path: "../../../octocat/Hello-World/master/README.md" }, { ref: "./x", path: "a" }]) {
      await run(gh.tools.github_read_file, { repository: "RocketChat/Rocket.Chat", startLine: 1, ...input });
    }
    expect(gh.requested.filter((url) => !url.startsWith("https://raw.githubusercontent.com/RocketChat/Rocket.Chat/"))).toEqual([]);
  });

  it("on a 404 names the folder to list when listing is on, else asks for the exact path, in one capped plain line", async () => {
    const missing = (listDir: boolean) => githubTools({ repositories: ["RocketChat/Rocket.Chat"], token: "test-token", fetch: () => Promise.resolve(new Response("missing", { status: 404 })) }, true, listDir).github_read_file;
    const long = `docs/${"deep\u0001\u007f\u200b/".repeat(40)}guide.md`;
    const listed = await run(missing(true), { repository: "RocketChat/Rocket.Chat", path: long, ref: "HEAD", startLine: 1 });
    expect(listed).toMatchObject({ found: false, status: 404 });
    const hint = String(listed["hint"]);
    expect(hint).toContain("github_list_dir");
    expect(hint).toContain("docs/deep/deep/");
    expect(hint).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(hint.length).toBeLessThanOrEqual(200);
    expect(await run(missing(false), { repository: "RocketChat/Rocket.Chat", path: "docs/guide.md", ref: "HEAD", startLine: 1 })).toEqual({ found: false, status: 404, hint: "Not found. Ask the person for the file's exact path." });
  });

  it("reads a line range and cites it", async () => {
    const gh = fakeGithub({ "https://raw.githubusercontent.com/RocketChat/Rocket.Chat/9.0.0/apps/meteor/package.json": "a\nb\nc\nd" });
    const result = await run(gh.tools.github_read_file, { repository: "RocketChat/Rocket.Chat", path: "apps/meteor/package.json", ref: "9.0.0", startLine: 2, endLine: 3 });
    expect(result).toMatchObject({ text: "b\nc", url: "https://github.com/RocketChat/Rocket.Chat/blob/9.0.0/apps/meteor/package.json#L2-L3" });
  });
});

describe("github_read_issue", () => {
  it("returns the newest comments of a long discussion", async () => {
    const comment = (n: number) => ({ user: { login: "x" }, created_at: "2026-11-01T00:00:00Z", html_url: `https://github.com/c/${String(n)}`, body: `comment ${String(n)}` });
    const api = "https://api.github.com/repos/RocketChat/Rocket.Chat/issues/7";
    const gh = fakeGithub({
      [api]: { number: 7, title: "t", state: "open", html_url: "https://github.com/RocketChat/Rocket.Chat/issues/7", labels: [], comments: 150 },
      [`${api}/timeline?per_page=100&page=1`]: [],
      [`${api}/comments?per_page=100&page=2`]: Array.from({ length: 50 }, (_, i) => comment(101 + i)),
    });
    const result = await run(gh.tools.github_read_issue, { repository: "RocketChat/Rocket.Chat", number: 7, comments: 3 });
    expect((result["comments"] as { body: string }[]).map((c) => c.body)).toEqual(["comment 148", "comment 149", "comment 150"]);
  });
});

describe("github_search_releases", () => {
  it("reads an older release by tag without a token, in complete bounded windows rather than a search excerpt", async () => {
    const body = `## Improvements\n${"Synthetic release change.\n".repeat(700)}## Fixes\nFinal synthetic fix.`;
    const url = "https://github.com/RocketChat/Rocket.Chat/releases/tag/8.9.0";
    const api = "https://api.github.com/repos/RocketChat/Rocket.Chat/releases/tags/8.9.0";
    const github = fakeGithub({ [api]: { tag_name: "8.9.0", name: "8.9", body, published_at: "2026-10-05T17:41:21Z", prerelease: false, url: api, html_url: url } });
    let notes = "";
    let offset: unknown = 0;
    do {
      const result = await run(github.tools.github_search_releases, { tag: "8.9.0", offset });
      expect(result).toMatchObject({ tag: "8.9.0", name: "8.9", publishedAt: "2026-10-05T17:41:21Z", prerelease: false, url, offset, totalCharacters: body.length });
      expect(String(result["body"]).length).toBeLessThanOrEqual(8000);
      notes += String(result["body"]);
      offset = result["nextOffset"];
    } while (offset !== undefined);
    expect(notes).toBe(body);
    expect(github.requested).toEqual([api, api, api]);
  });

  it.each([true, false])("refuses an unpublished or missing release by tag (draft %s)", async (draft) => {
    const api = "https://api.github.com/repos/RocketChat/Rocket.Chat/releases/tags/8.9.0";
    const github = fakeGithub(draft ? { [api]: { tag_name: "8.9.0", draft: true, body: "Unpublished synthetic change" } } : {});
    expect(await run(github.tools.github_search_releases, { tag: "8.9.0" })).toEqual({ found: false, repository: "RocketChat/Rocket.Chat", tag: "8.9.0", ...(draft ? {} : { status: 404 }) });
    expect(github.requested).toEqual([api]);
  });

  it("keeps a tag with a slash inside the fixed repository's tag endpoint", async () => {
    const api = "https://api.github.com/repos/RocketChat/Rocket.Chat/releases/tags/releases%2F8.9.0-rc.1";
    const github = fakeGithub({ [api]: { tag_name: "releases/8.9.0-rc.1", body: "Synthetic candidate fix", prerelease: true } });
    expect(await run(github.tools.github_search_releases, { tag: "releases/8.9.0-rc.1" })).toMatchObject({ tag: "releases/8.9.0-rc.1", body: "Synthetic candidate fix", prerelease: true });
    expect(github.requested).toEqual([api]);
  });

  it("never returns a draft release, and a draft does not use up the limit", async () => {
    // A token with push access sees draft releases in the list; their notes are unpublished.
    const release = (tag: string, body: string, draft: boolean) => ({ tag_name: tag, name: tag, body, published_at: draft ? null : "2026-11-01T10:00:00Z", prerelease: false, draft, html_url: `https://github.com/RocketChat/Rocket.Chat/releases/tag/${tag}` });
    const github = fakeGithub({ "https://api.github.com/repos/RocketChat/Rocket.Chat/releases?per_page=100&page=1": [
      release("8.1.0", "Unpublished draft note: fixes #12345", true),
      release("8.0.1", "Fixes #12345 in push notifications", false),
      release("8.0.0", "Fixes #12345 for the first time", false),
    ] });
    const result = await run(github.tools.github_search_releases, { repository: "RocketChat/Rocket.Chat", text: "#12345", limit: 2 });
    expect(result["searchUrl"]).toBe("https://github.com/RocketChat/Rocket.Chat/releases?q=%2312345");
    expect((result["matches"] as { tag: string }[]).map((match) => match.tag)).toEqual(["8.0.1", "8.0.0"]);
    expect(JSON.stringify(result)).not.toContain("Unpublished draft note");
  });

  it("returns canonical searchUrl in text mode and leaves tag mode and errors unchanged", async () => {
    const github = fakeGithub({
      "https://api.github.com/repos/RocketChat/Rocket.Chat/releases?per_page=100&page=1": [],
      "https://api.github.com/repos/RocketChat/Rocket.Chat/releases/tags/8.9.0": { tag_name: "8.9.0", name: "8.9.0", body: "Synthetic notes", published_at: "2026-10-05T17:41:21Z", prerelease: false, html_url: "https://github.com/RocketChat/Rocket.Chat/releases/tag/8.9.0" },
    });
    expect(await run(github.tools.github_search_releases, { repository: "RocketChat/Rocket.Chat", text: "push fix" })).toEqual({
      releasesSearched: 0,
      searchUrl: "https://github.com/RocketChat/Rocket.Chat/releases?q=push+fix",
      matches: [],
    });
    const byTag = await run(github.tools.github_search_releases, { repository: "RocketChat/Rocket.Chat", tag: "8.9.0" });
    expect(byTag["url"]).toBe("https://github.com/RocketChat/Rocket.Chat/releases/tag/8.9.0");
    expect(byTag["searchUrl"]).toBeUndefined();

    const failing = githubTools({ repositories: ["RocketChat/Rocket.Chat"], fetch: () => Promise.resolve(new Response("busy", { status: 503 })) });
    expect(await run(failing.github_search_releases, { repository: "RocketChat/Rocket.Chat", text: "push fix" })).toEqual({ error: "GitHub answered HTTP 503", status: 503 });
  });
});

describe("latest releases", () => {
  it("orders by publish date and keeps stable releases and release candidates apart", async () => {
    // GitHub lists releases by creation, so an early-created candidate can come first.
    const base = "https://api.github.com/repos/RocketChat/Rocket.Chat/releases?per_page=100&page=1";
    const release = (tag: string, publishedAt: string | null, prerelease: boolean, draft = false) => ({ tag_name: tag, name: tag, published_at: publishedAt, prerelease, draft, html_url: `https://github.com/RocketChat/Rocket.Chat/releases/tag/${tag}` });
    const github = fakeGithub({ [base]: [
      release("8.0.0-rc.0", "2026-10-01T10:00:00Z", true),
      release("7.13.2", "2026-10-20T10:00:00Z", false),
      release("8.0.0-rc.6", "2026-11-03T10:00:00Z", true),
      release("8.0.0-rc.7", null, true, true),
      release("7.13.1", "2026-10-10T10:00:00Z", false),
    ] });
    const result = await run(github.tools.github_latest_releases, { limit: 5 });
    expect(result["url"]).toBe("https://github.com/RocketChat/Rocket.Chat/releases");
    expect((result["prerelease"] as { tag: string }[]).map((entry) => entry.tag)).toEqual(["8.0.0-rc.6", "8.0.0-rc.0"]);
    expect((result["stable"] as { tag: string }[]).map((entry) => entry.tag)).toEqual(["7.13.2", "7.13.1"]);
    // GitHub answers 404 when no release is marked Latest.
    expect(result["latest"]).toBeNull();
    expect(github.requested).toEqual([base, "https://api.github.com/repos/RocketChat/Rocket.Chat/releases/latest"]);
  });

  it("names the release GitHub marks Latest when a patch of an older line was published after it", async () => {
    const release = (tag: string, publishedAt: string) => ({ tag_name: tag, name: tag, published_at: publishedAt, prerelease: false, draft: false, html_url: `https://github.com/RocketChat/Rocket.Chat/releases/tag/${tag}` });
    const github = fakeGithub({
      "https://api.github.com/repos/RocketChat/Rocket.Chat/releases?per_page=100&page=1": [release("8.5.4", "2026-10-16T19:57:00Z"), release("8.9.0", "2026-10-05T17:41:21Z")],
      "https://api.github.com/repos/RocketChat/Rocket.Chat/releases/latest": release("8.9.0", "2026-10-05T17:41:21Z"),
    });
    const result = await run(github.tools.github_latest_releases, { limit: 5 });
    expect(result["latest"]).toEqual({ tag: "8.9.0", name: "8.9.0", publishedAt: "2026-10-05T17:41:21Z", url: "https://github.com/RocketChat/Rocket.Chat/releases/tag/8.9.0" });
    expect((result["stable"] as { tag: string }[])[0]?.tag).toBe("8.5.4");
  });

  it("keeps the release lists and says Latest is unknown when GitHub fails that one read", async () => {
    const list = [{ tag_name: "8.5.4", name: "8.5.4", published_at: "2026-10-16T19:57:00Z", prerelease: false, draft: false }];
    const tools = githubTools({ repositories: ["RocketChat/Rocket.Chat"], fetch: (input) => {
      const url = input instanceof Request ? input.url : input.toString();
      return Promise.resolve(url.endsWith("/releases/latest") ? new Response("busy", { status: 503 }) : Response.json(list));
    } });
    const result = await run(tools.github_latest_releases, { limit: 5 });
    expect(result["url"]).toBe("https://github.com/RocketChat/Rocket.Chat/releases");
    expect(result["latest"]).toBeNull();
    expect(result["latestUnknown"]).toContain("HTTP 503");
    expect((result["stable"] as { tag: string }[]).map((entry) => entry.tag)).toEqual(["8.5.4"]);
  });

  it("leaves error and 404 responses unchanged without url", async () => {
    const missing = fakeGithub({});
    expect(await run(missing.tools.github_latest_releases, { limit: 5 })).toEqual({ found: false, repository: "RocketChat/Rocket.Chat", status: 404 });
    const failing = githubTools({ repositories: ["RocketChat/Rocket.Chat"], fetch: () => Promise.resolve(new Response("busy", { status: 503 })) });
    expect(await run(failing.github_latest_releases, { limit: 5 })).toEqual({ error: "GitHub answered HTTP 503", status: 503 });
  });
});

// The compare and folder tools need the token, so these fakes route by path and query, whatever their order.
function fakeApi(route: (url: URL) => unknown) {
  const requested: URL[] = [];
  const fetchImpl = (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    requested.push(url);
    const body = url.origin === "https://api.github.com" ? route(url) : undefined;
    return Promise.resolve(body === undefined ? new Response("missing", { status: 404 }) : body instanceof Response ? body : Response.json(body));
  };
  return { tools: githubTools({ repositories: ["RocketChat/Rocket.Chat"], token: "test-token", fetch: fetchImpl }), requested };
}

describe("github_search_issues", () => {
  const hit = (number: number, updatedAt: string, pr = false) => ({ number, title: `Synthetic match ${String(number)}`, html_url: `https://github.com/RocketChat/Rocket.Chat/${pr ? "pull" : "issues"}/${String(number)}`, updated_at: updatedAt, ...(pr ? { pull_request: {} } : {}) });

  // GitHub's best match comes first in each list; the newest-updated match (issue 12) is not promoted over better matches.
  it("searches both explicit types and interleaves each type's best matches, without repeats, within one combined limit", async () => {
    const api = fakeApi((url) => {
      if (url.pathname !== "/search/issues") return undefined;
      switch (url.searchParams.get("q")) {
        case "thread jump repo:RocketChat/Rocket.Chat is:issue":
          return { total_count: 13, items: [hit(31, "2026-11-10T00:00:00Z"), hit(31, "2026-11-10T00:00:00Z"), hit(12, "2026-11-12T00:00:00Z")] };
        case "thread jump repo:RocketChat/Rocket.Chat is:pr":
          return { total_count: 20, items: [hit(30, "2026-11-11T00:00:00Z", true), hit(13, "2026-11-09T00:00:00Z", true)] };
        default:
          return Response.json({ message: "Query must include an issue type" }, { status: 422 });
      }
    });
    const result = await run(api.tools.github_search_issues, { query: "thread jump", limit: 3 });
    expect(result).toMatchObject({ totalCount: 33, searchUrl: "https://github.com/RocketChat/Rocket.Chat/issues?q=thread+jump", items: [{ number: 31, kind: "issue" }, { number: 30, kind: "pr" }, { number: 13, kind: "pr" }] });
    expect(api.requested.map((url) => ({ path: url.pathname, ...Object.fromEntries(url.searchParams) }))).toEqual([
      { path: "/search/issues", q: "thread jump repo:RocketChat/Rocket.Chat is:issue", per_page: "3" },
      { path: "/search/issues", q: "thread jump repo:RocketChat/Rocket.Chat is:pr", per_page: "3" },
    ]);
  });

  it.each([
    { type: "issue", searchUrl: "https://github.com/RocketChat/Rocket.Chat/issues?q=thread+jump+is%3Aissue" },
    { type: "pr", searchUrl: "https://github.com/RocketChat/Rocket.Chat/pulls?q=thread+jump+is%3Apr" },
  ])("keeps an explicit $type search to one request and preserves GitHub's match order", async ({ type, searchUrl }) => {
    const api = fakeApi((url) => url.pathname === "/search/issues" ? { total_count: 8, items: [hit(3, "2026-11-01T00:00:00Z", type === "pr"), hit(7, "2026-11-10T00:00:00Z", type === "pr")] } : undefined);
    const result = await run(api.tools.github_search_issues, { query: "thread jump", type, limit: 2 });
    expect(result).toMatchObject({ totalCount: 8, searchUrl, items: [{ number: 3 }, { number: 7 }] });
    expect(api.requested.map((url) => Object.fromEntries(url.searchParams))).toEqual([{ q: `thread jump repo:RocketChat/Rocket.Chat is:${type}`, per_page: "2" }]);
  });

  it.each([
    { query: "thread is:issue", words: "thread", kinds: ["issue"], searchUrl: "https://github.com/RocketChat/Rocket.Chat/issues?q=thread+is%3Aissue" },
    { query: "thread is:pr", words: "thread", kinds: ["pr"], searchUrl: "https://github.com/RocketChat/Rocket.Chat/pulls?q=thread+is%3Apr" },
    { query: "thread is:pull-request", words: "thread", kinds: ["pr"], searchUrl: "https://github.com/RocketChat/Rocket.Chat/pulls?q=thread+is%3Apr" },
    { query: "thread is:issue is:pr", words: "thread", kinds: ["issue", "pr"], searchUrl: "https://github.com/RocketChat/Rocket.Chat/issues?q=thread" },
    { query: "\"literal is:issue\" thread", words: "\"literal is:issue\" thread", kinds: ["issue", "pr"], searchUrl: "https://github.com/RocketChat/Rocket.Chat/issues?q=%22literal+is%3Aissue%22+thread" },
  ])("honours an unquoted query type without adding a contradictory qualifier ($query)", async ({ query, words, kinds, searchUrl }) => {
    const api = fakeApi(() => ({ total_count: 0, items: [] }));
    expect(await run(api.tools.github_search_issues, { query })).toEqual({ totalCount: 0, searchUrl, items: [] });
    expect(api.requested.map((url) => url.searchParams.get("q"))).toEqual(kinds.map((kind) => `${words} repo:RocketChat/Rocket.Chat is:${kind}`));
  });

  it("builds canonical searchUrl for empty words and quoted phrases, and omits it on refusals and 404", async () => {
    const api = fakeApi(() => ({ total_count: 0, items: [] }));
    expect(await run(api.tools.github_search_issues, { query: "is:issue is:pr" })).toEqual({
      totalCount: 0,
      searchUrl: "https://github.com/RocketChat/Rocket.Chat/issues?q=",
      items: [],
    });
    expect(api.requested.map((url) => url.searchParams.get("q"))).toEqual([
      "repo:RocketChat/Rocket.Chat is:issue",
      "repo:RocketChat/Rocket.Chat is:pr",
    ]);

    expect(await run(api.tools.github_search_issues, { query: "\"push notification\" OR crash" })).toEqual({
      totalCount: 0,
      searchUrl: "https://github.com/RocketChat/Rocket.Chat/issues?q=%22push+notification%22+crash",
      items: [],
    });

    expect(await run(api.tools.github_search_issues, { query: "thread repo:other/private" })).toEqual({
      error: "Leave out repo:, org:, user: and owner:; set repository instead",
    });
    expect(await run(api.tools.github_search_issues, { query: "thread is:issue", type: "pr" })).toEqual({
      error: "The query's issue type conflicts with type. Choose issue or pr in type and leave is:issue, is:pr and is:pull-request out of query.",
    });

    const missing = fakeApi(() => undefined);
    expect(await run(missing.tools.github_search_issues, { query: "thread", type: "issue" })).toEqual({
      found: false,
      repository: "RocketChat/Rocket.Chat",
      status: 404,
    });
  });

  it.each([503, 422])("does not report a complete search when one type fails with HTTP %s, and keeps the upstream body private", async (status) => {
    const api = fakeApi((url) => url.searchParams.get("q")?.endsWith("is:issue") === true
      ? { total_count: 1, items: [hit(3, "2026-11-10T00:00:00Z")] }
      : Response.json({ message: "synthetic private upstream body" }, { status }));
    const result = await run(api.tools.github_search_issues, { query: "thread jump" });
    expect(result).toEqual({ error: `GitHub answered HTTP ${String(status)}`, status, ...(status === 422 ? { hint: "Simplify the search words or qualifiers and try type issue or pr separately." } : {}) });
    expect(JSON.stringify(result)).not.toContain("synthetic private upstream body");
    expect(api.requested).toHaveLength(2);
  });
});

describe("github_search_code", () => {
  it("returns canonical searchUrl with sanitized terms alongside matching paths", async () => {
    const api = fakeApi((url) => url.pathname === "/search/code"
      ? { total_count: 1, items: [{ path: "apps/meteor/server/push.ts", html_url: "https://github.com/RocketChat/Rocket.Chat/blob/main/apps/meteor/server/push.ts" }] }
      : undefined);
    const result = await run(api.tools.github_search_code, { query: "\"sendPush\" OR notification", limit: 5 });
    expect(result).toEqual({
      totalCount: 1,
      searchUrl: "https://github.com/RocketChat/Rocket.Chat/search?q=%22sendPush%22+notification&type=code",
      items: [{ path: "apps/meteor/server/push.ts", url: "https://github.com/RocketChat/Rocket.Chat/blob/main/apps/meteor/server/push.ts" }],
    });
    expect(api.requested.map((url) => ({ path: url.pathname, ...Object.fromEntries(url.searchParams) }))).toEqual([
      { path: "/search/code", q: "\"sendPush\" notification repo:RocketChat/Rocket.Chat", per_page: "5" },
    ]);
  });

  it("leaves refusal and error responses unchanged without searchUrl", async () => {
    const noToken = fakeGithub({});
    expect(await run(noToken.tools.github_search_code, { query: "sendPush" })).toEqual({
      error: "Code search is unavailable: the service has no GitHub token configured.",
    });

    const api = fakeApi(() => Response.json({ message: "unavailable" }, { status: 503 }));
    expect(await run(api.tools.github_search_code, { query: "sendPush repo:other/private" })).toEqual({
      error: "Leave out repo:, org:, user: and owner:; set repository instead",
    });
    expect(api.requested).toEqual([]);

    expect(await run(api.tools.github_search_code, { query: "sendPush" })).toEqual({
      error: "GitHub answered HTTP 503",
      status: 503,
    });
  });
});

describe("searchUrl redaction and wildcard encoding", () => {
  function emptySearchApi() {
    return fakeApi((url) => {
      if (url.pathname === "/search/issues" || url.pathname === "/search/code") return { total_count: 0, items: [] };
      if (url.pathname === `${repoApi}/releases`) return [];
      return undefined;
    });
  }

  it("omits searchUrl for email/secret shapes, keeps benign @/% terms, and percent-encodes wildcards", async () => {
    const api = emptySearchApi();
    for (const term of [
      "ana@example.com",
      "ana＠cobalt．invalid",
      "ana%2525EF%2525BC%2525A0cobalt%2525EF%2525BC%25258Einvalid",
      "%FF%61%6E%61%40%63%6F%62%61%6C%74%2E%69%6E%76%61%6C%69%64",
      ["ghp_", "SyntheticToken00112233445566"].join(""),
      ["%67%68%70", "%5F", "SyntheticToken00112233445566"].join(""),
    ]) {
      expect(Object.hasOwn(await run(api.tools.github_search_issues, { query: term }), "searchUrl"), term).toBe(false);
    }
    expect(Object.hasOwn(await run(api.tools.github_search_code, { query: "ana@example.com" }), "searchUrl")).toBe(false);
    expect(Object.hasOwn(await run(api.tools.github_search_releases, { text: "ana@example.com" }), "searchUrl")).toBe(false);

    expect((await run(api.tools.github_search_issues, { query: "icon@2x.png" }))["searchUrl"]).toBe("https://github.com/RocketChat/Rocket.Chat/issues?q=icon%402x.png");
    expect((await run(api.tools.github_search_code, { query: "100% CPU" }))["searchUrl"]).toBe("https://github.com/RocketChat/Rocket.Chat/search?q=100%25+CPU&type=code");
    expect((await run(api.tools.github_search_releases, { text: "foo*" }))["searchUrl"]).toBe("https://github.com/RocketChat/Rocket.Chat/releases?q=foo%2A");
    expect((await run(api.tools.github_search_code, { query: "foo*" }))["searchUrl"]).toBe("https://github.com/RocketChat/Rocket.Chat/search?q=foo%2A&type=code");
  });
});

const repoApi = "/repos/RocketChat/Rocket.Chat";
const commit = (sha: string, date: string, title: string, login = "dev") => ({ sha, html_url: `https://github.com/RocketChat/Rocket.Chat/commit/${sha}`, commit: { message: `${title}\n\nLonger description.`, committer: { date } }, author: { login } });
const mergeBase = commit("base0", "2026-09-01T00:00:00Z", "chore: release 8.6.0");

/**
 * A GitHub that pages the compare as documented: oldest first, per_page and page, files on page 1 only, and
 * unpaged at most the newest 250. Its commits list is a path's history from head, newest first, honouring since.
 */
function github(fixture: { compare: Record<string, ReturnType<typeof commit>[]>; history: ReturnType<typeof commit>[] }) {
  return (url: URL): unknown => {
    const range = Object.keys(fixture.compare).find((key) => url.pathname === `${repoApi}/compare/${key}`);
    if (range !== undefined) {
      const all = fixture.compare[range] ?? [];
      const perPage = url.searchParams.get("per_page");
      const page = Number(url.searchParams.get("page") ?? "1");
      const commits = perPage === null ? all.slice(-250) : all.slice((page - 1) * Number(perPage), page * Number(perPage));
      return { status: "ahead", total_commits: all.length, merge_base_commit: mergeBase, commits, files: page === 1 ? [{ filename: "apps/meteor/server/ldap/sync.ts", status: "modified", additions: 1, deletions: 1 }] : [] };
    }
    if (url.pathname === `${repoApi}/commits`) {
      const since = url.searchParams.get("since");
      const page = Number(url.searchParams.get("page") ?? "1");
      return fixture.history.filter((entry) => since === null || Date.parse(entry.commit.committer.date) >= Date.parse(since)).slice((page - 1) * 100, page * 100);
    }
    return undefined;
  };
}

describe("github_compare", () => {
  it("lists the commits between two tags newest first, with their pull requests, and the changed files", async () => {
    const api = fakeApi((url) => url.pathname === `${repoApi}/compare/8.6.0...8.7.0` ? {
      status: "ahead", total_commits: 3, merge_base_commit: mergeBase,
      commits: [
        commit("a1", "2026-09-10T00:00:00Z", "fix: push notifications stop after an hour (#36001)", "dev-a"),
        commit("b2", "2026-09-20T00:00:00Z", "chore: bump a dependency", "dev-b"),
        commit("c3", "2026-09-30T00:00:00Z", "Merge pull request #36002 from someone/ldap-sync", "dev-c"),
      ],
      files: [
        { filename: "apps/meteor/server/push.ts", status: "modified", additions: 3, deletions: 1 },
        { filename: "packages/ldap/index.ts", status: "added", additions: 10, deletions: 0 },
      ],
    } : undefined);
    const result = await run(api.tools.github_compare, { repository: "RocketChat/Rocket.Chat", base: "8.6.0", head: "8.7.0" });
    expect(result).toMatchObject({ source: "compare", commitsCut: false, filesCut: false, totalCommits: 3, compareUrl: "https://github.com/RocketChat/Rocket.Chat/compare/8.6.0...8.7.0" });
    expect(result["note"]).toBeUndefined();
    expect(result["commits"]).toEqual([
      { sha: "c3", date: "2026-09-30T00:00:00Z", title: "Merge pull request #36002 from someone/ldap-sync", pr: 36002, author: "dev-c", url: "https://github.com/RocketChat/Rocket.Chat/pull/36002" },
      { sha: "b2", date: "2026-09-20T00:00:00Z", title: "chore: bump a dependency", author: "dev-b", url: "https://github.com/RocketChat/Rocket.Chat/commit/b2" },
      { sha: "a1", date: "2026-09-10T00:00:00Z", title: "fix: push notifications stop after an hour (#36001)", pr: 36001, author: "dev-a", url: "https://github.com/RocketChat/Rocket.Chat/pull/36001" },
    ]);
    expect(result["files"]).toEqual([
      { path: "apps/meteor/server/push.ts", status: "modified", additions: 3, deletions: 1 },
      { path: "packages/ldap/index.ts", status: "added", additions: 10, deletions: 0 },
    ]);
    expect(api.requested.map((url) => url.pathname)).toEqual([`${repoApi}/compare/8.6.0...8.7.0`]);
  });

  it("limits commits and files to a path through the commits list, keeping only the commits between the tags", async () => {
    const api = fakeApi((url) => {
      if (url.pathname === `${repoApi}/compare/8.6.0...8.7.0`) return {
        status: "ahead", total_commits: 2, merge_base_commit: mergeBase,
        commits: [commit("a1", "2026-09-10T00:00:00Z", "fix: ldap sync (#36001)"), commit("b2", "2026-09-20T00:00:00Z", "feat: a new composer (#36003)")],
        files: [
          { filename: "apps/meteor/server/ldap/sync.ts", status: "renamed", previous_filename: "apps/meteor/app/ldap/server/sync.ts", additions: 0, deletions: 0 },
          { filename: "apps/meteor/client/composer.tsx", status: "modified", additions: 40, deletions: 2 },
        ],
      };
      // A backport also on 8.6.x, dated after the merge base, is in head's history but not between the tags.
      if (url.pathname === `${repoApi}/commits`) return [commit("a1", "2026-09-10T00:00:00Z", "fix: ldap sync (#36001)"), commit("x9", "2026-09-05T00:00:00Z", "fix: backport (#35990)"), mergeBase];
      return undefined;
    });
    const result = await run(api.tools.github_compare, { repository: "RocketChat/Rocket.Chat", base: "8.6.0", head: "8.7.0", path: "apps/meteor/app/ldap" });
    expect(result).toMatchObject({ source: "compare and the path's commits list", requests: 2, commitsCut: false, filesCut: false, path: "apps/meteor/app/ldap" });
    expect((result["commits"] as { sha: string }[]).map((entry) => entry.sha)).toEqual(["a1"]);
    expect(result["files"]).toEqual([{ path: "apps/meteor/server/ldap/sync.ts", status: "renamed", additions: 0, deletions: 0, previousPath: "apps/meteor/app/ldap/server/sync.ts" }]);
    const list = api.requested.find((url) => url.pathname === `${repoApi}/commits`);
    expect(Object.fromEntries(list?.searchParams ?? [])).toMatchObject({ sha: "8.7.0", path: "apps/meteor/app/ldap", since: "2026-09-10T00:00:00Z" });
  });

  it("keeps a topic commit dated before the merge base that head merged after it", async () => {
    // t1 was written on a topic branch before 8.6.0 was cut, and merged into 8.7.0's line afterwards.
    const topic = commit("t1", "2026-08-25T00:00:00Z", "fix: ldap group sync (#36010)");
    const merge = commit("m1", "2026-09-15T00:00:00Z", "Merge pull request #36010 from someone/ldap-groups");
    const api = fakeApi(github({
      compare: { "8.6.0...8.7.0": [topic, merge] },
      history: [topic, commit("old1", "2026-08-01T00:00:00Z", "fix: an older ldap change (#35900)")],
    }));
    const result = await run(api.tools.github_compare, { repository: "RocketChat/Rocket.Chat", base: "8.6.0", head: "8.7.0", path: "apps/meteor/server/ldap" });
    expect((result["commits"] as { sha: string }[]).map((entry) => entry.sha)).toEqual(["t1"]);
    expect(result).toMatchObject({ commitsCut: false });
    expect(result["note"]).toBeUndefined();
  });

  it("takes membership from the paginated compare past 250 commits, so a skewed commit the base has is never listed", async () => {
    const between = Array.from({ length: 260 }, (_, i) => commit(`r${String(i)}`, new Date(Date.UTC(2026, 9, 1) + i * 60_000).toISOString(), `fix: change ${String(i)} (#${String(41_000 + i)})`));
    // s is already in 8.6.0, but its committer clock ran ahead, so it is newer than everything between the tags.
    const skewed = commit("s", "2026-12-01T00:00:00Z", "fix: already in 8.6.0 (#35000)");
    const api = fakeApi(github({ compare: { "8.6.0...8.7.0": between }, history: [skewed, between[259], between[3]].filter((entry) => entry !== undefined) }));
    const onPath = await run(api.tools.github_compare, { repository: "RocketChat/Rocket.Chat", base: "8.6.0", head: "8.7.0", path: "apps/meteor/server/ldap" });
    expect((onPath["commits"] as { sha: string }[]).map((entry) => entry.sha)).toEqual(["r259", "r3"]);
    expect(onPath).toMatchObject({ totalCommits: 260, commitsCut: false, requests: 4 });
    expect(api.requested.filter((url) => url.pathname.includes("/compare/")).map((url) => url.searchParams.get("page"))).toEqual(["1", "3", "2"]);

    const whole = await run(api.tools.github_compare, { repository: "RocketChat/Rocket.Chat", base: "8.6.0", head: "8.7.0", limit: 250 });
    const listed = (whole["commits"] as { sha: string }[]).map((entry) => entry.sha);
    expect(listed).toHaveLength(250);
    expect(listed.slice(0, 2)).toEqual(["r259", "r258"]);
    expect(listed).not.toContain("s");
    expect(whole).toMatchObject({ source: "compare", commitsCut: true, requests: 3 });
    expect(whole["note"]).toContain("Only the newest 250 of the 260 commits");
  });

  it("reads only the newest compare pages a limit needs when there is no path", async () => {
    const between = Array.from({ length: 4000 }, (_, i) => commit(`c${String(i)}`, new Date(Date.UTC(2025, 0, 1) + i * 3_600_000).toISOString(), `fix: change ${String(i)}`));
    const api = fakeApi(github({ compare: { "7.0.0...8.7.0": between }, history: [] }));
    const result = await run(api.tools.github_compare, { repository: "RocketChat/Rocket.Chat", base: "7.0.0", head: "8.7.0", limit: 50 });
    expect(result).toMatchObject({ source: "compare", commitsCut: true, totalCommits: 4000, requests: 2 });
    expect((result["commits"] as { sha: string }[]).map((entry) => entry.sha).slice(0, 2)).toEqual(["c3999", "c3998"]);
    expect(result["commits"]).toHaveLength(50);
    expect(api.requested.map((url) => url.searchParams.get("page"))).toEqual(["1", "40"]);
  });

  it("says a path's commits were cut when the range is past the compare pages it reads, and stops at the bound", async () => {
    const between = Array.from({ length: 1500 }, (_, i) => commit(`c${String(i)}`, new Date(Date.UTC(2025, 0, 1) + i * 3_600_000).toISOString(), `fix: change ${String(i)}`));
    // c500 is between the tags, but on a compare page the tool does not read, so it cannot vouch for it.
    const api = fakeApi(github({ compare: { "7.0.0...8.7.0": between }, history: [between[1499], between[500]].filter((entry) => entry !== undefined) }));
    const result = await run(api.tools.github_compare, { repository: "RocketChat/Rocket.Chat", base: "7.0.0", head: "8.7.0", path: "apps/meteor/server/ldap" });
    expect((result["commits"] as { sha: string }[]).map((entry) => entry.sha)).toEqual(["c1499"]);
    expect(result).toMatchObject({ commitsCut: true, requests: 11 });
    expect(result["note"]).toContain("reads at most 1000 of them");
    expect(result["note"]).toContain("among the other 500");
    expect(api.requested.filter((url) => url.pathname.includes("/compare/")).map((url) => url.searchParams.get("page"))).toEqual(["1", "15", "14", "13", "12", "11", "10", "9", "8", "7"]);
  });

  it("refuses another repository and a ref outside git's characters before any request", async () => {
    const api = fakeApi(() => ({}));
    for (const input of [
      { repository: "octocat/Hello-World", base: "8.6.0", head: "8.7.0" },
      { base: "8.6.0..develop", head: "8.7.0" },
      { base: "8.6.0", head: "../../octocat/Hello-World" },
      { base: "8.6.0", head: "8.7.0?x=1" },
      { base: "8.6.0", head: "8.7.0", path: "../secrets" },
    ]) {
      const result = await run(api.tools.github_compare, { repository: "RocketChat/Rocket.Chat", ...input });
      expect(result["error"]).toBe(true);
    }
    expect(api.requested).toEqual([]);
  });
});

describe("github_list_dir", () => {
  it("lists a folder at a tag, and sends a file to github_read_file", async () => {
    const api = fakeApi((url) => {
      if (url.pathname === `${repoApi}/contents/apps/meteor/server/ldap` && url.searchParams.get("ref") === "8.7.0") return [
        { name: "sync.ts", type: "file", path: "apps/meteor/server/ldap/sync.ts", sha: "x", size: 10 },
        { name: "lib", type: "dir", path: "apps/meteor/server/ldap/lib" },
      ];
      if (url.pathname === `${repoApi}/contents/README.md`) return { name: "README.md", type: "file", path: "README.md" };
      return undefined;
    });
    const result = await run(api.tools.github_list_dir, { repository: "RocketChat/Rocket.Chat", path: "apps/meteor/server/ldap", ref: "8.7.0" });
    expect(result).toEqual({
      url: "https://github.com/RocketChat/Rocket.Chat/tree/8.7.0/apps/meteor/server/ldap", total: 2,
      entries: [{ name: "sync.ts", type: "file", path: "apps/meteor/server/ldap/sync.ts" }, { name: "lib", type: "dir", path: "apps/meteor/server/ldap/lib" }],
    });
    expect((await run(api.tools.github_list_dir, { repository: "RocketChat/Rocket.Chat", path: "README.md" }))["error"]).toContain("github_read_file");
  });
});

describe("without a GitHub token", () => {
  it("says the compare and the folder listing are unavailable, and sends nothing", async () => {
    const gh = fakeGithub({});
    expect((await run(gh.tools.github_compare, { repository: "RocketChat/Rocket.Chat", base: "8.6.0", head: "8.7.0" }))["error"]).toContain("no GitHub token");
    expect((await run(gh.tools.github_list_dir, { repository: "RocketChat/Rocket.Chat", path: "apps" }))["error"]).toContain("no GitHub token");
    expect(gh.requested).toEqual([]);
  });
});

describe("public-only GitHub mode", () => {
  function recordingGithub(mode: "token" | "public", route: (url: URL) => Response) {
    const calls: { url: URL; authorization: string | null }[] = [];
    const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      calls.push({ url, authorization: headers.get("authorization") });
      return Promise.resolve(route(url));
    };
    return {
      tools: githubTools({ repositories: ["RocketChat/Rocket.Chat"], token: "synthetic-token-never-sent", mode, fetch: fetchImpl }),
      calls,
    };
  }

  it("never sends an Authorization header in public mode, even when a token is passed, while token mode still sends it", async () => {
    const pub = recordingGithub("public", (url) => {
      if (url.pathname === "/search/issues") return Response.json({ total_count: 1, items: [{ number: 42, title: "Synthetic issue", state: "open", html_url: "https://github.com/RocketChat/Rocket.Chat/issues/42" }] });
      if (url.pathname === `${repoApi}/issues/42`) return Response.json({ number: 42, title: "Synthetic issue", state: "open", html_url: "https://github.com/RocketChat/Rocket.Chat/issues/42", labels: [], comments: 0 });
      if (url.pathname === `${repoApi}/issues/42/timeline`) return Response.json([]);
      return Response.json([]);
    });
    expect(await run(pub.tools.github_search_issues, { query: "synthetic", type: "issue", limit: 1 })).toMatchObject({ totalCount: 1, items: [{ number: 42 }] });
    expect(await run(pub.tools.github_read_issue, { repository: "RocketChat/Rocket.Chat", number: 42, comments: 0 })).toMatchObject({ number: 42 });
    expect(pub.calls.length).toBeGreaterThanOrEqual(3);
    expect(pub.calls.every((call) => call.authorization === null)).toBe(true);
    // Token-only tools refuse without sending a request in public mode.
    const before = pub.calls.length;
    expect((await run(pub.tools.github_search_code, { query: "synthetic" }))["error"]).toContain("no GitHub token");
    expect((await run(pub.tools.github_compare, { base: "8.6.0", head: "8.7.0" }))["error"]).toContain("no GitHub token");
    expect((await run(pub.tools.github_list_dir, { path: "apps" }))["error"]).toContain("no GitHub token");
    expect(pub.calls).toHaveLength(before);

    // Token mode is unchanged and sends Bearer authorization.
    const tok = recordingGithub("token", () => Response.json({ total_count: 0, items: [] }));
    await run(tok.tools.github_search_issues, { query: "synthetic", type: "issue", limit: 1 });
    expect(tok.calls).toHaveLength(1);
    expect(tok.calls[0]?.authorization).toBe("Bearer synthetic-token-never-sent");
  });

  it.each([403, 429])("returns the fixed public limit refusal on HTTP %s with no retry loop, leaving token mode unchanged", async (status) => {
    const pub = recordingGithub("public", () => Response.json({ message: "API rate limit exceeded" }, { status }));
    const search = await run(pub.tools.github_search_issues, { query: "synthetic", type: "issue", limit: 1 });
    expect(search).toEqual({ error: "GitHub's public limit is reached, try later", status, errorCode: "GITHUB_PUBLIC_RATE_LIMITED" });
    expect(pub.calls).toHaveLength(1);
    const issue = await run(pub.tools.github_read_issue, { repository: "RocketChat/Rocket.Chat", number: 9, comments: 0 });
    expect(issue).toEqual({ error: "GitHub's public limit is reached, try later", status, errorCode: "GITHUB_PUBLIC_RATE_LIMITED" });
    expect(pub.calls).toHaveLength(2);

    const tok = recordingGithub("token", () => Response.json({ message: "forbidden" }, { status }));
    expect(await run(tok.tools.github_search_issues, { query: "synthetic", type: "issue", limit: 1 })).toEqual({ error: `GitHub answered HTTP ${String(status)}`, status });
  });

  it("returns not found plainly for a private or missing repository (HTTP 404)", async () => {
    const pub = recordingGithub("public", () => new Response("Not Found", { status: 404 }));
    expect(await run(pub.tools.github_read_issue, { repository: "RocketChat/Rocket.Chat", number: 1, comments: 0 })).toEqual({ found: false, repository: "RocketChat/Rocket.Chat", number: 1, status: 404 });
    expect(await run(pub.tools.github_search_releases, { repository: "RocketChat/Rocket.Chat", text: "fix" })).toEqual({ found: false, repository: "RocketChat/Rocket.Chat", status: 404 });
    expect(await run(pub.tools.github_latest_releases, { repository: "RocketChat/Rocket.Chat", limit: 5 })).toEqual({ found: false, repository: "RocketChat/Rocket.Chat", status: 404 });
    expect(await run(pub.tools.github_search_issues, { repository: "RocketChat/Rocket.Chat", query: "synthetic", type: "issue" })).toEqual({ found: false, repository: "RocketChat/Rocket.Chat", status: 404 });
  });

  it("maps an access-error HTTP 422 on public search to not found, while keeping the query hint for a public repository and token mode unchanged", async () => {
    const privateSearch = recordingGithub("public", (url) => {
      if (url.pathname === "/search/issues") return Response.json({ message: "Validation Failed", errors: [{ resource: "Search", field: "q", code: "invalid", message: "synthetic private repo error" }] }, { status: 422 });
      if (url.pathname === repoApi) return new Response("Not Found", { status: 404 });
      return new Response("unexpected", { status: 500 });
    });
    const privateResult = await run(privateSearch.tools.github_search_issues, { query: "synthetic", type: "issue" });
    expect(privateResult).toEqual({ found: false, repository: "RocketChat/Rocket.Chat", status: 404 });
    expect(JSON.stringify(privateResult)).not.toContain("synthetic private repo error");
    expect(privateSearch.calls.every((call) => call.authorization === null)).toBe(true);

    const badQuery = recordingGithub("public", (url) => {
      if (url.pathname === "/search/issues") return Response.json({ message: "Validation Failed", errors: [{ resource: "Search", field: "q", code: "invalid", message: "synthetic syntax error" }] }, { status: 422 });
      if (url.pathname === repoApi) return Response.json({ full_name: "RocketChat/Rocket.Chat", private: false });
      return new Response("unexpected", { status: 500 });
    });
    const syntaxResult = await run(badQuery.tools.github_search_issues, { query: "synthetic", type: "issue" });
    expect(syntaxResult).toEqual({ error: "GitHub answered HTTP 422", status: 422, hint: "Simplify the search words or qualifiers and try type issue or pr separately." });
    expect(JSON.stringify(syntaxResult)).not.toContain("synthetic syntax error");

    const tok = recordingGithub("token", () => Response.json({ message: "Validation Failed" }, { status: 422 }));
    expect(await run(tok.tools.github_search_issues, { query: "synthetic", type: "issue" })).toEqual({ error: "GitHub answered HTTP 422", status: 422, hint: "Simplify the search words or qualifiers and try type issue or pr separately." });
    expect(tok.calls).toHaveLength(1);
  });
});
