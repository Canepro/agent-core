import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { agentIdPattern } from "../agent-id.ts";
import { identifier, type Queryable } from "./state.ts";

// Everything the engine keeps under an agent id (ADR 0079 section 3), in one
// list, so the id ledger's backfill (agent-ids.ts) and every refusal of a
// used id read the same definition: each `agent_id` table of schema-spec.ts
// (pending approvals, live sign-in states and unspent Share buttons), the personal
// tokens that list the id, the ledger itself, Mastra memory threads under
// `token-<id>-rc-` (runner.ts), the room folders `<root>/<id>/` and a claimed
// token file `<id>.token`. A test holds the list to schema-spec.ts.

/** One table that names agent ids: its column, and the rows that count when not all do. */
export interface StateTable { readonly table: string; readonly column: "agent_id" | "allowed_agent_ids" | "entry_key"; readonly live?: string }

export const AGENT_STATE_TABLES: readonly StateTable[] = Object.freeze([
  { table: "agent_core_access_ledger", column: "agent_id" },
  { table: "agent_core_questions", column: "agent_id" },
  { table: "agent_core_votes", column: "agent_id" },
  { table: "agent_core_vote_clicks", column: "agent_id" },
  { table: "agent_core_vote_triage", column: "agent_id" },
  { table: "agent_core_lessons", column: "agent_id" },
  { table: "token_agent_cursor", column: "agent_id" },
  { table: "token_agent_room_cursor", column: "agent_id" },
  { table: "token_agent_events", column: "agent_id" },
  { table: "token_agent_usage", column: "agent_id" },
  { table: "token_agent_usage_totals", column: "agent_id" },
  { table: "token_agent_spend", column: "agent_id" },
  { table: "token_agent_daily_stats", column: "agent_id" },
  { table: "token_agent_capability_daily", column: "agent_id" },
  { table: "token_agent_taint", column: "agent_id" },
  { table: "token_agent_bindings", column: "agent_id" },
  { table: "token_agent_retired", column: "agent_id" },
  { table: "token_agent_ids", column: "agent_id" },
  { table: "workspace_browser_policy", column: "agent_id" },
  { table: "workspace_internet_policy", column: "agent_id" },
  { table: "workspace_standing_approvals", column: "agent_id" },
  { table: "workspace_actions", column: "agent_id", live: "decision in ('pending', 'approved') and outcome is null" },
  { table: "connector_oauth_states", column: "agent_id", live: "expires_at > now()" },
  { table: "personal_answer_shares", column: "agent_id", live: "used_at is null and expires_at > now()" },
  { table: "connector_personal_tokens", column: "allowed_agent_ids" },
  // An admin agent document ('agent', <id>) stays after its agent is removed, so its id stays used (ADR 0079 amendment).
  { table: "admin_config_entries", column: "entry_key", live: "namespace = 'agent' and entry_key not like '%@%'" },
]);

/** Where an agent id's files live: workspace root and claim folder; `fileTokens` (fileTokenPaths) are never a claim's. */
export interface StateFolders { readonly root?: string | undefined; readonly claimsDir?: string | undefined; readonly fileTokens?: ReadonlySet<string> | undefined }

/** The file registry's own token paths, resolved: the one `fileTokens` set the ledger and the claim sweep share. */
export const fileTokenPaths = (entries: readonly { tokenFile: string }[]): ReadonlySet<string> => new Set(entries.map((entry) => resolve(entry.tokenFile)));

const memoryPrefix = (agentId: string): string => `token-${agentId}-rc-`;

/** Every id a memory thread `token-<id>-rc-...` may belong to: an id may itself hold `-rc-`, so each split counts. */
function memoryIds(threadId: string): string[] {
  const rest = threadId.startsWith("token-") ? threadId.slice("token-".length) : "";
  const ids: string[] = [];
  for (let at = rest.indexOf("-rc-"); at > 0; at = rest.indexOf("-rc-", at + 1)) {
    const id = rest.slice(0, at);
    if (agentIdPattern.test(id)) ids.push(id);
  }
  return ids;
}

