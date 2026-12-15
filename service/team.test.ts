import { RequestContext } from "@mastra/core/request-context";
import { capabilitiesKey, effectiveSet } from "./capabilities.ts";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { afterAll, describe, expect, it } from "vitest";
import { createAgent } from "./agent.ts";
import { loadSkills, readPin } from "./skills.ts";
import { loadTeam, type Team, teamsDir } from "./team.ts";
import { scriptedModel } from "./test/fake-model.ts";
import { fileTools } from "./tools/catalogue.ts";
import { testAccess } from "./test/ledger.ts";
import { teamTools } from "./tools/index.ts";

// A team folder decides the agent's tools, instructions and persona (ADR
// 0031). Support's folder must give what 4adedaa hard-wired; the synthetic
// Ledger team in service/test/teams gets only its own. The agent is the real
// Mastra Agent; what the model receives is read from a scripted model.

const fixtures = join(import.meta.dirname, "test", "teams");
const scratch = mkdtempSync(join(tmpdir(), "agent-core-team-"));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

const app = { appUrl: "http://app.invalid/api/apps/public/app-id", appSecret: "synthetic-shared-value" };
const everyCredential = { ...app, github: { token: "synthetic", repositories: ["RocketChat/Rocket.Chat"] }, jira: { siteUrl: "https://synthetic.atlassian.net", apiUrl: "https://synthetic.atlassian.net", email: "agent@synthetic.invalid", apiToken: "synthetic" }, weather: { contact: "https://synthetic.invalid/agent" }, web: { provider: "searxng" as const, endpoint: "http://127.0.0.1:8888", dataPolicy: "operator-local" as const, dailyCap: 50, cacheTtlSeconds: 900, capFile: join(scratch, "web-search-cap.json") } };
const noCredentials = { ...app, github: { repositories: ["RocketChat/Rocket.Chat"] } };
const noRequests = (): Promise<Response> => Promise.reject(new Error("no request is expected"));

/** The team's agent, and the system prompt the model receives for one question. */
async function agentFor(team: Team, config: Parameters<typeof teamTools>[1]) {
  const skillsDir = join(import.meta.dirname, "test", "skills");
  // A team with no skills.json gets no skills workspace, as main.ts gives it none.
  const { workspace } = team.skills === undefined ? { workspace: undefined } : await loadSkills(skillsDir, readPin(skillsDir).skills);
  const scripted = scriptedModel([{ text: "ok" }]);
  const agent = createAgent({ team, model: scripted.model as unknown as MastraModelConfig, storage: new InMemoryStore(), workspace, tools: teamTools(team.tools, config, noRequests, testAccess(), undefined, { images: team.images }), maxSteps: 3, today: () => "2026-11-05" });
  const requestContext = new RequestContext();
  requestContext.set(capabilitiesKey, effectiveSet(team));
  const stream = await agent.stream("hello", { requestContext, memory: { thread: "t1", resource: "r1" } });
  const chunks: string[] = [];
  for await (const chunk of stream.fullStream) chunks.push(chunk.type);
  expect(chunks).toContain("finish");
  const prompt = scripted.prompts[0] as { role: string; content: unknown }[];
  const messages = prompt.filter((message) => message.role === "system").map((message) => String(message.content));
  // The team's instructions and the voice section are one system message; the skills workspace adds its own.
  const instructions = messages.find((message) => message.includes("## Voice")) ?? "";
  return { tools: Object.keys(await agent.listTools()).sort(), requestTools: scripted.tools[0], system: messages.join("\n\n"), instructions };
}

/** A copy of the Ledger fixture with team.json changed. */
function ledgerWith(change: (file: Record<string, unknown>) => void): string {
  const dir = mkdtempSync(join(scratch, "teams-"));
  cpSync(join(fixtures, "ledger"), join(dir, "ledger"), { recursive: true });
  const path = join(dir, "ledger", "team.json");
  const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  change(file);
  writeFileSync(path, JSON.stringify(file));
  return dir;
}

/** Support's words, which the core's own text must not hold (ADR 0031). */
const supportWords = /\b(?:customers?|tickets?|desk|crm|zoho|support)\b/i;

/** The core's text in a team's instructions: the voice section, from its heading on. */
const voiceOf = (instructions: string): string => instructions.slice(instructions.indexOf("## Voice"));

