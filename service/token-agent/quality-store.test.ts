import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { LocalSkillSource, Workspace } from "@mastra/core/workspace";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createAgent } from "../agent.ts";
import { loadConfig } from "../config.ts";
import type { ApprovalRequest } from "../run.ts";
import { scriptedModel, type Step } from "../test/fake-model.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { postgresVoteLog, votesSweeper } from "../votes.ts";
import { postgresVoteTriageStore } from "../vote-triage.ts";
import { createEngineMetrics, releaseEngineMetrics, useEngineMetrics } from "./metrics.ts";
import { parseTokenAgent } from "./model.ts";
import type { Turn } from "./presence-types.ts";
import { postgresQualityStore, type QualityRecord, qualityRecorder, qualitySweeper } from "./quality-store.ts";
import { engineAnswer, tokenCapabilities } from "./runner.ts";
import type { RocketChatTransport } from "./transport.ts";

// Boundary tests for daily quality rollups, capability counts across approval pauses, clean skill
// attribution, decoupled vote retention, and non-blocking failure logging (ADR 0078).

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 4 });
const schemas: string[] = [];

afterEach(() => { releaseEngineMetrics(); });
afterAll(async () => {
  if (pool === undefined) return;
  for (const schema of schemas) await pool.query(`drop schema if exists "${schema}" cascade`);
  await pool.end();
});

