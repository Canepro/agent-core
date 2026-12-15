import { effectiveSet } from "../capabilities.ts";
// A second service process for memory.test.ts, against the same throwaway
// Postgres. The test kills it with SIGKILL part way, as a crash or an OOM
// kill would, then checks what the next sweep finds.
//
//   run   answers one question in a thread, then starts a second that never
//         ends, so the second run's snapshots stay behind when it dies.
//   sweep deletes idle threads, printing "sweeping" first.

import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { PostgresStore } from "@mastra/pg";
import { createAgent } from "../agent.ts";
import { sweepMemory } from "../memory.ts";
import { answer } from "../run.ts";
import { loadSkills, readPin } from "../skills.ts";
import { loadTeam, teamsDir } from "../team.ts";
import { answerLinkHosts } from "../tools/catalogue.ts";
import { scriptedModel } from "./fake-model.ts";

const [mode = "", schema = "", threadId = "", roomId = ""] = process.argv.slice(2);
const storage = new PostgresStore({ id: "agent-core", connectionString: process.env["AGENT_CORE_TEST_DATABASE_URL"] ?? "", schemaName: schema });
// Initialize the real storage domains this fixture uses; startup covers the full store.
const { memory: memoryDomain, workflows: workflowDomain, threadState: stateDomain, workflowDefinitions } = storage.stores;
storage.stores = { memory: memoryDomain, workflows: workflowDomain, threadState: stateDomain, workflowDefinitions };
await storage.init();

if (mode === "run") {
  const scripted = scriptedModel([{ text: "Synthetic answer one." }]);
  const model = { ...scripted.model, doStream: (options: { prompt: unknown }) => scripted.calls() === 0 ? scripted.model.doStream(options) : new Promise<never>(() => undefined) };
  const skillsDir = join(import.meta.dirname, "skills");
  const { workspace } = await loadSkills(skillsDir, readPin(skillsDir).skills);
  const agent = createAgent({ team: loadTeam(teamsDir, "default-seat"), model: model as unknown as MastraModelConfig, storage, workspace, tools: {}, maxSteps: 3, today: () => "2026-11-05" });
  const deps = { capabilities: effectiveSet({ ...loadTeam(teamsDir, "default-seat"), tools: [], skills: readPin(skillsDir), dependencies: [] }), agent, appUrl: "http://app.invalid/api/apps/public/app-id", secret: "synthetic-shared-value", fetch: () => Promise.resolve(new Response("{}")), maxSteps: 3, deadlineMs: 600_000, log: () => undefined, flushMs: 0, retryDelaysMs: [], linkHosts: answerLinkHosts([], {}) };
  const question = { roomId, threadId, user: { id: "u1", username: "jade" } };
  await answer(deps, { ...question, replyId: "reply1", question: "Synthetic question one?", title: "Synthetic thread" });
  void answer(deps, { ...question, replyId: "reply2", question: "Synthetic question two?" });
  console.log("running");
} else if (mode === "sweep") {
  console.log("sweeping");
  await sweepMemory({ storage, sql: storage.db, schema, retentionDays: 30, turns: new Map(), log: () => undefined });
  console.log("swept");
}
