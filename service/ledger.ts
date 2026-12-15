import { isPlainName } from "./sql-name.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { classifyError } from "./failures.ts";
import { addAgentColumn, alterBriefly } from "./agent-id.ts";
import { asRecord, type Fetch, HttpError } from "./tools/http.ts";

// The access ledger (ADR 0047): who asked, which tool ran, which records it
// read and which of the service's credentials it used, in the service's own
// Postgres. It holds references, never content.
//
// It is written on the credential path. Every client that sends a
// credential to Jira, GitHub, a connector, web search or the Rocket.Chat app
// sends it through `credentialed`, which refuses a request outside a tool
// call's access scope and records which identity the call used. teamTools
// opens that scope around every tool call (`ledgered`), and writes the
// call's rows before its result reaches the model. When the write fails, the
// result is withheld: no record leaves the service without its row.

export const systems = ["jira", "github", "rocketchat", "connection", "web-search"] as const;
export type System = typeof systems[number];

/** One of the service's credentials, by a label that names it; never its value. */
export interface Identity { system: System; label: string }

/**
 * The service's credentials as the ledger names them. Each deployment runs
 * one team with its own settings, so the setting group names the credential
 * exactly; no value is ever part of a label.
 */
export const identities = {
  jira: { system: "jira", label: "Jira account (AGENT_CORE_JIRA_EMAIL and AGENT_CORE_JIRA_API_TOKEN)" },
  githubToken: { system: "github", label: "GitHub token (AGENT_CORE_GITHUB_TOKEN)" },
  githubAnonymous: { system: "github", label: "GitHub without a token" },
  rocketChatApp: { system: "rocketchat", label: "Rocket.Chat app shared secret (AGENT_CORE_ROCKETCHAT_APP_SECRET)" },
  connectionAnonymous: { system: "connection", label: "anonymous" },
  webSearchBrave: { system: "web-search", label: "Brave Search API key (web.apiKeyFile / AGENT_CORE_WEB_BRAVE_API_KEY)" },
  webSearchTavily: { system: "web-search", label: "Tavily Search API key (web.apiKeyFile / AGENT_CORE_WEB_TAVILY_API_KEY)" },
} as const satisfies Record<string, Identity>;

/**
 * A record a tool read: its system, its type and the id people use for it,
 * such as a ticket number or an issue key. A lookup that failed carries the
 * HTTP status it failed with, and its row says `error`, not read.
 */
export interface Reference { system: System; type: string; id: string; failed?: { status: number | null } }

/**
 * Who a tool call ran for: the asker, or for a run nobody asked in, such as
 * a trigger, the person who set it up (ADR 0034). Without one, no
 * credential is used.
 */
export interface Actor { userId: string; username: string; via: "asker" | "trigger"; roomId?: string | undefined; threadId?: string | undefined; runId?: string | undefined }

/** `unknown` is a connector call whose transport ended without saying whether the receiver acted (ADR 0072). */
export type Outcome = "ok" | "error" | "refused" | "unknown";

/** One row: one record a call read, or the call itself when it read none. */
export interface Entry {
  at: Date;
  callId: string;
  tool: string;
  system: string;
  identity: string;
  recordType: string | null;
  recordId: string | null;
  outcome: Outcome;
  status: number | null;
  /** Records of excluded accounts the call refused or left out (ADR 0040); they are never listed as read. */
  excluded: number;
  userId: string;
  username: string;
  via: Actor["via"];
  roomId: string | null;
  threadId: string | null;
  runId: string | null;
  /** The workspace_actions row of a connector call that may act (ADR 0072), when there is one. */
  actionId?: string | null | undefined;
}

export interface Query {
  /** A record, as system:id or system:type:id. Accepts historical system names too. */
  record?: { system: string; type?: string | undefined; id: string } | undefined;
  username?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  limit: number;
}

export interface Ledger {
  /** Writes one call's rows in one statement; throws when they were not written. */
  write(entries: readonly Entry[]): Promise<void>;
  /** Rows matching the query, newest first. */
  find(query: Query): Promise<Entry[]>;
  /** Deletes rows older than the retention period; returns how many. */
  sweep(): Promise<number>;
}

interface Scope { tool: string; actor: Actor | undefined; used: Map<System, string>; read: Reference[] }
const scopes = new AsyncLocalStorage<Scope>();
export const currentLedgerTool = () => scopes.getStore()?.tool;


/** A credential used outside a tool call's access scope, or with no asker: the request is never sent. */
export class LedgerRefusal extends Error {}