async function freshSchema(): Promise<string> {
  if (pool === undefined) throw new Error("no test database");
  const schema = `qual_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
  schemas.push(schema);
  await pool.query(`create schema "${schema}"`);
  return schema;
}

function stubTransport(): RocketChatTransport {
  const call = (): RocketChatTransport => new Proxy({} as RocketChatTransport, {
    get: (_t, prop) => prop === "withSignal" ? () => call() : () => Promise.resolve(prop === "send" ? { id: "reply-1" } : undefined),
  });
  return call();
}

const baseEnv = {
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
};

describe("quality rollups and decoupled vote retention", () => {
  it("parses AGENT_CORE_VOTES_RETENTION_DAYS (1..3650) with max(memoryRetentionDays, 90) default", () => {
    expect(loadConfig(baseEnv).votesRetentionDays).toBe(90);
    expect(loadConfig({ ...baseEnv, AGENT_CORE_MEMORY_RETENTION_DAYS: "7" }).votesRetentionDays).toBe(90);
    expect(loadConfig({ ...baseEnv, AGENT_CORE_MEMORY_RETENTION_DAYS: "180" }).votesRetentionDays).toBe(180);
    expect(loadConfig({ ...baseEnv, AGENT_CORE_VOTES_RETENTION_DAYS: "1" }).votesRetentionDays).toBe(1);
    expect(loadConfig({ ...baseEnv, AGENT_CORE_VOTES_RETENTION_DAYS: "3650" }).votesRetentionDays).toBe(3650);
    for (const bad of ["3651", "0", "1e2", "0x20", "abc", "-5"]) {
      expect(() => loadConfig({ ...baseEnv, AGENT_CORE_VOTES_RETENTION_DAYS: bad })).toThrow("AGENT_CORE_VOTES_RETENTION_DAYS");
    }
  });

  it("maps unregistered or malformed capability names to unknown, clamps failures, and drops zero-call entries at recordAnswer", async () => {
    const calls: { text: string; values: readonly unknown[] | undefined }[] = [];
    const store = postgresQualityStore({ query: (text, values) => { calls.push({ text, values }); return Promise.resolve({ rows: [], rowCount: 1 }); } }, "agent_memory");
    await store.recordAnswer({
      agentId: "agent-a", via: "live", outcome: "ok", durationMs: 1200,
      known: { tools: new Set(["docs_search", "connection_crm_lookup"]), skills: new Set(["triage-guide"]) },
      capabilities: [
        { kind: "tool", name: "docs_search", calls: 2, failures: 1 },
        { kind: "skill", name: "triage-guide", calls: 1, failures: 0 },
        { kind: "tool", name: "Not A Valid Tool!", calls: 2, failures: 5 },
        { kind: "tool", name: "unlisted_tool", calls: 1, failures: 0 },
        { kind: "skill", name: "zero-calls", calls: 0, failures: 0 },
      ],
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.values?.slice(2)).toEqual([
      ["tool", "skill", "tool"],
      ["docs_search", "triage-guide", "unknown"],
      [2, 1, 3],
      [1, 0, 2],
    ]);
  });

  it("counts each completed call once across an approval pause and the answer and its duration only on the terminal leg", async () => {
    const metrics = createEngineMetrics();
    useEngineMetrics(metrics);
    const recorded: QualityRecord[] = [];
    const recorder = { record: (entry: QualityRecord) => { recorded.push(entry); }, flush: () => Promise.resolve() };
    const team = tokenTestTeam();
    const record = parseTokenAgent({
      agentId: "agent-a", userId: "bot-a", username: "agent-a", ownerUserId: "owner-1", status: "active", tokenState: "present",
      roomScope: { mode: "channels_and_dm", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] },
      behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 },
    });
    const executed: string[] = [];
    const guarded = createTool({
      id: "connection_guarded_write", description: "synthetic guarded tool", inputSchema: z.object({}), requireApproval: true,
      execute: () => { executed.push("guarded"); return Promise.resolve({ ok: true }); },
    });
    const docsTool = createTool({
      id: "docs_search", description: "synthetic docs tool", inputSchema: z.object({ q: z.string() }),
      execute: () => Promise.resolve({ hits: [] }),
    });
    const dir = mkdtempSync(join(tmpdir(), "quality-skills-"));
    try {
      mkdirSync(join(dir, "skills", "alpha-skill"), { recursive: true });
      writeFileSync(join(dir, "skills", "alpha-skill", "SKILL.md"), "---\nname: alpha-skill\ndescription: Synthetic playbook.\n---\n\nFollow the playbook.\n");
      const workspace = new Workspace({ id: "skills", name: "Pinned skills", skills: ["skills"], skillSource: new LocalSkillSource({ basePath: dir }) });
      await workspace.init();
      // Both legs share workflow storage, so the second, on a fresh Agent, continues the run the first suspended.
      const storage = new InMemoryStore();
      const makeAgent = (steps: Step[]) => createAgent({
        team, model: scriptedModel(steps).model as unknown as MastraModelConfig, storage, workspace,
        tools: () => ({ docs_search: docsTool, connection_guarded_write: guarded }), maxSteps: 8,
      });
      const requests: ApprovalRequest[] = [];
      const desk = {
        forTurn: (turn: Turn) => Promise.resolve({
          runId: "run-carded",
          approvals: {
            paused: (paused: readonly ApprovalRequest[]) => { requests.push(...paused); return Promise.resolve(); },
            ...(turn.resume === undefined ? {} : { resume: { toolCallId: requests[0]!.toolCallId, approved: turn.resume.approved } }),
          },
        }),
      };
      const run = (agent: ReturnType<typeof makeAgent>) => engineAnswer(
        { agent, capabilities: { ...tokenCapabilities(team), tools: ["docs_search"], skills: ["alpha-skill"] }, maxSteps: 8, deadlineMs: 10_000, linkHosts: new Set(), retryDelaysMs: [], log: () => undefined },
        { agent: () => record, transport: stubTransport(), relayAppId: undefined, relay: undefined, working: "Thinking...", onTokenRefused: () => undefined, desk: desk as never, quality: recorder },
      );
      const question = { replyId: "r-carded", roomId: "room-1", threadId: "t-1", question: "save the summary", user: { id: "u-1", username: "user1" } };

      // Leg 1: a skill loads, an unknown skill fails, docs are read, then the guarded call suspends on its card.
      await run(makeAgent([
        { toolCalls: [{ name: "skill", input: { name: "alpha-skill" } }] },
        { toolCalls: [{ name: "skill", input: { name: "no-such-skill" } }] },
        { toolCalls: [{ name: "docs_search", input: { q: "before" } }] },
        { toolCalls: [{ name: "connection_guarded_write", input: {} }] },
      ]))({ via: "live", signal: new AbortController().signal, retry: false, tmid: undefined, acceptedAt: Date.now(), question });
      expect(requests).toHaveLength(1);
      expect(executed).toEqual([]);

      // Leg 2: the same run is approved, the guarded call runs, docs are read again, and the model answers.
      await run(makeAgent([
        { toolCalls: [{ name: "docs_search", input: { q: "after" } }] },
        { text: "Saved the summary." },
      ]))({
        via: "approval", signal: new AbortController().signal, retry: false, tmid: undefined, acceptedAt: Date.now(), question,
        resume: { actionId: "action-1", replyId: "r-carded", approverUserId: "u-1", approved: true },
      });
      expect(executed).toEqual(["guarded"]);

      // The suspended call counts once, on the leg where it produced a result; the answer counts once, at the end.
      expect(recorded).toHaveLength(2);
      expect(recorded[0]).toMatchObject({ via: "live" });
      expect(recorded[0]).not.toHaveProperty("outcome");
      expect(recorded[0]).not.toHaveProperty("durationMs");
      expect(recorded[0]?.capabilities).toEqual([
        { kind: "skill", name: "alpha-skill", calls: 1, failures: 0 },
        { kind: "skill", name: "unknown", calls: 1, failures: 1 },
        { kind: "tool", name: "docs_search", calls: 1, failures: 0 },
      ]);
      expect(recorded[1]).toMatchObject({ via: "approval", outcome: "ok" });
      expect(recorded[1]?.capabilities).toEqual([
        { kind: "tool", name: "connection_guarded_write", calls: 1, failures: 0 },
        { kind: "tool", name: "docs_search", calls: 1, failures: 0 },
      ]);
      const rendered = await metrics.render();
      expect(rendered).toContain('agent_core_answer_duration_seconds_count{via="live",outcome="ok"} 0');
      expect(rendered).toContain('agent_core_answer_duration_seconds_count{via="approval",outcome="ok"} 1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs quality-stats-write-failed with errorClass and errorCode only and never throws when Postgres write fails", async () => {
    const logs: Record<string, unknown>[] = [];
    const failing = qualityRecorder(
      { recordAnswer: () => Promise.reject(Object.assign(new Error("secret-db-detail password=xyz"), { code: "57P01" })) },
      (line) => { logs.push(line); },
    );
    failing.record({ agentId: "agent-a", via: "live", outcome: "ok", durationMs: 2500, capabilities: [], known: { tools: new Set(), skills: new Set() } });
    await failing.flush();
    expect(logs).toEqual([{ event: "quality-stats-write-failed", errorClass: "Error", errorCode: "57P01" }]);
    expect(JSON.stringify(logs)).not.toContain("secret-db-detail");
  });
});

describe.skipIf(pool === undefined)("quality rollups and decoupled vote retention on Postgres", () => {
  it("persists disjoint latency buckets, enforces CHECK constraints, works with zero Mastra memory, and sweeps rollups/triage/votes cleanly", async () => {
    if (pool === undefined || url === undefined) throw new Error("no test database");
    const schema = await freshSchema();
    const store = postgresQualityStore(pool, schema);
    const triage = postgresVoteTriageStore(pool, schema);
    await store.init();
    await triage.init();

    // Verify zero Mastra memory tables exist in this schema (retentionDays=0 resilience).
    const mastra = await pool.query(`select tablename from pg_tables where schemaname = $1 and tablename like 'mastra_%'`, [schema]);
    expect(mastra.rows).toHaveLength(0);

    const today = new Date("2026-12-08T12:00:00Z");
    const oldDay = new Date("2025-01-01T12:00:00Z");
    const known = { tools: new Set(["docs_search"]), skills: new Set(["docs-guide"]) };
    await store.recordAnswer({ agentId: "agent-a", via: "approval", outcome: "ok", durationMs: 3_500, capabilities: [{ kind: "skill", name: "docs-guide", calls: 1, failures: 0 }, { kind: "tool", name: "docs_search", calls: 2, failures: 1 }], known, at: today });
    await store.recordAnswer({ agentId: "agent-a", via: "approval", outcome: "ok", durationMs: 20_000, capabilities: [{ kind: "tool", name: "unlisted", calls: 1, failures: 0 }], known, at: today });
    // A leg paused on an approval card adds its finished calls and no answer.
    await store.recordAnswer({ agentId: "agent-a", via: "live", capabilities: [{ kind: "tool", name: "docs_search", calls: 1, failures: 0 }], known, at: today });
    await store.recordAnswer({ agentId: "agent-a", via: "live", outcome: "failed", durationMs: 130_000, capabilities: [{ kind: "tool", name: "docs_search", calls: 1, failures: 1 }], known, at: oldDay });

    const stats = await pool.query(`select * from "${schema}".token_agent_daily_stats where day = '2026-12-08'`);
    expect(stats.rows).toHaveLength(1);
    expect(stats.rows[0]).toMatchObject({
      agent_id: "agent-a", via: "approval", outcome: "ok", answers: "2", duration_ms_sum: "23500", duration_ms_count: "2",
      b_le_5s: "1", b_5_15s: "0", b_15_30s: "1", b_30_60s: "0", b_60_120s: "0", b_gt_120s: "0",
    });
    const caps = await pool.query(`select kind, name, calls, failures from "${schema}".token_agent_capability_daily where day = '2026-12-08' order by kind, name`);
    expect(caps.rows).toEqual([
      { kind: "skill", name: "docs-guide", calls: "1", failures: "0" },
      { kind: "tool", name: "docs_search", calls: "3", failures: "1" },
      { kind: "tool", name: "unknown", calls: "1", failures: "0" },
    ]);

    // DB CHECK constraints reject mismatched bucket sums and invalid capability slugs.
    await expect(pool.query(`insert into "${schema}".token_agent_daily_stats (agent_id, day, via, outcome, answers, duration_ms_sum, duration_ms_count, b_le_5s) values ('a', '2026-12-08', 'live', 'ok', 1, 100, 2, 1)`)).rejects.toThrow();
    await expect(pool.query(`insert into "${schema}".token_agent_capability_daily (agent_id, day, kind, name, calls, failures) values ('a', '2026-12-08', 'tool', 'Bad Name!', 1, 0)`)).rejects.toThrow();

    // Decoupled votes retention (90d) retains 45-day vote and sweeps 95-day vote; quality sweeper prunes >400d rollups and >97d triage.
    const storage = new PostgresStore({ id: "votes-check", connectionString: url, schemaName: schema, disableInit: true });
    try {
      const votes = await postgresVoteLog(storage.db, schema, () => 90, "agent-a");
      await votes.record({ replyId: "r-keep", roomId: "room-1", threadId: "t-1", vote: "down", userKey: "k1" });
      await votes.record({ replyId: "r-old", roomId: "room-1", threadId: "t-1", vote: "down", userKey: "k2" });
      await pool.query(`update "${schema}".agent_core_votes set voted_at = now() - interval '45 days' where reply_id = 'r-keep'`);
      await pool.query(`update "${schema}".agent_core_votes set voted_at = now() - interval '95 days' where reply_id = 'r-old'`);
      const voteLogs: Record<string, unknown>[] = [];
      const vs = votesSweeper({ votes, retentionDays: () => 90, log: (l) => { voteLogs.push(l); } });
      await vs.stop();
      expect(voteLogs).toEqual([{ event: "votes-swept", deleted: 1, retentionDays: 90 }]);
      const keptVotes = await pool.query(`select reply_id from "${schema}".agent_core_votes`);
      expect(keptVotes.rows).toEqual([{ reply_id: "r-keep" }]);

      await pool.query(`insert into "${schema}".agent_core_vote_triage (agent_id, reply_id, status, triaged_at) values ('agent-a', 'r-old', 'wontfix', now() - interval '100 days'), ('agent-a', 'r-keep', 'open', now())`);
      const sweepLogs: Record<string, unknown>[] = [];
      const qs = qualitySweeper({ store, statsRetentionDays: 400, triageRetentionDays: () => 97, log: (l) => { sweepLogs.push(l); } });
      await qs.stop();
      expect(sweepLogs).toEqual([{ event: "quality-stats-swept", deletedStats: 1, deletedCapabilities: 1, deletedTriage: 1, statsRetentionDays: 400, triageRetentionDays: 97 }]);
    } finally {
      await storage.close();
    }
  });
});
