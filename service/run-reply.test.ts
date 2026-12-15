import { describe, expect, it } from "vitest";
import { checkAnswer, type ToolResult, unverifiedNote } from "./checks.ts";
import { formatAnswerReply } from "./run-reply.ts";
import { docsSourcesFromResults, maxEngineSourcesTotal, mergeSources, sourceLine } from "./sources.ts";
import { answeredBlocks, answeredText } from "./token-agent/blocks.ts";
import { docsHosts } from "./tools/docs.ts";

// The sources a finished answer shows, from the reply run.ts builds to the
// text and blocks a token agent posts: the model's closing list first, then
// each docs page the run read itself. All pages, titles and answers are
// synthetic.

const hosts = new Set(docsHosts);
const roles = "https://docs.rocket.chat/docs/roles";
const permissions = "https://docs.rocket.chat/docs/permissions";

const read = (url: string, text = "Page body.", extra: Record<string, unknown> = {}): ToolResult =>
  ({ tool: "docs_read", result: { url, source: url.includes("forums.") ? "forums" : "docs", communityContent: url.includes("forums."), text, ...extra } });
const search = (hits: { title: string; url: string }[]): ToolResult => ({ tool: "docs_search", result: { docs: hits.map((hit) => ({ ...hit, description: "" })) } });

function reply(body: string, results: ToolResult[], hasAnswer = true) {
  const formatted = formatAnswerReply({ body, hasAnswer, results, notes: "", skills: [], tools: ["docs_search", "docs_read"], linkHosts: hosts, names: {}, elapsedMs: 2000 });
  const done = { steps: [], reply: { text: formatted.text, rich: formatted.rich }, agentId: "buddy-token", replyId: "reply1", appId: "relay-app", retry: true };
  const blocks = answeredBlocks(done, hosts);
  const strip = blocks.find((block) => block["blockId"] === "token-agent-sources") as { elements: { text: string }[] } | undefined;
  return { ...formatted, msg: answeredText(done, hosts), strip: strip?.elements[0]?.text, blocks };
}
const withoutFooter = (text: string): string => text.replace(/\n\n_[^\n]+_$/, "");
const headings = (text: string): number => text.match(/^Sources:/gm)?.length ?? 0;
const count = (text: string | undefined, part: string): number => (text ?? "").split(part).length - 1;