/**
 * The fetch a client sends its credential through. It sends nothing outside
 * a tool call's access scope or without an actor, and marks the identity as
 * used, so the call writes a row even when it reads no record.
 */
export function credentialed(identity: Identity, fetchImpl: Fetch): Fetch {
  return async (input, init) => {
    useIdentity(identity);
    return fetchImpl(input, init);
  };
}

export function useIdentity(identity: Identity): void {
  const scope = scopes.getStore();
  if (scope === undefined) throw new LedgerRefusal(`${identity.label} is used only inside a tool call, which the access ledger records`);
  if (scope.actor === undefined) throw new LedgerRefusal("This run has no asker or trigger owner for the access ledger, so no source can be read");
  scope.used.set(identity.system, identity.label);
}

/** Notes records the current tool call read and returns; a tool notes only what passed the excluded list. */
export function noteRead(system: System, type: string, ids: readonly (string | undefined)[]): void {
  const scope = scopes.getStore();
  if (scope === undefined) return;
  for (const id of ids) if (id !== undefined && id !== "") scope.read.push({ system, type, id });
}

/**
 * A call's outcome: `error` when it threw, when its result has an error, or
 * when its result carries an HTTP status of 400 or more, such as a 404 a
 * tool answers as found: false; `refused` for an excluded account.
 */
export function outcomeOf(result: unknown, thrown: unknown): { outcome: Outcome; status: number | null } {
  if (thrown !== undefined) return { outcome: "error", status: thrown instanceof HttpError ? thrown.status : null };
  const record = asRecord(result);
  const status = typeof record["status"] === "number" ? record["status"] : null;
  return { outcome: record["error"] === undefined && (status === null || status < 400) ? "ok" : "error", status };
}

