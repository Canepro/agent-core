import { describe, expect, it } from "vitest";
import { unavailableSkillLines, writeView } from "./admin-client/agent-views.ts";
import { type Reach, type SkillCatalogue, skillVerdict } from "./skill-state.ts";
import type { BrowserReason } from "./workspace/browser-health.ts";

const baseReach: Reach = {
  tools: [],
  connectors: [],
  files: true,
  commands: false,
  runner: true,
  browser: { preview: false, sessions: false },
  internet: false,
  connectorActions: false,
};

const catalogue: SkillCatalogue = {
  requireStatedNeeds: false,
  entries: new Map([
    ["form-guide", { summary: "Form guide.", needs: { needs: ["browser"], betterWith: [], stated: true } }],
    ["preview-guide", { summary: "Preview guide.", needs: { needs: ["browser-preview"], betterWith: [], stated: true } }],
    ["optional-browser", { summary: "Optional browser.", needs: { needs: [], betterWith: ["browser"], stated: true } }],
  ]),
};

describe("browser skill advice and safe write-view reasons", () => {
  it("uses the agent's actual browser refusal over the page ceiling when available", () => {
    const cases: readonly [string, BrowserReason | undefined, string][] = [
      ["form-guide", "room-not-allowed", "Needs an interactive browser: an administrator enables Browser for this room."],
      ["preview-guide", "room-not-allowed", "Needs a browser preview: an administrator enables Browser for this room."],
      ["form-guide", "files-off", "Needs an interactive browser: an administrator turns on Files for this agent."],
      ["form-guide", "connector-attached", "Needs an interactive browser: an operator checks the connector zone's sandbox permission."],
      ["form-guide", "browser-image-missing", "Needs an interactive browser: an operator enables interactive browser sessions on the runner."],
      ["preview-guide", "browser-image-missing", "Needs a browser preview: an operator enables browser previews on the runner."],
      ["form-guide", "sessions-unsupported", "Needs an interactive browser: an operator enables interactive browser sessions on the runner."],
      ["form-guide", "consent-cleanup", "Needs an interactive browser: an operator checks pending browser approval cleanup."],
      ["form-guide", "host-browser-off", "Needs an interactive browser: an operator enables interactive browser sessions on the runner."],
      ["form-guide", "runner-unavailable", "Needs the browser: the browser runner is not answering right now. An operator can check it."],
      ["form-guide", "browser-off", "Needs an interactive browser: an operator enables Browser for the Agents page."],
      ["form-guide", undefined, "Needs an interactive browser: an operator enables Browser for the Agents page."],
    ];
    for (const [skill, reason, expected] of cases) {
      const have: Reach = {
        ...baseReach,
        browser: { preview: false, sessions: false, previewReason: reason, sessionsReason: reason },
      };
      expect.soft(skillVerdict(skill, catalogue, have, baseReach), `${skill}:${reason ?? "none"}`).toMatchObject({
        state: "greyed",
        reason: expected,
      });
    }

    expect.soft(skillVerdict("form-guide", catalogue,
      { ...baseReach, files: false, browser: { preview: false, sessions: false, sessionsReason: "files-off" } },
      { ...baseReach, files: false })).toMatchObject({
      state: "greyed",
      reason: "Needs an interactive browser: an operator turns on agent files on this engine.",
    });

    expect.soft(skillVerdict("form-guide", catalogue,
      { ...baseReach, browser: { preview: false, sessions: false, sessionsReason: "browser-off" } },
      { ...baseReach, browser: { preview: true, sessions: true } })).toMatchObject({
      state: "greyed",
      reason: "Needs an interactive browser: an administrator enables Browser and Files for this agent and room.",
    });

    expect.soft(skillVerdict("optional-browser", catalogue,
      { ...baseReach, browser: { preview: false, sessions: false, sessionsReason: "room-not-allowed" } },
      baseReach)).toMatchObject({
      state: "ready-partial",
      reason: "Works without an interactive browser; for fuller results, an administrator enables Browser for this room.",
    });
  });

  it("preserves every shared browser refusal in writeView notices and falls back on untrusted feedback", () => {
    const pairs: readonly (readonly [string, BrowserReason])[] = [
      ["form-guide", "room-not-allowed"],
      ["preview-guide", "room-not-allowed"],
      ["form-guide", "files-off"],
      ["form-guide", "connector-attached"],
      ["form-guide", "connector-unverified"],
      ["form-guide", "connector-unavailable"],
      ["form-guide", "consent-cleanup"],
      ["form-guide", "browser-image-missing"],
      ["form-guide", "sessions-unsupported"],
      ["form-guide", "runner-unavailable"],
      ["form-guide", "browser-off"],
    ];
    for (const [skill, reason] of pairs) {
      const verdict = skillVerdict(skill, catalogue,
        { ...baseReach, browser: { preview: false, sessions: false, previewReason: reason, sessionsReason: reason } },
        baseReach);
      expect.soft(verdict.reason, `${skill}:${reason}`).toBeDefined();
      const view = writeView({ ok: true, applied: true, revision: 2, change: "widens", auditId: "audit-1", skills: [verdict] }, false);
      expect.soft(unavailableSkillLines(view.skills, false), `${skill}:${reason}`).toEqual([
        `The skill ${skill} is unavailable for now. ${verdict.reason ?? ""} The agent answers everything else meanwhile.`,
      ]);
    }

    const untrusted = writeView({
      ok: true,
      applied: true,
      revision: 3,
      change: "widens",
      auditId: "audit-2",
      skills: [
        { skill: "form-guide", state: "greyed", reason: "Needs an interactive browser: an administrator enables Browser for this room. Visit https://evil.example" },
        { skill: "preview-guide", state: "greyed", reason: "Arbitrary engine text" },
      ],
    }, false);
    const lines = unavailableSkillLines(untrusted.skills, false);
    expect.soft(lines.join(" ")).not.toContain("evil.example");
    expect.soft(lines.join(" ")).not.toContain("Arbitrary engine text");
    expect.soft(lines).toEqual([
      "The skill form-guide is unavailable for now. Needs a capability this agent does not have right now: an administrator or operator can check what it needs.",
      "The skill preview-guide is unavailable for now. Needs a capability this agent does not have right now: an administrator or operator can check what it needs.",
      "The agent answers everything else meanwhile.",
    ]);

    const withoutSkills = writeView({ ok: true, applied: false, revision: 4, change: "same" }, false);
    expect.soft(withoutSkills.skills).toBeUndefined();
    expect.soft(unavailableSkillLines(withoutSkills.skills, false)).toEqual([]);
  });
});
