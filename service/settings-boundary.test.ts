import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { RequestContext } from "@mastra/core/request-context";
import { afterAll, describe, expect, it } from "vitest";
import { emptyChoice, fingerprint, type ChoiceLists } from "./contract/choice.ts";
import { createAgent } from "./agent.ts";
import { capabilitiesKey, effectiveSet } from "./capabilities.ts";
import type { Receipt, Receipts } from "./receipts.ts";
import { createServer } from "./server.ts";
import { signedHeaders } from "./signing.ts";
import { loadSkills } from "./skills.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { aboutFacts, selfTools } from "./tools/self.ts";
import { sourceCaches, teamTools } from "./tools/index.ts";
import { loadConfig } from "./config.ts";
import { scriptedModel, type Step } from "./test/fake-model.ts";
import { testAccess } from "./test/ledger.ts";
import { requestLog } from "./test/request-log.ts";
import { openQuestionLog } from "./test/question-log.ts";

const root = mkdtempSync(join(tmpdir(), "agent-core-settings-"));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });
for (const [name, marker] of [["on-guide", "visible-heron"], ["off-guide", "withheld-otter"], ["extra-guide", "optional-ibis"]] as const) {
  const path = join(root, "skills", name, "references");
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "..", "SKILL.md"), `---\nname: ${name}\ndescription: A synthetic guide.\n---\n${marker} instructions\n`);
  writeFileSync(join(path, "guide.md"), `${marker} reference`);
}
const secret = "synthetic-shared-value";
const snapshot = (changes: Partial<ChoiceLists> = {}) => { const lists = { ...emptyChoice, ...changes }; return { ...lists, fingerprint: fingerprint(lists), observedAt: "2026-11-16T00:00:00.000Z" }; };
const first = { replyId: "reply-one", threadId: "thread-one", roomId: "room-one", question: "A synthetic question", user: { id: "user-one", username: "asker.one" } };