/** The rows of one call: one per distinct record read, and one for each identity used that read none. */
function entriesOf(scope: Scope, tool: string, result: unknown, thrown: unknown, at = new Date()): Entry[] {
  const actor = scope.actor;
  if (actor === undefined || scope.used.size === 0) return [];
  const { outcome, status } = outcomeOf(result, thrown);
  const base = { at, callId: randomUUID(), tool, outcome, status, excluded: 0, userId: actor.userId, username: actor.username, via: actor.via, roomId: actor.roomId ?? null, threadId: actor.threadId ?? null, runId: actor.runId ?? null };
  const seen = new Set<string>();
  const rows: Entry[] = [];
  for (const reference of scope.read) {
    const key = JSON.stringify([reference.system, reference.type, reference.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    const failed = reference.failed === undefined ? {} : { outcome: "error" as const, status: reference.failed.status };
    rows.push({ ...base, ...failed, system: reference.system, identity: scope.used.get(reference.system) ?? "none", recordType: reference.type, recordId: reference.id });
  }
  for (const [system, identity] of scope.used) {
    if (!rows.some((row) => row.system === system)) rows.push({ ...base, system, identity, recordType: null, recordId: null });
  }
  return rows;
}

/** What the model reads instead of a result whose rows could not be written. */
export const withheldByLedger = { error: "The access ledger could not record this read, so its result is withheld. Say the source could not be read right now." };

/**
 * A tool's execute inside an access scope for `actor`. When the call used a
 * credential, its rows are written before the result is returned; a failed
 * write is logged and the result withheld. A call that threw still writes
 * its rows and then throws again.
 */
export function ledgered<I, C>(tool: string, execute: (input: I, context: C) => Promise<unknown>, ledger: Pick<Ledger, "write">, actorOf: (context: C) => Actor | undefined, log: (line: Record<string, unknown>) => void): (input: I, context: C) => Promise<unknown> {
  return async (input, context) => {
    const scope: Scope = { tool, actor: actorOf(context), used: new Map(), read: [] };
    let result: unknown;
    let failure: { error: unknown } | undefined;
    try {
      result = await scopes.run(scope, () => execute(input, context));
    } catch (error) {
      failure = { error };
    }
    const rows = entriesOf(scope, tool, result, failure?.error);
    if (rows.length > 0) {
      try {
        await ledger.write(rows);
      } catch (error) {
        log({ event: "ledger-write-failed", tool, rows: rows.length, ...classifyError(error).log });
        return withheldByLedger;
      }
    }
    if (failure !== undefined) throw failure.error;
    return result;
  };
}

/** The part of @mastra/pg's PostgresStore.db (a client over a pg Pool) this needs. */
export interface Sql {
  none(query: string, values?: unknown[]): Promise<unknown>;
  manyOrNone<T>(query: string, values?: unknown[]): Promise<T[]>;
  one<T>(query: string, values?: unknown[]): Promise<T>;
}

/** Days the ledger keeps a row by default: one year, the owner's to confirm (ADR 0047). */
export const defaultLedgerRetentionDays = 365;

export const ledgerColumns = ["at", "call_id", "tool", "system", "identity", "record_type", "record_id", "outcome", "status", "excluded", "user_id", "username", "via", "room_id", "thread_id", "run_id", "action_id"] as const;

export function ledgerInsert(entries: readonly Entry[], agentId: string, runId?: string) {
  const values: unknown[] = [];
  const tuples = entries.map((entry) => {
    const row = [entry.at, entry.callId, entry.tool, entry.system, entry.identity, entry.recordType, entry.recordId, entry.outcome, entry.status, entry.excluded, entry.userId, entry.username, entry.via, entry.roomId, entry.threadId, runId ?? entry.runId, entry.actionId ?? null, agentId];
    const start = values.length;
    values.push(...row);
    return `(${row.map((_, index) => `$${String(start + index + 1)}`).join(", ")})`;
  });
  return { values, tuples };
}

const tableOf = (schema: string): string => {
  if (!isPlainName(schema)) throw new Error("the access ledger schema must be a plain identifier");
  return `"${schema}"."agent_core_access_ledger"`;
};

const outcomes = "('ok', 'error', 'refused', 'unknown')";

/** Whether the schema's ledger has `action_id` yet: false before the first start on this release, and for no table at all. */
const hasActionId = async (sql: Pick<Sql, "manyOrNone">, schema: string): Promise<boolean> =>
  (await sql.manyOrNone(`select 1 from information_schema.columns where table_schema = $1 and table_name = 'agent_core_access_ledger' and column_name = 'action_id'`, [schema])).length > 0;

/**
 * A table an older release made gains `action_id` and an outcome check that allows `unknown` (ADR 0072), before any
 * call can need them: a failed change fails start-up. Each is read from the catalogue first, so an upgraded table
 * takes no lock; a change waits for its lock briefly only (agent-id.ts alterBriefly).
 */
async function upgradeLedger(sql: Sql, schema: string, table: string): Promise<void> {
  const alter = (statement: string) => alterBriefly((query) => sql.none(query), `alter table ${table} ${statement}`);
  if (!await hasActionId(sql, schema)) await alter("add column if not exists action_id text");
  const checks = await sql.manyOrNone<{ name: string; definition: string }>(`select c.conname as name, pg_get_constraintdef(c.oid) as definition from pg_constraint c
    join pg_class t on t.oid = c.conrelid join pg_namespace n on n.oid = t.relnamespace join pg_attribute a on a.attrelid = t.oid and a.attname = 'outcome'
    where n.nspname = $1 and t.relname = 'agent_core_access_ledger' and c.contype = 'c' and a.attnum = any(c.conkey)`, [schema]);
  const [only] = checks;
  if (checks.length === 1 && only?.name === "agent_core_access_ledger_outcome_check" && only.definition.includes("'unknown'")) return;
  // A name read from the catalogue goes into the statement, so one that is not plain fails start-up instead of being escaped.
  if (checks.some((check) => !isPlainName(check.name))) throw new Error("an access ledger outcome check has a name that is not a plain identifier");
  // One statement: the old checks dropped and the new one added together, so no moment allows any outcome.
  const drops = checks.map((check) => `drop constraint "${check.name}", `).join("");
  await alter(`${drops}add constraint agent_core_access_ledger_outcome_check check (outcome in ${outcomes})`);
}

/** The ledger's table, created when missing, as the service creates its other tables, and upgraded in place. */
export async function postgresLedger(sql: Sql, schema: string, retentionDays: number, agentId: string): Promise<Ledger> {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error("the access ledger retention must be a whole number of days");
  const table = tableOf(schema);
  await sql.none(`create table if not exists ${table} (
    id bigserial primary key, at timestamptz not null default now(), call_id uuid not null, tool text not null,
    system text not null, identity text not null, record_type text, record_id text,
    outcome text not null constraint agent_core_access_ledger_outcome_check check (outcome in ${outcomes}), status integer, excluded integer not null default 0,
    user_id text not null, username text not null, via text not null check (via in ('asker', 'trigger')),
    room_id text, thread_id text, run_id text)`);
  await sql.none(`create index if not exists agent_core_access_ledger_record on ${table} (system, record_id, at)`);
  // The reader matches lower(username), so the index does too. A table made before this index has the earlier
  // one on (username, at), which no query uses: it is dropped, and creating either twice is harmless.
  await sql.none(`create index if not exists agent_core_access_ledger_username on ${table} (lower(username), at)`);
  await sql.none(`drop index if exists "${schema}"."agent_core_access_ledger_user"`);
  await sql.none(`create index if not exists agent_core_access_ledger_at on ${table} (at)`);
  // Each row names the agent whose tool call read it (ADR 0060).
  await addAgentColumn(sql, schema, "agent_core_access_ledger", agentId);
  await upgradeLedger(sql, schema, table);
  return {
    async write(entries) {
      if (entries.length === 0) return;
      const { values, tuples } = ledgerInsert(entries, agentId);
      await sql.none(`insert into ${table} (${[...ledgerColumns, "agent_id"].join(", ")}) values ${tuples.join(", ")}`, values);
    },
    async find(query) {
      return readLedger(sql, schema, query);
    },
    async sweep() {
      const { deleted } = await sql.one<{ deleted: string }>(`with gone as (delete from ${table} where at < now() - make_interval(days => $1) returning 1) select count(*) as deleted from gone`, [retentionDays]);
      return Number(deleted);
    },
  };
}

/**
 * Sweeps the ledger now and every hour. A sweep deletes every agent's rows in the schema older than the retention
 * period, so one sweeper serves the whole host. A sweep still running when the next is due is not doubled; stop()
 * starts no new sweep and waits for a running one. It logs the count and the period, or a failure's class and code.
 */
export function ledgerSweeper(deps: { ledger: Pick<Ledger, "sweep">; retentionDays: number; log: (line: Record<string, unknown>) => void }): { stop(): Promise<void> } {
  let stopped = false;
  let running: Promise<void> | undefined;
  const tick = (): void => {
    if (stopped || running !== undefined) return;
    running = deps.ledger.sweep()
      .then((deleted) => { deps.log({ event: "ledger-swept", deleted, retentionDays: deps.retentionDays }); })
      .catch((error: unknown) => { deps.log({ event: "ledger-sweep-failed", ...classifyError(error).log }); })
      .finally(() => { running = undefined; });
  };
  const timer = setInterval(tick, 3_600_000);
  timer.unref();
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}

/**
 * Rows matching the query, newest first, without creating or changing anything: the operator CLI reads with this. A
 * table release 0.9.1 made has no `action_id` until the service starts once on this release, so the reader leaves the
 * column out there and every row reads with no action id; a missing table still fails with its own code.
 */
export async function readLedger(sql: Pick<Sql, "manyOrNone">, schema: string, query: Query): Promise<(Entry & { actionId: string | null })[]> {
  const table = tableOf(schema);
  const columns = await hasActionId(sql, schema) ? ledgerColumns : ledgerColumns.filter((column) => column !== "action_id");
  const { where, values } = ledgerFilters(query);
  values.push(query.limit);
  const rows = await sql.manyOrNone<Record<string, unknown>>(`select ${columns.join(", ")} from ${table}${where.length === 0 ? "" : ` where ${where.join(" and ")}`} order by at desc, id desc limit $${String(values.length)}`, values);
  return rows.map(ledgerEntry);
}


export function ledgerFilters(query: Query) {
  const where: string[] = [];
  const values: unknown[] = [];
  const add = (clause: (placeholder: string) => string, value: unknown) => { values.push(value); where.push(clause(`$${String(values.length)}`)); };
  if (query.record !== undefined) {
    add((p) => `system = ${p}`, query.record.system);
    add((p) => `record_id = ${p}`, query.record.id);
    if (query.record.type !== undefined) add((p) => `record_type = ${p}`, query.record.type);
  }
  if (query.username !== undefined) add((p) => `lower(username) = lower(${p})`, query.username);
  if (query.from !== undefined) add((p) => `at >= ${p}`, query.from);
  if (query.to !== undefined) add((p) => `at < ${p}`, query.to);
  return { where, values };
}

export function ledgerEntry(row: Record<string, unknown>): Entry & { actionId: string | null } {
  return {
    at: new Date(row["at"] as string | Date), callId: String(row["call_id"]), tool: String(row["tool"]), system: String(row["system"]), identity: String(row["identity"]),
    recordType: row["record_type"] as string | null, recordId: row["record_id"] as string | null, outcome: row["outcome"] as Outcome, status: row["status"] === null ? null : Number(row["status"]),
    excluded: Number(row["excluded"]), userId: String(row["user_id"]), username: String(row["username"]), via: row["via"] as Actor["via"],
    roomId: row["room_id"] as string | null, threadId: row["thread_id"] as string | null, runId: row["run_id"] as string | null,
    actionId: typeof row["action_id"] === "string" ? row["action_id"] : null,
  };
}
