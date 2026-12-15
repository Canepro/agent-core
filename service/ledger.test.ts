import { randomUUID } from "node:crypto";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type Entry, credentialed, identities, ledgered, ledgerSweeper, postgresLedger, readLedger, systems } from "./ledger.ts";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "./tools/http.ts";
import { RequestContext } from "@mastra/core/request-context";
import { conversationKey } from "./tools/rocketchat.ts";
import { askedBy, askerActor, memoryLedger, testAccess } from "./test/ledger.ts";
import { until } from "./test/until.ts";
import { teamTools } from "./tools/index.ts";
import type { ToolName } from "./tools/catalogue.ts";

// The access ledger (ADR 0047) through the tools as the agent gets them
// (teamTools), against fake Jira, GitHub and app HTTP, and its table on a real,
// throwaway Postgres that AGENT_CORE_TEST_DATABASE_URL names. All ids,
// names and records are synthetic.

const config = {
  appUrl: "http://app.invalid", appSecret: "synthetic-shared-value", github: { repositories: ["RocketChat/Rocket.Chat"] },
  jira: { email: "svc-reader@agents.invalid", apiToken: "synthetic-jira-value", siteUrl: "https://example.atlassian.net", apiUrl: "https://example.atlassian.net" },
};

/** Fake Jira, GitHub and app HTTP: a route answers with this JSON, or the status a number gives; every request is kept. */
function fakeHttp(routes: Record<string, unknown>) {
  const requested: string[] = [];
  const fetchImpl = (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    requested.push(url);
    const key = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (key === undefined) return Promise.resolve(new Response(null, { status: 204 }));
    const body = routes[key];
    return Promise.resolve(typeof body === "number" ? new Response("{}", { status: body }) : Response.json(body));
  };
  return { fetchImpl, requested };
}

const jiraRoutes = {
  "https://example.atlassian.net/rest/api/3/issue/SUP-7": { key: "SUP-7", fields: { summary: "Synthetic summary" } },
};

