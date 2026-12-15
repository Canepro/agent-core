import type { TokenState } from "./model.ts";

// What the token agent keeps between runs, per agent: in each room, the time
// of the newest message it has taken (Rocket.Chat keeps no cursor for us,
// spike row 11), so a room whose clock or writes lag another's loses nothing; the
// ids of the messages and events it has taken on, so a restart, a reconnect
// or a second owner never answers one twice, each answer's question so a
// Retry click can find it, whether its token was refused, and whether it has
// completed a real answer. A claim is
// atomic: of any number of copies, exactly one gets true.

export interface AskedRoom { roomId: string; threadId: string | undefined }

export interface ReplyRecord {
  origin?: AskedRoom | undefined;
  askedId: string; roomId: string; threadId: string; askerId: string;
  /** The follow-on messages whose files the answer listed, so a Retry lists the same (scoped-read.ts); none when absent. */
  askedMessages?: string[] | undefined;
}

export interface PresenceStore {
  /** The room's newest message time taken, in ms since the epoch; the agent's one cursor from before rooms had their own; 0 before the first. */
  lastSeen(agentId: string, roomId: string): Promise<number>;
  /** Moves the room's cursor forward to `at`; never back. */
  advance(agentId: string, roomId: string, at: number): Promise<void>;
  /** True for the one caller that takes this event first; false for every later one. */
  claim(agentId: string, eventId: string): Promise<boolean>;
  /** True when this event has already been claimed; read-only, never takes the event. */
  claimed(agentId: string, eventId: string): Promise<boolean>;
  /** Ties the answer `replyId` to the event that started it, so a Retry click finds its question. */
  noteReply(agentId: string, eventId: string, replyId: string, record: ReplyRecord): Promise<void>;
  replyOf(agentId: string, replyId: string): Promise<ReplyRecord | undefined>;
  /** Whether an answer in the room listed this message among its question's follow-ons (`askedMessages`). */
  selected(agentId: string, roomId: string, messageId: string): Promise<boolean>;
  tokenState(agentId: string): Promise<TokenState | undefined>;
  setTokenState(agentId: string, state: TokenState): Promise<void>;
  /** Marks the agent active and returns its durable catch-up floor; an already active agent with a present token keeps its floor. */
  activate(agentId: string, now: number): Promise<number>;
  /** Marks the agent inactive while keeping its floor and token state intact. */
  deactivate(agentId: string): Promise<void>;
  admittedQuestionSeen(agentId: string): Promise<boolean>;
  noteAdmittedQuestion(agentId: string): Promise<void>;
}

/** The smallest query surface of pg.Pool and pg.Client the store needs. */
export interface Queryable { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> }

/** A schema name checked as a plain identifier and quoted, for the token agent's own tables. */
export const identifier = (name: string): string => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error("token-agent-schema-invalid");
  return `"${name}"`;
};

/**
 * The store in Postgres, in the engine's own schema: the ownership fence (ADR 0050) covers these tables too, so a copy
 * that lost the lock cannot claim or move the cursor. `init` creates the tables; `sweep` drops old claims.
 */
