import { agentIdPattern, dynamicAgentIdPattern } from "./agent-id-pattern.ts";
import { isPlainName } from "./sql-name.ts";

// The agent an engine runs, which every request and record names (ADR 0060).
// An agent id is team.json's agent.id, such as support or qa. Today an engine
// runs one agent; a request that names another is refused.

export { agentIdPattern, dynamicAgentIdPattern };

/** The part of @mastra/pg's PostgresStore.db this needs. */
interface Sql {
  none(query: string): Promise<unknown>;
  manyOrNone<T>(query: string, values?: unknown[]): Promise<T[]>;
}

/** How long one change to a table waits for its lock, and how often it is tried, before start-up gives up. */
const lockTimeoutMs = 2000;
const attempts = 3;

/**
 * Gives one of the engine's tables its agent column (ADR 0060). The change only adds. A table an older release made
 * gets the column with this agent's id in every row it already holds. The column's default is this agent, so an
 * older release that writes no agent id, run again on the same database, still writes rows that name it. The service
 * writes the id itself. With ifExists, a table that does not exist is left alone.
 *
 * It reads the catalogue first and changes nothing when the column and its default are already right, so an
 * ordinary restart takes no lock. A change waits for its table's lock for a short time only, then tries again, and
 * after the last try start-up reports the database timeout instead of waiting behind a long reader such as pg_dump.
 */
export async function addAgentColumn(sql: Sql, schema: string, table: string, agentId: string, options: { ifExists?: boolean } = {}): Promise<void> {
  if (!agentIdPattern.test(agentId)) throw new Error("the agent id must be lower-case letters, digits and dashes");
  if (![schema, table].every(isPlainName)) throw new Error("the agent column's schema and table must be plain identifiers");
  const [found] = await sql.manyOrNone<{ present: boolean; has_column: boolean; fallback: string | null }>(
    `select exists (select 1 from information_schema.tables where table_schema = $1 and table_name = $2) as present,
      exists (select 1 from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = 'agent_id') as has_column,
      (select column_default from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = 'agent_id') as fallback`,
    [schema, table],
  );
  if (found?.present !== true && options.ifExists === true) return;
  // A literal, not a parameter, since Postgres takes none in a column's default. The pattern keeps quotes out of it.
  const literal = `'${agentId}'`;
  if (found?.has_column === true && found.fallback === `${literal}::text`) return;
  // The agent that runs now: a deployment whose team changed its agent id gets the new one in rows an older release writes.
  const change = found?.has_column === true ? `alter column agent_id set default ${literal}` : `add column if not exists agent_id text not null default ${literal}`;
  await alterBriefly((query) => sql.none(query), `alter table "${schema}"."${table}" ${change}`);
}

/**
 * One change to a table, waiting for its lock for a short time only and tried again, then the database timeout is
 * thrown, so start-up fails closed instead of waiting behind a long reader such as pg_dump.
 */
export async function alterBriefly(run: (query: string) => Promise<unknown>, statement: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // One statement, so the lock timeout holds for this change alone.
      await run(`do $agent_column$ begin perform set_config('lock_timeout', '${String(lockTimeoutMs)}ms', true); execute $change$${statement}$change$; end $agent_column$`);
      return;
    } catch (error) {
      // The usage pool's two-second statement timeout can expire before the lock timeout.
      const { code } = error as { code?: unknown };
      if ((code !== "55P03" && code !== "57014") || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}
