import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { readSource } from "../skills.ts";
import type { Team } from "../team.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { skillsSource } from "../test/skills-source.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { mintAdmission, pageAdmissionKey } from "./admitted-entries.ts";
import type { TokenConnectors } from "./connectors.ts";
import { parseRegistry } from "./model.ts";
import { pageReport, type Seen } from "./page-report.ts";
import { specRefusal } from "./spec.ts";

// A deployment's skills source as the engine reads it (skills.ts, skill-state.ts): each skill's needs from its own
// SKILL.md metadata, else the source's sidecar, judged against what the engine and each agent can reach, in the page
// report and at the page's save. Every skill, connector and id is synthetic.

const engineId = "00000000-0000-4000-8000-0000000000e2";
const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined); });

const SOURCE = {
  "ready-skill": ["needs: docs", "needs-better-with: telepathy"],
  "partial-skill": ["needs: \"\"", "needs-better-with: jira"],
  "commands-skill": ["needs: commands"],
  "unknown-skill": ["needs: teleport"],
  "odd-skill": ["needs: \"[x](https://link.invalid) @all\""],
  "empty-skill": ["needs: \"\""],
  "catalog-skill": ["needs: connector:catalog"],
  // Every need counts: the 33rd is commands, which this engine lacks. Past 128 the skill is refused outright.
  "long-skill": [`needs: ${"docs, ".repeat(32)}commands`],
  "crowded-skill": [`needs: ${Array.from({ length: 129 }, () => "docs").join(", ")}`],
  "link-skill": ["needs: docs"],
  "huge-skill": ["needs: docs"],
  "sidecar-skill": ["needs: docs"],
  "tickets-skill": [],
  "unstated-skill": [],
} as const;
// Author text a person sees is plain: no markup, links or mentions.
const DESCRIPTIONS = {
  "odd-skill": "Reads **tickets** <b>fast</b>; see [the guide](https://guide.invalid/x) or ask @here.",
  // Punctuation and format characters that a strip would remove, placed to rejoin an address once removed.
  "link-skill": "See https:/\\/evil.example/login and https:/`/evil.example and www_.evil.example; rename \u202Etxt.exe or 1https://evil.example/login",
  // A skill holding a file over 2 MiB is refused, and the engine still starts.
  "huge-skill": "x".repeat(2 * 1024 * 1024),
};
// The sidecar says otherwise for sidecar-skill, whose own metadata wins, and is the only word on tickets-skill.
const SIDECAR = { "sidecar-skill": { needs: ["commands"] }, "tickets-skill": { needs: ["connector:tickets"], betterWith: [] } };

async function sourceTeam(requireStatedNeeds = false): Promise<Team> {
  const { team, dir } = await skillsSource(tokenTestTeam(), SOURCE, SIDECAR, requireStatedNeeds, DESCRIPTIONS);
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
  return team;
}

