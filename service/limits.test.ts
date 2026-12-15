import { effectiveSet } from "./capabilities.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { PostgresStore } from "@mastra/pg";
import { afterAll, describe, expect, it } from "vitest";
import { createAgent } from "./agent.ts";
import { postgresQuestionLog, type QuestionLimits, userKey } from "./limits.ts";
import { createServer } from "./server.ts";
import { signedHeaders } from "./signing.ts";
import { loadSkills, readPin } from "./skills.ts";
import { scriptedModel } from "./test/fake-model.ts";
import { requestLog } from "./test/request-log.ts";
import { until } from "./test/until.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { answerLinkHosts } from "./tools/catalogue.ts";

// Each person's question limits at the signed route, with the question log on
// a real, throwaway Postgres that AGENT_CORE_TEST_DATABASE_URL names (ADR
// 0039). Each test has its own schema. Two servers with their own connection
// pools on one schema stand for a restart, or for two processes. Without the
// setting the tests are skipped; the gate on the test VPS and in CI sets it.
// All content is synthetic.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const secret = "synthetic-shared-value";
const opened: { storage: PostgresStore; schema: string }[] = [];
afterAll(async () => {
  const dropped = new Set<string>();
  for (const { storage, schema } of opened) {
    if (!dropped.has(schema)) await storage.db.none(`drop schema if exists "${schema}" cascade`);
    dropped.add(schema);
    await storage.close();
  }
});

/** The store's own client on its own pool. Mastra's tables are not needed here, so its init() and their sixty tables are skipped. */
async function connect(schema: string): Promise<PostgresStore> {
  const storage = new PostgresStore({ id: "agent-core", connectionString: url ?? "", schemaName: schema });
  await storage.db.none(`create schema if not exists "${schema}"`);
  opened.push({ storage, schema });
  return storage;
}