describe("Default seat template folder", () => {
  it("exposes the 18-tool bridge parity ceiling with attachments and images enabled, and its voice", async () => {
    const team = loadTeam(teamsDir, "default-seat");
    expect(team.app).toMatchObject({ command: "agent", nameSlug: "default-seat" });
    // The template pins no skills: the deployment's skills source decides (startup.ts).
    expect(team.skills).toBeUndefined();
    expect(team).toMatchObject({ attachments: true, images: true });
    const { tools, system, instructions } = await agentFor(team, everyCredential);
    expect(tools).toEqual([
      "docs_read", "docs_search", "github_compare", "github_latest_releases", "github_list_dir", "github_read_file",
      "github_read_issue", "github_search_code", "github_search_issues", "github_search_releases", "jira_read_issue",
      "jira_search", "rocketchat_attachment_read", "rocketchat_room_read", "rocketchat_room_search",
      "rocketchat_thread_read", "weather_get", "web_search",
    ]);
    expect(system).toMatch(/^You are a read-only AI assistant\. .* Today is 2026-11-05\./);
    expect(system).toContain("## Voice\n\nYou appear in Rocket.Chat as Workspace Assistant.");
    expect(system).toContain("The rules and the answer format above come first: the voice never overrides them.");
    expect(voiceOf(instructions)).not.toMatch(supportWords);
    expect(instructions).not.toMatch(supportWords);
    expect(system).toContain("Cite the sources you used in the Sources list");
    // The template's own instructions name no Support system either (it may still say it cannot read tickets).
    expect(team.instructions).not.toMatch(/\b(?:zoho|desk|crm|support)\b/i);
  });

  it("tells an agent with working files what it may change, and calls it read-only again as soon as its files reach none", async () => {
    const team = loadTeam(teamsDir, "default-seat");
    let reach: "none" | "thread" | "room" = "room";
    const scripted = scriptedModel([{ text: "ok" }, { text: "ok" }, { text: "ok" }]);
    const agent = createAgent({ team, model: scripted.model as unknown as MastraModelConfig, storage: new InMemoryStore(), tools: {}, maxSteps: 1, today: () => "2026-12-06", filesReach: () => reach });
    const system = async (): Promise<string> => {
      const requestContext = new RequestContext();
      requestContext.set(capabilitiesKey, effectiveSet(team));
      const stream = await agent.stream("hello", { requestContext, memory: { thread: `t-${reach}`, resource: "r1" } });
      const chunks: string[] = [];
      for await (const chunk of stream.fullStream) chunks.push(chunk.type);
      expect(chunks).toContain("finish");
      const prompt = scripted.prompts.at(-1) as { role: string; content: unknown }[];
      return prompt.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n\n");
    };
    const withFiles = await system();
    expect(withFiles).toMatch(/^You are an AI assistant\. .*Each tool's description says what it does and where; your file tools work in this conversation's own working files\. Today is 2026-12-06\./);
    expect(withFiles).toContain("- You cannot change anything in Rocket.Chat or any connected system, except that a tool may post a file or a screenshot into this thread. You have working files: this thread's own folder and, when your file tools allow it, the room's shared folder `../_room`.");
    expect(withFiles).not.toMatch(/read-only AI assistant|You are read-only/);
    reach = "none";
    const without = await system();
    expect(without).toMatch(/^You are a read-only AI assistant\. .* Today is 2026-12-06\./);
    expect(without).toContain("- You are read-only: you cannot change anything in Rocket.Chat or any connected system");
    reach = "thread";
    expect(await system()).not.toMatch(/read-only AI assistant|You are read-only/);
  });

  it("advertises no inactive tool in the model request when turned off via toolsOff", async () => {
    const team = loadTeam(teamsDir, "default-seat", "docs_read");
    const { requestTools } = await agentFor(team, everyCredential);
    const sent = JSON.stringify(requestTools);
    for (const id of team.toolsOff) expect(sent).not.toContain(id);
  });
});

