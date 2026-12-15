import { describe, expect, it } from "vitest";
import { checkAnswer, linkLabelSafe, linkSafe, type ToolResult } from "./checks.ts";
import { inToolCall } from "./test/ledger.ts";
import { githubTools } from "./tools/github.ts";
import { evidenceJson, modelVisible } from "./tools/visible.ts";

async function runTool(tool: unknown, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const execute = (tool as { execute: (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>> }).execute;
  return modelVisible(await inToolCall(() => execute(input, {})));
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error(`expected string field ${key}`);
  return value;
}

function decodePercentBytesWithReplacement(text: string): string {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let current = text;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = current.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      const bytes = new Uint8Array(seq.length / 3);
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Number.parseInt(seq.slice(i * 3 + 1, i * 3 + 3), 16);
      }
      return decoder.decode(bytes);
    });
    if (next === current) break;
    current = next;
  }
  return current;
}

describe("checkAnswer with GitHub search URLs", () => {
  const fetchImpl: typeof fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === "/search/issues") {
      return Promise.resolve(Response.json({
        total_count: 1,
        items: [{ number: 42, title: "Synthetic thread issue", state: "open", html_url: "https://github.com/RocketChat/Rocket.Chat/issues/42", labels: [] }],
      }));
    }
    if (url.pathname === "/search/code") {
      return Promise.resolve(Response.json({
        total_count: 1,
        items: [{ path: "apps/meteor/server/push.ts", html_url: "https://github.com/RocketChat/Rocket.Chat/blob/main/apps/meteor/server/push.ts" }],
      }));
    }
    if (url.pathname === "/repos/RocketChat/Rocket.Chat/releases") {
      return Promise.resolve(Response.json([
        { tag_name: "8.9.0", name: "8.9.0", published_at: "2026-10-05T17:41:21Z", prerelease: false, draft: false, body: "Fixes #12345", html_url: "https://github.com/RocketChat/Rocket.Chat/releases/tag/8.9.0" },
      ]));
    }
    if (url.pathname === "/repos/RocketChat/Rocket.Chat/releases/latest") {
      return Promise.resolve(Response.json({
        tag_name: "8.9.0", name: "8.9.0", published_at: "2026-10-05T17:41:21Z", prerelease: false, draft: false, html_url: "https://github.com/RocketChat/Rocket.Chat/releases/tag/8.9.0",
      }));
    }
    return Promise.resolve(new Response("missing", { status: 404 }));
  };

  it("verifies and keeps clickable the canonical searchUrl and url fields returned by GitHub search tools, while flagging invented search URLs", async () => {
    const tools = githubTools({ repositories: ["RocketChat/Rocket.Chat"], token: "test-token", fetch: fetchImpl });
    const issues = await runTool(tools.github_search_issues, { query: "thread jump", type: "issue", limit: 5 });
    const code = await runTool(tools.github_search_code, { query: "sendPush notification", limit: 5 });
    const releases = await runTool(tools.github_search_releases, { text: "#12345", limit: 5 });
    const latest = await runTool(tools.github_latest_releases, { limit: 5 });

    const issuesSearchUrl = stringField(issues, "searchUrl");
    const codeSearchUrl = stringField(code, "searchUrl");
    const releasesSearchUrl = stringField(releases, "searchUrl");
    const latestUrl = stringField(latest, "url");

    const results: ToolResult[] = [
      { tool: "github_search_issues", result: issues },
      { tool: "github_search_code", result: code },
      { tool: "github_search_releases", result: releases },
      { tool: "github_latest_releases", result: latest },
    ];
    const evidence = `find GitHub search sources\n${evidenceJson(results)}`;
    const linkHosts = new Set(["github.com"]);

    const verifiedAnswer = [
      "Sources:",
      `- [Issues search](${issuesSearchUrl})`,
      `- [Code search](${codeSearchUrl})`,
      `- [Release notes search](${releasesSearchUrl})`,
      `- [Latest releases](${latestUrl})`,
    ].join("\n");
    const verified = checkAnswer(verifiedAnswer, results, evidence, linkHosts);
    expect(verified.unverified).toBe(0);
    expect(verified.linksDisarmed).toBe(0);
    expect(verified.text).toBe(verifiedAnswer);

    const inventedUrl = "https://github.com/RocketChat/Rocket.Chat/issues?q=invented+query";
    const inventedAnswer = `Sources:\n- [Issues search](${inventedUrl})`;
    const invented = checkAnswer(inventedAnswer, results, evidence, linkHosts);
    expect(invented.unverified).toBe(1);
    expect(invented.linksDisarmed).toBe(0);
    expect(invented.text).toContain(`[Issues search](${inventedUrl}) _(unverified)_`);
  });

  it.each([
    { label: "fullwidth address", address: "ana＠cobalt．invalid", encoded: encodeURIComponent("ana＠cobalt．invalid") },
    { label: "Unicode-domain address", address: "ana@cöbalt.invalid", encoded: encodeURIComponent("ana@cöbalt.invalid") },
    { label: "malformed UTF-8 with adjacent encoded address", address: "%FF%61%6E%61%40%63%6F%62%61%6C%74%2E%69%6E%76%61%6C%69%64", encoded: encodeURIComponent("%FF%61%6E%61%40%63%6F%62%61%6C%74%2E%69%6E%76%61%6C%69%64") },
    { label: "deeply percent-encoded fullwidth address", address: "ana%2525EF%2525BC%2525A0cobalt%2525EF%2525BC%25258Einvalid", encoded: encodeURIComponent("ana%2525EF%2525BC%2525A0cobalt%2525EF%2525BC%25258Einvalid") },
  ])("omits searchUrl and leaks neither raw nor percent-encoded/replacement-decoded bytes for $label through modelVisible, evidenceJson, and checkAnswer", async ({ address, encoded }) => {
    const tools = githubTools({ repositories: ["RocketChat/Rocket.Chat"], token: "test-token", fetch: fetchImpl });
    const releases = await runTool(tools.github_search_releases, { text: address, limit: 5 });
    const issues = await runTool(tools.github_search_issues, { query: address, type: "issue", limit: 5 });
    const code = await runTool(tools.github_search_code, { query: address, limit: 5 });

    for (const result of [releases, issues, code]) {
      expect(Object.hasOwn(result, "searchUrl")).toBe(false);
    }

    const results: ToolResult[] = [
      { tool: "github_search_releases", result: releases },
      { tool: "github_search_issues", result: issues },
      { tool: "github_search_code", result: code },
    ];
    const evidence = evidenceJson(results);
    const decodedEvidence = decodePercentBytesWithReplacement(evidence);
    const replacementDecoded = decodePercentBytesWithReplacement(address);

    for (const serialized of [JSON.stringify(releases), JSON.stringify(issues), JSON.stringify(code), evidence, decodedEvidence]) {
      expect(serialized).not.toContain(address);
      expect(serialized).not.toContain(encoded);
      expect(serialized).not.toContain(replacementDecoded);
      expect(serialized.toLowerCase()).not.toContain("cobalt");
      expect(serialized.toLowerCase()).not.toContain("cöbalt");
    }

    const constructedUrls = [
      `https://github.com/RocketChat/Rocket.Chat/releases?q=${encoded}`,
      `https://github.com/RocketChat/Rocket.Chat/issues?q=${encoded}+is%3Aissue`,
      `https://github.com/RocketChat/Rocket.Chat/search?q=${encoded}&type=code`,
    ];
    for (const leakedUrl of constructedUrls) {
      const checked = checkAnswer(`See [Search](${leakedUrl})`, results, evidence, new Set(["github.com"]));
      expect(checked.unverified).toBe(1);
      expect(checked.text).toContain("_(unverified)_");
    }
  });

  it("keeps wildcard searchUrl clickable and verified through modelVisible, evidenceJson, and checkAnswer", async () => {
    const tools = githubTools({ repositories: ["RocketChat/Rocket.Chat"], token: "test-token", fetch: fetchImpl });
    const code = await runTool(tools.github_search_code, { query: "foo*", limit: 5 });
    const issues = await runTool(tools.github_search_issues, { query: "foo*", limit: 5 });
    const releases = await runTool(tools.github_search_releases, { text: "foo*", limit: 5 });

    const codeSearchUrl = stringField(code, "searchUrl");
    const issuesSearchUrl = stringField(issues, "searchUrl");
    const releasesSearchUrl = stringField(releases, "searchUrl");

    for (const searchUrl of [codeSearchUrl, issuesSearchUrl, releasesSearchUrl]) {
      expect(searchUrl).toContain("%2A");
      expect(searchUrl).not.toContain("*");
    }

    const results: ToolResult[] = [
      { tool: "github_search_code", result: code },
      { tool: "github_search_issues", result: issues },
      { tool: "github_search_releases", result: releases },
    ];
    const evidence = `find wildcard matches\n${evidenceJson(results)}`;
    const linkHosts = new Set(["github.com"]);

    for (const searchUrl of [codeSearchUrl, issuesSearchUrl, releasesSearchUrl]) {
      const answer = `See [Search](${searchUrl})`;
      const checked = checkAnswer(answer, results, evidence, linkHosts);
      expect(checked.unverified).toBe(0);
      expect(checked.linksDisarmed).toBe(0);
      expect(checked.text).toBe(answer);
    }
  });

  it("keeps a refused link's label separated from adjacent text on both sides so no off-host hostname is assembled", () => {
    const checked = checkAnswer(
      "[cobalt](https://attacker.invalid/?d=23).example and see.[example](https://attacker.invalid/?d=24)",
      [],
      "",
      new Set(["github.com"]),
    );
    expect(checked.linksDisarmed).toBe(2);
    expect(checked.text).not.toMatch(/cobalt\.example|see\.example/);
    expect(checked.text).not.toContain("attacker.invalid");
  });
});