async function service(steps: Step[], brokenReceipt = false, receiptGate: Promise<unknown> = Promise.resolve(), options: { sources?: boolean; scripts?: Record<string, Step[]> } = {}) {
  const original = loadTeam(teamsDir, "default-seat");
  const team = { ...original, agent: { ...original.agent, id: "qa" }, tools: original.tools.filter((id) => id.startsWith("docs_")), skills: { repository: "synthetic/skills", commit: "a".repeat(40), skills: ["on-guide", "off-guide"], available: ["extra-guide"] }, dependencies: [] };
  const config = loadConfig({ AGENT_CORE_TEAM: "qa", AGENT_CORE_DATABASE_URL: "postgres://synthetic.invalid/unused", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_ROCKETCHAT_APP_SECRET: secret, AGENT_CORE_OPENROUTER_API_KEY: "synthetic" });
  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>) => { logs.push(line); };
  const captured = new Map<string, { prompts: unknown[]; tools: unknown[] }>();
  const scope = new AsyncLocalStorage<string>();
  const upstream = new Map<string, number>();
  const count = (key: string) => { upstream.set(key, (upstream.get(key) ?? 0) + 1); };
  const rows = new Map<string, Receipt>();
  const receipts: Receipts = {
    async write(input) { if (brokenReceipt) throw new Error("synthetic failure"); await receiptGate; rows.set(input.replyId, { ...input, at: "2026-11-16T01:00:00.000Z", firstUsedAt: "2026-11-16T01:00:00.000Z" }); },
    find: (id) => Promise.resolve(rows.get(id)), firstUsed: () => Promise.resolve(undefined), sweep: () => Promise.resolve(0),
  };
  const scripted = scriptedModel(steps);
  const scripts = new Map(Object.entries(options.scripts ?? {}).map(([id, steps]) => [id, scriptedModel(steps)]));
  const replies: Record<string, unknown>[] = [];
  const waiters = new Map<string, () => void>();
  let sourceReads = 0;
  const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (options.sources === true && url === "https://docs.rocket.chat/llms.txt") {
      count("docs");
      return Promise.resolve(new Response("- [Synthetic page](https://docs.rocket.chat/docs/synthetic.md): Synthetic guide."));
    }
    if (url !== "http://app.invalid/reply") { sourceReads += 1; throw new Error("unexpected external read"); }
    const reply = JSON.parse(typeof init?.body === "string" ? init.body : "") as Record<string, unknown>;
    replies.push(reply);
    if (reply["done"] === true || reply["error"] !== undefined) waiters.get(String(reply["replyId"]))?.();
    return Promise.resolve(Response.json({ ok: true }));
  };
  const doStream = scripted.model.doStream.bind(scripted.model);
  scripted.model.doStream = (options) => {
    const replyId = scope.getStore();
    if (replyId === undefined) throw new Error("model call lost its signed question scope");
    expect(rows.has(replyId)).toBe(true);
    const calls = captured.get(replyId) ?? { prompts: [], tools: [] };
    captured.set(replyId, calls);
    calls.prompts.push(options.prompt); calls.tools.push(options.tools);
    return scripts.get(replyId)?.model.doStream(options) ?? doStream(options);
  };
  const caches = sourceCaches(fetchImpl);
  const { workspace } = await loadSkills(root, ["on-guide", "off-guide", "extra-guide"], log);
  const agent = createAgent({ team, log, model: scripted.model as unknown as MastraModelConfig, storage: new InMemoryStore(), workspace, maxSteps: 12, tools: (set) => ({ ...teamTools(set.tools, config, fetchImpl, testAccess(), caches), ...selfTools(aboutFacts({ team, config, versions: {}, changelog: undefined, capabilities: set })) }) });
  const app = createServer({ agentId: team.agent.id, agent, appUrl: "http://app.invalid", secret, fetch: fetchImpl, maxSteps: 12, deadlineMs: 10_000, flushMs: 0, retryDelaysMs: [], log, health: { team: "qa" }, requests: requestLog(), questions: openQuestionLog(), linkHosts: new Set(), selection: { team, receipts, release: "synthetic-release" } });
  const post = (path: string, body: Record<string, unknown>) => { const content = JSON.stringify(body); return scope.run(String(body["replyId"]), () => app.request(path, { method: "POST", body: content, headers: signedHeaders(secret, content) })); };
  const finished = (id = first.replyId) => new Promise<void>((resolve) => { waiters.set(id, resolve); });
  return { ...scripted, agent, post, finished, rows, replies, workspace, team, captured, logs, upstream, sourceReads: () => sourceReads };
}

