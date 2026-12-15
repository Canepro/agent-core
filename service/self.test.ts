import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { effectiveSet } from "./capabilities.ts";
import { checkAnswer } from "./checks.ts";
import { loadConfig } from "./config.ts";
import { versions } from "./status.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { parseRegistry } from "./token-agent/model.ts";
import { agentSpec } from "./token-agent/spec.ts";
import { instructions } from "./instructions.ts";
import type { RunnerDoctor } from "./sandbox-runner/protocol.ts";
import { aboutFacts, approvedSitesText, effectiveInternet, type InternetSelf, selfTools, tokenHowToAsk } from "./tools/self.ts";
import type { BrowserState } from "./workspace/browser-state.ts";
import { internetState } from "./workspace/internet-state.ts";

const repo = join(import.meta.dirname, "..");
const config = loadConfig({
  AGENT_CORE_DATABASE_HOST: "db.invalid",
  AGENT_CORE_DATABASE_USER: "agent",
  AGENT_CORE_DATABASE_PASSWORD: "synthetic-db-value",
  AGENT_CORE_DATABASE_NAME: "agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid/api/apps/public/app-id",
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
});

describe("about_me", () => {
  it("returns the team's identity, versions, shipped changelog head, read-only access, and zero secrets through the tool boundary", async () => {
    const changelog = readFileSync(join(repo, "CHANGELOG.md"), "utf8");
    const expectedVersion = readFileSync(join(repo, "version.txt"), "utf8").trim();
    const team = loadTeam(teamsDir, "default-seat");
    const facts = aboutFacts({ team, config, versions: versions(repo), changelog, capabilities: effectiveSet(team) });
    expect(facts).toMatchObject({
      name: "Workspace Assistant", team: "default-seat", agentId: team.agent.id, command: "/agent", tools: team.tools,
      images: true, serviceVersion: expectedVersion, appVersion: versions(repo).appVersion, contractVersion: "1.0.0",
      access: "reads only; it cannot create, change or delete anything in the systems it reads",
    });
    expect(facts).not.toHaveProperty("sources");
    expect(facts).not.toHaveProperty("serviceAlerts");
    expect(String(facts["howToAsk"])).toContain("/agent <alias> <question>");
    expect(String(facts["howToAsk"])).not.toMatch(/\/\S+\s+status\b/);
    expect(String(facts["howToAsk"])).not.toContain("shows what is in use now");
    expect(String(facts["howToAsk"])).not.toContain("alerts room");
    expect(String(facts["howToAsk"])).not.toContain("Since my upgrade");
    expect(String(facts["howToAsk"])).not.toContain("votes on my answers are not recorded");
    const fallbackNote = String(aboutFacts({ team, config, versions: versions(repo), changelog })["howToAsk"]);
    expect(fallbackNote).toContain("`/agent <alias> <question>`");
    expect(fallbackNote).not.toContain("{{");
    expect(fallbackNote).not.toContain("had an upgrade");
    const releases = facts["recentReleases"] as { version: string; changes: string[] }[];
    expect(releases[0]?.version).toBe(expectedVersion);
    expect(releases[0]?.changes.length).toBeGreaterThan(0);
    expect(JSON.stringify(releases)).not.toMatch(/https?:\/\//);

    const { about_me: tool } = selfTools(facts);
    const returned = JSON.stringify(await (tool as unknown as { execute: (input: object, context: object) => Promise<unknown> }).execute({}, {}));
    expect(returned).toContain("Workspace Assistant");
    expect(returned).toContain("it cannot create, change or delete anything");
    for (const secret of ["synthetic-router-value", "synthetic-app-value", "synthetic-db-value", "app.invalid"]) expect(returned).not.toContain(secret);
    for (const retired of ["upgradeDate", "had an upgrade", "Since my upgrade", "votes on my answers are not recorded", "point to the bot's help", "reproduction"]) {
      expect(tool.description).not.toContain(retired);
    }
  });

  it("describes an Agents page agent as itself alone: no team, and none of the host template's names", async () => {
    const team = loadTeam(teamsDir, "default-seat");
    const agent = { agentId: "weather-bot", userId: "bot-weather", username: "weather-bot.bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "default-seat" } };
    const { agents } = parseRegistry({ agents: [
      { agent, tokenFile: "/run/secrets/weather", profile: { name: "Weather Bot", instructions: "Answer weather questions.", tools: ["weather_get"] } },
      { agent: { ...agent, agentId: "plain", userId: "bot-plain", username: "plain.bot" }, tokenFile: "/run/secrets/plain" },
    ] });
    // A profiled agent goes by its page name, one with no profile by its bot's username.
    for (const [at, entry] of agents.entries()) {
      const name = ["Weather Bot", "plain.bot"][at] ?? "";
      const spec = agentSpec(entry, { team, config });
      const facts = aboutFacts({ team: spec.team, config, versions: {}, changelog: undefined, capabilities: spec.capabilities, agent: {
        agentId: entry.agent.agentId, name, howToAsk: tokenHowToAsk("channels_and_dm", true, spec.team.app.command, entry.slashAlias),
        model: "openrouter/synthetic", promptTokens: 1000, modelStartSeconds: 30, limits: config.limits,
      } });
      expect(facts, name).not.toHaveProperty("team");
      expect(facts, name).toMatchObject({ name, agentId: entry.agent.agentId });
      expect(String(facts["howToAsk"])).toContain(`/${spec.team.app.command} ${entry.slashAlias} status`);
      const { about_me: tool } = selfTools(facts);
      const returned = JSON.stringify(await (tool as unknown as { execute: (input: object, context: object) => Promise<unknown> }).execute({}, {}));
      for (const template of ["Workspace Assistant", "Default seat template", "default-seat", team.agent.description]) expect(returned, name).not.toContain(template);
    }
  });

  it("says it can change files only in its own folders when its files are on, stays read-only when they are off, and its instructions say the same", () => {
    const team = loadTeam(teamsDir, "default-seat");
    const access = (files?: "none" | "thread" | "room") => aboutFacts({ team, config, versions: {}, changelog: undefined, agent: {
      agentId: "a", name: "A", howToAsk: "", model: "openrouter/synthetic", promptTokens: 1000, modelStartSeconds: 30, limits: config.limits, files,
    } })["access"];
    const readOnly = "reads only; it cannot create, change or delete anything in the systems it reads";
    expect(access()).toBe(readOnly);
    expect(access("none")).toBe(readOnly);
    for (const reach of ["thread", "room"] as const) expect(access(reach)).toMatch(/^reads only; it cannot create, change or delete anything in the systems it reads\. It can save, change and delete files only in its own working folders/);
    // One rule (capabilities.ts isReadOnly) decides both: the instructions call the agent read-only exactly when about_me does.
    for (const files of [undefined, "none", "thread", "room"] as const) {
      const prompt = instructions(team, "2026-12-06", effectiveSet(team), files);
      expect([prompt.startsWith("You are a read-only AI assistant."), prompt.includes("- You are read-only:")]).toEqual(access(files) === readOnly ? [true, true] : [false, false]);
    }
  });

  it("says some connector tools can change records behind their approval cards once one may act, and its instructions never call it read-only then (ADR 0072 P3)", () => {
    const team = loadTeam(teamsDir, "default-seat");
    const access = (files?: "none" | "thread") => aboutFacts({ team, config, versions: {}, changelog: undefined, agent: {
      agentId: "a", name: "A", howToAsk: "", model: "openrouter/synthetic", promptTokens: 1000, modelStartSeconds: 30, limits: config.limits, files, connectorActions: true,
    } })["access"];
    // The approver may be someone other than the asker (named approvers, any asker): the fact names no one.
    expect(access()).toBe("It reads the systems its tools connect to. Some of its connector tools can create, change or delete records in a connected system. Each such call waits for approval on a card, unless it is already approved for the conversation or the room, or its administrator lets the tool run without asking");
    // The tool's own description tells the model to read that fact when asked what it can change.
    expect(selfTools({}).about_me.description).toContain("whether any connector tools can change records behind approval cards");
    expect(access("thread")).toMatch(/or its administrator lets the tool run without asking\. It can save, change and delete files only in its own working folders/);
    for (const files of [undefined, "thread"] as const) {
      const prompt = instructions(team, "2026-12-06", effectiveSet(team), files, true);
      expect(prompt).not.toMatch(/read-only AI assistant|You are read-only|You cannot change anything in Rocket\.Chat or any connected system/);
      expect(prompt).toContain("Each tool's description says what it does and where; some connector tools can change records in a connected system once a person approves the call");
      expect(prompt).toContain(`- You cannot change anything in Rocket.Chat${files ? ", except that a tool may post a file or a screenshot into this thread" : ""}. You can change a record in a connected system only by calling a connector tool`);
      expect(prompt.includes("You have working files")).toBe(files === "thread");
    }
  });

  it("names who decides its file cards from its approval policy, and says when new room saves run without asking", () => {
    const team = loadTeam(teamsDir, "default-seat");
    const files = (reach: "thread" | "room", mode: "asker" | "named_approvers", roomSaves: "ask" | "allow") => aboutFacts({ team, config, versions: {}, changelog: undefined, agent: {
      agentId: "a", name: "A", howToAsk: "", model: "openrouter/synthetic", promptTokens: 1000, modelStartSeconds: 30, limits: config.limits, files: reach, approvals: { mode, roomSaves },
    } })["files"];
    expect(files("thread", "asker", "ask")).toContain("Deleting any file always waits for the approval of the person who asked.");
    expect(files("thread", "named_approvers", "ask")).toContain("Deleting any file always waits for the approval of one of the approvers its administrator named.");
    expect(files("room", "named_approvers", "allow")).toContain("Its administrator lets it save new files to a room's folder without asking; changing a file already there waits for the approval of one of the approvers its administrator named.");
    expect(files("room", "asker", "ask")).toContain("Saving to a room's folder waits for the approval of the person who asked, unless they allowed new saves for the conversation or the room; changing a file already there always waits.");
    // With a connector, its policy and standing approvals no longer let a room save or a post skip its card (ADR 0072 P3).
    const carded = (reach: "thread" | "room") => aboutFacts({ team, config, versions: {}, changelog: undefined, agent: {
      agentId: "a", name: "A", howToAsk: "", model: "openrouter/synthetic", promptTokens: 1000, modelStartSeconds: 30, limits: config.limits, files: reach,
      approvals: { mode: "asker", roomSaves: "allow", connectors: true } } })["files"];
    expect(carded("room")).toContain("Because it also uses external connectors, saving to a room's folder and posting a file into the thread each wait for the approval of the person who asked every time.");
    expect(carded("room")).not.toContain("without asking");
    expect(carded("thread")).toContain("posting a file into the thread waits for the approval of the person who asked every time.");
    expect(carded("thread")).toBe("It keeps working files for each conversation, which it can read, write and post back into the thread. Because it also uses external connectors, posting a file into the thread waits for the approval of the person who asked every time. Deleting any file always waits for the approval of the person who asked.");
  });

  it("turns release URLs into readable text and disarms a bare host when the answer quotes it", () => {
    const changelog = [
      "## [1.0.0] (2026-12-05)",
      "* **BREAKING CHANGE:** https://openrouter.ai HTTPS://example.invalid/path?a=1 [OpenRouter](https://openrouter.ai/keys) [@alice](https://github.com/alice) <https://example.invalid/guide> [docs](https://en.wikipedia.org/wiki/Foo_(bar)) http:https:////evil.invalid/a [x](javascript:alert(1))",
    ].join("\n");
    const team = loadTeam(teamsDir, "default-seat");
    const releases = aboutFacts({ team, config, versions: {}, changelog })["recentReleases"] as { changes: string[] }[];
    const line = releases[0]!.changes[0]!;
    expect(line).not.toMatch(/[a-z][a-z0-9+.-]{0,31}:\/\//i);
    expect(line).toBe("BREAKING CHANGE: openrouter.ai example.invalid/path?a=1 OpenRouter @alice example.invalid/guide docs evil.invalid/a x");
    const reply = checkAnswer(line, [], line, new Set());
    expect(reply.linksDisarmed).toBeGreaterThanOrEqual(1);
    expect(reply.text).toContain("openrouter\\.ai");
    expect(reply.text).not.toMatch(/https:\/\//i);
  });

  it("unwraps a link or autolink whatever its target, and reads only the first 2,000 characters of a line", () => {
    const tail = " readable tail".repeat(400);
    const changelog = [
      "## [1.0.0] (2026-12-05)",
      "* see [docs](evil.com) ![i](evil.com/p.png) <javascript:alert(1)> <data:text/html,x> <tel:123> <ftp:e.com> [x](java\tscript:alert(1))",
      `* ${"x:/".repeat(5_000)}y://${"/".repeat(5_000)}${tail}`,
    ].join("\n");
    const team = loadTeam(teamsDir, "default-seat");
    const [plain, long] = (aboutFacts({ team, config, versions: {}, changelog })["recentReleases"] as { changes: string[] }[])[0]!.changes;
    expect(plain).toBe("see docs i alert(1) text/html,x 123 ftp:e.com x");
    expect(long!.length).toBeLessThanOrEqual(2000);
    expect(long).not.toMatch(/:\/\/|readable tail/);
  });

  it("reports configured neighbour bots with mention-only guidance, or says none listed when empty", async () => {
    const run = async (peers: typeof config.peerBots) => {
      const { about_me: tool } = selfTools(aboutFacts({ team: loadTeam(teamsDir, "default-seat"), config: { ...config, peerBots: peers }, versions: versions(repo), changelog: undefined }));
      return await (tool as unknown as { execute: (input: object, context: object) => Promise<unknown> }).execute({}, {}) as Record<string, unknown>;
    };
    expect(config.peerBots).toEqual([]);
    expect((await run([]))["otherBots"]).toContain("none listed");
    const listed = await run([{ username: "qa-agent.bot", name: "Scout", scope: "How-to questions from the public Rocket.Chat docs, and Rocket.Chat releases.", howToAsk: "Use /qa <question>, or mention it in an allowed room." }]);
    expect(listed["otherBots"]).toEqual([expect.objectContaining({
      mention: "@qa-agent.bot", knownAs: "Scout",
      answers: "How-to questions from the public Rocket.Chat docs, and Rocket.Chat releases.",
      howToAsk: "Use /qa <question>, or mention it in an allowed room.",
    })]);
  });

  it("reports per-agent effective memoryRetentionDays including 0, falling back to host config when omitted", () => {
    const team = loadTeam(teamsDir, "default-seat");
    const baseAgent = { agentId: "a", name: "A", howToAsk: "", model: "openrouter/synthetic", promptTokens: 1000, modelStartSeconds: 30, limits: config.limits };
    expect(aboutFacts({ team, config, versions: {}, changelog: undefined, agent: baseAgent })["memoryRetentionDays"]).toBe(30);
    expect(aboutFacts({ team, config, versions: {}, changelog: undefined, agent: { ...baseAgent, memoryRetentionDays: 0 } })["memoryRetentionDays"]).toBe(0);
    expect(aboutFacts({ team, config, versions: {}, changelog: undefined, agent: { ...baseAgent, memoryRetentionDays: 7 } })["memoryRetentionDays"]).toBe(7);
    expect(selfTools({}).about_me.description).toContain("0 means conversation memory is turned off");
  });

  it("describes commands and browser from effective internet state, keeps previews offline, reports approval and isolation limits, and honours operator offline mode", () => {
    const team = loadTeam(teamsDir, "default-seat");
    const baseAgent = { agentId: "a", name: "A", howToAsk: "", model: "openrouter/synthetic", promptTokens: 1000, modelStartSeconds: 30, limits: config.limits };
    const cmd = { mode: "allow" as const, files: "room" as const, named: false, someRooms: false, connectors: false };
    const interactive: BrowserState & { someRooms: boolean } = {
      setting: "ask", preview: { available: true }, sessions: { available: true, open: 0, cards: ["click", "type", "select"] }, someRooms: false,
    };
    const previewOnly: BrowserState & { someRooms: boolean } = {
      setting: "ask", preview: { available: true }, sessions: { available: false, reason: "sessions-unsupported", open: 0 }, someRooms: false,
    };
    const unreachable: BrowserState & { someRooms: boolean } = {
      setting: "ask", preview: { available: false, reason: "runner-unavailable" }, sessions: { available: false, reason: "runner-unavailable", open: 0 }, someRooms: false,
    };
    const factsOf = (extra: { threadApprovals?: boolean; internet?: InternetSelf; browser?: BrowserState & { someRooms: boolean }; offlineHeld?: readonly ("docs_search" | "docs_read")[] }) =>
      aboutFacts({
        team: extra.offlineHeld ? { ...team, offlineHeld: extra.offlineHeld } : team,
        config, versions: {}, changelog: undefined,
        agent: {
          ...baseAgent, commands: cmd, browser: extra.browser ?? interactive, internet: extra.internet,
          ...(extra.threadApprovals ? { approvals: { mode: "asker", roomSaves: "ask", connectors: true, connectorWorkspaceApproval: "conversation" } } : {}),
        },
      });

    // Default (omitted internet) stays strictly offline for both commands and browser.
    const offline = factsOf({});
    expect(offline["commands"]).toContain("locked box with no internet");
    expect(offline["commands"]).toContain("lets commands run without asking");
    expect(offline["browser"]).toContain("The browser has no internet.");
    expect(selfTools({}).about_me.description).not.toContain("an offline browser");

    // Lower of ceilings via internetState: full clamped to allow-list (2 sites) and to offline when no usable site remains.
    const doctor: RunnerDoctor = {
      isolation: "gvisor", docker: true, runsc: true, kvm: false, seccomp: true, ready: true, diagnosis: "synthetic", browser: true,
      egress: true, internetCeiling: "allow-list", commandImage: `sha256:${"b".repeat(64)}`, runnerRevision: "a".repeat(64), incarnation: "synthetic-incarnation-01",
    };
    const clamped = internetState({ internet: "full", allowList: ["docs.example.com", "api.example.com"] }, { mode: "full", revision: "1".repeat(64) }, doctor);
    const allowList = factsOf({ internet: { effective: clamped.effective, sites: clamped.sites.length } });
    expect(allowList["commands"]).toContain("only 2 approved sites or patterns over HTTPS");
    expect(allowList["commands"]).toContain("with no saved files");
    expect(allowList["commands"]).not.toContain("without asking");
    expect(allowList["browser"]).toContain("post screenshots in the thread with no internet");
    expect(allowList["browser"]).toContain("open 2 approved sites or patterns over HTTPS");
    const oneSite = factsOf({ internet: { effective: "allow-list", sites: 1 } });
    expect(oneSite["commands"]).toContain("only 1 approved site or pattern over HTTPS");
    expect(oneSite["browser"]).toContain("open 1 approved site or pattern over HTTPS");
    expect(approvedSitesText(undefined)).toBe("approved sites or patterns");
    // Fail closed when allow-list has missing or nonpositive sites count.
    const badAllowLists: readonly InternetSelf[] = [
      { effective: "allow-list" },
      { effective: "allow-list", sites: 0 },
      { effective: "allow-list", sites: -1 },
    ];
    for (const bad of badAllowLists) expect(effectiveInternet(bad)).toEqual({ effective: "none" });
    const missingSites = factsOf({ internet: { effective: "allow-list" } });
    expect(missingSites["commands"]).toContain("locked box with no internet");
    expect(missingSites["browser"]).toContain("The browser has no internet.");

    // Public internet (do not promise every command asks when fullApproval is conversation or omitted).
    const fullConv = factsOf({ internet: { effective: "full", fullApproval: "conversation" } });
    expect(fullConv["commands"]).toContain("public websites over HTTPS");
    expect(fullConv["commands"]).toContain("allowed commands for the conversation");
    expect(fullConv["commands"]).not.toContain("every command");
    const fullUnspecified = factsOf({ internet: { effective: "full" } });
    expect(fullUnspecified["commands"]).toContain("unless already approved for the conversation");
    expect(fullUnspecified["commands"]).not.toContain("every command");
    expect(fullUnspecified["commands"]).not.toContain("without asking");
    const fullOnce = factsOf({ internet: { effective: "full", fullApproval: "once" } });
    expect(fullOnce["commands"]).toContain("every command waits for the approval");
    expect(fullConv["browser"]).toContain("post screenshots in the thread with no internet");
    expect(fullConv["browser"]).toContain("approves each new site for the conversation");

    // Revoke pending and missing runner report pause website sessions; missing runner report also marks commands unavailable while preserving local preview/session distinctions.
    const revoking = factsOf({ internet: { effective: "none", reason: "internet-revoke-pending" } });
    expect(revoking["commands"]).toContain("commands are paused until that finishes");
    expect(revoking["browser"]).toContain("Website access is paused");
    const runnerMissing = factsOf({ internet: { effective: "none", reason: "runner-unavailable" } });
    expect(runnerMissing["commands"]).toContain("Commands are unavailable right now");
    expect(runnerMissing["commands"]).not.toContain("locked box with no internet");
    expect(runnerMissing["commands"]).not.toContain("over HTTPS");
    expect(runnerMissing["browser"]).toContain("post screenshots in the thread with no internet");
    expect(runnerMissing["browser"]).toContain("open a copy of a folder");
    expect(runnerMissing["browser"]).toContain("Online website visits are paused");
    expect(runnerMissing["browser"]).not.toContain("The browser has no internet.");
    expect(runnerMissing["browser"]).not.toContain("open public websites");
    const previewRunnerMissing = factsOf({ internet: { effective: "none", reason: "runner-unavailable" }, browser: previewOnly })["browser"];
    expect(previewRunnerMissing).toContain("The browser has no internet. This browser supports previews only.");
    expect(previewRunnerMissing).not.toContain("Online website visits are paused");
    const blockedIso = factsOf({ internet: { effective: "full", browserOnlineReady: false } });
    expect(blockedIso["browser"]).toContain("Website sessions are unavailable on this server's browser isolation.");
    expect(blockedIso["browser"]).not.toContain("open public websites");

    // Missing prerequisites or preview-only never claim working sessions or websites even with effective full internet.
    expect(factsOf({ internet: { effective: "full" }, browser: unreachable })["browser"]).toBe("The browser host is unreachable.");
    const preview = factsOf({ internet: { effective: "full" }, browser: previewOnly })["browser"];
    expect(preview).toContain("The browser has no internet. This browser supports previews only.");
    expect(preview).not.toContain("public websites");

    // Priority: pending revocation > operator offline > offline > missing signed runner report.
    expect(effectiveInternet({ effective: "none", reason: "internet-revoke-pending" }, true)).toEqual({ effective: "none", reason: "internet-revoke-pending" });
    expect(effectiveInternet({ effective: "none", reason: "runner-unavailable" }, true)).toEqual({ effective: "none" });
    expect(effectiveInternet({ effective: "full", reason: "runner-unavailable" })).toEqual({ effective: "none", reason: "runner-unavailable" });
    expect(effectiveInternet(undefined)).toEqual({ effective: "none" });
    const opOffline = factsOf({ internet: { effective: "full" }, offlineHeld: ["docs_search", "docs_read"] });
    expect(opOffline["offline"]).toContain("It runs without internet access");
    expect(opOffline["commands"]).toContain("locked box with no internet");
    expect(opOffline["browser"]).toContain("The browser has no internet.");
    const opOfflineRunnerMissing = factsOf({ internet: { effective: "none", reason: "runner-unavailable" }, offlineHeld: ["docs_search"] });
    expect(opOfflineRunnerMissing["commands"]).toContain("locked box with no internet");
    expect(opOfflineRunnerMissing["browser"]).toContain("The browser has no internet.");
    const opOfflineRevoking = factsOf({ internet: { effective: "none", reason: "internet-revoke-pending" }, offlineHeld: ["docs_search"] });
    expect(opOfflineRevoking["offline"]).toContain("It runs without internet access");
    expect(opOfflineRevoking["commands"]).toContain("commands are paused until that finishes");
    expect(opOfflineRevoking["browser"]).toContain("Website access is paused");

    // Connector opt-in browser sessions: preview stays unavailable while sessions work with once-only cards (even under allow) and no screenshot claims.
    const connectorSessions: BrowserState & { someRooms: boolean } = {
      setting: "allow", preview: { available: false, reason: "connector-attached" }, sessions: { available: true, open: 0, cards: ["click", "type", "select"] }, someRooms: true,
    };
    const threadOffline = factsOf({ browser: connectorSessions, threadApprovals: true })["browser"];
    expect(threadOffline).toContain("separately for this thread");
    expect(threadOffline).toContain("ask again after reading private data");
    expect(threadOffline).not.toContain("Online actions");
    const connectorOffline = factsOf({ browser: connectorSessions })["browser"];
    expect(connectorOffline).toContain("interactive browser session");
    expect(connectorOffline).toContain("The browser has no internet.");
    expect(connectorOffline).toContain("Browser previews and screenshots are unavailable while a connector is attached.");
    expect(connectorOffline).toContain("Clicks, typing and selections ask for approval every time.");
    expect(connectorOffline).toContain("only in the rooms its administrator chose");
    expect(connectorOffline).not.toContain("post screenshots");
    expect(connectorOffline).not.toContain("unless already approved");

    const connectorFull = factsOf({ browser: connectorSessions, internet: { effective: "full", browserOnlineReady: true } })["browser"];
    expect(connectorFull).toContain("open public websites over HTTPS; a person approves each new site for the conversation.");
    expect(connectorFull).toContain("Clicks, typing and selections ask for approval every time.");
    expect(connectorFull).toContain("Browser previews and screenshots are unavailable while a connector is attached.");
    expect(connectorFull).not.toContain("post screenshots");
    expect(connectorFull).not.toContain("unless already approved");

    // Connector opt-in when sessions are also blocked reports the real session blocker without claiming previews work.
    expect(factsOf({ browser: { setting: "allow", preview: { available: false, reason: "connector-attached" }, sessions: { available: false, reason: "sessions-unsupported", open: 0 }, someRooms: false } })["browser"])
      .toBe("Browser previews are unavailable while a connector is attached, and this host does not support interactive sessions.");
    expect(factsOf({ browser: { setting: "allow", preview: { available: false, reason: "connector-attached" }, sessions: { available: false, reason: "room-not-allowed", open: 0 }, someRooms: false } })["browser"])
      .toBe("The browser is unavailable in this room.");
  });
});
