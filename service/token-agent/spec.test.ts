import { RequestContext } from "@mastra/core/request-context";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { instructions } from "../instructions.ts";
import { loadTeam, teamsDir } from "../team.ts";
import { zip } from "../test/documents.ts";
import { memoryLedger } from "../test/ledger.ts";
import { skillsSource } from "../test/skills-source.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { fileBudgetKey, imagesDisabled, imagesDisabledReason, newFileBudget } from "../tools/files.ts";
import { sourceCaches } from "../tools/index.ts";
import { conversationKey } from "../tools/rocketchat.ts";
import { aboutFacts } from "../tools/self.ts";
import { createWebSearchCapStore } from "../tools/web-search.ts";
import { turnScope } from "./authority.ts";
import type { ReloadOutcome } from "./host.ts";
import { effectiveMemoryRetentionDays, parseRegistry, type Registry, tokenMemoryRetention } from "./model.ts";
import { pageReport } from "./page-report.ts";
import { fileRegistrySource, type RegistryChange } from "./registry-source.ts";
import { tokenScopedRead } from "./scoped-read.ts";
import { agentSpec, engineReach, engineSkills, entrySkills, profileChanged, specRefusal, tokenAgentTools } from "./spec.ts";
import { restTransport } from "./transport.ts";

// Each token agent's own team, tools, credential groups, link hosts and model
// on one host (spec.ts), and the operator's file as a registry source
// (registry-source.ts). All ids, names and text are synthetic.

const team = tokenTestTeam(["jira_search", "jira_read_issue", "web_search", "github_search_code"]);
const config = loadConfig({
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value", AGENT_CORE_JIRA_URL: "https://synthetic.atlassian.net", AGENT_CORE_JIRA_EMAIL: "bot@synthetic.invalid",
  AGENT_CORE_JIRA_API_TOKEN: "synthetic-jira-value", AGENT_CORE_ROCKETCHAT_WEB_HOST: "chat.synthetic.invalid",
});
const settings = { team, config };