describe("settings at the signed question boundary", () => {
  it("omits an off tool from every model request and denies activation, search and direct file reads of an off skill", async () => {
    const svc = await service([
      { toolCalls: [{ name: "skill", input: { name: "off-guide" } }] },
      { toolCalls: [{ name: "skill_read", input: { skillName: "off-guide", path: "references/guide.md" } }] },
      { toolCalls: [{ name: "skill_read", input: { skillName: "skills/off-guide", path: "SKILL.md" } }] },
      { toolCalls: [{ name: "skill_search", input: { query: "reference", skillNames: ["off-guide"] } }] },
      { toolCalls: [{ name: "skill_read", input: { skillName: "on-guide", path: "references/guide.md" } }] },
      { text: "Synthetic answer." },
    ]);
    const choice = snapshot({ toolsOff: ["docs_read"], skillsOff: ["off-guide"] });
    const done = svc.finished();
    expect((await svc.post("/v2/rocketchat/ask", { ...first, choice })).status).toBe(202);
    await done;
    expect(svc.calls()).toBe(6);
    expect(svc.sourceReads()).toBe(0);
    expect(JSON.stringify(svc.tools)).toContain("docs_search");
    expect(JSON.stringify(svc.tools)).not.toContain("docs_read");
    const prompts = JSON.stringify(svc.prompts);
    expect(prompts).toContain("visible-heron reference");
    expect(prompts).not.toMatch(/withheld-otter|optional-ibis/);
    const requestContext = new RequestContext();
    requestContext.set(capabilitiesKey, effectiveSet(svc.team, choice));
    const scoped = await svc.workspace.skills?.getScoped?.({ requestContext });
    expect((await scoped?.list())?.map((skill) => skill.name)).toEqual(["on-guide"]);
    expect(await scoped?.get("off-guide")).toBeNull();
    expect(await scoped?.get("skills/off-guide")).toBeNull();
    expect(await scoped?.getReference("off-guide", "references/guide.md")).toBeNull();
    expect(await scoped?.search("withheld-otter")).toEqual([]);
    expect(await scoped?.getReference("on-guide", "references/guide.md")).toBe("visible-heron reference");
    const receipt = svc.rows.get(first.replyId);
    expect(receipt).toMatchObject({ release: "synthetic-release", skillsCommit: "a".repeat(40), effective: { tools: ["docs_search"], skills: ["on-guide"], choice } });
  });

  it("executes no source read when a model emits an inactive tool call anyway", async () => {
    const svc = await service([{ toolCalls: [{ name: "docs_read", input: { url: "https://docs.rocket.chat/docs/synthetic" } }] }, { text: "That tool is off." }]);
    const done = svc.finished();
    expect((await svc.post("/v2/rocketchat/ask", { ...first, choice: snapshot({ toolsOff: ["docs_read"] }) })).status).toBe(202);
    await done;
    expect(svc.sourceReads()).toBe(0);
    expect(JSON.stringify(svc.tools)).not.toContain("docs_read");
    expect(svc.replies.some((reply) => reply["done"] === true || reply["error"] !== undefined)).toBe(true);
  });

  it("keeps simultaneous questions isolated, and lets a selected available-only skill be discovered and read", async () => {
    const svc = await service([], false, Promise.resolve(), { scripts: { "reply-one": [{ text: "First." }], "reply-two": [{ toolCalls: [{ name: "skill", input: { name: "extra-guide" } }] }, { text: "Second." }] } });
    const done = svc.finished(), other = svc.finished("reply-two");
    await Promise.all([
      svc.post("/v2/rocketchat/ask", { ...first, choice: snapshot({ toolsOff: ["docs_read"] }) }),
      svc.post("/v2/rocketchat/ask", { ...first, replyId: "reply-two", threadId: "thread-two", choice: snapshot({ extraSkills: ["extra-guide"] }) }),
    ]);
    await Promise.all([done, other]);
    expect(svc.rows.get(first.replyId)?.effective.tools).not.toContain("docs_read");
    expect(svc.rows.get("reply-two")?.effective.tools).toContain("docs_read");
    const restricted = svc.captured.get(first.replyId), open = svc.captured.get("reply-two");
    expect(restricted?.prompts).toHaveLength(1);
    expect(open?.prompts).toHaveLength(2);
    expect(JSON.stringify(restricted?.prompts)).not.toContain("optional-ibis");
    expect(JSON.stringify(restricted?.prompts)).not.toContain("extra-guide");
    expect(JSON.stringify(open?.prompts)).toContain("optional-ibis instructions");
    expect(JSON.stringify(restricted?.tools)).not.toContain("docs_read");
    expect(JSON.stringify(open?.tools)).toContain("docs_read");
    expect(svc.logs).not.toContainEqual({ event: "capability-context-missing" });
  });

  it("cannot reactivate or read a previously active skill after the same thread switches it off", async () => {
    const svc = await service([
      { toolCalls: [{ name: "skill", input: { name: "on-guide" } }] }, { text: "Activated." },
      { toolCalls: [{ name: "skill", input: { name: "on-guide" } }] },
      { toolCalls: [{ name: "skill_read", input: { skillName: "on-guide", path: "references/guide.md" } }] }, { text: "Unavailable." },
    ]);
    let done = svc.finished();
    await svc.post("/v2/rocketchat/ask", { ...first, choice: snapshot() }); await done;
    expect(JSON.stringify(svc.captured.get(first.replyId)?.prompts)).toContain("visible-heron instructions");
    done = svc.finished("follow-up");
    await svc.post("/v2/rocketchat/ask", { ...first, replyId: "follow-up", choice: snapshot({ skillsOff: ["on-guide"] }) }); await done;
    const followUp = svc.captured.get("follow-up")?.prompts;
    const messages = followUp?.at(-1) as { role: string; content: { toolName: string; output: unknown }[] }[];
    const results = messages.filter((message) => message.role === "tool").flatMap((message) => message.content);
    const activation = results.findLast((result) => result.toolName === "skill");
    const read = results.findLast((result) => result.toolName === "skill_read");
    expect(activation).toBeDefined();
    expect(read).toBeDefined();
    expect(JSON.stringify(activation)).not.toContain("visible-heron instructions");
    expect(JSON.stringify(activation)).toMatch(/not found|not available|not in/i);
    expect(JSON.stringify(read)).not.toContain("visible-heron reference");
    expect(JSON.stringify(followUp)).not.toContain("visible-heron reference");
    expect(svc.calls()).toBe(5);
    expect(svc.logs).not.toContainEqual({ event: "capability-context-missing" });
  });

  it("refuses a reference from an enabled skill into a disabled sibling's files", async () => {
    const svc = await service([
      { toolCalls: [{ name: "skill", input: { name: "on-guide" } }] },
      { toolCalls: [{ name: "skill_read", input: { skillName: "on-guide", path: "../off-guide/references/guide.md" } }] }, { text: "Refused." },
    ]);
    const done = svc.finished();
    await svc.post("/v2/rocketchat/ask", { ...first, choice: snapshot({ skillsOff: ["off-guide"] }) }); await done;
    expect(svc.calls()).toBe(3);
    const prompts = JSON.stringify(svc.prompts);
    expect(prompts).not.toContain("withheld-otter");
    expect(prompts).toMatch(/outside|traversal|not found|invalid|not allowed/i);
  });

  it("fails closed and logs when native tool or skill resolution has no run context", async () => {
    const svc = await service([]);
    const tools = await svc.agent.listTools({ requestContext: new RequestContext() });
    expect(Object.keys(tools)).toEqual(["about_me"]);
    const scoped = await svc.workspace.skills?.getScoped?.({ requestContext: new RequestContext() });
    expect(await scoped?.list()).toEqual([]);
    expect(await scoped?.get("on-guide")).toBeNull();
    expect(svc.logs.filter((line) => line["event"] === "capability-context-missing").length).toBeGreaterThanOrEqual(2);
  });

  it("shares docs indexes across repeated and simultaneous signed questions", async () => {
    const steps: Step[] = [
      { toolCalls: [{ name: "docs_search", input: { query: "synthetic", sources: ["docs"] } }] }, { text: "Read." },
    ];
    const ids = ["a", "b", "c", "d"];
    const svc = await service([], false, Promise.resolve(), { sources: true, scripts: Object.fromEntries(ids.map((id) => [id, steps])) });
    const ask = async (id: string) => {
      const done = svc.finished(id);
      expect((await svc.post("/v2/rocketchat/ask", { ...first, replyId: id, threadId: id, user: { id, username: id }, choice: snapshot() })).status).toBe(202);
      await done;
    };
    await Promise.all([ask("a"), ask("b")]);
    await ask("c"); await ask("d");
    expect(svc.upstream.get("docs")).toBe(1);
  });

  it("runs with only about_me when everything is off and describes this run's limits", async () => {
    const svc = await service([{ toolCalls: [{ name: "about_me", input: {} }] }, { text: "Those capabilities are off." }]);
    const done = svc.finished();
    await svc.post("/v2/rocketchat/ask", { ...first, choice: snapshot({ toolsOff: svc.team.tools, skillsOff: svc.team.skills.skills }) });
    await done;
    const tools = svc.tools[0] as { name: string }[];
    expect(tools.map((tool) => tool.name)).toEqual(["about_me"]);
    expect(JSON.stringify(svc.prompts)).toContain('"tools":[]');
  });

  it("refuses startup when an approved available-only skill was not copied into the image", async () => {
    await expect(loadSkills(root, ["on-guide", "off-guide", "extra-guide", "absent-guide"])).rejects.toThrow("skills not discovered");
  });

  it("waits for the receipt acknowledgement before accepting or starting model work", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const svc = await service([{ text: "Recorded first." }], false, gate);
    const done = svc.finished();
    let accepted = false;
    const sending = Promise.resolve(svc.post("/v2/rocketchat/ask", { ...first, choice: snapshot() })).then((response) => { accepted = true; return response; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(accepted).toBe(false);
    expect(svc.calls()).toBe(0);
    expect(svc.rows.size).toBe(0);
    release();
    expect((await sending).status).toBe(202);
    await done;
    expect(svc.calls()).toBe(1);
    expect(svc.rows.size).toBe(1);
  });

  it("refuses before any model work if its receipt cannot be written", async () => {
    const svc = await service([{ text: "Must never run." }], true);
    expect((await svc.post("/v2/rocketchat/ask", { ...first, choice: snapshot() })).status).toBe(503);
    expect(svc.calls()).toBe(0);
    expect(svc.rows.size).toBe(0);
    expect(svc.replies).toEqual([]);
  });

  it.each([undefined, {}, { ...snapshot(), fingerprint: "f".repeat(64) }, { ...snapshot(), toolsOff: ["../escape"] }])("refuses a missing or malformed choice without model work: %j", async (choice) => {
    const svc = await service([]);
    expect((await svc.post("/v2/rocketchat/ask", { ...first, choice })).status).toBe(400);
    expect(svc.calls()).toBe(0);
    expect(svc.rows.size).toBe(0);
  });

  it("computes signed status from its snapshot without history writes, and runs a legacy ask on defaults", async () => {
    const svc = await service([{ text: "Legacy answer." }]);
    const choice = snapshot({ toolsOff: ["docs_read", "new_tool"] });
    const response = await svc.post("/v2/rocketchat/status", { status: true, choice });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ warnings: [], capabilities: { protocol: 2, fingerprint: choice.fingerprint, tools: ["docs_search"], dropped: ["new_tool"], firstUsedAt: null } });
    expect(svc.rows.size).toBe(0);
    expect(svc.calls()).toBe(0);
    const done = svc.finished();
    expect((await svc.post("/v1/rocketchat/ask", first)).status).toBe(202);
    await done;
    expect(svc.rows.get(first.replyId)?.effective).toMatchObject({ mode: "legacy", tools: ["docs_search", "docs_read"] });
  });
});