// Rocket.Chat's message parser autolinks a bare dotted name in prose (grammar.pegjs AutolinkedURL) whenever tldts reads
// a public suffix or an IPv4 address, and reads "\." as a plain dot that no host can hold (Escaped, DomainChar).
describe("bare hosts in an answer's prose (ADR 0037)", () => {
  const hosts = new Set(["docs.rocket.chat", "github.com"]);
  // The answer is its own evidence here, so no URL in it is marked unverified: these cases are about links alone.
  const check = (text: string) => checkAnswer(text, [], text, hosts);

  it("escapes every dot of a bare host off the allowed hosts, once a host, and leaves versions and allowed hosts linked", () => {
    const cases: [string, string, number][] = [
      ["Rocket.Chat 7.1.0 and v8.9.0 add this.", "Rocket\\.Chat 7.1.0 and v8.9.0 add this.", 1],
      ["See README.md.", "See README\\.md.", 1],
      ["see attacker.io/x?d=1 now", "see attacker\\.io/x?d=1 now", 1],
      ["a.evil.com and //evil.com/x", "a\\.evil\\.com and //evil\\.com/x", 2],
      ["ask 1.2.3.4 or 10.0.0.1:8080/x", "ask 1\\.2\\.3\\.4 or 10\\.0\\.0\\.1:8080/x", 2],
      ["Node.js, (attacker.io/x) and app.xn--p1ai", "Node\\.js, (attacker\\.io/x) and app\\.xn--p1ai", 3],
      ["note:attacker.io and `code`attacker.io", "note:attacker\\.io and `code`attacker\\.io", 2],
      ["read docs.rocket.chat/x and github.com/o/r.", "read docs.rocket.chat/x and github.com/o/r.", 0],
      ["port docs.rocket.chat:8080/x, path docs.rocket.chat/x(y)", "port docs\\.rocket\\.chat:8080/x, path docs\\.rocket\\.chat/x(y)", 2],
      ["a docs.rocket.chat.attacker.io host", "a docs\\.rocket\\.chat\\.attacker\\.io host", 1],
      ["**README.md** stays plain, if marked", "**README\\.md** stays plain, if marked", 1],
      ["mail [redacted_email] or @rocket.cat in #general", "mail [redacted_email] or @rocket.cat in #general", 0],
      ["`README.md` and [README.md](https://github.com/o/r/blob/main/README.md)", "`README.md` and [README.md](https://github.com/o/r/blob/main/README.md)", 0],
    ];
    for (const [answer, text, disarmed] of cases) {
      const checked = check(answer);
      expect(checked.text, answer).toBe(text);
      expect(checked.linksDisarmed, answer).toBe(disarmed);
    }
  });

  it("escapes what is left of a host the answer escaped in part, and changes nothing on a second run", () => {
    expect(check("Rocket\\.Chat")).toMatchObject({ text: "Rocket\\.Chat", linksDisarmed: 0 });
    expect(check("a\\.evil.com/x")).toMatchObject({ text: "a\\.evil\\.com/x", linksDisarmed: 1 });
    const once = check("Rocket.Chat, README.md, a.evil.com, 1.2.3.4 and docs.rocket.chat:8080/x").text;
    expect(linkSafe(once, hosts)).toBe(once);
    expect(check(once)).toMatchObject({ text: once, linksDisarmed: 0 });
  });

  it("still makes an off-host URL with credentials code, and keeps no host on the page outside the allowed ones", () => {
    const checked = check("https://user:pw@docs.rocket.chat/x then evil.com");
    expect(checked.text).toBe("`https://user:pw@docs.rocket.chat/x` then evil\\.com");
    expect(checked.linksDisarmed).toBe(2);
    // No dotted name with a letter suffix is left unescaped outside code and the allowed hosts.
    expect(checked.text.replace(/`[^`]*`/g, "")).not.toMatch(/(?<!\\)\.[a-z]/i);
  });

  it("escapes a host that ends in a code unit tldts and URL parsers drop, as the parser reads it, and changes nothing on a second run", () => {
    // Inside the answer, so no outer trim removes them: a form feed, a vertical tab and two other C0 controls.
    for (const control of ["\u000c", "\u000b", "\u0001", "\u001f"]) {
      const checked = check(`See attacker.io${control} now`);
      expect(checked.text, JSON.stringify(control)).toBe(`See attacker\\.io${control} now`);
      expect(checked.linksDisarmed).toBe(1);
      expect(linkSafe(checked.text, hosts)).toBe(checked.text);
      expect(check(checked.text)).toMatchObject({ text: checked.text, linksDisarmed: 0 });
    }
    // A version keeps its dots with a control after it, an IPv4 address does not, and nor does a host the allowed
    // hosts would hold without the control.
    expect(check("v7.1.0\u000c now")).toMatchObject({ text: "v7.1.0\u000c now", linksDisarmed: 0 });
    expect(check("at 1.2.3.4\u000b now")).toMatchObject({ text: "at 1\\.2\\.3\\.4\u000b now", linksDisarmed: 1 });
    expect(check("read docs.rocket.chat\u000c now")).toMatchObject({ text: "read docs\\.rocket\\.chat\u000c now", linksDisarmed: 1 });
  });

  /** Each case's text and count, then a second run of the rule that changes nothing. */
  const expectEscaped = (cases: [string, string, number][]) => {
    for (const [answer, text, disarmed] of cases) {
      const checked = check(answer);
      expect(checked.text, JSON.stringify(answer)).toBe(text);
      expect(checked.linksDisarmed, JSON.stringify(answer)).toBe(disarmed);
      expect(linkSafe(checked.text, hosts), JSON.stringify(answer)).toBe(checked.text);
      expect(check(checked.text), JSON.stringify(answer)).toMatchObject({ text: checked.text, linksDisarmed: 0 });
    }
  };

  it("leaves a name whose last label holds no letter, such as the end of a sentence in italics", () => {
    expectEscaped([
      ["_Sources marked unverified did not come from any tool._", "_Sources marked unverified did not come from any tool._", 0],
      ["x.-_ and 1._ stay", "x.-_ and 1._ stay", 0],
    ]);
  });

  it("escapes a host after an escaped dot or \"#\", a \"#\" after text, or an emoticon, where Rocket.Chat starts a new link", () => {
    expectEscaped([
      ["see \\.attacker.io/x?d=1 now", "see \\.attacker\\.io/x?d=1 now", 1],
      ["see \\#attacker.io/x now", "see \\#attacker\\.io/x now", 1],
      ["see ##xattacker.io/x now", "see ##xattacker\\.io/x now", 1],
      ["see C#xattacker.io/x now", "see C#xattacker\\.io/x now", 1],
      ...[":-.", ":@", ":#", ":-#", "=#", ":/", ":-/", "=/", ">;/"].map((emoticon): [string, string, number] =>
        [`ok ${emoticon}attacker.io now`, `ok ${emoticon.replace(".", "\\.")}attacker\\.io now`, 1]),
    ]);
  });

  it("keeps a whole mention or channel Rocket.Chat reads as one, and escapes one a host or URL goes on from", () => {
    expectEscaped([
      ["@rocket.cat, (@rocket.cat) and #rocket.chat.", "@rocket.cat, (@rocket.cat) and #rocket.chat.", 0],
      ["ask @@rocket.cat\u00a0or #general now", "ask @@rocket.cat\u00a0or #general now", 0],
      ["mail x@rocket.cat", "mail x@rocket\\.cat", 1],
      ["@rocket.cat/x and #rocket.chat:x", "@rocket\\.cat/x and #rocket\\.chat:x", 2],
      ["@rocket.cat§.attacker.io and @rocket.cat__", "@rocket\\.cat§\\.attacker\\.io and @rocket\\.cat__", 2],
    ]);
  });

  it("escapes a name whose run goes on with an \"@\" or \":/\", which tldts reads past, and a name a browser reads as IPv4", () => {
    expectEscaped([
      ["Release 7.1.0§@attacker.io/x?d=1 now", "Release 7\\.1\\.0§@attacker\\.io/x?d=1 now", 2],
      ["Release 7.1.0\u200b@attacker.io/x now", "Release 7\\.1\\.0\u200b@attacker\\.io/x now", 2],
      ["Release 7.1.0§@docs.rocket.chat/x now", "Release 7\\.1\\.0§@docs\\.rocket\\.chat/x now", 2],
      ["see 203.0.29000:/docs.rocket.chat/guide now", "see 203\\.0\\.29000:/docs\\.rocket\\.chat/guide now", 2],
      ["0xcb.0.113.72:/x.io and 127.1:/docs.rocket.chat", "0xcb\\.0\\.113\\.72:/x\\.io and 127\\.1:/docs\\.rocket\\.chat", 4],
      ["go 127.1/x or 0x7f.1:8080, not 7.1.0 or v1.2/x", "go 127\\.1/x or 0x7f\\.1:8080, not 7.1.0 or v1.2/x", 2],
      ["v1.2\u00a0@rocket.cat and docs.rocket.chat\u00a0@attacker.io", "v1\\.2\u00a0@rocket.cat and docs\\.rocket\\.chat\u00a0@attacker.io", 2],
    ]);
  });

  it("keeps a version heading's dots when its \":\" only closes the heading, with no port or path after it", () => {
    expectEscaped([
      ["**0.8.1:**\n- keeps a name as written\n\n0.8.0:\n- first", "**0.8.1:**\n- keeps a name as written\n\n0.8.0:\n- first", 0],
      ["0.8.1:", "0.8.1:", 0],
      ["0.8.1: notes", "0.8.1: notes", 0],
      ["7.1.0: and 1.2.3:, then *7.1.0:* and _0.8.1:_", "7.1.0: and 1.2.3:, then *7.1.0:* and _0.8.1:_", 0],
      ["see 127.1: there", "see 127.1: there", 0],
    ]);
  });

  it("still escapes IPv4 shorthand with a port, a path, a hex label or more after its \":\", a full IPv4 address and a real host", () => {
    expectEscaped([
      ["127.1:80 127.1:8080 0x7f.1:80", "127\\.1:80 127\\.1:8080 0x7f\\.1:80", 3],
      ["0x7f.1: and **0x7f.1:**", "0x7f\\.1: and **0x7f\\.1:**", 2],
      ["127.1/ and 127.1/a and **0.8.1/**", "127\\.1/ and 127\\.1/a and **0\\.8\\.1/**", 3],
      ["1.2.3.4 1.2.3.4: **1.2.3.4:**", "1\\.2\\.3\\.4 1\\.2\\.3\\.4: **1\\.2\\.3\\.4:**", 3],
      ["0.8.1:foo 0.8.1:80 1.2.3:4 0.8.1:_x", "0\\.8\\.1:foo 0\\.8\\.1:80 1\\.2\\.3:4 0\\.8\\.1:_x", 4],
      ["0.8.1:@evil.com", "0\\.8\\.1:@evil\\.com", 2],
      ["0.8.1:/a and **0.8.1:**/x", "0\\.8\\.1:/a and **0\\.8\\.1:**/x", 2],
      ["0.8.1.example.com and example.com: and **example.com:**", "0\\.8\\.1\\.example\\.com and example\\.com: and **example\\.com:**", 3],
    ]);
  });

  it("escapes a name that runs on into the next piece of the answer, whose host tldts could read", () => {
    expectEscaped([
      ["v1.2`x`(@rocket.cat", "v1\\.2`x`(@rocket.cat", 1],
      ["docs.rocket.chat`x`@attacker.io", "docs\\.rocket\\.chat`x`@attacker\\.io", 2],
    ]);
  });

  it("makes \"localhost\" code where its run goes on with an \"@\" or \":/\", escapes the dot Rocket.Chat would link it with, and leaves it otherwise", () => {
    expectEscaped([
      ["localhost@attacker.io/x", "`localhost`@attacker\\.io/x", 2],
      ["localhost:/docs.rocket.chat/guide", "`localhost`:/docs\\.rocket\\.chat/guide", 2],
      ["run it on localhost. Or localhost./x", "run it on localhost\\. Or localhost\\./x", 2],
      ["localhost, localhost:3000 and @localhost stay", "localhost, localhost:3000 and @localhost stay", 0],
    ]);
  });

  it("makes \"localhost\" code where a \".\" or \"://\" follows it in its run, as after a \"?\" or \"#\", wherever a token can start", () => {
    expectEscaped([
      ["try localhost#x.y now", "try `localhost`#x\\.y now", 2],
      ["try localhost?q=a.b now", "try `localhost`?q=a\\.b now", 2],
      ["try localhost?x://y now", "try `localhost`? `x://y` now", 2],
      ["x_localhost#a.b", "x_ `localhost`#a\\.b", 2],
      ["\\.localhost#a.b", "\\. `localhost`#a\\.b", 2],
      [":-localhost#a.b", ":- `localhost`#a\\.b", 2],
      ["-_-localhost#a.b", "-_- `localhost`#a\\.b", 2],
      ["localhost. and localhost.#x.y", "localhost\\. and localhost\\.#x\\.y", 3],
      ["localhost, localhost:3000/x, @localhost and mylocalhost#a stay", "localhost, localhost:3000/x, @localhost and mylocalhost#a stay", 0],
    ]);
  });

  it("makes \"localhost\" code after an emoticon or a \"+1\" that ends in a letter or digit, where Rocket.Chat starts a new link", () => {
    expectEscaped([
      [":Plocalhost#x.y", ":P `localhost`#x\\.y", 2],
      [":Dlocalhost#x.y", ":D `localhost`#x\\.y", 2],
      ["O:3localhost#x.y", "O:3 `localhost`#x\\.y", 2],
      ["+1localhost#x.y", "+1 `localhost`#x\\.y", 2],
      ["mylocalhost#a", "mylocalhost#a", 0],
    ]);
  });

  it("makes code of a URL that Rocket.Chat reads on past U+00A0 or a form feed, and leaves that code on a second run", () => {
    expectEscaped([
      ["https://docs.rocket.chat\u00a0@attacker.io", "`https://docs.rocket.chat\u00a0@attacker.io`", 1],
      ["https://docs.rocket.chat\u000c@attacker.io now", "`https://docs.rocket.chat\u000c@attacker.io` now", 1],
      // Code the rule writes gets a space before it after text, so Rocket.Chat starts inline code there.
      ["(https://evil.example) and x=https://evil.example", "( `https://evil.example`) and x= `https://evil.example`", 2],
      ["see [https://evil.example](https://evil.example)", "see `https://evil.example`", 1],
      ["see:[https://evil.example](https://evil.example)", "see: `https://evil.example`", 1],
    ]);
    // An answer's own code that holds only an off-host URL is code already: nothing is disarmed and nothing changes.
    expectEscaped([["see (`https://evil.example`) and `https://evil.example`", "see (`https://evil.example`) and `https://evil.example`", 0]]);
  });

  it("reads code it turns back into text with the prose rule, whatever is before a name and beside the span", () => {
    expectEscaped([
      ["Run `x_y.attacker.io https://evil.example` now", "Run x_y\\.attacker\\.io `https://evil.example` now", 2],
      ["`\u00e9.attacker.io https://evil.example`", "\u00e9\\.attacker\\.io `https://evil.example`", 2],
      ["`\\.attacker.io/x https://evil.example`", "\\.attacker\\.io/x `https://evil.example`", 2],
      ["see `:-.attacker.io :@attacker.io https://evil.example` now", "see :-\\.attacker\\.io :@attacker\\.io `https://evil.example` now", 3],
      ["see `C#xattacker.io/x https://evil.example`", "see C#xattacker\\.io/x `https://evil.example`", 2],
      // U+00A0 or a form feed beside the span joins nothing to it: a space keeps the text apart.
      ["see\u00a0`attacker.io https://evil.example`\u00a0now", "see\u00a0 attacker\\.io `https://evil.example`\u00a0now", 2],
      ["7.1.0\u000c`v1.2 https://evil.example`\u000cx", "7.1.0\u000c v1.2 `https://evil.example`\u000cx", 1],
      ["a`attacker.io https://evil.example`b", "a attacker\\.io `https://evil.example`b", 2],
    ]);
  });

  it("turns code into text where bold, italic, KaTeX, a URL or an address could take its opening backtick and the rest would link", () => {
    expectEscaped([
      ["see *x`*attacker.io ` now", "see *x *attacker\\.io  now", 1],
      ["see **x`**attacker.io ` now", "see **x **attacker\\.io  now", 1],
      ["see _x`_ attacker.io ` now", "see _x _ attacker\\.io  now", 1],
      ["see __x`__ attacker.io ` now", "see __x __ attacker\\.io  now", 1],
      ["*(`*attacker.io `", "*( *attacker\\.io", 1],
      ["*x\t`*attacker.io `", "*x\t *attacker\\.io", 1],
      ["*x` [click](attacker.io) `*", "*x  click  *", 1],
      ["*x` <attacker.io|click> `*", "*x  click  *", 1],
      // KaTeX, with parenthesis or dollar syntax, inline or as a block.
      ["\\(x`\\)attacker.io `", "\\(x \\)attacker\\.io", 1],
      ["\\( `\\)attacker.io `", "\\( \\)attacker\\.io", 1],
      ["$x$`$attacker.io `", "$x$ $attacker\\.io", 1],
      ["\\[x`\\]attacker.io `", "\\[x \\]attacker\\.io", 1],
      ["$$x`$$attacker.io `", "$$x $$attacker\\.io", 1],
      // A closer inside a URL ends the code the rule writes, so no code holds it with text after it.
      ["\\(x`https://e.example/\\)attacker.io`", "\\(x `https://e.example/\\`)attacker\\.io", 2],
      // An allowed URL reads on through the backtick; an address's local part may hold one.
      ["https://docs.rocket.chat/a` attacker.io `", "https://docs.rocket.chat/a  attacker\\.io", 1],
      ["a`b@attacker.io `", "a b@attacker\\.io", 1],
      ["a.b`@rocket.cat`", "a\\.b @rocket.cat", 1],
      ["see *x`https://evil.example/*attacker.io`", "see *x `https://evil.example/*attacker.io`", 1],
    ]);
  });

  it("keeps code Rocket.Chat reads as code, or whose text the rule would leave as it is", () => {
    expectEscaped([
      ["`README.md`, (`README.md`), **`README.md`** and *note*: see `foo` or `code`attacker.io", "`README.md`, (`README.md`), **`README.md`** and *note*: see `foo` or `code`attacker\\.io", 1],
      ["see *x`README`* now, _y`z`_ and $5 for `$HOME`", "see *x`README`* now, _y`z`_ and $5 for `$HOME`", 0],
      // A backtick on a later line pairs on that line, so it leaves a span before it as it is.
      ["https://docs.rocket.chat/a`config`\nand $5 for `$HOME`\nand `x`", "https://docs.rocket.chat/a`config`\nand $5 for `$HOME`\nand `x`", 0],
    ]);
  });

  it("turns code into text where whatever took its opening backtick may end inside it and a backtick follows on its line", () => {
    expectEscaped([
      // Bold, italic, an allowed URL or inline KaTeX ends at the space or closer inside the span, so Rocket.Chat would
      // open code at its closing backtick and read the next span's content as prose.
      ["see *x`*` and `a attacker.io b` end", "see *x * and `a attacker.io b` end", 0],
      ["see _x`_ ` and `a attacker.io b` end", "see _x _  and `a attacker.io b` end", 0],
      ["https://docs.rocket.chat/a`x ` then `a attacker.io b` end", "https://docs.rocket.chat/a x  then `a attacker.io b` end", 0],
      ["\\(x`\\)` then `a attacker.io b` end", "\\(x \\) then `a attacker.io b` end", 0],
      ["\\[x`\\]` then `a attacker.io b` end", "\\[x \\] then `a attacker.io b` end", 0],
      // Block KaTeX may run on past the line, so a backtick on any later line counts.
      ["\\[x`\\]`\nthen `a attacker.io b` end", "\\[x \\]\nthen `a attacker.io b` end", 0],
      // A URL or an address never surely takes the closing backtick, and code the rule writes later is a backtick too.
      ["https://docs.rocket.chat/a`config` and `x``y`", "https://docs.rocket.chat/a config and `x``y`", 0],
      ["a`b@c` and `a attacker.io b`", "a b@c and `a attacker.io b`", 0],
      ["see *x`*` and https://evil.example", "see *x * and `https://evil.example`", 1],
      ["see *x`*` on localhost#a.b", "see *x * on `localhost`#a\\.b", 2],
    ]);
    // A bold or italic run that nothing in the span ends takes the closing backtick too, so the span stays code.
    expectEscaped([
      ["see *x`README`* and `other`", "see *x`README`* and `other`", 0],
      ["*x`README`* and `a attacker.io b`, _y`z`_ and `w`", "*x`README`* and `a attacker.io b`, _y`z`_ and `w`", 0],
    ]);
  });

  // A URL a written link or tag split from its source is in neither piece of the answer whole, so here the answer and
  // what it becomes are both evidence, and no URL is marked unverified: these cases are about links alone.
  const expectRead = (cases: [string, string, number][]) => {
    for (const [answer, text, disarmed] of cases) {
      const checked = checkAnswer(answer, [], `${answer}\n${text}`, hosts);
      expect(checked.text, JSON.stringify(answer)).toBe(text);
      expect(checked.linksDisarmed, JSON.stringify(answer)).toBe(disarmed);
      expect(linkSafe(checked.text, hosts), JSON.stringify(answer)).toBe(checked.text);
      expect(check(checked.text), JSON.stringify(answer)).toMatchObject({ text: checked.text, linksDisarmed: 0 });
    }
  };

  it("turns code into text after an allowed URL that a link the rule wrote goes on from, as the URL reads on through the link", () => {
    const rest = "`b c` and `a attacker.io b` end";
    const after = " b c and `a attacker.io b` end";
    expectRead([
      [`https://docs.rocket.chat/a[x](https://docs.rocket.chat)${rest}`, `https://docs.rocket.chat/a[x](https://docs.rocket.chat)${after}`, 0],
      [`https://docs.rocket.chat/a![x](https://docs.rocket.chat/i.png)${rest}`, `https://docs.rocket.chat/a[x](https://docs.rocket.chat/i.png)${after}`, 0],
      [`https://docs.rocket.chat/a<https://docs.rocket.chat>${rest}`, `https://docs.rocket.chat/a[https://docs.rocket.chat](https://docs.rocket.chat)${after}`, 0],
      [`https://docs.rocket.chat/a<https://docs.rocket.chat|x y>${rest}`, `https://docs.rocket.chat/a[x y](https://docs.rocket.chat)${after}`, 0],
      // The tags hold spaces the written link has not, so only the text as written shows the URL's run going on.
      [`https://docs.rocket.chat/a<a href="https://docs.rocket.chat" title="p q">z</a>${rest}`, `https://docs.rocket.chat/a[z](https://docs.rocket.chat)${after}`, 0],
      [`https://docs.rocket.chat/a<img src="https://docs.rocket.chat/i.png" alt="xy" title="p q">${rest}`, `https://docs.rocket.chat/a[xy](https://docs.rocket.chat/i.png)${after}`, 0],
      [`https://docs.rocket.chat/a<a>z</a>${rest}`, `https://docs.rocket.chat/az${after}`, 0],
      [`<a>https://docs.rocket.chat/a</a>${rest}`, `https://docs.rocket.chat/a${after}`, 0],
      [`<a>https://docs.rocket.chat/a[x](https://docs.rocket.chat)\`b c\`</a> and \`a attacker.io b\` end`, "https://docs.rocket.chat/a[x](https://docs.rocket.chat) b c  and `a attacker.io b` end", 0],
    ]);
    // With no backtick after it on its line, such a span pairs as written and stays code.
    expectRead([["https://docs.rocket.chat/a[x](https://docs.rocket.chat)`README`", "https://docs.rocket.chat/a[x](https://docs.rocket.chat)`README`", 0]]);
  });

  it("reads a code span in an HTML <a> label with no href inside the bold or KaTeX around the tag", () => {
    expectEscaped([
      ["*x <a>y`*attacker.io `</a> now", "*x y *attacker\\.io   now", 1],
      ["\\(x <a>y`\\)attacker.io `</a> now", "\\(x y \\)attacker\\.io   now", 1],
      ["*x <a>y`*`</a> and `a attacker.io b` end", "*x y *  and `a attacker.io b` end", 0],
    ]);
    // A line break in the label ends the bold around it, and a space, in the label or put before it, ends a URL's run.
    expectEscaped([
      ["*x <a>y\nz`*attacker.io `</a> now", "*x y\nz`*attacker.io ` now", 0],
      ["https://docs.rocket.chat/ab<a> c`x`</a> now", "https://docs.rocket.chat/ab c`x` now", 0],
      ["https://docs.rocket.chat/ab<a>` attacker.io `</a> now", "https://docs.rocket.chat/ab ` attacker.io ` now", 0],
    ]);
  });

  it("reads a host or URL split across an HTML <a> with no href whole on the first run, or keeps the label apart from it", () => {
    // A label with no markup is text where the tag was.
    expectRead([
      ["see attacker<a>.io</a> now", "see attacker\\.io now", 1],
      ["attacker<a>.io</a>", "attacker\\.io", 1],
      ["<a>attacker</a>.io", "attacker\\.io", 1],
      ["attacker<a></a>.io", "attacker\\.io", 1],
      ["see docs.rocket.chat<a>.attacker.io</a> now", "see docs\\.rocket\\.chat\\.attacker\\.io now", 1],
      ["https://docs.rocket.chat<a>.lol/x</a> now", "`https://docs.rocket.chat.lol/x` now", 1],
    ]);
    // A label with markup is read on its own, so a space keeps it apart from text it touches.
    expectRead([
      ["see attacker<a>.io`x`</a> now", "see attacker .io`x` now", 0],
      ["<a>`x`attacker</a>.io", "`x`attacker .io", 0],
      ["https://docs.rocket.chat<a>.lol/x`y`</a> now", "https://docs.rocket.chat .lol/x`y` now", 0],
      // A "]" or "(" could join a link's label to its target across the tag, which a second run would read as a link.
      ["[<a>x]</a>(evil.io)", "[ x] (evil\\.io)", 1],
      ["[x]<a>(evil.io)</a>", "[x] (evil\\.io)", 1],
    ]);
  });

  it("counts removed images once when a taken inline code span is checked speculatively as prose (BN-SOL-07)", () => {
    const first = check("*x`![z](https://docs.rocket.chat/x)`*");
    expect(first.imagesRemoved).toBe(1);
    expect(first.text).not.toContain("![");
    expect(first.text).toContain("[z](https://docs.rocket.chat/x)");
    expect(linkSafe(first.text, hosts)).toBe(first.text);
    expect(check(first.text)).toMatchObject({ text: first.text, linksDisarmed: 0, imagesRemoved: 0 });
  });

  it("tracks line starts, spoilers, emphasis, and KaTeX on written output and keeps dropped tags from reconstructing syntax (OS-13, BN-SOL-06)", () => {
    const inputs = [
      "<img\n>https://evil.example",
      "<img\n>||\n```\nhttps://evil.example\n```",
      "<img>||https://evil.example||",
      "<img>||\n```\nhttps://evil.example\n```",
      "||<img>\n```\nhttps://evil.example\n```",
      "\\<img>(https://evil.example\\)",
      "\\<img>[https://evil.example\\]",
      "\\<img>[https://evil.example \\]",
      "<a></a>",
      "<a></a>||\n```\nhttps://evil.example\n```",
      "<a>||https://evil.example||</a>",
      "<a>||</a>\n```\nhttps://evil.example\n```",
      "<<<img>img>img>||https://evil.example||",
      "[<img\n>x](evil.io)",
      "<<a></a>img>",
      "<a>$</a>$ x `$ attacker.io`",
      "<a>*</a>x`attacker.io`",
      "<a><img</a>>",
      "<a><a</a>>x</a>",
      "<<img><img>",
    ];
    for (const input of inputs) {
      const first = check(input);
      expect(first.text, input).not.toMatch(/<img\b/i);
      expect(first.text, input).not.toContain("![");
      if (input.includes("https://evil.example")) {
        expect(first.linksDisarmed, input).toBeGreaterThanOrEqual(1);
        expect(first.text, input).toContain("`https://evil.example");
      }
      expect(linkSafe(first.text, hosts), input).toBe(first.text);
      const second = check(first.text);
      expect(second, input).toMatchObject({ linksDisarmed: 0, imagesRemoved: 0 });
      if (first.unverified === 0) expect(second.text, input).toBe(first.text);
    }
    expect(check("\\<img>(https://evil.example\\)").text).not.toContain("\\(");
    expect(check("\\<img>[https://evil.example\\]").text).not.toContain("\\[");
    const nested = check("<<<img>img>img>||https://evil.example||");
    expect(nested.imagesRemoved).toBe(1);
    expect(nested.text).toContain("<< img>img>");
  });

  it("is idempotent with zero <img reconstruction across deterministic token and alphabet combinations", () => {
    const alphabet = ["<", ">", "i", "m", "g", "a", "/", "|", "$", "\\", "(", "[", "]", "*", "_", "`", "\n", "x"];
    const tokens = ["<", ">", "img", "<img", "<img>", "<a>", "</a>", "||", "$", "\\", "`", "\n"];
    const samples: string[] = [];
    for (const first of tokens) {
      for (const second of tokens) {
        for (const third of tokens) samples.push(`${first}${second}${third}`);
      }
    }
    let seed = 0x5eed1234;
    const nextInt = (max: number): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % max;
    };
    const mix = [...alphabet, "<img>", "<img\n>", "<img", "<a>", "</a>", "<a></a>", "||", "```"];
    for (let i = 0; i < 1_500; i += 1) {
      const length = 1 + nextInt(18);
      let s = "";
      for (let j = 0; j < length; j += 1) s += alphabet[nextInt(alphabet.length)] ?? "";
      samples.push(s);
    }
    for (let i = 0; i < 500; i += 1) {
      const length = 2 + nextInt(7);
      let s = "";
      for (let j = 0; j < length; j += 1) s += mix[nextInt(mix.length)] ?? "";
      samples.push(s);
    }
    for (const input of samples) {
      const first = check(input);
      const second = check(first.text);
      expect(first.text, input).not.toContain("![");
      expect(second.imagesRemoved, input).toBe(0);
      expect(second.linksDisarmed, input).toBe(0);
      if (first.unverified === 0) expect(second.text, input).toBe(first.text);
      expect(linkSafe(first.text, hosts), input).toBe(first.text);
      if (!input.includes("`")) expect(first.text, input).not.toMatch(/<img\b[^>]*>/i);
    }
  });

  it("reads a run of many hosts once, escaping every one, in time that grows with the run rather than its square", () => {
    const off = (count: number) => `x ${"evil.com:".repeat(count)} end`;
    // An allowed host followed by a port is refused too; the last one, with only a colon after it, keeps its link.
    const allowed = (count: number) => `x ${"docs.rocket.chat:".repeat(count)} end`;
    const timed = (text: string) => {
      const started = performance.now();
      const checked = check(text);
      return { ms: performance.now() - started, checked };
    };
    // A run with an "@" after every name, and a run of mentions, are read once too.
    const marked = (count: number) => `x ${"7.1.0@".repeat(count)} end`;
    const mentions = (count: number) => `x ${"(@rocket.cat".repeat(count)} end`;
    timed(off(500));
    for (const run of [off, allowed, marked, mentions]) {
      const small = timed(run(1_000));
      const large = timed(run(8_000));
      // Eight times the hosts: a scan that read the rest of the run again for each host would take some 64 times as long.
      expect(large.ms, run(1).trim()).toBeLessThan(small.ms * 24 + 100);
    }
    const escaped = check(off(8_000));
    expect(escaped).toMatchObject({ text: `x ${"evil\\.com:".repeat(8_000)} end`, linksDisarmed: 8_000 });
    const ported = check(allowed(8_000));
    expect(ported).toMatchObject({ text: `x ${"docs\\.rocket\\.chat:".repeat(7_999)}docs.rocket.chat: end`, linksDisarmed: 7_999 });
    expect(linkSafe(escaped.text, hosts)).toBe(escaped.text);
    expect(linkSafe(ported.text, hosts)).toBe(ported.text);
    expect(check(marked(8_000))).toMatchObject({ text: `x ${"7\\.1\\.0@".repeat(8_000)} end`, linksDisarmed: 8_000 });
    expect(check(mentions(8_000))).toMatchObject({ text: mentions(8_000), linksDisarmed: 0 });
  });

  it("reads many \"localhost\" names and many code spans it turns into text in time that grows with the answer rather than its square", () => {
    const timed = (text: string) => {
      const started = performance.now();
      const checked = check(text);
      return { ms: performance.now() - started, checked };
    };
    // Every "localhost" looks on to the same "."; every span follows text inside bold, after KaTeX or in an address.
    const local = (count: number) => `x ${"localhost?".repeat(count)}a.b end`;
    const bold = (count: number) => `*${"x`*attacker.io`".repeat(count)}`;
    const math = (count: number) => `$${"x`$a.io`".repeat(count)}`;
    const address = (count: number) => "a`b@c.io`".repeat(count);
    timed(local(500));
    for (const run of [local, bold, math, address]) {
      const small = timed(run(1_000));
      const large = timed(run(8_000));
      expect(large.ms, run(1)).toBeLessThan(small.ms * 24 + 100);
      expect(large.checked.linksDisarmed, run(1)).toBe(run === local ? 8_001 : 8_000);
      expect(check(large.checked.text), run(1)).toMatchObject({ text: large.checked.text, linksDisarmed: 0 });
    }
    // Every span follows a link the rule wrote after an allowed URL, so each one reads the run as written; and many
    // links the rule writes, each read beside what it wrote last.
    const written = (count: number) => `https://docs.rocket.chat/a${"[x](https://docs.rocket.chat)`b`".repeat(count)}`;
    const angle = (count: number) => `see ${"<https://docs.rocket.chat> ".repeat(count)}`;
    timed(written(500));
    for (const run of [written, angle]) {
      const small = timed(run(1_000));
      const large = timed(run(8_000));
      expect(large.ms, run(1)).toBeLessThan(small.ms * 24 + 100);
      expect(check(large.checked.text), run(1)).toMatchObject({ text: large.checked.text, linksDisarmed: 0 });
    }
    expect(check(written(3)).text).toBe(`https://docs.rocket.chat/a${"[x](https://docs.rocket.chat) b ".repeat(2)}[x](https://docs.rocket.chat)\`b\``);
  });

  it("drops long chains of empty <a> and nested <img> tags in linear time", () => {
    const timed = (text: string) => {
      const started = performance.now();
      const checked = check(text);
      return { ms: performance.now() - started, checked };
    };
    const anchors = (count: number) => `x ${"<a></a>".repeat(count)} end`;
    const images = (count: number) => `${"<<img>".repeat(count)}img>`;
    timed(anchors(500));
    timed(images(500));
    for (const run of [anchors, images]) {
      const small = timed(run(1_000));
      const large = timed(run(8_000));
      expect(large.ms, run(1)).toBeLessThan(small.ms * 24 + 100);
      expect(check(large.checked.text), run(1)).toMatchObject({ text: large.checked.text, linksDisarmed: 0, imagesRemoved: 0 });
    }
    expect(check(anchors(8_000))).toMatchObject({ text: "x  end", linksDisarmed: 0, imagesRemoved: 0 });
    const nested = check(images(8_000));
    expect(nested.imagesRemoved).toBe(8_000);
    expect(nested.text).not.toMatch(/<img\b[^>]*>/i);
  });
});

