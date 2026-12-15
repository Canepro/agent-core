import type { AgentState } from "./agent-state.ts";
import type { HostEntry } from "./model.ts";
import type { AgentSource } from "./place-store.ts";
import { identifier, type Queryable } from "./state.ts";

// An agent id is used once, across restarts (ADR 0079 section 3). The table
// `token_agent_ids` records every id the engine has run, from any source,
// with its bot, written before the agent listens or its claim binds; a
// failed write holds the agent as `agent-id-unrecorded`. It is written in
// every mode. The file may run an id recorded as `file` with the same bot;
// a page seat renews an id recorded as `page` with its bot and no
// tombstone. A page seat recorded with no bot (one the engine had no
// binding for at the upgrade) takes its bot at its first bind, in one
// conditional write, so of two claims naming different bots exactly one
// binds; after that a claim naming another bot is `seat-collision`. An id
// with no row that any agent-keyed state (agent-state.ts) names is refused
// to a page claim. The release that adds the table fills it once, at its
// first start, under the ownership lock, before any agent listens.

/** Whether an id may run for a source and bot: yes, its bot is fixed to another, or it was used before. */
export type IdVerdict = "ok" | "seat-collision" | "agent-id-retired";

/** What the backfill knows besides the database: the file's agents and declared free seats, each with its bot. */
export interface BackfillInput {
  readonly fileAgents: readonly { agentId: string; botUserId: string }[];
  readonly freeSeats: readonly { seatId: string; botUserId: string }[];
  /** Whether the Agents page makes this host's agents, so an id bound or claimed here and not in the file was a page seat. */
  readonly pageHost: boolean;
}

const BACKFILLED = "agent-core: token_agent_ids backfill finished";