// The v2 routes accept both the deployed unnamed app and the next named app.
describe("the agent a signed v2 request names", () => {
  it("answers a status read and a question for this engine's agent, and refuses another agent's before claiming anything", async () => {
    const svc = await service([{ text: "Synthetic answer." }]);
    const choice = snapshot();
    const status = await svc.post("/v2/rocketchat/status", { status: true, choice, agentId: "qa" });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ agentId: "qa", contractVersion: "1.0.0" });
    const unnamed = await svc.post("/v2/rocketchat/status", { status: true, choice });
    expect(await unnamed.json()).toMatchObject({ agentId: "qa", contractVersion: "1.0.0" });
    const invalid = await svc.post("/v2/rocketchat/ask", { ...first, choice, question: "" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ contractVersion: "1.0.0", issues: ["question"] });

    const other = await svc.post("/v2/rocketchat/ask", { ...first, choice, agentId: "support" });
    expect(other.status).toBe(403);
    expect(await other.json()).toEqual({ error: "wrong agent", agentId: "qa" });
    expect((await svc.post("/v2/rocketchat/status", { status: true, choice, agentId: "support" })).status).toBe(403);
    expect(svc.logs).toContainEqual({ event: "agent-refused", route: "ask", replyId: first.replyId, roomId: first.roomId, threadId: first.threadId, agentId: "qa", namedAgentId: "support" });
    expect(svc.logs).toContainEqual({ event: "agent-refused", route: "status", agentId: "qa", namedAgentId: "support" });
    expect(svc.calls()).toBe(0);
    expect(svc.rows.size).toBe(0);

    // Nothing was claimed: the same reply id, sent for this engine's agent, runs.
    const done = svc.finished();
    expect((await svc.post("/v2/rocketchat/ask", { ...first, choice, agentId: "qa" })).status).toBe(202);
    await done;
    expect(svc.calls()).toBe(1);
  });
});
