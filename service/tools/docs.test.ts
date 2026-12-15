import { describe, expect, it } from "vitest";
import { checkAnswer } from "../checks.ts";
import { docsHosts, docsTools } from "./docs.ts";

// docs_read sends nothing from a model-chosen URL but the page it names, and
// both tools give the page a person reads, not its Markdown source (#92).

interface Execute { execute: (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>> }

/** The docs tools on fake HTTP: each site's synthetic llms.txt, and a page body for any other path. */
function tools(page = "# Synthetic page") {
  const requested: string[] = [];
  const indexes: Record<string, string> = {
    "https://docs.rocket.chat/llms.txt": "- [Configure E2E encryption](https://docs.rocket.chat/docs/configure-e2e-encryption.md): Set up end-to-end encryption.",
    "https://developer.rocket.chat/llms.txt": "- [E2E encryption API](https://developer.rocket.chat/docs/e2e-encryption-endpoints.md): Encryption endpoints.",
    "https://handbook.rocket.chat/llms.txt": "- [Handbook site](https://handbook.rocket.chat/index.md) — Site overview, encryption policy\n  - [SECURITY](https://handbook.rocket.chat/space/SEC/) — Encryption space",
  };
  const fetchImpl = (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    requested.push(url);
    return Promise.resolve(new Response(indexes[url] ?? page));
  };
  const { docs_search, docs_read } = docsTools(fetchImpl) as unknown as { docs_search: Execute; docs_read: Execute };
  return {
    requested,
    search: (query: string, sources: string[]) => docs_search.execute({ query, sources, limit: 8 }, {}),
    read: (url: string) => docs_read.execute({ url, maxCharacters: 20_000 }, {}),
  };
}

describe("docs_search", () => {
  it("returns the page a person reads on each docs site, not its Markdown source", async () => {
    const results = await tools().search("encryption", ["docs", "developer", "handbook"]);
    const urls = Object.values(results).flatMap((list) => (list as { url: string }[]).map((entry) => entry.url));
    expect(urls.sort()).toEqual([
      "https://developer.rocket.chat/docs/e2e-encryption-endpoints",
      "https://docs.rocket.chat/docs/configure-e2e-encryption",
      "https://handbook.rocket.chat/",
      "https://handbook.rocket.chat/space/SEC/",
    ]);
  });
});

describe("docs_read", () => {
  it.each([
    "https://synthetic-user:synthetic-pass@docs.rocket.chat/llms.txt",
    "https://synthetic-user@developer.rocket.chat/apps-engine/getting-started.md",
    "https://synthetic-user:synthetic-pass@docs.rocket.chat/docs/deploy",
  ])("refuses %s, which carries credentials, without a request", async (url) => {
    const docs = tools();
    expect(await docs.read(url)).toEqual({ error: "A URL with a username or password cannot be read" });
    expect(docs.requested).toEqual([]);
  });

  it("refuses a page on another host without a request", async () => {
    const docs = tools();
    expect(await docs.read("https://docs.rocket.chat.invalid/docs/deploy")).toMatchObject({ error: expect.stringContaining("can be read") as unknown });
    expect(docs.requested).toEqual([]);
  });

  it.each([
    { url: "https://docs.rocket.chat/docs/deploy", fetched: "https://docs.rocket.chat/docs/deploy.md", page: "https://docs.rocket.chat/docs/deploy" },
    { url: "https://docs.rocket.chat/docs/deploy.md?v=2", fetched: "https://docs.rocket.chat/docs/deploy.md?v=2", page: "https://docs.rocket.chat/docs/deploy?v=2" },
    { url: "https://developer.rocket.chat/docs/deep-linking.md", fetched: "https://developer.rocket.chat/docs/deep-linking.md", page: "https://developer.rocket.chat/docs/deep-linking" },
    { url: "https://handbook.rocket.chat/space/SEC/", fetched: "https://handbook.rocket.chat/space/SEC.md", page: "https://handbook.rocket.chat/space/SEC/" },
    // The handbook's root page: its source is /index.md on the same host, never "https://handbook.rocket.chat.md".
    { url: "https://handbook.rocket.chat/", fetched: "https://handbook.rocket.chat/index.md", page: "https://handbook.rocket.chat/" },
  ])("reads $url from its Markdown source and gives the page URL", async ({ url, fetched, page }) => {
    const docs = tools();
    expect(await docs.read(url)).toMatchObject({ url: page, text: "# Synthetic page" });
    expect(docs.requested).toEqual([fetched]);
  });

  it("gives page URLs for the Markdown sources a page links to", async () => {
    const docs = tools("- [Support](https://handbook.rocket.chat/space/SUPPORT/6259175.md)\n- [Home](https://handbook.rocket.chat/index.md)\n- Raw: <https://docs.rocket.chat/docs/deploy.md#ports>");
    const { text } = await docs.read("https://handbook.rocket.chat/space/SUPPORT");
    expect(text).toBe("- [Support](https://handbook.rocket.chat/space/SUPPORT/6259175)\n- [Home](https://handbook.rocket.chat/)\n- Raw: <https://docs.rocket.chat/docs/deploy#ports>");
  });
});

describe("an answer from the docs tools", () => {
  it("cites the page URL as verified and a URL no tool gave as unverified", async () => {
    const docs = tools();
    const results = [
      { tool: "docs_search", result: await docs.search("encryption", ["docs"]) },
      { tool: "docs_read", result: await docs.read("https://developer.rocket.chat/docs/deep-linking.md") },
    ];
    const answer = "See [Configure E2E encryption](https://docs.rocket.chat/docs/configure-e2e-encryption), https://developer.rocket.chat/docs/deep-linking and https://docs.rocket.chat/docs/invented-page. Mirror: https://docs.rocket.chat.invalid/docs/configure-e2e-encryption";
    // Evidence as the run builds it: the question and every tool result.
    const checked = checkAnswer(answer, results, `how do I turn on encryption?\n${JSON.stringify(results)}`, new Set(docsHosts));
    expect(checked.text).toContain("[Configure E2E encryption](https://docs.rocket.chat/docs/configure-e2e-encryption),");
    expect(checked.text).toContain("https://developer.rocket.chat/docs/deep-linking and");
    expect(checked.text).toContain("https://docs.rocket.chat/docs/invented-page _(unverified)_.");
    // Another host stays no link, however close its path is to a page a tool gave.
    expect(checked.text).toContain("Mirror: `https://docs.rocket.chat.invalid/docs/configure-e2e-encryption` _(unverified)_");
    expect(checked).toMatchObject({ unverified: 2, linksDisarmed: 1 });
  });

  it("cites a page whose Markdown source an earlier turn stored, and nothing else from it", () => {
    // Evidence a thread stored before the tools gave page URLs: the sources, and a .md file on another host.
    const stored = JSON.stringify([{ type: "tool-invocation", result: { results: [
      { url: "https://docs.rocket.chat/docs/our-plans.md" },
      { url: "https://handbook.rocket.chat/index.md" },
      { url: "https://github.com/RocketChat/Rocket.Chat/blob/develop/README.md" },
    ] } }]);
    const answer = "See https://docs.rocket.chat/docs/our-plans, https://handbook.rocket.chat/ and https://docs.rocket.chat/docs/our-plans-v2, or https://github.com/RocketChat/Rocket.Chat/blob/develop/README.";
    const checked = checkAnswer(answer, [], `and the plans?\n[]\n${stored}`, new Set([...docsHosts, "github.com"]));
    expect(checked.text).toContain("See https://docs.rocket.chat/docs/our-plans, https://handbook.rocket.chat/ and");
    expect(checked.text).toContain("https://docs.rocket.chat/docs/our-plans-v2 _(unverified)_,");
    expect(checked.text).toContain("README _(unverified)_.");
    expect(checked.unverified).toBe(2);
  });
});
