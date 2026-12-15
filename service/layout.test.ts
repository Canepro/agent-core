import { describe, expect, it } from "vitest";
import { answerLayout } from "./layout.ts";

// How a checked answer is cut into the parts the app shows apart. The signed
// route's test in server.test.ts covers the whole path; these are the cuts
// that must leave a part in the answer rather than lose or misread it.

const hosts = new Set(["github.com"]);

describe("the answer's layout", () => {
  it.each([
    {
      case: "a Sources heading inside a code block is code, not the sources",
      answer: "Run this:\n```text\nSources\n- not a source\n```",
      sources: [],
    },
    {
      case: "only the last Sources list is taken, and text after it stays in the answer",
      answer: "Sources are below.\n\n**Sources:**\n- [Issue 1](https://github.com/RocketChat/Rocket.Chat/issues/1)\n\n_Sources marked unverified did not come from any tool._",
      sources: [{ label: "Issue 1", url: "https://github.com/RocketChat/Rocket.Chat/issues/1", text: "" }],
      rest: "Sources are below.\n\n_Sources marked unverified did not come from any tool._",
    },
    {
      case: "a draft fence that a line starting with ``` closes early stays in the answer",
      answer: "Reply:\n```draft\nHi,\n```js\nnot a draft\n```",
      drafts: [],
    },
    {
      case: "a ```draft line inside another code block is code, not a draft",
      answer: "Example:\n```text\n```draft\n```",
      drafts: [],
    },
  ])("$case", ({ answer, sources, drafts, rest }) => {
    const layout = answerLayout(answer, hosts);
    if (sources !== undefined) expect(layout.sources).toEqual(sources);
    if (drafts !== undefined) expect(layout.drafts).toEqual(drafts);
    if (rest !== undefined) expect(layout.answer).toBe(rest);
    // Nothing is lost: every word of the answer is in one of the parts.
    const parts = [layout.answer, ...layout.drafts, ...layout.sources.map((source) => `${source.label ?? ""} ${source.url ?? ""} ${source.text}`)].join("\n");
    for (const word of answer.match(/[A-Za-z]{4,}/g) ?? []) if (!/^(Sources|draft|text)$/.test(word)) expect(parts).toContain(word);
  });

  it("reads each source through the link rule on its own, and makes a link only of one on the team's hosts", () => {
    const layout = answerLayout([
      "See below.",
      "",
      "Sources",
      "- [Fine](https://github.com/RocketChat/Rocket.Chat/issues/1) · issue",
      "- https://attacker.invalid/a",
      "- <https://attacker.invalid/b|label>",
      "- [attacker.example](https://attacker.invalid/c)",
      "- Open: [Issue 2](https://github.com/RocketChat/Rocket.Chat/issues/2), [Issue 3](https://github.com/RocketChat/Rocket.Chat/issues/3)",
      // The link rule allows a scheme in any case, so this is a link too.
      "- [Issue 4](HTTPS://github.com/RocketChat/Rocket.Chat/issues/4)",
    ].join("\n"), hosts);
    expect(layout.sources).toEqual([
      { label: "Fine", url: "https://github.com/RocketChat/Rocket.Chat/issues/1", text: "issue" },
      // A bare URL off the team's hosts stays code; a link off them is its label alone, a host in it as code (ADR 0037).
      { text: "`https://attacker.invalid/a`" },
      { text: "label" },
      { text: "`attacker.example`" },
      // One source per link, each with the item's other words.
      { label: "Issue 2", url: "https://github.com/RocketChat/Rocket.Chat/issues/2", text: "Open" },
      { label: "Issue 3", url: "https://github.com/RocketChat/Rocket.Chat/issues/3", text: "Open" },
      { label: "Issue 4", url: "HTTPS://github.com/RocketChat/Rocket.Chat/issues/4", text: "" },
    ]);
  });

  it("leaves the answer's own text exactly as it was, blank lines in code included, and keeps a draft word for word", () => {
    const code = "```python\nquery = \"\"\"\n\n\n\nselect 1\"\"\"\n```";
    const layout = answerLayout(`Run this:\n\n${code}\n\n\`\`\`draft\nHi, see https://attacker.invalid/x for details.\n\`\`\`\n\nSources\n- [Fine](https://github.com/RocketChat/Rocket.Chat/issues/1)`, hosts);
    expect(layout.answer).toBe(`Run this:\n\n${code}`);
    expect(layout.drafts).toEqual(["Hi, see https://attacker.invalid/x for details."]);
  });

  it("keeps a bare host's dots in a source's label, which the app shows as the link's text, and escapes them in its other words", () => {
    const docs = new Set(["docs.rocket.chat", "github.com"]);
    const roles = "https://docs.rocket.chat/docs/roles-in-rocketchat";
    const layout = answerLayout([
      "See below.",
      "",
      "Sources",
      `- [Roles in Rocket.Chat](${roles}) · Rocket.Chat admin guide`,
      // A URL off the team's hosts in a kept link's label stays code there.
      "- [see https://evil.example/x](https://github.com/RocketChat/Rocket.Chat/issues/1)",
      // A label with nested markup: an <a> with no href is read as part of the label.
      `- [Read <a>Rocket.Chat (docs)</a> now](${roles})`,
      // A link off the team's hosts is still its label alone, a host in it as code.
      "- [Rocket.Chat](https://attacker.invalid/c)",
    ].join("\n"), docs);
    expect(layout.sources).toEqual([
      { label: "Roles in Rocket.Chat", url: roles, text: "Rocket\\.Chat admin guide" },
      { label: "see `https://evil.example/x`", url: "https://github.com/RocketChat/Rocket.Chat/issues/1", text: "" },
      { label: "Read Rocket.Chat (docs) now", url: roles, text: "" },
      { text: "`Rocket.Chat`" },
    ]);
    expect(JSON.stringify(layout.sources.map((source) => source.label ?? ""))).not.toContain("\\\\.");
  });
});