/** A new schema, and a way to read and age a person's rows in its question log. */
async function database() {
  const schema = `limits_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const storage = await connect(schema);
  const table = `"${schema}"."agent_core_questions"`;
  return {
    schema,
    storage,
    rows: async (userId: string) => Number((await storage.db.one<{ n: string }>(`select count(*) as n from ${table} where user_key = $1`, [userKey(secret, userId)])).n),
    /** Moves every row of this person this many minutes into the past. */
    age: (userId: string, minutes: number) => storage.db.none(`update ${table} set asked_at = asked_at - make_interval(mins => $1) where user_key = $2`, [minutes, userKey(secret, userId)]),
  };
}

/** One service process on the schema: its own pool, the real question log, a scripted model, and fake app HTTP. */
async function service(schema: string, limits: QuestionLimits, agentId = "support") {
  const storage = await connect(schema);
  const questions = await postgresQuestionLog(storage.db, schema, agentId);
  const answered = new Set<string>();
  const fetchImpl = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const reply = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
    if (reply["done"] === true || reply["error"] !== undefined) answered.add(String(reply["replyId"]));
    return Promise.resolve(new Response("{}"));
  };
  const skillsDir = join(import.meta.dirname, "test", "skills");
  const { workspace } = await loadSkills(skillsDir, readPin(skillsDir).skills);
  const scripted = scriptedModel(Array.from({ length: 50 }, () => ({ text: "Synthetic answer." })));
  const agent = createAgent({ team: loadTeam(teamsDir, "default-seat"), model: scripted.model as unknown as MastraModelConfig, storage: new InMemoryStore(), workspace, tools: {}, maxSteps: 3, today: () => "2026-11-05" });
  const logs: Record<string, unknown>[] = [];
  const app = createServer({ agentId, capabilities: effectiveSet({ ...loadTeam(teamsDir, "default-seat"), tools: [], skills: readPin(skillsDir), dependencies: [] }), agent, appUrl: "http://app.invalid/api/apps/public/app-id", secret, fetch: fetchImpl, maxSteps: 3, deadlineMs: 20_000, log: (line) => { logs.push(line); }, health: {}, flushMs: 0, requests: requestLog(), questions, limits, linkHosts: answerLinkHosts([], {}) });
  /** Sends one signed question and returns the status and body; waits for an accepted question's answer unless told not to. */
  const ask = async (userId: string, wait = true, replyId = randomUUID()) => {
    const body = JSON.stringify({ replyId, roomId: "room1", threadId: randomUUID(), question: "Synthetic question?", user: { id: userId, username: `person-${userId}` } });
    const response = await app.request("/v1/rocketchat/ask", { method: "POST", body, headers: signedHeaders(secret, body) });
    const json = await response.json() as Record<string, unknown>;
    if (wait && response.status === 202) {
      await until(() => answered.has(replyId), "the answer", 10_000);
      // The slot comes back just after the reply is sent.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { status: response.status, body: json };
  };
  return { ask, logs };
}

const limits = (perHour: number, perDay: number, evalUser?: QuestionLimits["evalUser"]): QuestionLimits => ({ slots: 4, user: { running: 2, perHour, perDay }, ...(evalUser === undefined ? {} : { evalUser }) });

describe.skipIf(url === undefined)("question limits on Postgres", () => {
  it("keeps a person's hour across a restart, refuses only that person, and does not count a refused question", async () => {
    const db = await database();
    const before = await service(db.schema, limits(2, 10));
    expect((await before.ask("u1")).status).toBe(202);
    expect((await before.ask("u1")).status).toBe(202);
    // A new process on the same database.
    const after = await service(db.schema, limits(2, 10));
    const refused = await after.ask("u1");
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ error: "limited", reason: "hourly_limit", limit: 2 });
    expect(refused.body["retryAfterSeconds"]).toBeGreaterThan(3500);
    expect(refused.body["retryAfterSeconds"]).toBeLessThanOrEqual(3600);
    expect(after.logs.find((line) => line["event"] === "question-limited")).toMatchObject({ reason: "hourly_limit", limit: 2, userKey: userKey(secret, "u1") });
    expect((await after.ask("u2")).status).toBe(202);
    expect(await db.rows("u1")).toBe(2);
    // An hour on, the two questions have left the hour.
    await db.age("u1", 61);
    expect((await after.ask("u1")).status).toBe(202);
    expect(await db.rows("u1")).toBe(3);
  });

  it("refuses a person over the day, says when the oldest question leaves it, and forgets questions older than a day", async () => {
    const db = await database();
    const svc = await service(db.schema, limits(2, 3));
    expect((await svc.ask("u1")).status).toBe(202);
    expect((await svc.ask("u1")).status).toBe(202);
    await db.age("u1", 120);
    expect((await svc.ask("u1")).status).toBe(202);
    // Three in the day, one in the hour: the day refuses, and the hour would not have.
    const refused = await svc.ask("u1");
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ reason: "daily_limit", limit: 3 });
    // The two oldest are two hours old, so the first frees a question in 22 hours.
    expect(refused.body["retryAfterSeconds"]).toBeGreaterThan(22 * 3600 - 60);
    expect(refused.body["retryAfterSeconds"]).toBeLessThanOrEqual(22 * 3600);
    await db.age("u1", 24 * 60);
    expect((await svc.ask("u1")).status).toBe(202);
    expect(await db.rows("u1")).toBe(1);
  });

  it("tells a person over both the hour and the day the longer wait", async () => {
    const db = await database();
    const svc = await service(db.schema, limits(2, 3));
    expect((await svc.ask("u1")).status).toBe(202);
    // The first question leaves the day in about a minute; the next two keep the hour full for an hour.
    await db.age("u1", 24 * 60 - 1);
    expect((await svc.ask("u1")).status).toBe(202);
    expect((await svc.ask("u1")).status).toBe(202);
    const refused = await svc.ask("u1");
    expect(refused.body).toMatchObject({ reason: "hourly_limit", limit: 2 });
    expect(refused.body["retryAfterSeconds"]).toBeGreaterThan(3500);
  });

  it("refuses a request id it already counted once the request log has forgotten it, without running it again", async () => {
    const db = await database();
    const replyId = randomUUID();
    expect((await (await service(db.schema, limits(20, 100))).ask("u1", true, replyId)).status).toBe(202);
    // A new process has an empty request log, as the real one is after its 15 minutes.
    const later = await service(db.schema, limits(20, 100));
    const again = await later.ask("u1", true, replyId);
    expect(again).toEqual({ status: 409, body: { error: "already answered" } });
    expect(later.logs.some((line) => line["event"] === "answered")).toBe(false);
    expect(await db.rows("u1")).toBe(1);
  });

  it("tells a person whose limit was lowered under their count when enough questions leave for one more", async () => {
    const db = await database();
    const before = await service(db.schema, limits(5, 100));
    for (let n = 0; n < 3; n += 1) expect((await before.ask("u1")).status).toBe(202);
    await db.age("u1", 30);
    for (let n = 0; n < 2; n += 1) expect((await before.ask("u1")).status).toBe(202);
    // Five in the hour and a limit of two: the fourth oldest must leave, and it is one of the two recent ones.
    const refused = await (await service(db.schema, limits(2, 100))).ask("u1");
    expect(refused.body).toMatchObject({ reason: "hourly_limit", limit: 2 });
    expect(refused.body["retryAfterSeconds"]).toBeGreaterThan(3500);
  });

  it("gives up in the database when a lock holds the question log, and logs Postgres's code", async () => {
    const db = await database();
    const svc = await service(db.schema, limits(20, 100));
    expect((await svc.ask("u2")).status).toBe(202);
    await db.age("u2", 25 * 60);
    // Another session holds the old row the clean-up must delete, until the question has its answer.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked = (): void => undefined;
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.storage.db.tx(async (t) => {
      await t.any(`select * from "${db.schema}"."agent_core_questions" for update`);
      locked();
      await held;
    });
    await lockTaken;
    const started = Date.now();
    const asked = await svc.ask("u1");
    release();
    await holder;
    expect(asked.status).toBe(503);
    // Postgres's lock_timeout (55P03) ends it before the service's own 10-second limit would.
    expect(svc.logs).toContainEqual(expect.objectContaining({ event: "question-log-failed", errorCode: "55P03" }));
    expect(Date.now() - started).toBeLessThan(9000);
    expect((await svc.ask("u1")).status).toBe(202);
    expect(await db.rows("u1")).toBe(1);
  });

  it("lets only one of two questions a person sends at the same moment, to two processes, take the last question of their hour", async () => {
    const db = await database();
    const one = await service(db.schema, limits(1, 10));
    const two = await service(db.schema, limits(1, 10));
    for (const userId of ["r1", "r2", "r3", "r4", "r5"]) {
      const results = await Promise.all([one.ask(userId, false), two.ask(userId, false)]);
      expect(results.map((result) => result.status).sort()).toEqual([202, 429]);
      expect(await db.rows(userId)).toBe(1);
    }
  });

  // ADR 0060: one database may later hold several agents; one person's questions to one never use up another's.
  it("counts a person's hour per agent: at the limit with one agent, they may still ask another on the same database", async () => {
    const db = await database();
    const support = await service(db.schema, limits(2, 10), "support");
    const qa = await service(db.schema, limits(2, 10), "qa");
    expect((await support.ask("u1")).status).toBe(202);
    expect((await support.ask("u1")).status).toBe(202);
    expect((await support.ask("u1")).body).toMatchObject({ reason: "hourly_limit", limit: 2 });
    expect((await qa.ask("u1")).status).toBe(202);
    expect((await qa.ask("u1")).status).toBe(202);
    expect((await qa.ask("u1")).body).toMatchObject({ reason: "hourly_limit", limit: 2 });
    expect(await db.rows("u1")).toBe(4);
  });

  it("gives the eval user its own hour and day, and everyone else the shared ones", async () => {
    const db = await database();
    const svc = await service(db.schema, limits(1, 1, { id: "eval-user", perHour: 3, perDay: 10 }));
    for (let n = 0; n < 3; n += 1) expect((await svc.ask("eval-user")).status).toBe(202);
    expect((await svc.ask("eval-user")).body).toMatchObject({ reason: "hourly_limit", limit: 3 });
    expect((await svc.ask("u1")).status).toBe(202);
    expect((await svc.ask("u1")).body).toMatchObject({ reason: "daily_limit", limit: 1 });
  });
});