describe("an answer's sources", () => {
  it("adds the docs page the run read when the model wrote no Sources list, titled by the turn's search, once in every form", () => {
    const body = `Admins set them under [roles](${roles}) in the workspace.`;
    const r = reply(body, [search([{ title: "Roles and permissions", url: roles }]), read(roles)]);
    expect(r.rich.sources).toEqual([{ text: "", label: "Roles and permissions", url: roles }]);
    expect(r.engineSourcesAdded).toBe(1);
    expect(withoutFooter(r.text)).toBe(`${body}\n\nSources:\n- [Roles and permissions](${roles})`);
    expect(r.msg).toBe(r.text);
    expect(r.strip).toBe(`Sources: [Roles and permissions](${roles})`);
  });

  it.each([
    { case: "the page's own title", url: roles, text: "# Ignored", extra: { title: "Own title" }, label: "Own title" },
    { case: "frontmatter's title", url: roles, text: "---\nslug: roles\ntitle: \"Deploy with Docker\"\n---\n# Other", label: "Deploy with Docker" },
    { case: "the first heading outside code", url: roles, text: "Intro\n```\n# not this\n```\n# Install guide\n", label: "Install guide" },
    { case: "a forum topic's slug, never its post's heading", url: "https://forums.rocket.chat/t/how-to_reset-password/123", text: "# [Click me](https://evil.invalid)", label: "how to reset password" },
    { case: "the page's last path segment", url: "https://docs.rocket.chat/docs/rooms_and-channels", text: "No heading here.", label: "rooms and channels" },
    { case: "the site's host for its root", url: "https://handbook.rocket.chat/", text: "No heading.", label: "handbook.rocket.chat" },
  ])("labels a page without a search title from $case", ({ url, text, extra, label }) => {
    expect(docsSourcesFromResults([read(url, text, extra)], hosts)).toEqual([{ text: "", label, url }]);
  });

  it("caps a label at 80 UTF-16 units, from a long forum slug or a title, without splitting a surrogate pair", () => {
    const slug = `${"a-very-long-topic-slug-".repeat(6)}caf%C3%A9-%E2%9C%85-end`;
    const forum = `https://forums.rocket.chat/t/${slug}/123`;
    const [fromSlug] = docsSourcesFromResults([read(forum, "# Post heading")], hosts);
    expect(slug.length).toBeGreaterThan(150);
    expect(fromSlug?.url).toBe(forum);
    expect(fromSlug?.label?.length).toBeLessThanOrEqual(80);
    expect(fromSlug?.label).toMatch(/^a very long topic slug a very long/);
    expect(sourceLine(fromSlug ?? { text: "" }, hosts)).toBe(`[${fromSlug?.label ?? ""}](${forum})`);
    const [fromTitle] = docsSourcesFromResults([read(roles, `# ${"x".repeat(79)}😀 more`)], hosts);
    expect(fromTitle?.label).toBe("x".repeat(79));
  });

  it.each([
    { case: "a bare URL", body: `Answer.\n\nSources:\n- ${roles}` },
    { case: "a link and a bare URL in one item", body: `Answer.\n\nSources:\n- [Roles](${roles}), ${permissions}` },
  ])("adds no page the model's closing list already gives as $case, in any form of its URL", ({ body }) => {
    const variants = [roles, `${roles}#assign`, `${roles}.md`, "HTTPS://DOCS.ROCKET.CHAT/docs/roles", `${roles}/`];
    const r = reply(body, [...variants.map((url) => read(url)), read(permissions)]);
    expect(r.engineSourcesAdded).toBe(body.includes(permissions) ? 0 : 1);
    expect(r.rich.sources.slice(0, 1)).toEqual(reply(body, []).rich.sources.slice(0, 1));
    for (const shown of [r.msg, r.strip, withoutFooter(r.text)]) {
      expect(count(shown, "docs/roles")).toBe(1);
      expect(count(shown, "docs/permissions")).toBe(1);
    }
    expect([headings(r.text), headings(r.msg)]).toEqual([1, 1]);
  });

  it("still adds a page whose URL the model only quoted as inline code, or wrote in its prose with no Sources list", () => {
    expect(reply(`Answer.\n\nSources:\n- \`${roles}\``, [read(roles)]).engineSourcesAdded).toBe(1);
    const prose = reply(`See ${roles} for details.`, [read(roles)]);
    expect([prose.engineSourcesAdded, headings(prose.text), headings(prose.msg)]).toEqual([1, 1, 1]);
  });

  it("keeps a Sources paragraph that is not a list as the model wrote it, adding only a page it does not link to, under no second heading", () => {
    const body = `Answer.\n\nSources:\nSee [Roles](${roles}).`;
    const cited = reply(body, [read(roles)]);
    expect(cited.rich.answer).toBe(body);
    expect(cited.rich.sources).toEqual([{ text: "", label: "roles", url: roles }]);
    expect(cited.strip).toBe(`Sources: [roles](${roles})`);
    expect(withoutFooter(cited.text)).toBe(body);
    expect(withoutFooter(cited.msg)).toBe(body);

    const more = reply(body, [read(roles), read(permissions)]);
    const merged = `${body}\n- [permissions](${permissions})`;
    expect([withoutFooter(more.text), withoutFooter(more.msg)]).toEqual([merged, merged]);
    expect(more.strip).toBe(`Sources: [roles](${roles}) · [permissions](${permissions})`);
  });

  it("shows a Sources heading the model left with nothing under it only once a source goes under it, in every form", () => {
    // The model wrote the heading and no item; the one link the rule disarmed was a bare name in the prose.
    const checked = checkAnswer("I answer questions about Rocket.Chat from its docs. I am read-only.\n\n**Sources**", [], "", hosts);
    expect(checked.linksDisarmed).toBe(1);
    const alone = reply(checked.text, []);
    expect([alone.rich.answer, withoutFooter(alone.text), withoutFooter(alone.msg)]).toEqual(Array(3).fill(checked.text.replace(/\n\n\*\*Sources\*\*$/, "")));
    expect([alone.rich.sources, alone.strip]).toEqual([[], undefined]);
    expect(JSON.stringify([alone.text, alone.msg, alone.blocks])).not.toMatch(/Sources/);

    const withPage = reply(checked.text, [read(roles)]);
    expect(withPage.rich.sources).toEqual([{ text: "", label: "roles", url: roles }]);
    expect(withPage.strip).toBe(`Sources: [roles](${roles})`);
    expect(withoutFooter(withPage.text)).toBe(`${checked.text}\n- [roles](${roles})`);
    expect([headings(withPage.msg), count(withPage.msg, "**Sources**"), count(withPage.msg, roles)]).toEqual([1, 0, 1]);
  });

  it("leaves out a Sources heading whose only line after it is the engine's unverified note, and keeps the note", () => {
    const checked = checkAnswer(`Admins set roles under [Roles](${roles}).\n\n**Sources**`, [], "", hosts);
    expect([checked.unverified, checked.text.endsWith(`**Sources**\n\n${unverifiedNote}`)]).toEqual([1, true]);
    const r = reply(checked.text, []);
    expect([r.rich.answer, withoutFooter(r.text), withoutFooter(r.msg)]).toEqual(Array(3).fill(checked.text.replace("\n\n**Sources**", "")));
    expect(JSON.stringify([r.text, r.msg, r.blocks])).not.toContain("**Sources**");
  });

  it.each([
    { case: "a code block", body: "Answer.\n\nSources:\n```text\nReference explanation\n```", content: "Reference explanation" },
    { case: "a draft", body: "Answer.\n\nSources:\n```draft\nHi, the steps are below.\n```", content: "Hi, the steps are below." },
  ])("keeps a Sources heading with $case under it in every form", ({ body, content }) => {
    const r = reply(body, []);
    expect([headings(r.rich.answer), headings(r.text), headings(r.msg)]).toEqual([1, 1, 1]);
    expect(withoutFooter(r.text)).toBe(body);
    expect(r.msg.indexOf(content)).toBeGreaterThan(r.msg.indexOf("Sources:"));
  });

  it("keeps a closing list too long to show apart whole in the answer, and adds nothing to it", () => {
    const list = Array.from({ length: 31 }, (_, index) => `- [Page ${String(index)}](https://docs.rocket.chat/docs/page-${String(index)})`).join("\n");
    const body = `Answer.\n\nSources:\n${list}`;
    const r = reply(body, [read(roles)]);
    expect([r.rich.sources, r.engineSourcesAdded, r.strip]).toEqual([[], 0, undefined]);
    expect(r.rich.answer).toBe(body);
    expect([withoutFooter(r.text), withoutFooter(r.msg)]).toEqual([body, body]);
  });

  it("keeps the model's order, and adds a read page it left out after its own, under its one heading", () => {
    const ordered = reply(`Answer.\n\nSources:\n- [Permissions](${permissions})\n- [Roles](${roles})`, [read(roles), read(permissions)]);
    expect([ordered.engineSourcesAdded, ordered.rich.sources.map((source) => source.url)]).toEqual([0, [permissions, roles]]);

    const partial = reply(`Answer.\n\nSources:\n- [Roles](${roles})`, [read(roles), read(permissions)]);
    expect(partial.rich.sources).toEqual([{ text: "", label: "Roles", url: roles }, { text: "", label: "permissions", url: permissions }]);
    const list = `Answer.\n\nSources:\n- [Roles](${roles})\n- [permissions](${permissions})`;
    expect([withoutFooter(partial.text), withoutFooter(partial.msg)]).toEqual([list, list]);
  });

  it("adds no page from a failed, refused or errored read, or from a search alone", () => {
    const results: ToolResult[] = [
      { tool: "docs_read", result: { url: roles, error: "HTTP 404" } },
      { tool: "docs_read", result: { error: "The operation was aborted due to timeout" } },
      { tool: "docs_read", result: { error: "Only https://docs.rocket.chat can be read" } },
      { ...read(permissions), isError: true },
      search([{ title: "Roles", url: roles }]),
    ];
    const r = reply("Answer.", results);
    expect([r.rich.sources, r.engineSourcesAdded, r.strip, withoutFooter(r.text)]).toEqual([[], 0, undefined, "Answer."]);
  });

  it("never makes a refused host clickable, and writes a hostile title as plain words", () => {
    const hostile = "[click](https://evil.invalid) ![img](https://evil.invalid/p.png) `code`\nNext";
    const results = [search([{ title: hostile, url: roles }]), read(roles), read("https://attacker.invalid/y")];
    const checked = checkAnswer("Answer.\n\nSources:\n- [Evil](https://attacker.invalid/x)", results, "", hosts).text;
    const r = reply(checked, results);
    expect(r.rich.sources.at(-1)).toEqual({ text: "", label: "click img code Next", url: roles });
    const all = JSON.stringify([r.text, r.msg, r.blocks]);
    expect(all).not.toMatch(/\]\(https:\/\/(?:attacker|evil)|evil\.invalid|!\[/);
    expect(count(r.strip, `](${roles})`)).toBe(1);
  });

  it("shows a checked source's label with its dots as written, and keeps its title apart from its words, in every form", () => {
    const page = "https://docs.rocket.chat/docs/roles-in-rocketchat";
    const body = `Admins assign roles.\n\nSources:\n- [Roles in Rocket.Chat](${page}) · Admin guide`;
    const checked = checkAnswer(body, [], body, hosts).text;
    const r = reply(checked, [read(permissions)]);
    expect(r.rich.sources).toEqual([{ label: "Roles in Rocket.Chat", url: page, text: "Admin guide" }, { text: "", label: "permissions", url: permissions }]);
    expect(r.strip).toBe(`Sources: [Roles in Rocket.Chat](${page}) - Admin guide · [permissions](${permissions})`);
    expect(withoutFooter(r.msg)).toBe(`Admins assign roles.\n\nSources:\n- [Roles in Rocket.Chat](${page}) - Admin guide\n- [permissions](${permissions})`);
    // The plain text keeps the model's own list as it wrote it, with the added page under it.
    expect(withoutFooter(r.text)).toBe(`${body}\n- [permissions](${permissions})`);
    expect(JSON.stringify([r.text, r.msg, r.blocks])).not.toContain("Rocket\\\\.Chat");
  });

  it("adds no source to the no-answer line", () => {
    const r = reply("I came back empty-handed.", [read(roles)], false);
    expect([r.rich.sources, r.engineSourcesAdded, r.strip]).toEqual([[], 0, undefined]);
  });

  it("shows at most eight sources, and leaves out a URL over 1024 bytes whole while keeping a later page", () => {
    const pages = Array.from({ length: 12 }, (_, index) => read(`https://docs.rocket.chat/docs/page-${String(index)}`));
    expect(reply("Answer.", pages).rich.sources).toHaveLength(maxEngineSourcesTotal);
    const model = [{ text: "", label: "Mine", url: "https://docs.rocket.chat/docs/mine" }];
    expect(mergeSources({ modelSources: model, engineSources: docsSourcesFromResults(pages, hosts), linkHosts: hosts }).added).toHaveLength(maxEngineSourcesTotal - 1);

    const long = (index: number) => `https://forums.rocket.chat/t/topic-${String(index)}/12${String(index)}?x=${"q".repeat(9000)}`;
    expect(docsSourcesFromResults(Array.from({ length: 8 }, (_, index) => read(long(index))), hosts)).toEqual([]);
    expect(docsSourcesFromResults([read(long(0)), read(roles)], hosts).map((source) => source.url)).toEqual([roles]);
  });
});