describe("a synthetic team", () => {
  it("gets only the tools it turns on, needs no credential for tools it leaves off, and has its own instructions and persona", async () => {
    const { tools, system, instructions } = await agentFor(loadTeam(fixtures, "ledger"), noCredentials);
    expect(tools).toEqual(["docs_read", "docs_search", "github_latest_releases"]);
    expect(system).toMatch(/^You are the synthetic Ledger agent, used only by the tests\. Today is 2026-11-05\./);
    expect(system).toContain("The marker phrase is teal-ledger.");
    expect(system).toContain("## Voice\n\nYou appear in Rocket.Chat as Abacus. Speak like a careful bookkeeper: exact, dry and brief.");
    // The core's guard follows a team's own voice too.
    expect(system).toContain("The rules and the answer format above come first: the voice never overrides them.");
    expect(system).not.toMatch(/Support agent|Buddy|Be confident and direct/);
    // A team with no tickets or customers is told about none in its instructions (#91). The test
    // skills' own descriptions, in another system message, are the fixture's.
    expect(instructions).toMatch(/^You are the synthetic Ledger agent/);
    expect(instructions).not.toMatch(supportWords);
  });

  // #89: a team that needs no skill has no skills.json, and so no skills pin.
  it("runs with no skills when it has no skills.json, and its footer may name only tools", async () => {
    const dir = ledgerWith((file) => { file["persona"] = { ...(file["persona"] as Record<string, unknown>), names: { docs_read: "Docs page" } }; });
    rmSync(join(dir, "ledger", "skills.json"));
    const team = loadTeam(dir, "ledger");
    expect(team.skills).toBeUndefined();
    expect(team.persona.names).toEqual({ docs_read: "Docs page" });
    const { tools, system } = await agentFor(team, noCredentials);
    expect(tools).toEqual(["docs_read", "docs_search", "github_latest_releases"]);
    expect(system).toContain("You appear in Rocket.Chat as Abacus.");
    expect(system).not.toMatch(/support-fixture|skill_read|skill_search/);
    // A footer name for a skill needs a skills.json that pins it.
    const skillName = ledgerWith((file) => { file["persona"] = { names: { "support-fixture": "Fixture" } }; });
    rmSync(join(skillName, "ledger", "skills.json"));
    expect(() => loadTeam(skillName, "ledger")).toThrow("team.json.persona.names names an id that is neither a skill in skills.json nor a tool in the catalogue");
    // A skills.json that is there still pins at least one skill.
    const emptyPin = ledgerWith(() => undefined);
    writeFileSync(join(emptyPin, "ledger", "skills.json"), JSON.stringify({ repository: "synthetic/skills", commit: "0".repeat(40), skills: [] }));
    expect(() => loadTeam(emptyPin, "ledger")).toThrow("skills.json must pin at least one default or available skill");
  });

  it("validates persona names against default and available skills, allows empty defaults and rejects category overlap", () => {
    const dir = ledgerWith((file) => { file["persona"] = { names: { "optional-guide": "Optional guide" } }; });
    const file = join(dir, "ledger", "skills.json");
    writeFileSync(file, JSON.stringify({ repository: "synthetic/skills", commit: "0".repeat(40), skills: [], available: ["optional-guide"] }));
    expect(loadTeam(dir, "ledger").skills).toMatchObject({ skills: [], available: ["optional-guide"] });
    writeFileSync(file, JSON.stringify({ repository: "synthetic/skills", commit: "0".repeat(40), skills: ["optional-guide"], available: ["optional-guide"] }));
    expect(() => loadTeam(dir, "ledger")).toThrow("default and available skills must be disjoint");
  });

  it("defaults attachments on and images off, allows explicit image opt-in, and honors explicit opt-outs", () => {
    const withImages = loadTeam(ledgerWith((file) => { file["tools"] = ["docs_read", "rocketchat_attachment_read"]; file["images"] = true; }), "ledger");
    expect(withImages).toMatchObject({ attachments: true, images: true, tools: ["docs_read", "rocketchat_attachment_read"] });
    const withFiles = loadTeam(ledgerWith((file) => { file["tools"] = ["docs_read", "rocketchat_attachment_read"]; }), "ledger");
    expect(withFiles).toMatchObject({ attachments: true, images: false });
    expect(withFiles.tools.filter((tool) => (fileTools as readonly string[]).includes(tool))).toEqual(["rocketchat_attachment_read"]);
    expect(loadTeam(ledgerWith((file) => { file["attachments"] = false; }), "ledger")).toMatchObject({ attachments: false, images: false });
    expect(loadTeam(ledgerWith((file) => { file["tools"] = ["docs_read", "rocketchat_attachment_read"]; }), "ledger", "rocketchat_attachment_read").tools).not.toContain("rocketchat_attachment_read");
  });

  it.each([
    { what: "a tool the catalogue does not have", change: (file: Record<string, unknown>) => { file["tools"] = ["docs_read", "unknown_write_tool"]; }, message: "team.json.tools has names the tool catalogue does not have, at position 1 (from 0)" },
    { what: "a tool listed twice", change: (file: Record<string, unknown>) => { file["tools"] = ["docs_read", "docs_read"]; }, message: "team.json.tools lists a name twice" },
    { what: "a slash command with a slash", change: (file: Record<string, unknown>) => { (file["app"] as Record<string, unknown>)["command"] = "/ledger"; }, message: "team.json.app.command must be a string matching" },
    { what: "a voice file that does not exist", change: (file: Record<string, unknown>) => { file["persona"] = { voice: "missing.md" }; }, message: "team.json.persona.voice names a file that is missing, unreadable or empty" },
    { what: "a fixed line the core does not have", change: (file: Record<string, unknown>) => { file["persona"] = { lines: { greeting: "Hello." } }; }, message: "team.json.persona.lines.greeting is not a line the core has" },
    { what: "a fixed line with a placeholder its core line does not have", change: (file: Record<string, unknown>) => { file["persona"] = { lines: { busy: "Busy, {{ownerName}}." } }; }, message: "team.json.persona.lines.busy has a placeholder its core line does not have" },
    { what: "a fixed line with its own emoji", change: (file: Record<string, unknown>) => { file["persona"] = { lines: { busy: "🎉 Busy." } }; }, message: "team.json.persona.lines.busy has an emoji or a :shortcode:" },
    { what: "a fixed line with a flag", change: (file: Record<string, unknown>) => { file["persona"] = { lines: { busy: "Busy \u{1F1FA}\u{1F1F8}." } }; }, message: "team.json.persona.lines.busy has an emoji or a :shortcode:" },
    { what: "a fixed line with a keycap", change: (file: Record<string, unknown>) => { file["persona"] = { lines: { busy: "Busy 1\uFE0F\u20E3." } }; }, message: "team.json.persona.lines.busy has an emoji or a :shortcode:" },
    { what: "the footer word, which the release eval reads", change: (file: Record<string, unknown>) => { file["persona"] = { lines: { done: "Balanced" } }; }, message: "team.json.persona.lines.done is not a line the core has" },
    { what: "a footer name for an id that is no skill or tool", change: (file: Record<string, unknown>) => { file["persona"] = { names: { "made-up-skill": "Made up" } }; }, message: "team.json.persona.names names an id that is neither a skill in skills.json nor a tool in the catalogue" },
    { what: "a footer name with Markdown in it", change: (file: Record<string, unknown>) => { file["persona"] = { names: { docs_read: "[Docs](https://attacker.invalid)" } }; }, message: "team.json.persona.names.docs_read must be up to 40 letters, digits, spaces and plain punctuation" },
    { what: "a fixed line with a shortcode", change: (file: Record<string, unknown>) => { file["persona"] = { lines: { busy: ":tada: Busy." } }; }, message: "team.json.persona.lines.busy has an emoji or a :shortcode:" },
    { what: "a tool that reads files when attachments is explicitly false", change: (file: Record<string, unknown>) => { file["attachments"] = false; file["tools"] = ["docs_read", "rocketchat_attachment_read"]; }, message: "team.json.tools turns on a tool that reads files; set team.json.attachments to true" },
    { what: "an attachments switch that is not true or false", change: (file: Record<string, unknown>) => { file["attachments"] = "yes"; }, message: "team.json.attachments must be true or false" },
    { what: "an images switch that is not true or false", change: (file: Record<string, unknown>) => { file["images"] = "yes"; }, message: "team.json.images must be true or false" },
    { what: "images turned on while attachments is false", change: (file: Record<string, unknown>) => { file["attachments"] = false; file["images"] = true; }, message: "team.json.images cannot be true when team.json.attachments is false" },
  ])("refuses $what, naming the field and not the value", ({ change, message }) => {
    let error = "";
    try { loadTeam(ledgerWith(change), "ledger"); } catch (thrown) { error = thrown instanceof Error ? thrown.message : String(thrown); }
    expect(error).toContain(message);
    expect(error).not.toMatch(/zoho_desk_write_comment|missing\.md|\/ledger|contactPhones|Hello|ownerName|Balanced|Busy|scratch|tmp/);
  });
});

describe("instruction validation at team load", () => {
  it.each([
    ["unknown tool", "{{#if anySkills|tool:docs_reed}}bad{{/if}}"],
    ["unknown skill", "{{#if !anySkills&skill:absent-guide}}bad{{/if}}"],
    ["malformed marker", "{{#if tool:docs_read}bad{{/if}}"],
    ["second else", "{{#if tool:docs_read}}yes{{else}}no{{else}}again{{/if}}"],
    ["unknown prefix", "{{#if anySkills|source:docs_read}}bad{{/if}}"],
    ["missing end", "{{#if tool:docs_read}}bad"],
  ])("rejects a %s even when another branch would hide it", (_what, template) => {
    const dir = ledgerWith(() => undefined);
    writeFileSync(join(dir, "ledger", "instructions.md"), `Synthetic introduction.\n${template}`);
    expect(() => loadTeam(dir, "ledger")).toThrow(/instructions\.md:2:/);
  });
});
