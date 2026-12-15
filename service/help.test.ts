import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { coreHelp, helpNote } from "./help.ts";
import { loadTeam, teamsDir, type Team } from "./team.ts";

const fixtures = join(import.meta.dirname, "test", "teams");
const scratch = mkdtempSync(join(tmpdir(), "agent-core-help-"));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

function customTeam(overrides: Partial<Pick<Team, "help" | "tools">>): Pick<Team, "help" | "tools" | "persona" | "app" | "dependencies"> {
  const base = loadTeam(teamsDir, "default-seat");
  return {
    help: overrides.help ?? base.help,
    tools: overrides.tools ?? base.tools,
    persona: base.persona,
    app: base.app,
    dependencies: base.dependencies,
  };
}

function ledgerWithHelp(helpText: string): string {
  const dir = mkdtempSync(join(scratch, "teams-"));
  cpSync(join(fixtures, "ledger"), join(dir, "ledger"), { recursive: true });
  writeFileSync(join(dir, "ledger", "help.md"), helpText);
  return dir;
}

describe("service/help", () => {
  it("fills live placeholders and rejects retired or unknown placeholders", () => {
    const template = "Hi from {{displayName}}: `/{{command}} <alias> {{example}}`\n\n{{reads}}\n\nKept {{retentionDays}} days.";
    const rendered = helpNote(customTeam({ help: template, tools: ["docs_search", "weather_get"] }), 30);
    expect(rendered).toContain("Hi from Workspace Assistant: `/agent <alias> how do I configure rooms`");
    expect(rendered).toContain("- public Rocket.Chat docs, developer docs, handbook and forums (Rocket.Chat documentation only; your own docs need a connector)\n- MET Norway public weather forecasts\n\nKept 30 days.");
    expect(rendered).not.toContain("{{");

    for (const bad of [
      "Kept {{reproduce}} days.",
      "{{afterUpgradeMemory}}",
      "{{beforeUpgradeRating}}",
      "{{endBeforeUpgradeRating}}",
      "{{afterUpgradeRating}}",
      "{{beforeUpgradeWithReproduction}}",
      "{{afterUpgradeWithReproduction}}",
      "{{afterUpgradeReproductionDetails}}",
      "Kept {{retention}} days.",
      "Made by {{constructor}}.",
    ]) {
      const broken = customTeam({ help: bad });
      expect(() => helpNote(broken, 30)).toThrow("teams/<team>/help.md has a placeholder the core does not fill");
    }
  });

  it("renders default-seat and core help notes cleanly with thumbs voting preserved and zero dead upgrade or reproduction text", () => {
    const seat = loadTeam(teamsDir, "default-seat");
    const note = helpNote(customTeam({ help: coreHelp }), 30);
    expect(note).toContain("/agent <alias> <question>");
    expect(note).toContain("`/agent <alias> status`");
    expect(note).toContain("Rate an answer with the thumbs up or thumbs down under it.");
    expect(note).toContain("Optional working files, sandboxed commands, a browser for offline file screenshots and, on supported hosts, interactive sessions (reading pages, clicking, typing and choosing), or acting connectors are off unless an administrator turns them on for an agent, and some of their actions wait for approval on a card. Sandboxed commands and browser sessions stay offline unless this server and an administrator allow internet access; local file screenshots always stay offline.");
    expect(note).not.toContain("A mention with no question shows this help privately.");

    const seatHelp = helpNote(seat, 30);
    expect(seatHelp).toContain("`/agent <alias> <question>`");
    expect(seatHelp).toContain("`/agent <alias> status`");
    expect(seatHelp).toContain("Optional working files, sandboxed commands, a browser for offline file screenshots and, where allowed, interactive sessions that read pages, click, type and choose, or acting connectors are off unless an administrator turns them on for an agent, and some of their actions wait for approval on a card. Sandboxed commands and browser sessions stay offline unless this server and an administrator allow internet access; local file screenshots always stay offline.");
    expect(seatHelp).toContain("- public Rocket.Chat docs, developer docs, handbook and forums (Rocket.Chat documentation only; your own docs need a connector)");

    for (const rendered of [note, seatHelp]) {
      expect(rendered).not.toContain("{{");
      expect(rendered).not.toContain("\n\n\n");
      expect(rendered).not.toMatch(/\/\S+\s+status\b/);
      expect(rendered).not.toContain("shows you privately whether my service");
      expect(rendered).not.toContain("status shows what is on now");
      expect(rendered).not.toContain("alerts room");
      expect(rendered).not.toContain("had an upgrade");
      expect(rendered).not.toContain("Since my upgrade");
      expect(rendered).not.toContain("votes on my answers are not recorded");
      expect(rendered).not.toContain("reproduction");
    }
  });

  it("fails fast in loadTeam when a custom help.md contains a retired or unknown placeholder", () => {
    const valid = loadTeam(ledgerWithHelp("I'm {{displayName}}. Ask `/{{command}} <alias> {{example}}`.\n\n{{reads}}\n\nKept {{retentionDays}} days."), "ledger");
    expect(helpNote(valid, 30)).toContain("I'm Abacus.");

    for (const bad of [
      "I'm {{displayName}}.\n\n{{afterUpgradeMemory}}",
      "I'm {{displayName}}.\n\n{{reproduce}}",
      "I'm {{displayName}}.\n\n{{unknownSlot}}",
    ]) {
      let error = "";
      try { loadTeam(ledgerWithHelp(bad), "ledger"); } catch (thrown) { error = thrown instanceof Error ? thrown.message : String(thrown); }
      expect(error).toContain("teams/<team>/help.md has a placeholder the core does not fill");
      expect(error).not.toMatch(/afterUpgradeMemory|reproduce|unknownSlot|ledger/);
    }
  });
});