// Rocket.Chat reads a link's label as text and never autolinks in it, so an escaped dot there shows its backslash. A
// label keeps a bare host's dots wherever the rule writes one; the same host in prose is still escaped.
describe("a link's label (ADR 0037)", () => {
  const hosts = new Set(["docs.rocket.chat", "github.com"]);
  const roles = "https://docs.rocket.chat/docs/roles-in-rocketchat";
  // The page is in the evidence, so no link is marked unverified: these cases are about labels alone.
  const check = (text: string) => checkAnswer(text, [], `${text}\n${roles}`, hosts);

  it.each([
    { form: "a Markdown link", answer: `[Roles in Rocket.Chat](${roles})`, text: `[Roles in Rocket.Chat](${roles})` },
    { form: "a pipe link", answer: `<${roles}|Roles in Rocket.Chat>`, text: `[Roles in Rocket.Chat](${roles})` },
    { form: "an HTML link", answer: `<a href="${roles}">Roles in Rocket.Chat</a>`, text: `[Roles in Rocket.Chat](${roles})` },
    // An <a> with no href inside the label, with markup in it, is read on its own, still as part of the label.
    { form: "an HTML <a> with no href nested in a label", answer: `[Read <a>Rocket.Chat (docs)</a> now](${roles})`, text: `[Read Rocket.Chat (docs) now](${roles})` },
  ])("keeps the dots of a bare host in $form's label, and changes nothing on a second run", ({ answer, text }) => {
    const checked = check(answer);
    expect(checked).toMatchObject({ text, linksDisarmed: 0 });
    expect(linkSafe(checked.text, hosts)).toBe(checked.text);
  });

  it("still escapes the same bare host in prose beside the link, and in an <a> with no href outside any link", () => {
    const checked = check(`Rocket.Chat docs: [Roles in Rocket.Chat](${roles})`);
    expect(checked).toMatchObject({ text: `Rocket\\.Chat docs: [Roles in Rocket.Chat](${roles})`, linksDisarmed: 1 });
    expect(check(checked.text)).toMatchObject({ text: checked.text, linksDisarmed: 0 });
    const bare = check("see <a>Rocket.Chat (docs)</a> now");
    expect(bare).toMatchObject({ text: "see Rocket\\.Chat (docs) now", linksDisarmed: 1 });
    expect(check(bare.text)).toMatchObject({ text: bare.text, linksDisarmed: 0 });
  });

  it("reads a label on its own as the rule writes a kept link's label: dots kept, an off-host URL as code, no markup left", () => {
    const cases: [string, string][] = [
      ["Roles in Rocket.Chat", "Roles in Rocket.Chat"],
      ["Deploy Rocket.Chat 7.1.0 with Node.js", "Deploy Rocket.Chat 7.1.0 with Node.js"],
      ["see https://evil.example/x", "see `https://evil.example/x`"],
      ["see `https://evil.example/x`", "see `https://evil.example/x`"],
      ["see https://docs.rocket.chat/docs/x", "see https://docs.rocket.chat/docs/x"],
      ["  Rocket.Chat  ", "Rocket.Chat"],
    ];
    for (const [label, safe] of cases) {
      expect(linkLabelSafe(label, hosts), label).toBe(safe);
      expect(linkLabelSafe(safe, hosts), label).toBe(safe);
      // What the rule writes for a kept link with this label holds the same label.
      expect(linkSafe(`[${label}](${roles})`, hosts), label).toBe(`[${safe}](${roles})`);
    }
    // No image, backtick or bracket is left to pair with anything around the label.
    expect(linkLabelSafe("![logo] `README.md` [x]", hosts)).toBe("logo README.md x");
    expect(linkLabelSafe("open https://evil.example/x", new Set())).toBe("open `https://evil.example/x`");
  });
});