export function postgresPresenceStore(db: Queryable, schema: string) {
  const s = identifier(schema);
  // Retains any agent whose inactive write failed, so a later activation forces a fresh floor instead of reusing an old active row.
  const pendingOff = new Set<string>();
  const store: PresenceStore & { init(): Promise<void>; sweep(days: number): Promise<number> } = {
    async init() {
      await db.query(`create table if not exists ${s}.token_agent_cursor (agent_id text primary key, last_seen bigint not null default 0, token_state text)`);
      await db.query(`alter table ${s}.token_agent_cursor add column if not exists active boolean not null default false`);
      await db.query(`alter table ${s}.token_agent_cursor add column if not exists catch_up_floor bigint not null default 0`);
      await db.query(`alter table ${s}.token_agent_cursor add column if not exists admitted_question_seen boolean not null default false`);
      await db.query(`create table if not exists ${s}.token_agent_events (agent_id text not null, event_id text not null, claimed_at timestamptz not null default now(), reply_id text, room_id text, thread_id text, asked_id text, asker_id text, primary key (agent_id, event_id))`);
      await db.query(`alter table ${s}.token_agent_events add column if not exists asked_messages text[]`);
      await db.query(`alter table ${s}.token_agent_events add column if not exists origin_room_id text, add column if not exists origin_thread_id text`);
      await db.query(`create index if not exists token_agent_events_reply on ${s}.token_agent_events (agent_id, reply_id)`);
      await db.query(`create table if not exists ${s}.token_agent_room_cursor (agent_id text not null, room_id text not null, last_seen bigint not null, primary key (agent_id, room_id))`);
    },
    async lastSeen(agentId, roomId) {
      // A room with no row yet starts from the agent's old single cursor, so an upgrade replays no history.
      const { rows } = await db.query(`select coalesce((select last_seen from ${s}.token_agent_room_cursor where agent_id = $1 and room_id = $2), (select last_seen from ${s}.token_agent_cursor where agent_id = $1), 0) as last_seen`, [agentId, roomId]);
      return Number(rows[0]?.["last_seen"] ?? 0);
    },
    async advance(agentId, roomId, at) {
      await db.query(`insert into ${s}.token_agent_room_cursor (agent_id, room_id, last_seen) values ($1, $2, $3) on conflict (agent_id, room_id) do update set last_seen = greatest(${s}.token_agent_room_cursor.last_seen, excluded.last_seen)`, [agentId, roomId, Math.floor(at)]);
    },
    async claim(agentId, eventId) {
      const { rowCount } = await db.query(`insert into ${s}.token_agent_events (agent_id, event_id) values ($1, $2) on conflict do nothing`, [agentId, eventId]);
      return rowCount === 1;
    },
    async claimed(agentId, eventId) {
      const { rows } = await db.query(`select 1 from ${s}.token_agent_events where agent_id = $1 and event_id = $2 limit 1`, [agentId, eventId]);
      return rows.length > 0;
    },
    async noteReply(agentId, eventId, replyId, record) {
      await db.query(`update ${s}.token_agent_events set reply_id = $3, room_id = $4, thread_id = $5, asked_id = $6, asker_id = $7, asked_messages = $8, origin_room_id = $9, origin_thread_id = $10 where agent_id = $1 and event_id = $2`, [agentId, eventId, replyId, record.roomId, record.threadId, record.askedId, record.askerId, record.askedMessages ?? null, record.origin?.roomId ?? null, record.origin?.threadId ?? null]);
    },
    async replyOf(agentId, replyId) {
      const { rows } = await db.query(`select room_id, thread_id, asked_id, asker_id, asked_messages, origin_room_id, origin_thread_id from ${s}.token_agent_events where agent_id = $1 and reply_id = $2 limit 1`, [agentId, replyId]);
      const row = rows[0];
      const listed: unknown = row?.["asked_messages"];
      return row === undefined ? undefined : {
        roomId: String(row["room_id"]), threadId: String(row["thread_id"]), askedId: String(row["asked_id"]), askerId: String(row["asker_id"]),
        ...(typeof row["origin_room_id"] === "string" && { origin: { roomId: row["origin_room_id"], threadId: typeof row["origin_thread_id"] === "string" ? row["origin_thread_id"] : undefined } }),
        ...(Array.isArray(listed) ? { askedMessages: listed.map(String) } : {}),
      };
    },
    async selected(agentId, roomId, messageId) {
      const { rows } = await db.query(`select 1 from ${s}.token_agent_events where agent_id = $1 and room_id = $2 and $3 = any(asked_messages) limit 1`, [agentId, roomId, messageId]);
      return rows.length > 0;
    },
    async tokenState(agentId) {
      const { rows } = await db.query(`select token_state from ${s}.token_agent_cursor where agent_id = $1`, [agentId]);
      const state = rows[0]?.["token_state"];
      return state === "present" || state === "needs-token" ? state : undefined;
    },
    async setTokenState(agentId, state) {
      if (state === "needs-token") {
        pendingOff.add(agentId);
        await db.query(`insert into ${s}.token_agent_cursor (agent_id, token_state, active) values ($1, 'needs-token', false) on conflict (agent_id) do update set token_state = 'needs-token', active = false`, [agentId]);
        pendingOff.delete(agentId);
        return;
      }
      await db.query(`insert into ${s}.token_agent_cursor (agent_id, token_state) values ($1, 'present') on conflict (agent_id) do update set token_state = 'present'`, [agentId]);
    },
    async activate(agentId, now) {
      const reset = pendingOff.has(agentId);
      const { rows } = await db.query(
        `insert into ${s}.token_agent_cursor (agent_id, active, token_state, catch_up_floor) values ($1, true, 'present', $2) on conflict (agent_id) do update set active = true, token_state = 'present', catch_up_floor = case when not $3 and ${s}.token_agent_cursor.active and ${s}.token_agent_cursor.token_state = 'present' then ${s}.token_agent_cursor.catch_up_floor else greatest(${s}.token_agent_cursor.catch_up_floor, excluded.catch_up_floor) end returning catch_up_floor`,
        [agentId, Math.floor(now), reset],
      );
      pendingOff.delete(agentId);
      return Number(rows[0]?.["catch_up_floor"] ?? 0);
    },
    async deactivate(agentId) {
      pendingOff.add(agentId);
      await db.query(`insert into ${s}.token_agent_cursor (agent_id, active) values ($1, false) on conflict (agent_id) do update set active = false`, [agentId]);
      pendingOff.delete(agentId);
    },
    async admittedQuestionSeen(agentId) {
      const { rows } = await db.query(`select admitted_question_seen from ${s}.token_agent_cursor where agent_id = $1`, [agentId]);
      return rows[0]?.["admitted_question_seen"] === true;
    },
    async noteAdmittedQuestion(agentId) {
      await db.query(`insert into ${s}.token_agent_cursor (agent_id, admitted_question_seen) values ($1, true) on conflict (agent_id) do update set admitted_question_seen = true`, [agentId]);
    },
    async sweep(days) {
      const { rowCount } = await db.query(`delete from ${s}.token_agent_events where claimed_at < now() - make_interval(days => $1)`, [days]);
      return rowCount ?? 0;
    },
  };
  return store;
}

