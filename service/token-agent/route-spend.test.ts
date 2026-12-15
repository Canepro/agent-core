import { randomUUID } from "node:crypto";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createAgent } from "../agent.ts";
import { type CallGate, gatedModel } from "../model-route.ts";
import { coreLines } from "../persona.ts";
import { answer } from "../run.ts";
import { loadTeam, teamsDir } from "../team.ts";
import { scriptedModel } from "../test/fake-model.ts";
import { ownDatabase, ownPool } from "../test/own-database.ts";
import { countedModel } from "../usage-model.ts";
import { usageRecorder } from "../usage.ts";
import { callRows, chargingUsage, postgresSpend, type SpendHold, type SpendReserve } from "./accounting.ts";

// A model route's own day row in token_agent_spend (R1), with no new table or column: a priced route's dollar cap on
// `_route:<routeId>`, an unmetered route's call cap on `_route_calls:<routeId>` with nothing charged in dollars and
// every provider request taking its own call before it is sent, a local route that holds nothing, and a stale hold
// counted as spent at the next start. The row names are written out here, not built by the code under test. Every
// figure is synthetic.

const url = ownDatabase("route_spend");
const pool = ownPool(url);

const held = (reserved: SpendReserve): SpendHold => {
  if (typeof reserved !== "object") throw new Error(`no hold: ${String(reserved)}`);
  return reserved;
};

