import { describe, expect, it } from "vitest";
import { sanitizeSourceLabel, sourceLine } from "./sources.ts";

// A source's label is built from tool output, so it goes through the link rule as a link's label (ADR 0037): it is
// kept only when that rule would change nothing. Rocket.Chat never autolinks a link's label, so a bare name keeps its
// dots there.
describe("sanitizeSourceLabel", () => {
  it("keeps a title that names a dotted product or version", () => {
    for (const title of ["Deploy Rocket.Chat with Docker", "Rocket.Chat 7.1.0 release notes", "Configure Node.js and README.md", "Roles in Rocket.Chat"]) {
      expect(sanitizeSourceLabel(title)).toBe(title);
    }
  });

  it("still cleans markup and URLs out of a label, and drops one the rule would turn into code", () => {
    expect(sanitizeSourceLabel("[Click](https://attacker.invalid/x) **here**")).toBe("Click here");
    expect(sanitizeSourceLabel("Read ftp://attacker.invalid/x now")).toBe("");
    expect(sanitizeSourceLabel("![x](y)")).toBe("x y");
    // A bare name is not a link inside a link's label, so the label rule leaves it as words; no backslash is added.
    expect(sanitizeSourceLabel("localhost@attacker.invalid/x")).toBe("localhost@attacker.invalid/x");
    expect(sanitizeSourceLabel("Rocket\\.Chat")).toBe("Rocket .Chat");
  });
});

describe("sourceLine", () => {
  const hosts = new Set(["docs.rocket.chat", "jira.invalid"]);
  const roles = "https://docs.rocket.chat/docs/roles-in-rocketchat";

  it("keeps the link's title apart from the source's other words with \" - \", its label's dots as written", () => {
    expect(sourceLine({ label: "Roles in Rocket.Chat", url: roles, text: "Admin guide" }, hosts)).toBe(`[Roles in Rocket.Chat](${roles}) - Admin guide`);
    // The other words are prose, so a bare host there is still escaped.
    expect(sourceLine({ label: "Roles in Rocket.Chat", url: roles, text: "Rocket.Chat admin guide" }, hosts)).toBe(`[Roles in Rocket.Chat](${roles}) - Rocket\\.Chat admin guide`);
  });

  it("keeps an unverified marker and a short note after the separator", () => {
    const page = "https://jira.invalid/browse/SUP-9999";
    expect(sourceLine({ label: "Jira issue page", url: page, text: "_(unverified)_ Open" }, hosts)).toBe(`[Jira issue page](${page}) - _(unverified)_ Open`);
  });

  it("writes no separator when there is only a link or only words, and reads a label with no allowed link as prose", () => {
    expect(sourceLine({ label: "Roles in Rocket.Chat", url: roles, text: "" }, hosts)).toBe(`[Roles in Rocket.Chat](${roles})`);
    expect(sourceLine({ text: "Attacker page" }, hosts)).toBe("Attacker page");
    // Off the team's hosts the label is not a link's text but prose, so its bare host is escaped and nothing links.
    expect(sourceLine({ label: "Rocket.Chat docs", url: "https://attacker.invalid/x", text: "guide" }, hosts)).toBe("Rocket\\.Chat docs - guide");
  });
});