/** The store in memory, for one process: the same rules, nothing durable. */
export function memoryPresenceStore(): PresenceStore {
  const cursor = new Map<string, number>();
  const tokens = new Map<string, TokenState>();
  const active = new Map<string, boolean>();
  const floor = new Map<string, number>();
  const pendingOff = new Set<string>();
  const admitted = new Set<string>();
  const events = new Map<string, ReplyRecord | undefined>();
  const replies = new Map<string, ReplyRecord>();
  return {
    lastSeen: (agentId, roomId) => Promise.resolve(cursor.get(`${agentId}\n${roomId}`) ?? 0),
    advance(agentId, roomId, at) { const key = `${agentId}\n${roomId}`; cursor.set(key, Math.max(cursor.get(key) ?? 0, Math.floor(at))); return Promise.resolve(); },
    claim(agentId, eventId) {
      const key = `${agentId}\n${eventId}`;
      if (events.has(key)) return Promise.resolve(false);
      events.set(key, undefined);
      return Promise.resolve(true);
    },
    claimed: (agentId, eventId) => Promise.resolve(events.has(`${agentId}\n${eventId}`)),
    noteReply(agentId, _eventId, replyId, record) { replies.set(`${agentId}\n${replyId}`, record); return Promise.resolve(); },
    replyOf: (agentId, replyId) => Promise.resolve(replies.get(`${agentId}\n${replyId}`)),
    selected: (agentId, roomId, messageId) => Promise.resolve([...replies].some(([key, record]) => key.startsWith(`${agentId}\n`) && record.roomId === roomId && record.askedMessages?.includes(messageId) === true)),
    tokenState: (agentId) => Promise.resolve(tokens.get(agentId)),
    setTokenState(agentId, state) {
      if (state === "needs-token") {
        pendingOff.add(agentId);
        tokens.set(agentId, state);
        active.set(agentId, false);
        pendingOff.delete(agentId);
        return Promise.resolve();
      }
      tokens.set(agentId, state);
      return Promise.resolve();
    },
    activate(agentId, now) {
      const prev = floor.get(agentId) ?? 0;
      const next = !pendingOff.has(agentId) && active.get(agentId) === true && tokens.get(agentId) === "present" ? prev : Math.max(prev, Math.floor(now));
      active.set(agentId, true);
      tokens.set(agentId, "present");
      floor.set(agentId, next);
      pendingOff.delete(agentId);
      return Promise.resolve(next);
    },
    deactivate(agentId) {
      pendingOff.add(agentId);
      active.set(agentId, false);
      pendingOff.delete(agentId);
      return Promise.resolve();
    },
    admittedQuestionSeen: (agentId) => Promise.resolve(admitted.has(agentId)),
    noteAdmittedQuestion(agentId) { admitted.add(agentId); return Promise.resolve(); },
  };
}