export function agentIds(db: Queryable, schema: string, state: AgentState) {
  const s = identifier(schema);
  const ids = `${s}.token_agent_ids`;
  const retired = `${s}.token_agent_retired`;
  const text = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
  /** The verdict from the row as it stands, or from agent-keyed state when there is none. */
  const judge = async (agentId: string, source: AgentSource, botUserId: string): Promise<IdVerdict> => {
    const { rows } = await db.query(`select source, bot_user_id, exists (select 1 from ${retired} r where r.agent_id = i.agent_id) as retired
      from ${ids} i where agent_id = $1`, [agentId]);
    const row = rows[0];
    // An id no source ran yet: no source, the file included, takes an id agent-keyed state names.
    if (row === undefined) return await state.namesId(agentId) ? "agent-id-retired" : "ok";
    const bot = text(row["bot_user_id"]);
    if (row["source"] !== source || (source !== "file" && row["retired"] === true)) return "agent-id-retired";
    // A recorded page seat with no bot takes the first one that binds; a file row with no bot was removed before the upgrade.
    if (bot === undefined) return source === "page" ? "ok" : "agent-id-retired";
    if (bot === botUserId) return "ok";
    return source === "page" ? "seat-collision" : "agent-id-retired";
  };
  const admit = async (agentId: string, source: AgentSource, botUserId: string): Promise<IdVerdict | "unavailable"> => {
    try {
      const before = await judge(agentId, source, botUserId);
      if (before !== "ok") return before;
      // One statement: a new row, or the first bot on a page row that has none. Two claims racing for a bot-less
      // seat both run it; only one sets the bot, and the read after it refuses the other.
      await db.query(`insert into ${ids} (agent_id, source, bot_user_id, first_started_at) values ($1, $2, $3, now())
        on conflict (agent_id) do update set bot_user_id = excluded.bot_user_id
        where ${ids}.bot_user_id is null and ${ids}.source = 'page' and excluded.source = 'page'`, [agentId, source, botUserId]);
      const { rows } = await db.query(`select source, bot_user_id from ${ids} where agent_id = $1`, [agentId]);
      if (rows[0]?.["source"] === source && rows[0]["bot_user_id"] === botUserId) return "ok";
      return rows[0]?.["source"] === "page" && source === "page" ? "seat-collision" : "agent-id-retired";
    } catch { return "unavailable"; }
  };
  return {
    /** The verdict without a write, for a claim not taken yet. "unavailable" when the tables cannot be read. */
    async check(agentId: string, source: AgentSource, botUserId: string): Promise<IdVerdict | "unavailable"> {
      try { return await judge(agentId, source, botUserId); } catch { return "unavailable"; }
    },
    /** The verdict, and on "ok" the row recorded with this bot. "unavailable" when the row could not be read or written. */
    admit,
    /** Each id `source` recorded with its bot, by id, but those whose retirement was released: a bot it still holds. */
    async recorded(source: AgentSource): Promise<ReadonlyMap<string, string>> {
      const { rows } = await db.query(`select i.agent_id, i.bot_user_id from ${ids} i where i.source = $1 and i.bot_user_id is not null
        and not exists (select 1 from ${retired} r where r.agent_id = i.agent_id and r.released_at is not null)`, [source]);
      return new Map(rows.map((row) => [String(row["agent_id"]), String(row["bot_user_id"])] as const));
    },
    /** File entries that may run, recorded; the rest held with their reason, and never in the file-bound set. */
    async admitFile(entries: readonly HostEntry[]): Promise<{ kept: HostEntry[]; held: ReadonlyMap<string, "agent-id-retired" | "agent-id-unrecorded"> }> {
      const kept: HostEntry[] = [];
      const held = new Map<string, "agent-id-retired" | "agent-id-unrecorded">();
      for (const entry of entries) {
        const verdict = await admit(entry.agent.agentId, "file", entry.agent.userId);
        if (verdict === "ok") kept.push(entry);
        else held.set(entry.agent.agentId, verdict === "unavailable" ? "agent-id-unrecorded" : "agent-id-retired");
      }
      return { kept, held };
    },
    /**
     * A `file` tombstone for each file agent that ran and is no longer in the file, removed live or while the engine
     * was stopped. It never ends a token: the operator owns it. False when the write fails; the next apply tries again.
     */
    async retireFiles(inFile: ReadonlySet<string>): Promise<boolean> {
      try {
        await db.query(`insert into ${retired} (agent_id, bot_user_id, retired_at, source)
          select agent_id, bot_user_id, now(), 'file' from ${ids} where source = 'file' and bot_user_id is not null and not (agent_id = any($1::text[]))
          on conflict (agent_id) do nothing`, [[...inFile]]);
        return true;
      } catch { return false; }
    },
    /** Page seats' recorded bots, save those whose retirement is released: the claim gate's bot map from the next cycle on. */
    async pageBots(): Promise<ReadonlyMap<string, string>> {
      const { rows } = await db.query(`select agent_id, bot_user_id from ${ids} i where source = 'page' and bot_user_id is not null
        and not exists (select 1 from ${retired} r where r.agent_id = i.agent_id and r.released_at is not null)`);
      return new Map(rows.map((row) => [String(row["agent_id"]), String(row["bot_user_id"])]));
    },
    /**
     * Whether no file agent ever ran here, so a start that finds no registry file loses none (model.ts
     * startFile): no `file` id or tombstone, and, before the fill below has run, nothing it would record as `file` either.
     */
    async fileless(): Promise<boolean> {
      const { rows } = await db.query(`select obj_description(to_regclass($1), 'pg_class') as note,
        exists (select 1 from ${ids} where source = 'file') or exists (select 1 from ${retired} where source = 'file') as ran`, [`${s}.token_agent_ids`]);
      if (rows[0]?.["ran"] !== false) return false;
      if (rows[0]["note"] === BACKFILLED) return true;
      return (await state.idsNamed()).ids.size === 0;
    },
    /**
     * Fills the table once from what the engine ran before it existed: tombstones with their source and bot, the file's
     * agents as `file` with theirs, ids bound or claimed on a page host as `page` (a declared free seat's bot, else
     * none), and every other id agent-keyed state names as `file` with no bot. Idempotent: a crash before the mark is
     * written leaves rows the next start keeps, and that start writes the same rows again.
     */
    async backfill(input: BackfillInput): Promise<void> {
      const { rows: marked } = await db.query("select obj_description(to_regclass($1), 'pg_class') as note", [`${s}.token_agent_ids`]);
      if (marked[0]?.["note"] === BACKFILLED) return;
      const rows = new Map<string, { source: AgentSource; bot: string | null }>();
      const { rows: tombstones } = await db.query(`select agent_id, bot_user_id, source from ${retired}`);
      for (const row of tombstones) rows.set(String(row["agent_id"]), { source: row["source"] as AgentSource, bot: String(row["bot_user_id"]) });
      for (const one of input.fileAgents) if (!rows.has(one.agentId)) rows.set(one.agentId, { source: "file", bot: one.botUserId });
      const declared = new Map(input.freeSeats.map((seat) => [seat.seatId, seat.botUserId]));
      const { rows: bindings } = await db.query(`select agent_id from ${s}.token_agent_bindings`);
      const named = await state.idsNamed();
      for (const agentId of [...bindings.map((row) => String(row["agent_id"])), ...named.claimed]) {
        if (!rows.has(agentId)) rows.set(agentId, input.pageHost ? { source: "page", bot: declared.get(agentId) ?? null } : { source: "file", bot: null });
      }
      for (const agentId of named.ids) if (!rows.has(agentId)) rows.set(agentId, { source: "file", bot: null });
      for (const [agentId, row] of rows) {
        await db.query(`insert into ${ids} (agent_id, source, bot_user_id, first_started_at) values ($1, $2, $3, now()) on conflict (agent_id) do nothing`, [agentId, row.source, row.bot]);
      }
      await db.query(`comment on table ${s}.token_agent_ids is '${BACKFILLED}'`);
    },
  };
}

export type AgentIds = ReturnType<typeof agentIds>;