async function call(routes: Record<string, unknown>, name: ToolName, input: Record<string, unknown>, access = testAccess(), settings: typeof config & { github: { token?: string } } = config, context: Record<string, unknown> = { requestContext: askedBy() }) {
  const http = fakeHttp(routes);
  const tool = teamTools([name], settings, http.fetchImpl, access)[name] as unknown as { execute: (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>> };
  return { result: await tool.execute(input, context), requested: http.requested };
}

describe("the access ledger on the credential path", () => {
  it("includes the connection system and anonymous identity label without secrets", () => {
    expect(systems).toContain("connection");
    expect(identities.connectionAnonymous).toEqual({ system: "connection", label: "anonymous" });
  });

  it("records a Jira issue a tool read, with the asker, the tool and the identity it used", async () => {
    const ledger = memoryLedger();
    await call(jiraRoutes, "jira_read_issue", { key: "sup-7", comments: 0 }, testAccess(ledger));
    expect(ledger.rows).toEqual([expect.objectContaining({ tool: "jira_read_issue", system: "jira", identity: identities.jira.label, recordType: "issue", recordId: "SUP-7", outcome: "ok", userId: "user-asker-1", username: "asker.one", via: "asker" })]);
    expect(JSON.stringify(ledger.rows)).not.toContain("Synthetic summary");
  });

  it("records a call that failed upstream, with its outcome and status and no record", async () => {
    const ledger = memoryLedger();
    const { result } = await call({ "https://example.atlassian.net/rest/api/3/issue/SUP-7": 500 }, "jira_read_issue", { key: "SUP-7", comments: 0 }, testAccess(ledger));
    expect(result).toMatchObject({ status: 500 });
    expect(ledger.rows).toEqual([expect.objectContaining({ tool: "jira_read_issue", system: "jira", recordType: null, recordId: null, outcome: "error", status: 500 })]);
  });

  it("sends no credentialed request for a run with no asker or trigger owner", async () => {
    const ledger = memoryLedger();
    const http = fakeHttp(jiraRoutes);
    const tool = teamTools(["jira_read_issue"], config, http.fetchImpl, testAccess(ledger))["jira_read_issue"] as unknown as { execute: (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>> };
    const refused = await tool.execute({ key: "SUP-7", comments: 0 }, {});
    expect(String(refused["error"])).toContain("no asker or trigger owner");
    expect(http.requested.filter((url) => url.startsWith("https://example.atlassian.net"))).toEqual([]);
    expect(ledger.rows).toEqual([]);
  });

  it("records a trigger's owner when nobody asked", async () => {
    const ledger = memoryLedger();
    const http = fakeHttp(jiraRoutes);
    const tool = teamTools(["jira_read_issue"], config, http.fetchImpl, testAccess(ledger))["jira_read_issue"] as unknown as { execute: (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>> };
    await tool.execute({ key: "SUP-7", comments: 0 }, { requestContext: askedBy({ userId: "user-owner-2", username: "trigger.owner", via: "trigger" }) });
    expect(ledger.rows).toContainEqual(expect.objectContaining({ recordId: "SUP-7", userId: "user-owner-2", username: "trigger.owner", via: "trigger" }));
  });

  it("refuses a credentialed request made outside a tool call, before it is sent", async () => {
    const http = fakeHttp(jiraRoutes);
    const reading = credentialed(identities.jira, http.fetchImpl);
    await expect(reading("https://example.atlassian.net/rest/api/3/issue/SUP-7")).rejects.toThrow("only inside a tool call");
    expect(http.requested.filter((url) => url.startsWith("https://example.atlassian.net"))).toEqual([]);
  });

  it("writes a call that threw, then throws again", async () => {
    const ledger = memoryLedger();
    const http = fakeHttp({ "https://example.atlassian.net/": { ok: true } });
    const reading = credentialed(identities.jira, http.fetchImpl);
    const execute = ledgered("probe", async () => { await reading("https://example.atlassian.net/rest/api/3/issue/SUP-7"); throw new Error("synthetic"); }, ledger, () => askerActor, () => undefined);
    await expect(execute(undefined, undefined)).rejects.toThrow("synthetic");
    expect(ledger.rows).toEqual([expect.objectContaining({ tool: "probe", outcome: "error", recordId: null })]);
  });
});

describe("outcomes the ledger records (review of 365acff)", () => {
  it("records an HTTP failure a tool reports as found: false as an error with its status, and no record", async () => {
    const ledger = memoryLedger();
    const { result } = await call({ "https://raw.githubusercontent.com/": 403 }, "github_read_file", { repository: "RocketChat/Rocket.Chat", path: "README.md" }, testAccess(ledger));
    expect(result).toMatchObject({ found: false, status: 403 });
    expect(ledger.rows).toEqual([expect.objectContaining({ tool: "github_read_file", outcome: "error", status: 403, recordId: null })]);
  });

  it("records a Jira issue that is not there as an error with status 404, and lists no issue as read", async () => {
    const ledger = memoryLedger();
    const { result } = await call({ "https://example.atlassian.net/rest/api/3/issue/SUP-404": 404 }, "jira_read_issue", { key: "SUP-404", comments: 0 }, testAccess(ledger));
    expect(result).toMatchObject({ found: false, key: "SUP-404", status: 404 });
    expect(ledger.rows).toEqual([expect.objectContaining({ tool: "jira_read_issue", outcome: "error", status: 404, recordId: null })]);
  });

  it("records a thrown HTTP error with its status", async () => {
    const ledger = memoryLedger();
    const http = fakeHttp({ "https://example.atlassian.net/": { ok: true } });
    const reading = credentialed(identities.jira, http.fetchImpl);
    const execute = ledgered("probe", async () => { await reading("https://example.atlassian.net/rest/api/3/issue/SUP-7"); throw new HttpError("Jira", 502); }, ledger, () => askerActor, () => undefined);
    await expect(execute(undefined, undefined)).rejects.toThrow("HTTP 502");
    expect(ledger.rows).toEqual([expect.objectContaining({ tool: "probe", outcome: "error", status: 502, recordId: null })]);
  });
});

// Every client that sends a credential goes through the seam: with no asker it sends nothing, and when its rows
// cannot be written its result is withheld. A new client that skips the seam fails one of these.
const githubToken = { ...config, github: { ...config.github, token: "synthetic-github-value" } };
const seamCases: { label: string; name: ToolName; input: Record<string, unknown>; routes: Record<string, unknown>; host: string; settings?: typeof githubToken; content: string }[] = [
  { label: "GitHub with a token", name: "github_read_issue", input: { repository: "RocketChat/Rocket.Chat", number: 7, comments: 0 }, routes: { "https://api.github.com/repos/RocketChat/Rocket.Chat/issues/7": { number: 7, title: "Synthetic issue title", comments: 0 }, "https://api.github.com/": [] }, host: "https://api.github.com", settings: githubToken, content: "Synthetic issue title" },
  { label: "GitHub without a token", name: "github_read_issue", input: { repository: "RocketChat/Rocket.Chat", number: 7, comments: 0 }, routes: { "https://api.github.com/repos/RocketChat/Rocket.Chat/issues/7": { number: 7, title: "Synthetic issue title", comments: 0 }, "https://api.github.com/": [] }, host: "https://api.github.com", content: "Synthetic issue title" },
  { label: "GitHub raw file, anonymous", name: "github_read_file", input: { repository: "RocketChat/Rocket.Chat", path: "README.md" }, routes: { "https://raw.githubusercontent.com/": "Synthetic file line" }, host: "https://raw.githubusercontent.com", content: "Synthetic file line" },
  { label: "Jira", name: "jira_read_issue", input: { key: "SUP-7", comments: 0 }, routes: jiraRoutes, host: "https://example.atlassian.net", content: "Synthetic summary" },
  { label: "the Rocket.Chat app", name: "rocketchat_thread_read", input: {}, routes: { "http://app.invalid/thread": { messages: [{ id: "m1", text: "Synthetic thread text" }] } }, host: "http://app.invalid", content: "Synthetic thread text" },
];

describe.each(seamCases)("the seam for $label", ({ name, input, routes, host, settings, content }) => {
  it("sends nothing for a run with no asker", async () => {
    const ledger = memoryLedger();
    // The room and thread a run has, with no asker and no trigger owner.
    const noAsker = new RequestContext();
    noAsker.set(conversationKey, { roomId: "room1", threadId: "thread1" });
    const { result, requested } = await call(routes, name, input, testAccess(ledger), settings ?? config, { requestContext: noAsker });
    expect(JSON.stringify(result)).toContain("no asker or trigger owner");
    expect(requested.filter((url) => url.startsWith(host))).toEqual([]);
    expect(ledger.rows).toEqual([]);
  });

  it("records the call, and withholds its result when the ledger cannot be written", async () => {
    const ledger = memoryLedger();
    const { result } = await call(routes, name, input, testAccess(ledger), settings ?? config);
    expect(JSON.stringify(result)).toContain(content);
    expect(ledger.rows.length).toBeGreaterThan(0);
    const access = testAccess(memoryLedger({ failing: true }));
    const failed = await call(routes, name, input, access, settings ?? config);
    expect(JSON.stringify(failed.result)).toContain("The access ledger could not record this read");
    expect(JSON.stringify(failed.result)).not.toContain(content);
    expect(access.lines).toContainEqual(expect.objectContaining({ event: "ledger-write-failed", tool: name }));
  });
});

describe("the tool modules", () => {
  it("never call the global fetch: every request goes through a fetch the module was given", () => {
    const dir = join(import.meta.dirname, "tools");
    const offenders = readdirSync(dir).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) => /(?<![.\w$])(?:globalThis\.)?fetch\s*\(/.test(readFileSync(join(dir, file), "utf8")));
    expect(offenders).toEqual([]);
  });
});

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const opened: { storage: PostgresStore; schema: string }[] = [];
afterAll(async () => {
  for (const { storage, schema } of opened) {
    await storage.db.none(`drop schema if exists "${schema}" cascade`);
    await storage.close();
  }
});

async function database() {
  const schema = `ledger_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const storage = new PostgresStore({ id: "agent-core", connectionString: url ?? "", schemaName: schema });
  // These cases create their own SQL tables; no Mastra domain is used.
  storage.stores = {};
  await storage.db.none(`create schema "${schema}"`);
  await storage.init();
  opened.push({ storage, schema });
  return { storage, schema };
}

/** A synthetic row read `daysAgo` days ago. */
const row = (daysAgo: number, recordId: string): Entry => ({ at: new Date(Date.now() - daysAgo * 86_400_000), callId: randomUUID(), tool: "jira_read_issue", system: "jira", identity: identities.jira.label, recordType: "issue", recordId, outcome: "ok", status: null, excluded: 0, userId: "user-asker-1", username: "asker.one", via: "asker", roomId: "room1", threadId: "thread1", runId: null });

/** Waits on the real clock (only setInterval is faked) until the sweeper has logged `count` lines. */
async function logged(lines: Record<string, unknown>[], count: number): Promise<void> {
  await until(() => lines.length >= count, `${String(count)} sweep lines`, 10_000);
}

const recordIds = async (storage: PostgresStore, schema: string) => (await storage.db.manyOrNone<{ record_id: string }>(`select record_id from "${schema}".agent_core_access_ledger order by record_id`)).map((found) => found.record_id);

describe.skipIf(url === undefined)("the access ledger on Postgres", () => {
  it("keeps references only, and the operator's reader finds an issue's row by record, asker and dates", async () => {
    const { storage, schema } = await database();
    const ledger = await postgresLedger(storage.db, schema, 365, "support");
    await call(jiraRoutes, "jira_read_issue", { key: "SUP-7", comments: 0 }, testAccess(ledger));
    const columns = await storage.db.manyOrNone<{ column_name: string }>("select column_name from information_schema.columns where table_schema = $1 and table_name = 'agent_core_access_ledger' order by ordinal_position", [schema]);
    expect(columns.map((column) => column.column_name)).toEqual(["id", "at", "call_id", "tool", "system", "identity", "record_type", "record_id", "outcome", "status", "excluded", "user_id", "username", "via", "room_id", "thread_id", "run_id", "agent_id", "action_id"]);
    const found = await readLedger(storage.db, schema, { record: { system: "jira", type: "issue", id: "SUP-7" }, limit: 50 });
    expect(found).toEqual([expect.objectContaining({ tool: "jira_read_issue", recordId: "SUP-7", username: "asker.one", userId: "user-asker-1", roomId: "room1", threadId: "thread1", runId: "rc-thread1/reply1", outcome: "ok" })]);
    expect(await readLedger(storage.db, schema, { username: "Asker.One", limit: 50 })).toHaveLength(1);
    expect(await readLedger(storage.db, schema, { username: "asker.one", from: new Date(Date.now() + 60_000), limit: 50 })).toEqual([]);
    const all = await storage.db.manyOrNone<Record<string, unknown>>(`select * from "${schema}".agent_core_access_ledger`);
    expect(JSON.stringify(all)).not.toMatch(/Synthetic summary/);
  });

  it("deletes rows older than the retention period and keeps the rest", async () => {
    const { storage, schema } = await database();
    const ledger = await postgresLedger(storage.db, schema, 365, "support");
    await ledger.write([row(366, "SUP-1"), row(364, "SUP-2")]);
    expect(await ledger.sweep()).toBe(1);
    expect((await ledger.find({ username: "asker.one", limit: 10 })).map((entry) => entry.recordId)).toEqual(["SUP-2"]);
  });

  it("sweeps every agent's expired rows as soon as the sweeper starts, keeps newer ones, and logs only the count and the period", async () => {
    const { storage, schema } = await database();
    const first = await postgresLedger(storage.db, schema, 30, "agent-a");
    const second = await postgresLedger(storage.db, schema, 30, "agent-b");
    await first.write([row(31, "SUP-1"), row(29, "SUP-2")]);
    await second.write([row(40, "SUP-3"), row(1, "SUP-4")]);
    const lines: Record<string, unknown>[] = [];
    await ledgerSweeper({ ledger: first, retentionDays: 30, log: (line) => { lines.push(line); } }).stop();
    expect(lines).toEqual([{ event: "ledger-swept", deleted: 2, retentionDays: 30 }]);
    expect(await recordIds(storage, schema)).toEqual(["SUP-2", "SUP-4"]);
  });

  it("starts no second sweep while one runs, and stop() starts none and waits for the running one", async () => {
    const { storage, schema } = await database();
    const ledger = await postgresLedger(storage.db, schema, 30, "agent-a");
    await ledger.write([row(31, "SUP-1"), row(1, "SUP-2")]);
    // Another session holds the table, so the first sweep's delete waits on Postgres's lock.
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await holder.query(`begin; lock table "${schema}".agent_core_access_ledger in access exclusive mode`);
      let sweeps = 0;
      const lines: Record<string, unknown>[] = [];
      const sweeper = ledgerSweeper({ ledger: { sweep: () => { sweeps += 1; return ledger.sweep(); } }, retentionDays: 30, log: (line) => { lines.push(line); } });
      await vi.waitFor(async () => {
        const [blocked] = await storage.db.manyOrNone<{ count: string }>("select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like $1", [`%"${schema}"%`]);
        expect(Number(blocked?.count)).toBe(1);
      }, { timeout: 10_000, interval: 50 });
      vi.advanceTimersByTime(2 * 3_600_000);
      expect(sweeps).toBe(1);
      let stopped = false;
      const stopping = sweeper.stop().then(() => { stopped = true; });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(stopped).toBe(false);
      await holder.query("commit");
      await stopping;
      expect(lines).toEqual([{ event: "ledger-swept", deleted: 1, retentionDays: 30 }]);
      vi.advanceTimersByTime(3_600_000);
      expect(sweeps).toBe(1);
      expect(await recordIds(storage, schema)).toEqual(["SUP-2"]);
    } finally {
      vi.useRealTimers();
      await holder.end();
    }
  });

  it("sweeps again on the hour after a completed sweep, not before, deleting rows that expired since and keeping newer ones", async () => {
    const { storage, schema } = await database();
    const ledger = await postgresLedger(storage.db, schema, 30, "agent-a");
    await ledger.write([row(31, "SUP-1"), row(1, "SUP-2")]);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let sweeps = 0;
      const lines: Record<string, unknown>[] = [];
      const sweeper = ledgerSweeper({ ledger: { sweep: () => { sweeps += 1; return ledger.sweep(); } }, retentionDays: 30, log: (line) => { lines.push(line); } });
      await logged(lines, 1);
      expect(lines).toEqual([{ event: "ledger-swept", deleted: 1, retentionDays: 30 }]);
      await ledger.write([row(40, "SUP-3"), row(2, "SUP-4")]);
      vi.advanceTimersByTime(3_600_000 - 1);
      expect(sweeps).toBe(1);
      vi.advanceTimersByTime(1);
      expect(sweeps).toBe(2);
      await logged(lines, 2);
      expect(lines).toEqual([{ event: "ledger-swept", deleted: 1, retentionDays: 30 }, { event: "ledger-swept", deleted: 1, retentionDays: 30 }]);
      expect(await recordIds(storage, schema)).toEqual(["SUP-2", "SUP-4"]);
      await sweeper.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays scheduled after a failed sweep and sweeps on the next hour once the table is back", async () => {
    const { storage, schema } = await database();
    const ledger = await postgresLedger(storage.db, schema, 30, "agent-a");
    await storage.db.none(`drop table "${schema}".agent_core_access_ledger`);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let sweeps = 0;
      const lines: Record<string, unknown>[] = [];
      const sweeper = ledgerSweeper({ ledger: { sweep: () => { sweeps += 1; return ledger.sweep(); } }, retentionDays: 30, log: (line) => { lines.push(line); } });
      await logged(lines, 1);
      expect(lines).toEqual([{ event: "ledger-sweep-failed", errorClass: "error", errorCode: "42P01" }]);
      // The table comes back, as a start-up of the token host makes it, with an expired row and a newer one.
      const restored = await postgresLedger(storage.db, schema, 30, "agent-a");
      await restored.write([row(31, "SUP-1"), row(1, "SUP-2")]);
      vi.advanceTimersByTime(3_600_000);
      expect(sweeps).toBe(2);
      await logged(lines, 2);
      expect(lines[1]).toEqual({ event: "ledger-swept", deleted: 1, retentionDays: 30 });
      expect(await recordIds(storage, schema)).toEqual(["SUP-2"]);
      await sweeper.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs a failed sweep's class and code, never its message, and does not throw", async () => {
    const { storage, schema } = await database();
    const ledger = await postgresLedger(storage.db, schema, 30, "agent-a");
    await storage.db.none(`drop table "${schema}".agent_core_access_ledger`);
    const lines: Record<string, unknown>[] = [];
    await ledgerSweeper({ ledger, retentionDays: 30, log: (line) => { lines.push(line); } }).stop();
    expect(lines).toEqual([{ event: "ledger-sweep-failed", errorClass: "error", errorCode: "42P01" }]);
  });

  it("indexes the lower-cased username the reader matches, also on a table made before that index", async () => {
    const { storage, schema } = await database();
    // The table and index as 365acff created them.
    await storage.db.none(`create table "${schema}".agent_core_access_ledger (id bigserial primary key, at timestamptz not null default now(), call_id uuid not null, tool text not null, system text not null, identity text not null, record_type text, record_id text, outcome text not null, status integer, excluded integer not null default 0, user_id text not null, username text not null, via text not null, room_id text, thread_id text, run_id text)`);
    await storage.db.none(`create index agent_core_access_ledger_user on "${schema}".agent_core_access_ledger (username, at)`);
    await postgresLedger(storage.db, schema, 365, "support");
    await postgresLedger(storage.db, schema, 365, "support");
    const indexes = await storage.db.manyOrNone<{ indexname: string; indexdef: string }>("select indexname, indexdef from pg_indexes where schemaname = $1", [schema]);
    expect(indexes.filter((index) => index.indexdef.includes("lower(username), at)"))).toHaveLength(1);
    expect(indexes.map((index) => index.indexname)).not.toContain("agent_core_access_ledger_user");
  });

  it("upgrades a 0.9.1 table in place: action_id as its 19th column, an outcome check that allows unknown, and old rows kept", async () => {
    const { storage, schema } = await database();
    await release091(storage, schema);
    await storage.db.none(`insert into "${schema}".agent_core_access_ledger (call_id, tool, system, identity, outcome, user_id, username, via, agent_id) values ($1, 'jira_read_issue', 'jira', 'label', 'ok', 'user-asker-1', 'asker.one', 'asker', 'support')`, [randomUUID()]);
    const ledger = await postgresLedger(storage.db, schema, 365, "support");
    expect(await columnsOf(storage, schema)).toEqual([...release091Columns, "action_id"]);
    expect(await outcomeChecks(storage, schema)).toEqual([{ name: "agent_core_access_ledger_outcome_check", allowsUnknown: true }]);
    // A connector call whose transport ended unsure, linked to its workspace_actions row, reads back with that id.
    const actionId = randomUUID();
    await ledger.write([{ ...row(0, "CAT-1"), outcome: "unknown", actionId }]);
    const found = await readLedger(storage.db, schema, { username: "asker.one", limit: 10 });
    expect(found.map((entry) => [entry.recordId, entry.outcome, entry.actionId]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([["CAT-1", "unknown", actionId], [null, "ok", null]]);
    await expect(storage.db.none(`insert into "${schema}".agent_core_access_ledger (call_id, tool, system, identity, outcome, user_id, username, via, agent_id) values ($1, 't', 'jira', 'l', 'maybe', 'u', 'n', 'asker', 'support')`, [randomUUID()])).rejects.toMatchObject({ code: "23514" });
  });

  it("lets the operator read a 0.9.1 table before the service upgrades it, changing nothing, and still reports a missing table by its code", async () => {
    const { storage, schema } = await database();
    await release091(storage, schema);
    await storage.db.none(`insert into "${schema}".agent_core_access_ledger (call_id, tool, system, identity, record_type, record_id, outcome, user_id, username, via, agent_id) values ($1, 'jira_read_issue', 'jira', 'label', 'issue', 'SUP-9', 'ok', 'user-asker-1', 'asker.one', 'asker', 'support')`, [randomUUID()]);
    const found = await readLedger(storage.db, schema, { username: "asker.one", limit: 10 });
    expect(found.map((entry) => [entry.recordId, entry.outcome, entry.actionId])).toEqual([["SUP-9", "ok", null]]);
    expect(await columnsOf(storage, schema)).toEqual(release091Columns);
    const empty = await database();
    await expect(readLedger(empty.storage.db, empty.schema, { username: "asker.one", limit: 10 })).rejects.toMatchObject({ code: "42P01" });
  });

  it("starts again on an upgraded table without waiting for a reader, and gives up with the lock code on a 0.9.1 table a reader holds", async () => {
    const upgraded = await database(), old = await database();
    await postgresLedger(upgraded.storage.db, upgraded.schema, 365, "support");
    await release091(old.storage, old.schema);
    const reader = new pg.Client({ connectionString: url });
    await reader.connect();
    try {
      // A long reader such as pg_dump holds both tables; only a change to one would wait for it.
      await reader.query("begin");
      await reader.query(`lock table "${upgraded.schema}".agent_core_access_ledger, "${old.schema}".agent_core_access_ledger in access share mode`);
      const restarted = Date.now();
      await postgresLedger(upgraded.storage.db, upgraded.schema, 365, "support");
      expect(Date.now() - restarted).toBeLessThan(2000);
      await expect(postgresLedger(old.storage.db, old.schema, 365, "support")).rejects.toMatchObject({ code: "55P03" });
      // Nothing half done: the old table is as it was, and the next start upgrades it.
      expect(await columnsOf(old.storage, old.schema)).toEqual(release091Columns);
    } finally {
      await reader.query("rollback");
      await reader.end();
    }
    await postgresLedger(old.storage.db, old.schema, 365, "support");
    expect(await outcomeChecks(old.storage, old.schema)).toEqual([{ name: "agent_core_access_ledger_outcome_check", allowsUnknown: true }]);
  });
});

/** The access ledger's columns as release 0.9.1 left them. */
const release091Columns = ["id", "at", "call_id", "tool", "system", "identity", "record_type", "record_id", "outcome", "status", "excluded", "user_id", "username", "via", "room_id", "thread_id", "run_id", "agent_id"];

/** The access ledger's table as release 0.9.1 made it: no action_id, and an outcome check of three values. */
async function release091(storage: PostgresStore, schema: string): Promise<void> {
  await storage.db.none(`create table "${schema}".agent_core_access_ledger (
    id bigserial primary key, at timestamptz not null default now(), call_id uuid not null, tool text not null,
    system text not null, identity text not null, record_type text, record_id text,
    outcome text not null check (outcome in ('ok', 'error', 'refused')), status integer, excluded integer not null default 0,
    user_id text not null, username text not null, via text not null check (via in ('asker', 'trigger')),
    room_id text, thread_id text, run_id text, agent_id text not null default 'support')`);
}

const columnsOf = async (storage: PostgresStore, schema: string): Promise<string[]> =>
  (await storage.db.manyOrNone<{ column_name: string }>("select column_name from information_schema.columns where table_schema = $1 and table_name = 'agent_core_access_ledger' order by ordinal_position", [schema])).map((column) => column.column_name);

const outcomeChecks = async (storage: PostgresStore, schema: string) => (await storage.db.manyOrNone<{ name: string; definition: string }>(
  `select conname as name, pg_get_constraintdef(oid) as definition from pg_constraint where conrelid = '"${schema}".agent_core_access_ledger'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%outcome%'`,
)).map((check) => ({ name: check.name, allowsUnknown: check.definition.includes("'unknown'") }));