const names = async (dir: string | undefined): Promise<string[]> => dir === undefined ? [] : await readdir(dir).catch((error: unknown) => {
  if ((error as { code?: unknown }).code === "ENOENT") return [];
  throw error;
});

/** The one reader of agent-keyed state: whether anything names one id, and every id anything names. */
export function agentState(db: Queryable, schema: string, folders: StateFolders) {
  const s = identifier(schema);
  const tables = async (): Promise<ReadonlySet<string>> => {
    const { rows } = await db.query("select table_name from information_schema.tables where table_schema = $1", [schema]);
    return new Set(rows.map((row) => String(row["table_name"])));
  };
  // A file in the claim folder, unless a file registry agent names it as its own token.
  const claimFile = (name: string): string | undefined => {
    const path = folders.claimsDir === undefined ? undefined : join(folders.claimsDir, name);
    return path === undefined || folders.fileTokens?.has(path) === true ? undefined : path;
  };
  const where = (one: StateTable): string => `${one.column === "allowed_agent_ids" ? "$1 = any(allowed_agent_ids)" : `${one.column} = $1`}${one.live === undefined ? "" : ` and ${one.live}`}`;
  return {
    /** Whether any agent-keyed state names `agentId`. A failed read throws; the caller fails closed. */
    async namesId(agentId: string): Promise<boolean> {
      if (!agentIdPattern.test(agentId)) return true;
      const present = await tables();
      for (const one of AGENT_STATE_TABLES) {
        if (!present.has(one.table)) continue;
        const { rows } = await db.query(`select 1 from ${s}.${one.table} where ${where(one)} limit 1`, [agentId]);
        if (rows.length > 0) return true;
      }
      if (present.has("mastra_threads")) {
        const { rows } = await db.query(`select 1 from ${s}.mastra_threads where id like $1 limit 1`, [`${memoryPrefix(agentId)}%`]);
        if (rows.length > 0) return true;
      }
      // Only ENOENT is absence: a folder or file that cannot be read (EACCES, EIO, ELOOP) may still hold the id's state.
      const found = async (path: string | undefined): Promise<boolean> => path !== undefined && await stat(path).then(() => true, (error: unknown) => {
        if ((error as { code?: unknown }).code === "ENOENT") return false;
        throw error;
      });
      return await found(folders.root === undefined ? undefined : join(folders.root, agentId))
        || await found(claimFile(`${agentId}.token`));
    },
    /** Every id agent-keyed state names, and those of them with a claimed token file. */
    async idsNamed(): Promise<{ ids: ReadonlySet<string>; claimed: ReadonlySet<string> }> {
      const present = await tables();
      const ids = new Set<string>();
      for (const one of AGENT_STATE_TABLES) {
        if (!present.has(one.table)) continue;
        const pick = one.column === "allowed_agent_ids" ? "unnest(allowed_agent_ids)" : one.column;
        const { rows } = await db.query(`select distinct ${pick} as id from ${s}.${one.table}${one.live === undefined ? "" : ` where ${one.live}`}`);
        for (const row of rows) ids.add(String(row["id"]));
      }
      if (present.has("mastra_threads")) {
        const { rows } = await db.query(`select id from ${s}.mastra_threads where id like 'token-%-rc-%'`);
        for (const row of rows) for (const id of memoryIds(String(row["id"]))) ids.add(id);
      }
      for (const name of await names(folders.root)) if (agentIdPattern.test(name) && (await stat(join(folders.root ?? "", name))).isDirectory()) ids.add(name);
      const claimed = new Set((await names(folders.claimsDir)).flatMap((name) => {
        const id = name.endsWith(".token") ? name.slice(0, -".token".length) : "";
        return agentIdPattern.test(id) && claimFile(name) !== undefined ? [id] : [];
      }));
      for (const id of claimed) ids.add(id);
      return { ids: new Set([...ids].filter((id) => agentIdPattern.test(id))), claimed };
    },
  };
}

export type AgentState = ReturnType<typeof agentState>;