async function book(hostBudget: number | undefined) {
  if (pool === undefined) throw new Error("no test database");
  const schema = `route_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await pool.query(`create schema ${schema}`);
  const rows = async () => (await pool.query<{ agent_id: string; spent: string; reserved: string }>(`select agent_id, spent_nano::text as spent, reserved_nano::text as reserved from ${schema}.token_agent_spend order by agent_id collate "C"`)).rows;
  // Takes the table away, so the next reservation fails in Postgres itself, not at a cap.
  const breakTable = async () => { await pool.query(`drop table ${schema}.token_agent_spend`); };
  return { spend: await postgresSpend(pool, schema, hostBudget), rows, again: () => postgresSpend(pool, schema, hostBudget), breakTable };
}

/**
 * One turn of a real Mastra agent whose model takes a tool step and then answers, each provider request behind
 * `gate`. Returns the provider requests made, the delivered reply's failure line and the run's failure category.
 */
async function gatedTurn(gate: CallGate, usage?: ReturnType<typeof usageRecorder>) {
  const team = loadTeam(teamsDir, "default-seat");
  const scripted = scriptedModel([{ toolCalls: [{ name: "lookup", input: {} }] }, { text: "A synthetic answer." }]);
  const lookup = createTool({ id: "lookup", description: "A synthetic read", inputSchema: z.object({}), execute: () => Promise.resolve({ count: 1 }) });
  const gated = gatedModel(scripted.model as unknown as Parameters<typeof countedModel>[0], gate);
  const model = usage === undefined ? gated : countedModel(gated, usage, "answer", "groq/openai/gpt-oss-20b");
  const agent = createAgent({ team, model, storage: new InMemoryStore(), tools: { lookup }, maxSteps: 4 });
  const replies: Record<string, unknown>[] = [];
  const fetch = (_url: string | URL | Request, init?: RequestInit) => {
    replies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
    return Promise.resolve(Response.json({ ok: true }));
  };
  const logs: Record<string, unknown>[] = [];
  await answer({ agent, appUrl: "http://app.invalid", secret: "synthetic-app-value", fetch, maxSteps: 4, deadlineMs: 10_000, log: (line) => { logs.push(line); }, flushMs: 0, retryDelaysMs: [], linkHosts: new Set() }, { replyId: "call-cap", roomId: "room1", threadId: "call-cap", question: "Read the count", user: { id: "user1", username: "jade" } });
  await usage?.flush();
  return { calls: scripted.calls(), error: replies.findLast((reply) => reply["error"] !== undefined)?.["error"], category: logs.find((line) => line["event"] === "failed")?.["category"] };
}

describe.skipIf(url === undefined)("a model route's own day row", () => {
  it("holds and charges a priced route under its own dollar cap beside the agent and host rows", async () => {
    const priced = { id: "groq/openai/gpt-oss-120b", class: "priced" as const, dailyCapNanoUsd: 30 };
    const b = await book(undefined);
    const hold = held(await b.spend.reserve("alpha-agent", undefined, 20, priced));
    // The route's cap refuses a second hold that would pass it, though the agent and host have no budget.
    expect(await b.spend.reserve("beta-agent", undefined, 20, priced)).toBeUndefined();
    await b.spend.charge("alpha-agent", new Date(), 12, priced);
    await hold.release();
    expect(await b.rows()).toEqual([
      { agent_id: "_host", spent: "12", reserved: "0" },
      { agent_id: "_route:groq/openai/gpt-oss-120b", spent: "12", reserved: "0" },
      { agent_id: "alpha-agent", spent: "12", reserved: "0" },
    ]);
  });

  it("counts each of an unmetered route's calls under its call cap, charges no dollars, and counts a stale call at the next start", async () => {
    const unmetered = { id: "groq/openai/gpt-oss-20b", class: "unmetered" as const, dailyCallCap: 3 };
    const b = await book(1_000);
    // A turn's hold only checks that a call fits; each call takes its own.
    const turn = held(await b.spend.reserve("alpha-agent", 1_000, 400, unmetered));
    for (let call = 0; call < 2; call += 1) {
      const pass = await b.spend.reserveCall(unmetered.id, unmetered.dailyCallCap);
      if (pass === undefined) throw new Error("no call");
      await b.spend.charge("alpha-agent", new Date(), 0, unmetered);
      await pass.end();
    }
    await turn.release();
    // A third call taken by a process that stopped before it ended: the day is full, so the next turn is refused.
    expect(await b.spend.reserveCall(unmetered.id, unmetered.dailyCallCap)).toBeDefined();
    expect(await b.spend.reserve("beta-agent", undefined, 400, unmetered)).toBeUndefined();
    expect(await b.spend.reserveCall(unmetered.id, unmetered.dailyCallCap)).toBeUndefined();
    await b.again();
    expect(await b.rows()).toEqual([
      { agent_id: "_host", spent: "0", reserved: "0" },
      { agent_id: "_route_calls:groq/openai/gpt-oss-20b", spent: "3", reserved: "0" },
      { agent_id: "alpha-agent", spent: "0", reserved: "0" },
    ]);
  });

  it("gives back a call refused before it is sent, so it counts as neither spent nor held, and settles a call once", async () => {
    const unmetered = { id: "groq/openai/gpt-oss-20b", class: "unmetered" as const, dailyCallCap: 2 };
    const b = await book(undefined);
    const refused = await b.spend.reserveCall(unmetered.id, unmetered.dailyCallCap);
    if (refused === undefined) throw new Error("no call");
    await refused.release();
    // A second settle of the same call, either way, changes nothing.
    await refused.end();
    await refused.release();
    expect(await b.rows()).toEqual([{ agent_id: "_route_calls:groq/openai/gpt-oss-20b", spent: "0", reserved: "0" }]);
    // The day's whole call cap is still free.
    const passes = await Promise.all([0, 1].map(() => b.spend.reserveCall(unmetered.id, unmetered.dailyCallCap)));
    expect(passes.every((pass) => pass !== undefined)).toBe(true);
    expect(await b.spend.reserveCall(unmetered.id, unmetered.dailyCallCap)).toBeUndefined();
  });

  it("never lets one multi-step turn pass a call cap of 1: the second provider request is refused before it is sent", async () => {
    const unmetered = { id: "groq/openai/gpt-oss-20b", class: "unmetered" as const, dailyCallCap: 1 };
    const b = await book(undefined);
    const usage = usageRecorder(chargingUsage({ write: () => Promise.resolve(), sweep: () => Promise.resolve(0) }, b.spend, "alpha-agent", () => 0, unmetered), () => undefined);
    const turn = held(await b.spend.reserve("alpha-agent", undefined, 400, unmetered));
    const run = await gatedTurn(() => b.spend.reserveCall(unmetered.id, unmetered.dailyCallCap), usage);
    await turn.release();
    // The tool step's request went; the answer step's was refused at the gate, so the provider saw one request only,
    // and the asker reads the day's limit line, not a generic failure.
    expect(run.calls).toBe(1);
    expect(run.category).toBe("spend limit");
    expect(run.error).toBe(coreLines.spendLimit);
    expect(await b.rows()).toEqual([
      { agent_id: "_host", spent: "0", reserved: "0" },
      { agent_id: "_route_calls:groq/openai/gpt-oss-20b", spent: "1", reserved: "0" },
      { agent_id: "alpha-agent", spent: "0", reserved: "0" },
    ]);
    // The route's day is used up: the next turn is refused before it starts.
    expect(await b.spend.reserve("alpha-agent", undefined, 400, unmetered)).toBeUndefined();
  });

  it("fails a turn whose call cannot be taken for a storage fault as unexpected, never as the day's limit", async () => {
    const unmetered = { id: "groq/openai/gpt-oss-20b", class: "unmetered" as const, dailyCallCap: 5 };
    const b = await book(undefined);
    await b.breakTable();
    const run = await gatedTurn(() => b.spend.reserveCall(unmetered.id, unmetered.dailyCallCap));
    expect(run.calls).toBe(0);
    expect(run.category).toBe("unexpected error");
    expect(run.error).not.toBe(coreLines.spendLimit);
  });

  it("lets concurrent calls on one route take no more than its call cap, while a priced route's dollar row stays apart", async () => {
    const unmetered = { id: "groq/openai/gpt-oss-20b", class: "unmetered" as const, dailyCallCap: 3 };
    const priced = { id: "groq/openai/gpt-oss-120b", class: "priced" as const, dailyCapNanoUsd: 1_000 };
    const b = await book(undefined);
    const passes = await Promise.all(Array.from({ length: 8 }, () => b.spend.reserveCall(unmetered.id, unmetered.dailyCallCap)));
    expect(passes.filter((pass) => pass !== undefined)).toHaveLength(3);
    const hold = held(await b.spend.reserve("alpha-agent", undefined, 300, priced));
    await b.spend.charge("alpha-agent", new Date(), 250, priced);
    await hold.release();
    // Two calls still running hold their place; one has ended.
    await passes.find((pass) => pass !== undefined)?.end();
    expect(await b.rows()).toEqual([
      { agent_id: "_host", spent: "250", reserved: "0" },
      { agent_id: "_route:groq/openai/gpt-oss-120b", spent: "250", reserved: "0" },
      { agent_id: "_route_calls:groq/openai/gpt-oss-20b", spent: "1", reserved: "2" },
      { agent_id: "alpha-agent", spent: "250", reserved: "0" },
    ]);
  });

  it("takes each admin route call on its own row and the host's admin row together, or on neither, and leaves file routes alone", async () => {
    const first = { id: "@acme/model-a", class: "unmetered" as const, dailyCallCap: 5, adminDayCalls: 2 };
    const second = { id: "@acme/model-b", class: "priced" as const, dailyCapNanoUsd: 1_000, dailyCallCap: 5, adminDayCalls: 2 };
    const local = { id: "@acme/model-c", class: "local" as const, adminDayCalls: 2 };
    const file = { id: "groq/openai/gpt-oss-20b", class: "unmetered" as const, dailyCallCap: 5 };
    const b = await book(undefined);
    for (const route of [first, second]) await (await b.spend.reserveCalls(callRows(route)))?.end();
    // The host's two admin calls are used up: every admin route refuses, a local one too, before its own row is touched.
    expect(await b.spend.reserveCalls(callRows(first))).toBeUndefined();
    expect(await b.spend.reserveCalls(callRows(local))).toBeUndefined();
    expect(await b.spend.reserve("alpha-agent", undefined, 400, second)).toBeUndefined();
    expect(await b.spend.reserveCalls(callRows(file))).toBeDefined();
    expect(await b.rows()).toEqual([
      { agent_id: "_admin_calls", spent: "2", reserved: "0" },
      { agent_id: "_route_calls:@acme/model-a", spent: "1", reserved: "0" },
      { agent_id: "_route_calls:@acme/model-b", spent: "1", reserved: "0" },
      { agent_id: "_route_calls:groq/openai/gpt-oss-20b", spent: "0", reserved: "1" },
    ]);
  });

  it("holds and charges nothing for a local route", async () => {
    const local = { id: "openai/local-model", class: "local" as const };
    const b = await book(1_000);
    await held(await b.spend.reserve("alpha-agent", 1_000, 400, local)).release();
    await b.spend.charge("alpha-agent", new Date(), 0, local);
    expect(await b.rows()).toEqual([]);
  });
});