/** The operator's connector `catalog`, approved and zoned, as the page report and the save read it. */
async function catalog(): Promise<{ connectors: TokenConnectors; command: (...args: string[]) => Promise<Record<string, unknown>> }> {
  const fixture = await connectorFixture();
  cleanups.push(() => fixture.close());
  expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
  expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
  expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", "--public", "--memory")).toMatchObject({ ok: true });
  const agents: string[] = [];
  return { connectors: { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" }, command: fixture.command };
}

const entryOf = (team: Team, skills: readonly string[], commit = team.skills?.commit, computer: "off" | "allow" = "off") => parseRegistry({ agents: [{
  agent: { agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" }, approvalPolicy: { mode: "asker", approverUserIds: [], computer } },
  tokenFile: "/run/secrets/alpha", profile: { tools: ["docs_search", "docs_read", connectorToolId("catalog", "lookup")], skills: { commit, ids: skills } },
}] });

describe("a deployment's skills source", () => {
  it("reports each skill with its state and reason, from its metadata before the sidecar, and greys an unstated one when the engine requires needs", async () => {
    const { connectors, command } = await catalog();
    const team = await sourceTeam();
    const options = { bindings: parseRegistry({ agents: [] }), engineId, workspaceId: "workspace-1", team, githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"], connectors };
    const entries = () => pageReport(options, new Map(), { listening: false, agents: [] }, "1.9.0").catalogue.skillEntries;
    expect(entries()).toEqual([
      // Named by its connector's name: ready.
      { id: "catalog-skill", name: "catalog-skill", summary: "A synthetic skill called catalog-skill.", state: "ready", uses: ["connector:catalog"] },
      { id: "commands-skill", name: "commands-skill", summary: "A synthetic skill called commands-skill.", state: "greyed", reason: "Needs Commands: an operator adds a command runner to this engine.", uses: ["commands"] },
      { id: "crowded-skill", name: "crowded-skill", summary: "A synthetic skill called crowded-skill.", state: "greyed", reason: "It names more than 128 needs, more than this engine reads; its author shortens the list.", uses: [] },
      // An empty `needs` is stated, and needs nothing.
      { id: "empty-skill", name: "empty-skill", summary: "A synthetic skill called empty-skill.", state: "ready", uses: [] },
      { id: "huge-skill", name: "huge-skill", summary: "", state: "greyed", reason: "A file in it is larger than 2 MiB, so this engine does not load it; its author makes the file smaller.", uses: [] },
      { id: "link-skill", name: "link-skill", summary: "See and and rename txt.exe or", state: "ready", uses: ["docs"] },
      { id: "long-skill", name: "long-skill", summary: "A synthetic skill called long-skill.", state: "greyed", reason: "Needs Commands: an operator adds a command runner to this engine.", uses: ["docs", "commands"] },
      { id: "odd-skill", name: "odd-skill", summary: "Reads tickets fast; see the guide or ask here.", state: "greyed", reason: "Needs a capability this engine does not recognise.", uses: [] },
      { id: "partial-skill", name: "partial-skill", summary: "A synthetic skill called partial-skill.", state: "ready-partial", reason: "Works without Jira; for fuller results, an operator connects Jira to this engine.", uses: ["jira"] },
      { id: "ready-skill", name: "ready-skill", summary: "A synthetic skill called ready-skill.", state: "ready", reason: "Ignores telepathy, which this engine does not offer.", uses: ["docs"] },
      // Its own `needs: docs` wins over the sidecar's commands.
      { id: "sidecar-skill", name: "sidecar-skill", summary: "A synthetic skill called sidecar-skill.", state: "ready", uses: ["docs"] },
      { id: "tickets-skill", name: "tickets-skill", summary: "A synthetic skill called tickets-skill.", state: "greyed", reason: "Needs the tickets connector: an operator adds the tickets connector.", uses: ["connector:tickets"] },
      { id: "unknown-skill", name: "unknown-skill", summary: "A synthetic skill called unknown-skill.", state: "greyed", reason: "Needs teleport, which this engine does not offer.", uses: [] },
      { id: "unstated-skill", name: "unstated-skill", summary: "A synthetic skill called unstated-skill.", state: "needs-not-stated", reason: "It states no needs, so it is offered as it is.", uses: [] },
    ]);
    // The operator says catalog is a tickets connector: the skill that needs one is ready.
    expect(await command("satisfies", "--name", "catalog", "--kinds", "tickets")).toMatchObject({ ok: true, satisfies: ["tickets"] });
    expect(entries()?.find((one) => one.id === "tickets-skill")).toMatchObject({ state: "ready" });
    // A page below 1.9.0 gets no skill entries.
    expect(pageReport(options, new Map(), { listening: false, agents: [] }, "1.8.0").catalogue).not.toHaveProperty("skillEntries");
    // With stated needs required, the skill that states none is greyed.
    const strict = pageReport({ ...options, team: await sourceTeam(true) }, new Map(), { listening: false, agents: [] }, "1.9.0").catalogue.skillEntries;
    expect(strict?.find((one) => one.id === "unstated-skill")).toMatchObject({ state: "greyed", reason: "It states no needs, and this engine offers only skills that state them." });
  });

  it("keeps browser and command skills out of the ready catalogue and names the operator when the page ceiling is off", async () => {
    const { team, dir } = await skillsSource(tokenTestTeam(), { "form-guide": ["needs: browser"], "image-guide": ["needs: browser-preview"], "run-guide": ["needs: commands"] });
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    const bindings = entryOf(team, ["form-guide", "image-guide", "run-guide"]);
    const entry = bindings.agents[0]!;
    const report = pageReport({
      bindings, engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
      filesEnabled: true, commandsEnabled: true, browserAvailable: () => true,
      browserRunner: { reachable: () => true, ready: () => true, sessions: () => true },
    }, new Map([["alpha", { kind: "live", entry, version: 1 }]]), { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }] }, "1.9.0");
    for (const id of ["form-guide", "image-guide", "run-guide"]) {
      expect.soft(report.catalogue.skillEntries?.find((one) => one.id === id)?.state).toBe("greyed");
    }
    expect.soft(report.seats[0]).toMatchObject({
      advice: expect.stringMatching(/form-guide.*an operator enables Browser for the Agents page.*image-guide.*an operator enables Browser for the Agents page.*run-guide.*an operator allows Commands for agents on this engine/) as unknown,
    });
  });

  it("keeps a page seat available with advice on missing tools, but still refuses invalid skills", async () => {
    const { connectors, command } = await catalog();
    expect(await command("satisfies", "--name", "catalog", "--kinds", "tickets")).toMatchObject({ ok: true });
    const team = await sourceTeam();
    const settings = { team, config, connectors };
    const report = (registry: ReturnType<typeof parseRegistry>, seen: Map<string, Seen>, source = team) =>
      pageReport({ bindings: registry, engineId, workspaceId: "workspace-1", team: source, githubMode: "token", modelRoutes: ["openrouter/synthetic"], connectors }, seen, { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }] }, "1.9.0").seats[0] as Record<string, unknown> | undefined;

    const strict = await sourceTeam(true);
    for (const id of ["huge-skill", "crowded-skill", "unstated-skill", "absent-skill"]) {
      const [bad] = entryOf(strict, [id]).agents as [ReturnType<typeof entryOf>["agents"][number]];
      expect.soft(specRefusal(bad, { ...settings, team: strict })).toBe(id === "absent-skill" ? "skill-not-pinned" : "skill-refused");
    }

    const unstated = entryOf(strict, ["unstated-skill"]);
    expect.soft(report(unstated, new Map([["alpha", { kind: "refused", reason: "skill-refused", version: 1, entry: unstated.agents[0]! }]]), strict)?.["advice"])
      .toBe("The skill unstated-skill cannot be used as written: it needs a list of what it uses. Ask its author to fix it, or untick it.");
    const invalid = entryOf(team, ["ready-skill", "huge-skill"]);
    expect.soft(report(invalid, new Map([["alpha", { kind: "refused", reason: "skill-refused", version: 1, entry: invalid.agents[0]! }]]))?.["advice"])
      .toBe("The skill huge-skill cannot be used as written: it needs smaller skill files. Ask its author to fix it, or untick it.");

    expect.soft(report(invalid, new Map([["alpha", { kind: "refused", reason: "skill-refused", version: 1 }]]))?.["advice"])
      .toBe("A selected skill cannot be used as written: it needs a correction. Ask its author to fix it, or untick it.");

    // Saved with the tickets connector's tool: admitted and ready.
    const registry = entryOf(team, ["tickets-skill", "ready-skill"]);
    const [entry] = registry.agents as [typeof registry.agents[0]];
    const admitted = mintAdmission(entry, pageAdmissionKey(1, entry), connectors.runtime);
    expect(specRefusal(entry, settings, admitted)).toBeUndefined();
    const seen = new Map<string, Seen>([["alpha", { kind: "live", entry, version: 1, admitted }]]);
    expect(report(registry, seen)).toMatchObject({ availability: "available", toolHealth: "ok" });
    for (const commit of [team.skills?.commit, "0".repeat(40)]) {
      const selected = entryOf(team, ["commands-skill", "ready-skill", "long-skill"], commit);
      const [one] = selected.agents as [typeof registry.agents[0]];
      const held = mintAdmission(one, pageAdmissionKey(1, one), connectors.runtime);
      expect.soft(specRefusal(one, settings, held)).toBeUndefined();
      expect(report(selected, new Map([["alpha", { kind: "live", entry: one, version: 1, admitted: held }]]))).toMatchObject({
        availability: "available", reason: "ready", toolHealth: "degraded",
        advice: "The skill commands-skill is unavailable. Needs Commands: an operator adds a command runner to this engine. " +
          "The skill long-skill is unavailable. Needs Commands: an operator adds a command runner to this engine. The agent answers everything else.",
      });
    }
  });

  it("reads a source's pin.json only as a small regular file, naming the file and never its bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "skills-source-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
    mkdirSync(join(dir, "skills", "one-skill"), { recursive: true });
    writeFileSync(join(dir, "skills", "one-skill", "SKILL.md"), "---\nname: one-skill\ndescription: A synthetic skill.\n---\n");
    writeFileSync(join(dir, "elsewhere.json"), JSON.stringify({ repository: "synthetic/skills", commit: "a".repeat(40), skills: ["one-skill"] }));
    symlinkSync(join(dir, "elsewhere.json"), join(dir, "pin.json"));
    expect(() => readSource(dir)).toThrow("the skills source's pin.json is missing, unreadable or a link");
    rmSync(join(dir, "pin.json"));
    writeFileSync(join(dir, "pin.json"), JSON.stringify({ padding: "synthetic ".repeat(30_000) }));
    expect(() => readSource(dir)).toThrow("the skills source's pin.json is larger than 262144 bytes");
  });
});