/**
 * Serializes token-state and lifecycle operations per agent with separate token and presence generations: an external
 * token renewal fences out stale needs-token writes without fencing out the live presence's own deactivation.
 */
export function tokenStateFence(store: PresenceStore) {
  const tokenEpochs = new Map<string, number>();
  const presenceEpochs = new Map<string, number>();
  const queues = new Map<string, Promise<void>>();
  const run = <T>(agentId: string, work: () => Promise<T>): Promise<T> => {
    const next = (queues.get(agentId) ?? Promise.resolve()).then(work);
    queues.set(agentId, next.then(() => undefined, () => undefined));
    return next;
  };
  const bump = (epochs: Map<string, number>, agentId: string): number => {
    const next = (epochs.get(agentId) ?? 0) + 1;
    epochs.set(agentId, next);
    return next;
  };
  return {
    /** A scoped store for one new presence: advances both generations and ignores stale writes cleanly. */
    forPresence: (agentId: string): PresenceStore => {
      const presenceEpoch = bump(presenceEpochs, agentId);
      const tokenEpoch = bump(tokenEpochs, agentId);
      const presenceCurrent = (id: string): boolean => id === agentId && presenceEpochs.get(id) === presenceEpoch;
      const tokenCurrent = (id: string): boolean => id === agentId && tokenEpochs.get(id) === tokenEpoch;
      return {
        // Read-only `claimed` (like `claim`, `lastSeen`, `advance`, `noteReply`, and `replyOf`) does not touch
        // token-state or presence lifecycle generations, so it passes through via `...store` without fencing.
        ...store,
        tokenState: (id) => run(id, () => store.tokenState(id)),
        setTokenState: (id, state) => run(id, () => {
          if (tokenCurrent(id)) return store.setTokenState(id, state);
          if (state === "needs-token" && presenceCurrent(id)) return store.deactivate(id);
          return Promise.resolve();
        }),
        activate: (id, now) => run(id, () => (presenceCurrent(id) ? store.activate(id, now) : Promise.resolve(Math.floor(now)))),
        deactivate: (id) => run(id, () => (presenceCurrent(id) ? store.deactivate(id) : Promise.resolve())),
        admittedQuestionSeen: (id) => run(id, () => store.admittedQuestionSeen(id)),
        noteAdmittedQuestion: (id) => run(id, () => (id === agentId ? store.noteAdmittedQuestion(id) : Promise.resolve())),
      };
    },
    /** Advances the token generation and writes `state` strictly after any already-queued write for that agent. */
    setTokenState: (agentId: string, state: TokenState): Promise<void> => {
      const tokenEpoch = bump(tokenEpochs, agentId);
      return run(agentId, () => (tokenEpochs.get(agentId) === tokenEpoch ? store.setTokenState(agentId, state) : Promise.resolve()));
    },
  };
}