function entry(agentId: string, extra: Record<string, unknown> = {}) {
  return {
    agent: { agentId, userId: `bot-${agentId}`, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
    tokenFile: `/run/secrets/${agentId}`, ...extra,
  };
}
const one = (raw: Record<string, unknown>) => parseRegistry({ agents: [raw] }).agents[0] ?? (() => { throw new Error("no entry"); })();

describe("an agent's spec", () => {
  it("loads saved choices even when the host now limits them and still rejects invalid sites", () => {
    const online = (policy: Record<string, unknown>) => {
      const raw = entry("online");
      return one({ ...raw, agent: { ...raw.agent, approvalPolicy: { mode: "asker", approverUserIds: [], ...policy } } });
    };
    const ceiling = { ...settings, internet: { mode: "allow-list" as const, hosts: ["*.example.com"], revision: "synthetic" } };
    expect(specRefusal(one(entry("plain")), settings)).toBeUndefined();
    expect(specRefusal(online({ internet: "allow-list", allowList: ["docs.example.com"] }), settings)).toBeUndefined();
    expect(online({ internet: "allow-list", allowList: ["Bücher.Example.com"] }).agent.approvalPolicy.allowList).toEqual(["xn--bcher-kva.example.com"]);
    expect(specRefusal(online({ internet: "allow-list", allowList: ["*.example.com", "docs.example.com"] }), ceiling)).toBeUndefined();
    expect(specRefusal(online({ internet: "full" }), ceiling)).toBeUndefined();
    expect(specRefusal(online({ internet: "allow-list", allowList: ["docs.example.org"] }), ceiling)).toBeUndefined();
    expect(() => online({ internet: "allow-list", allowList: ["http://docs.example.com"] })).toThrow(/^token-agent-registry-invalid: agents\.0\.agent\.approvalPolicy\.allowList\.0$/);
  });

  it("gives each agent only its own tools, credentials and link hosts: Buddy's Jira link stays off Docs Helper", () => {
    const buddy = one(entry("buddy", { credentialGroups: ["jira"], profile: { name: "Buddy", instructions: "Answer support questions.", tools: ["docs_search", "jira_search", "jira_read_issue"] } }));
    const docs = one(entry("docs-helper", { profile: { name: "Docs Helper", instructions: "Answer from the docs only.", tools: ["docs_search", "docs_read", "web_search"] } }));
    expect([specRefusal(buddy, settings), specRefusal(docs, settings)]).toEqual([undefined, undefined]);
    const [b, d] = [agentSpec(buddy, settings), agentSpec(docs, settings)];
    expect(b.capabilities.tools).toEqual(["docs_search", "jira_search", "jira_read_issue"]);
    expect(d.capabilities.tools).toEqual(["docs_search", "docs_read", "web_search"]);
    expect(b.linkHosts.has("synthetic.atlassian.net")).toBe(true);
    expect(d.linkHosts.has("synthetic.atlassian.net")).toBe(false);
    // web_search links nowhere (ADR 0037): an agent with it gains no host.
    expect([...d.linkHosts].sort()).toEqual([...agentSpec(one(entry("plain", { profile: { tools: ["docs_search", "docs_read"] } })), settings).linkHosts].sort());
    expect([b.team.agent.name, d.team.instructions]).toEqual(["Buddy", "Answer from the docs only."]);
    // Each agent's Mastra agent runs under its own registry id (agent.ts), so suspended runs on one host never mix.
    expect([b.team.agent.id, d.team.agent.id]).toEqual(["buddy", "docs-helper"]);
    // A profile left out defaults to no tools, never inheriting host docs, Jira or GitHub tools.
    expect(agentSpec(one(entry("legacy")), settings).capabilities.tools).toEqual([]);
  });

  it("refuses an entry by a fixed code: an ungranted credential group, a tool the host lacks, a connector, secret-shaped text, another provider", () => {
    const refusal = (extra: Record<string, unknown>) => specRefusal(one(entry("agent", extra)), settings);
    expect(refusal({ profile: { tools: ["jira_search"] } })).toBe("seat-tool-needs-credential-fence");
    expect(refusal({ credentialGroups: ["jira"], profile: { tools: ["jira_search"] } })).toBeUndefined();
    expect(refusal({ credentialGroups: ["github"], profile: { tools: ["github_search_code"] } })).toBeUndefined();
    expect(refusal({ profile: { tools: ["weather_get"] } })).toBe("tool-not-on-host");
    expect(refusal({ profile: { tools: ["connection_synthetic_lookup"] } })).toBe("seat-tool-unknown");
    expect(refusal({ profile: { instructions: "Use ghp_0123456789abcdefghijklmnopqrstuvwxyzAB to read." } })).toBe("text-secret-shape");
    expect(refusal({ profile: { tools: ["docs_search"], model: { provider: "another", id: "synthetic/model" } } })).toBe("model-route-unavailable");
    expect(specRefusal(one(entry("agent", { profile: { tools: ["docs_search"], model: { provider: "openrouter", id: "synthetic/unpriced" } } })), { ...settings, priced: () => false })).toBe("model-unpriced");
  });

  describe("on a skills version move", () => {
    const pinned = { ...team, skills: { repository: "synthetic/skills", commit: "b".repeat(40), skills: ["kept-skill"], available: ["extra-skill"] } };
    const on = { ...settings, team: pinned };
    const saved = (commit: string, ids: string[]) => one(entry("carried", { profile: { tools: ["docs_search"], skills: { commit, ids } } }));
    const unavailable = (spec: ReturnType<typeof agentSpec>) => (aboutFacts({ team: spec.team, config, versions: {}, changelog: undefined, capabilities: spec.capabilities })["limitsThisRun"] as { unavailable: readonly string[] }).unavailable;

    it("keeps an agent saved on an older version running with every skill it names that the new version still has", () => {
      const whole = saved("a".repeat(40), ["kept-skill", "extra-skill"]);
      expect(specRefusal(whole, on)).toBeUndefined();
      expect([agentSpec(whole, on).capabilities.skills, unavailable(agentSpec(whole, on))]).toEqual([["kept-skill", "extra-skill"], []]);
    });

    it("drops a skill the new version removed and names it in about_me, and still refuses a skill missing from the version it was saved on", () => {
      const partial = saved("a".repeat(40), ["kept-skill", "removed-skill"]);
      expect(specRefusal(partial, on)).toBeUndefined();
      expect([agentSpec(partial, on).capabilities.skills, unavailable(agentSpec(partial, on))]).toEqual([["kept-skill"], ["removed-skill"]]);
      // A host with no skills at all runs it with none, every one named.
      const bare = saved("a".repeat(40), ["kept-skill"]);
      expect(specRefusal(bare, settings)).toBeUndefined();
      expect([agentSpec(bare, settings).capabilities.skills, unavailable(agentSpec(bare, settings))]).toEqual([[], ["kept-skill"]]);
      expect(specRefusal(saved("b".repeat(40), ["kept-skill", "removed-skill"]), on)).toBe("skill-not-pinned");
    });
  });

  it("defaults a profile that names no tools to no tools, even when credential groups are granted", () => {
    const bare = one(entry("bare", { credentialGroups: [], profile: { instructions: "Answer briefly." } }));
    expect(specRefusal(bare, settings)).toBeUndefined();
    const bareSpec = agentSpec(bare, settings);
    expect(bareSpec.capabilities.tools).toEqual([]);
    expect(bareSpec.linkHosts.has("synthetic.atlassian.net")).toBe(false);
    // Wider tools must be explicitly listed on the entry; credential groups alone do not widen defaults.
    const granted = agentSpec(one(entry("granted", { credentialGroups: ["jira", "github"], profile: { instructions: "Answer briefly." } })), settings);
    expect(granted.capabilities.tools).toEqual([]);
    expect(granted.linkHosts.has("synthetic.atlassian.net")).toBe(false);
  });

  it("keeps Files off unless an entry ticks it, refuses a ticked one while the host keeps no agent files, and never hands the switch to the team as a tool", () => {
    const ticked = one(entry("filer", { profile: { tools: ["docs_search", "workspace_files"] } }));
    for (const off of [settings, { ...settings, filesEnabled: false }]) expect(specRefusal(ticked, off)).toBe("workspace-files-disabled");
    // Refused before any seat rule: an ungranted credential tool beside it still names Files first, in either order.
    for (const tools of [["workspace_files", "jira_search"], ["jira_search", "workspace_files"]]) {
      for (const off of [settings, { ...settings, filesEnabled: false }]) expect(specRefusal(one(entry("filer", { profile: { tools } })), off)).toBe("workspace-files-disabled");
    }
    const on = { ...settings, filesEnabled: true };
    expect(specRefusal(ticked, on)).toBeUndefined();
    expect(agentSpec(ticked, on).capabilities.tools).toEqual(["docs_search"]);
    // No tick, or no profile at all: no Files, on a host with files on or off.
    for (const plain of [one(entry("plain")), one(entry("plain", { profile: { instructions: "Answer briefly." } }))]) {
      expect([specRefusal(plain, settings), specRefusal(plain, on)]).toEqual([undefined, undefined]);
      expect(plain.profile?.tools ?? []).not.toContain("workspace_files");
    }
  });

  it("builds an agent again only when what it runs as changed", () => {
    const was = one(entry("agent", { profile: { instructions: "First." } }));
    expect(profileChanged(was, one(entry("agent", { profile: { instructions: "First." }, limits: { running: 1, perHour: 1, perDay: 1 } })))).toBe(false);
    expect(profileChanged(was, one(entry("agent", { profile: { instructions: "Second." } })))).toBe(true);
    expect(profileChanged(was, one(entry("agent", { profile: { instructions: "First." }, credentialGroups: ["jira"] })))).toBe(true);
    expect(profileChanged(was, one(entry("agent", { profile: { instructions: "First." }, memoryRetentionDays: 0 })))).toBe(true);
    const zero = one(entry("agent", { profile: { instructions: "First." }, memoryRetentionDays: 0 }));
    expect(profileChanged(zero, one(entry("agent", { profile: { instructions: "First." }, memoryRetentionDays: 0 })))).toBe(false);
    expect(profileChanged(zero, one(entry("agent", { profile: { instructions: "First." }, memoryRetentionDays: 7 })))).toBe(true);
  });

  it("validates memoryRetentionDays on registry entries, caps effective retention at the host ceiling, and resolves token thread retention", () => {
    for (const valid of [0, 7, 3650]) expect(one(entry("a", { memoryRetentionDays: valid })).memoryRetentionDays).toBe(valid);
    for (const invalid of [-1, 1.5, 3651, "7"]) {
      expect(() => parseRegistry({ agents: [entry("a", { memoryRetentionDays: invalid })] })).toThrow("token-agent-registry-invalid");
    }
    expect(effectiveMemoryRetentionDays({ memoryRetentionDays: undefined }, 30)).toBe(30);
    expect(effectiveMemoryRetentionDays({ memoryRetentionDays: 0 }, 30)).toBe(0);
    expect(effectiveMemoryRetentionDays({ memoryRetentionDays: 7 }, 30)).toBe(7);
    expect(effectiveMemoryRetentionDays({ memoryRetentionDays: 90 }, 30)).toBe(30);
    expect(effectiveMemoryRetentionDays({ memoryRetentionDays: 7 }, 3)).toBe(3);

    const entries = [
      one(entry("a", { memoryRetentionDays: 14 })),
      one(entry("a-rc-bot", { memoryRetentionDays: 0 })),
      one(entry("wide", { memoryRetentionDays: 90 })),
    ];
    expect(tokenMemoryRetention("token-a-rc-t1", entries, 30)).toBe(14);
    expect(tokenMemoryRetention("token-a-rc-bot-rc-t1", entries, 30)).toBe(0);
    expect(tokenMemoryRetention("token-wide-rc-t1", entries, 30)).toBe(30);
    expect(tokenMemoryRetention("token-retired-rc-t1", entries, 30)).toBe(30);
    expect(tokenMemoryRetention("rc-legacy-t1", entries, 30)).toBe(30);
  });

  it("derives engine skill readiness from live runner facts while keeping permissions separate", async () => {
    const { team: skilled, dir } = await skillsSource(tokenTestTeam(), {
      "run-guide": ["needs: commands"],
      "preview-guide": ["needs: browser-preview"],
      "session-guide": ["needs: browser"],
      "online-guide": ["needs: commands, internet"],
    });
    try {
      let reachable = false, ready = false, sessions = false;
      const browserRunner = { reachable: () => reachable, ready: () => ready, sessions: () => sessions };
      const base = { team: skilled, filesEnabled: true, commandsEnabled: true, browserRunner, internet: { mode: "full" as const, revision: "synthetic" } };
      const ids = ["run-guide", "preview-guide", "session-guide", "online-guide"];
      const states = (browserEnabled: boolean, commandsAllowed: boolean) =>
        Object.fromEntries(engineSkills({ ...base, browserEnabled, commandsAllowed }, ids).map((one) => [one.skill, one]));

      // Ceilings on, runner unreachable: nothing runner-backed reports ready.
      expect(engineReach({ ...base, browserEnabled: true, commandsAllowed: true })).toMatchObject({
        runner: true, runnerDown: true, commands: false,
        browser: { preview: false, sessions: false, runnerDown: true, needsOperator: true },
      });
      const down = states(true, true);
      for (const id of ids) expect.soft(down[id]?.state, `down:${id}`).toBe("greyed");
      expect.soft(down["run-guide"]?.reason).toContain("command runner is not answering");
      expect.soft(down["preview-guide"]?.reason).toContain("browser runner is not answering");
      expect.soft(down["session-guide"]?.reason).toContain("browser runner is not answering");

      // Reachable command-only runner (browser image missing): commands ready, browser greyed blaming runner setup (not page ceiling).
      reachable = true;
      const cmdOnly = states(true, true);
      expect.soft(cmdOnly["run-guide"]?.state).toBe("ready");
      expect.soft(cmdOnly["online-guide"]?.state).toBe("greyed");
      expect.soft(cmdOnly["preview-guide"]).toMatchObject({ state: "greyed", reason: "Needs a browser preview: an operator enables browser previews on the runner." });
      expect.soft(cmdOnly["session-guide"]).toMatchObject({ state: "greyed", reason: "Needs an interactive browser: an operator enables interactive browser sessions on the runner." });

      // Preview-only host: preview ready, interactive sessions greyed; agent with browser off gets admin hint for preview and operator hint for sessions.
      ready = true;
      const previewOnly = states(true, true);
      expect.soft(previewOnly["preview-guide"]?.state).toBe("ready");
      expect.soft(previewOnly["session-guide"]).toMatchObject({ state: "greyed", reason: "Needs an interactive browser: an operator enables interactive browser sessions on the runner." });
      const agentVerdicts = Object.fromEntries(entrySkills(one(entry("alpha")), { ...base, browserEnabled: true, commandsAllowed: true }, ["preview-guide", "session-guide"]).map((v) => [v.skill, v]));
      expect.soft(agentVerdicts["preview-guide"]).toMatchObject({ state: "greyed", reason: "Needs a browser preview: an administrator enables Browser and Files for this agent and room." });
      expect.soft(agentVerdicts["session-guide"]).toMatchObject({ state: "greyed", reason: "Needs an interactive browser: an operator enables interactive browser sessions on the runner." });

      // Sessions work, but this host has no signed report for internet access.
      sessions = true;
      const full = states(true, true);
      for (const id of ["run-guide", "preview-guide", "session-guide"]) expect.soft(full[id]?.state).toBe("ready");
      expect.soft(full["online-guide"]?.state).toBe("greyed");
      const ceilingsOff = states(false, false);
      expect.soft(ceilingsOff["run-guide"]).toMatchObject({ state: "greyed", reason: "Needs Commands: an operator allows Commands for agents on this engine." });
      expect.soft(ceilingsOff["preview-guide"]).toMatchObject({ state: "greyed", reason: "Needs a browser preview: an operator enables Browser for the Agents page." });
      expect.soft(ceilingsOff["session-guide"]).toMatchObject({ state: "greyed", reason: "Needs an interactive browser: an operator enables Browser for the Agents page." });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the operator's file as a registry source", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it("starts from the file, and gives the host each SIGHUP and POST /reload read, or undefined for a file it cannot parse", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-registry-"));
    dirs.push(dir);
    const path = join(dir, "registry.json");
    const write = (value: unknown) => { writeFileSync(path, JSON.stringify(value)); };
    write({ agents: [entry("alpha")] });
    const source = fileRegistrySource(() => JSON.parse(readFileSync(path, "utf8")) as unknown);
    expect((await source.initial()).agents.map((agent) => agent.agent.agentId)).toEqual(["alpha"]);
    expect(source.request()).toBeUndefined();
    const seen: { next: Registry | undefined; via: string }[] = [];
    const change: RegistryChange = (next, { via }) => {
      seen.push({ next, via });
      return Promise.resolve<ReloadOutcome>(next === undefined ? { outcome: "refused", reason: "invalid" } : { outcome: "applied", version: next.version, started: 0, stopped: 0, updated: 1 });
    };
    const stop = new AbortController();
    const watched = source.watch(change, stop.signal);
    write({ version: 2, agents: [entry("alpha"), entry("beta")] });
    process.emit("SIGHUP");
    expect(await source.request()).toEqual({ outcome: "applied", version: 2, started: 0, stopped: 0, updated: 1 });
    write({ agents: "not a list" });
    expect(await source.request()).toEqual({ outcome: "refused", reason: "invalid" });
    expect(seen.map((one) => [one.via, one.next?.agents.length])).toEqual([["signal", 2], ["request", 2], ["request", undefined]]);
    stop.abort();
    await watched;
    // Once the host stops watching, a hangup reaches nothing.
    process.emit("SIGHUP");
    expect(seen).toHaveLength(3);
  });
});

describe("default-seat bridge parity and non-leakage on the token route", () => {
  const capDirs: string[] = [];
  afterEach(() => { for (const dir of capDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const seatTeam = loadTeam(teamsDir, "default-seat");
  const seatEnv = {
    AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent",
    AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value",
    AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
    AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
    AGENT_CORE_GITHUB_TOKEN: "synthetic-github-value",
    AGENT_CORE_JIRA_URL: "https://synthetic.atlassian.net",
    AGENT_CORE_JIRA_EMAIL: "bot@synthetic.invalid",
    AGENT_CORE_JIRA_API_TOKEN: "synthetic-jira-value",
    AGENT_CORE_WEATHER_CONTACT: "https://synthetic.invalid/agent",
    AGENT_CORE_WEB_PROVIDER: "searxng",
    AGENT_CORE_WEB_ENDPOINT: "http://127.0.0.1:8888",
    AGENT_CORE_WEB_DATA_POLICY: "operator-local",
    AGENT_CORE_WEB_CAP_FILE: "/tmp/synthetic-web-cap.json",
    AGENT_CORE_ROCKETCHAT_WEB_HOST: "chat.synthetic.invalid",
  };
  const seatConfig = loadConfig(seatEnv);
  const seatSettings = { team: seatTeam, config: seatConfig };
  // A route whose model takes no images (models.dev data in @mastra/core).
  const textOnly = "groq/openai/gpt-oss-120b";
  const seatEntry = (agentId: string, extra: Record<string, unknown> = {}) => one({
    ...entry(agentId, extra),
    agent: { ...entry(agentId).agent, behaviour: { team: "default-seat" } },
  });
  interface Exec { execute: (input: Record<string, unknown>, context: { requestContext: RequestContext }) => Promise<Record<string, unknown>> }
  const ctx = (threadId = "root-1") => {
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { roomId: "chan-listed", threadId, replyId: "rep-1", userId: "u-1", username: "asker" });
    requestContext.set(fileBudgetKey, newFileBudget());
    return { requestContext };
  };
  const inTurn = <T>(work: () => Promise<T>) => turnScope.run({ userId: "u-1", roomId: "chan-listed", signal: new AbortController().signal }, work);

  it("advertises and accepts all seven live bridge agent profiles with per-seat credential filtering and link-host separation", () => {
    expect(seatTeam.tools).toHaveLength(18);
    const bindings = parseRegistry({
      agents: [],
      freeSeats: [
        { seatId: "seat-public", botUserId: "bot-public", credentialGroups: [] },
        { seatId: "seat-github", botUserId: "bot-github", credentialGroups: ["github"] },
        { seatId: "seat-all", botUserId: "bot-all", credentialGroups: ["github", "jira"] },
      ],
    });
    const report = pageReport({ bindings, engineId: "eng-1", workspaceId: "ws-1", team: seatTeam, githubMode: "token", modelRoutes: ["openrouter/synthetic"] }, new Map(), { listening: false, agents: [] }, "1.5.0");
    expect(report.catalogue.tools).toHaveLength(18);
    const allowedFor = (seatId: string) => report.seats.find((seat) => seat.seatId === seatId)?.allowedTools ?? [];
    expect(allowedFor("seat-public")).toEqual([
      "docs_read", "docs_search", "github_read_file", "rocketchat_attachment_read",
      "rocketchat_room_read", "rocketchat_room_search", "rocketchat_thread_read", "weather_get", "web_search",
    ]);
    expect(allowedFor("seat-github")).toHaveLength(16);
    expect(allowedFor("seat-github")).not.toContain("jira_search");
    expect(allowedFor("seat-all")).toHaveLength(18);

    const liveProfiles: { id: string; groups: string[]; tools: string[] }[] = [
      { id: "docs-helper", groups: [], tools: ["docs_search", "docs_read"] },
      { id: "weather-bot", groups: [], tools: ["weather_get", "github_read_file"] },
      { id: "rc-github", groups: ["github"], tools: ["docs_search", "docs_read", "github_read_file", "github_search_issues", "github_read_issue", "github_search_releases", "github_latest_releases"] },
      { id: "scout", groups: ["github"], tools: ["docs_search", "docs_read", "github_search_releases", "github_latest_releases", "rocketchat_thread_read", "rocketchat_attachment_read"] },
      { id: "buddy", groups: ["github", "jira"], tools: ["docs_search", "docs_read", "github_read_file", "github_search_issues", "github_read_issue", "github_search_releases", "github_latest_releases", "github_search_code", "github_compare", "github_list_dir", "jira_search", "jira_read_issue", "rocketchat_thread_read", "rocketchat_attachment_read"] },
      { id: "tool-widen-check", groups: [], tools: ["docs_search", "docs_read", "weather_get", "web_search", "rocketchat_thread_read", "rocketchat_room_read", "rocketchat_room_search", "rocketchat_attachment_read"] },
      { id: "first-ask-check", groups: [], tools: ["docs_search", "docs_read"] },
    ];
    for (const profile of liveProfiles) {
      const candidate = seatEntry(profile.id, { credentialGroups: profile.groups, profile: { name: profile.id, instructions: "Answer briefly.", tools: profile.tools } });
      expect(specRefusal(candidate, seatSettings), profile.id).toBeUndefined();
      const built = agentSpec(candidate, seatSettings);
      expect(built.capabilities.tools, profile.id).toEqual(profile.tools);
      expect(built.linkHosts.has("synthetic.atlassian.net"), profile.id).toBe(profile.id === "buddy");
      expect(built.linkHosts.has("chat.synthetic.invalid"), profile.id).toBe(profile.id === "tool-widen-check");
    }
  });

  it("gives an Agents page agent its own name in its prompt and Mastra name, never the template's, and its own agent id", () => {
    const profiled = seatEntry("weather-bot", { profile: { name: "Weather Bot", instructions: "Answer weather questions.", tools: ["weather_get"] } });
    for (const [candidate, name] of [[profiled, "Weather Bot"], [seatEntry("no-profile"), "no-profile-bot"]] as const) {
      const built = agentSpec(candidate, seatSettings);
      expect(built.team.agent, name).toEqual({ id: candidate.agent.agentId, name, description: name });
      expect(built.team.persona.displayName, name).toBe(name);
      // The text createAgent gives the model (agent.ts), with this run's capabilities.
      const prompt = instructions(built.team, "2026-12-05", built.capabilities);
      expect(prompt, name).toContain(`## Voice\n\nYou appear in Rocket.Chat as ${name}.`);
      for (const template of [seatTeam.agent.name, seatTeam.agent.description, seatTeam.persona.displayName, seatTeam.name]) expect(prompt, name).not.toContain(template);
    }
    expect(seatTeam.agent.id).toBe("default-seat");
  });

  it("puts a page name with $ in the voice section as written, never as a replacement pattern", () => {
    const name = "Price $& $$ $1 Desk";
    const built = agentSpec(seatEntry("price-desk", { profile: { name, instructions: "Answer price questions.", tools: ["docs_search"] } }), seatSettings);
    expect(instructions(built.team, "2026-12-05", built.capabilities)).toContain(`## Voice\n\nYou appear in Rocket.Chat as ${name}.`);
  });

  it("defaults a profile-less registry entry on default-seat to no tools with no docs, Jira, GitHub, or chat link hosts", () => {
    const parsed = seatEntry("no-profile");
    expect(specRefusal(parsed, seatSettings)).toBeUndefined();
    const built = agentSpec(parsed, seatSettings);
    expect(built.capabilities.tools).toEqual([]);
    expect(built.linkHosts.has("docs.rocket.chat")).toBe(false);
    expect(built.linkHosts.has("synthetic.atlassian.net")).toBe(false);
    expect(built.linkHosts.has("github.com")).toBe(false);
    expect(built.linkHosts.has("chat.synthetic.invalid")).toBe(false);
  });

  it("wires tokenAgentTools to strip thread files without attachment access, read text files, refuse images on a model that cannot read them, and fence other threads before REST fetch", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const textBytes = Buffer.from("synthetic-alpha-line\n", "utf8");
    const archiveBytes = zip([{ name: "inside.txt", data: "archive-text-line\n" }, { name: "inside.png", data: pngBytes }]);
    const downloads = new Map<string, Buffer>([
      ["/file-upload/f-txt/note.txt", textBytes],
      ["/file-upload/f-png/shot.png", pngBytes],
      ["/file-upload/f-zip/bundle.zip", archiveBytes],
    ]);
    const makeRoot = (id: string) => ({
      _id: id, rid: "chan-listed", msg: `Thread ${id} with attachments`, ts: "2026-12-02T12:00:00.000Z",
      u: { _id: "u-1", username: "asker" },
      files: [
        { _id: "f-txt", name: "note.txt", type: "text/plain", size: textBytes.byteLength },
        { _id: "f-png", name: "shot.png", type: "image/png", size: pngBytes.byteLength },
        { _id: "f-zip", name: "bundle.zip", type: "application/zip", size: archiveBytes.byteLength },
      ],
      attachments: [
        { title_link: "/file-upload/f-txt/note.txt" },
        { title_link: "/file-upload/f-png/shot.png" },
        { title_link: "/file-upload/f-zip/bundle.zip" },
      ],
    });
    const rcCalls: string[] = [];
    const rcFetch = (input: string | URL | Request): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      rcCalls.push(`${url.pathname}${url.search}`);
      const msgId = url.searchParams.get("msgId");
      if (url.pathname === "/api/v1/chat.getMessage" && (msgId === "root-1" || msgId === "root-2")) {
        return Promise.resolve(Response.json({ success: true, message: makeRoot(msgId) }));
      }
      if (url.pathname === "/api/v1/chat.getThreadMessages") {
        return Promise.resolve(Response.json({ success: true, messages: [] }));
      }
      const bytes = downloads.get(url.pathname);
      if (bytes !== undefined) return Promise.resolve(new Response(new Uint8Array(bytes), { status: 200 }));
      return Promise.resolve(new Response("", { status: 404 }));
    };
    const buildTools = tokenAgentTools(seatTeam, seatConfig, () => Promise.reject(new Error("no external fetch")));
    const buildFor = (agentId: string, tools: string[]) => {
      const candidate = seatEntry(agentId, { profile: { name: agentId, instructions: "Answer briefly.", tools } });
      const builtSpec = agentSpec(candidate, seatSettings);
      const scopedRead = tokenScopedRead({
        transport: restTransport({ baseUrl: "http://rc.invalid", fetch: rcFetch }),
        botId: candidate.agent.userId,
        allowed: () => Promise.resolve(undefined),
        agent: () => candidate.agent,
        onTokenRefused: () => undefined,
      });
      return buildTools(builtSpec.capabilities, { ledger: memoryLedger(), log: () => undefined, scopedRead }, agentId, textOnly);
    };

    // Without rocketchat_attachment_read: no attachment tool exists, and thread_read strips file listings despite team.attachments === true.
    const threadOnly = buildFor("thread-only", ["rocketchat_thread_read"]);
    expect(threadOnly["rocketchat_attachment_read"]).toBeUndefined();
    const threadRes = await inTurn(() => (threadOnly["rocketchat_thread_read"] as unknown as Exec).execute({ limit: 10 }, ctx()));
    const firstMsg = (threadRes["messages"] as Record<string, unknown>[])[0];
    expect(firstMsg?.["text"]).toBe("Thread root-1 with attachments");
    expect(firstMsg?.["files"]).toBeUndefined();

    // With rocketchat_attachment_read on a text-only model: current thread A reads text files and refuses direct and archived images, saying the model cannot read them.
    const withFiles = buildFor("with-files", ["rocketchat_thread_read", "rocketchat_attachment_read"]);
    const readThread = withFiles["rocketchat_thread_read"] as unknown as Exec;
    const readFile = withFiles["rocketchat_attachment_read"] as unknown as Exec;
    const withFilesThread = await inTurn(() => readThread.execute({ limit: 10 }, ctx()));
    expect(((withFilesThread["messages"] as Record<string, unknown>[])[0]?.["files"] as unknown[] | undefined)?.length).toBe(3);
    const txtRes = await inTurn(() => readFile.execute({ messageId: "root-1", fileId: "f-txt", offset: 0 }, ctx()));
    expect(txtRes["text"]).toContain("synthetic-alpha-line");
    const pngRes = await inTurn(() => readFile.execute({ messageId: "root-1", fileId: "f-png", offset: 0 }, ctx()));
    expect(pngRes["error"]).toBe(imagesDisabled("model"));
    expect(pngRes["image"]).toBeUndefined();
    const zipList = await inTurn(() => readFile.execute({ messageId: "root-1", fileId: "f-zip", offset: 0 }, ctx()));
    expect(String(zipList["list"])).toContain(`inside.png (not read: ${imagesDisabledReason("model")})`);
    const zipImg = await inTurn(() => readFile.execute({ messageId: "root-1", fileId: "f-zip", offset: 0, entry: 2 }, ctx()));
    expect(zipImg["error"]).toBe(imagesDisabled("model"));
    expect(zipImg["image"]).toBeUndefined();

    // Current-thread fence (SOL-R1-01): asking in thread A (root-1) refuses thread B (root-2) in the same room before any REST fetch.
    const callsBeforeOther = rcCalls.length;
    const otherThreadRes = await inTurn(() => readThread.execute({ thread: "root-2", limit: 10 }, ctx("root-1")));
    expect(String(otherThreadRes["error"])).toContain("only the current thread");
    const otherFileRes = await inTurn(() => readFile.execute({ messageId: "root-2", fileId: "f-txt", thread: "root-2", offset: 0 }, ctx("root-1")));
    expect(String(otherFileRes["error"])).toContain("only the current thread");
    expect(rcCalls.length).toBe(callsBeforeOther);
  });

  it("isolates web_search daily attempt caps per trusted agentId through tokenAgentTools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "token-web-cap-"));
    capDirs.push(dir);
    const capFile = join(dir, "web-search-cap.json");
    const webConfig = loadConfig({ ...seatEnv, AGENT_CORE_WEB_CAP_FILE: capFile, AGENT_CORE_WEB_DAILY_CAP: "1" });
    let searchFetches = 0;
    const searchFetch = () => {
      searchFetches += 1;
      return Promise.resolve(Response.json({ results: [{ title: "Synthetic hit", url: "https://example.invalid/hit", content: "Synthetic summary" }] }));
    };
    const caches = sourceCaches(searchFetch, undefined, undefined, createWebSearchCapStore(capFile));
    const buildTools = tokenAgentTools(seatTeam, webConfig, searchFetch, caches);
    const toolFor = (agentId: string) => {
      const spec = agentSpec(seatEntry(agentId, { profile: { name: agentId, instructions: "Answer briefly.", tools: ["web_search"] } }), seatSettings);
      return buildTools(spec.capabilities, { ledger: memoryLedger(), log: () => undefined, scopedRead: () => Promise.reject(new Error("no rc read")) }, agentId, textOnly)["web_search"] as unknown as Exec;
    };
    const searchA = toolFor("agent-alpha");
    const searchB = toolFor("agent-beta");

    const firstA = await searchA.execute({ query: "synthetic alpha query", freshness: "pd", count: 5 }, ctx());
    expect(firstA["error"]).toBeUndefined();
    expect(searchFetches).toBe(1);

    const secondA = await searchA.execute({ query: "synthetic alpha second", freshness: "pd", count: 5 }, ctx());
    expect(String(secondA["error"])).toContain("Daily web search limit reached");
    expect(searchFetches).toBe(1);

    const firstB = await searchB.execute({ query: "synthetic beta query", freshness: "pd", count: 5 }, ctx());
    expect(firstB["error"]).toBeUndefined();
    expect(searchFetches).toBe(2);
  });
});
