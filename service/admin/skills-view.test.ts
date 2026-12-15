import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { skillsSource } from "../test/skills-source.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { parseRegistry } from "../token-agent/model.ts";
import { workspaceFilesTool } from "../tools/catalogue.ts";
import type { BrowserState } from "../workspace/browser-state.ts";
import { skillsResponse, type SkillsSource } from "./skills-view.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("GET /v1/admin/skills view", () => {
  it("reflects browser cleanup holds from host browserState while preserving limited-mode and file reach cases", async () => {
    const { team, dir } = await skillsSource(tokenTestTeam(), {
      "files-guide": ["needs: files"],
      "preview-guide": ["needs: browser-preview"],
      "session-guide": ["needs: browser"],
    });
    dirs.push(dir);
    const entries = parseRegistry({
      agents: [{
        agent: {
          agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "active", tokenState: "present",
          roomScope: { mode: "channels_only", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] },
          behaviour: { team: "token-test" }, approvalPolicy: { mode: "asker", approverUserIds: [], browser: "ask" },
        },
        tokenFile: "/run/secrets/alpha",
        profile: { tools: ["docs_search", workspaceFilesTool], skills: { commit: team.skills?.commit, ids: ["files-guide", "preview-guide", "session-guide"] } },
      }],
    }).agents;
    const settings = {
      team, filesEnabled: true, commandsEnabled: true, browserEnabled: true, commandsAllowed: true,
      browserRunner: { reachable: () => true, ready: () => true, sessions: () => true },
    };
    const statesOf = async (host: SkillsSource["host"]) => {
      const body = JSON.parse(await skillsResponse({ settings, entries, healthy: true, host }).text()) as {
        agents: { id: string; skills: { skill: string; state: string }[] }[];
      };
      return Object.fromEntries((body.agents[0]?.skills ?? []).map((one) => [one.skill, one.state]));
    };

    const heldBrowser: BrowserState = {
      setting: "ask", preview: { available: true },
      sessions: { available: false, reason: "consent-cleanup", open: 0, cards: ["click", "type", "select"] },
    };
    const openBrowser: BrowserState = {
      setting: "ask", preview: { available: true },
      sessions: { available: true, open: 0, cards: ["click", "type", "select"] },
    };

    // During browser cleanup hold: files and preview stay ready while interactive sessions are greyed.
    expect.soft(await statesOf({ toolHealth: () => ({ withheld: [] }), filesReach: () => "room", browserState: () => heldBrowser }))
      .toEqual({ "files-guide": "ready", "preview-guide": "ready", "session-guide": "greyed" });
    // Once hold clears: interactive sessions return to ready.
    expect.soft(await statesOf({ toolHealth: () => ({ withheld: [] }), filesReach: () => "room", browserState: () => openBrowser }))
      .toEqual({ "files-guide": "ready", "preview-guide": "ready", "session-guide": "ready" });
    // Limited-mode without browserState: falls back cleanly without breaking ready skills.
    expect.soft(await statesOf({ toolHealth: () => ({ withheld: [] }), filesReach: () => "room" }))
      .toEqual({ "files-guide": "ready", "preview-guide": "ready", "session-guide": "ready" });
    // Limited-mode without host or with files restricted to none: file and browser skills stay greyed.
    expect.soft(await statesOf(undefined))
      .toEqual({ "files-guide": "greyed", "preview-guide": "greyed", "session-guide": "greyed" });
    expect.soft(await statesOf({ toolHealth: () => ({ withheld: [] }), filesReach: () => "none", browserState: () => heldBrowser }))
      .toEqual({ "files-guide": "greyed", "preview-guide": "greyed", "session-guide": "greyed" });
  });
});
