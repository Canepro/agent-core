import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import type { Config } from "./config.ts";
import { classifyError, fencedCode } from "./failures.ts";

// One process owns a database's schema at a time (ADR 0050). Before it
// touches shared state, the service takes a Postgres session-level advisory
// lock keyed by the schema, on a connection of its own, and holds it for the
// life of the process. Advisory locks are per database, so the lock is the
// database and the schema: two deployments pointed at the same pair contend,
// and the second waits, alive and not ready, until the first is gone.
//
// A holder that dies loses the lock when Postgres sees its connection close.
// A holder that is cut off without a close loses it within the ownership
// timeout: the lock session sets idle_session_timeout, so Postgres ends it
// after that long with nothing from the holder, and TCP keepalives on both
// ends find a dead peer in the same time. The holder checks the lock every
// check interval and treats a failed, late or missing check as lost.
//
// The lock alone cannot stop a holder that lost it from writing: a statement
// it sent before, or a process that is frozen or cut off and does not know
// yet. So each owner also fences the schema. Every session of the service
// carries its owner's epoch as a setting, and a statement-level trigger on
// every table in the schema refuses any insert, update, delete or truncate
// whose session epoch is not the current one. Postgres enforces this, on
// Mastra's own statements as on ours.
//
// The table agent_core_owner holds two rows. Row 1 is the epoch: the trigger
// takes it FOR SHARE, so a statement that passed the fence holds it until its
// transaction ends. Row 2 is the claim: the newest owner's epoch, which the
// trigger reads without a lock. A new owner first writes the claim, which
// waits for nothing, and from its commit on the trigger refuses every
// statement of a former owner. Then it moves row 1 to the claim. That waits
// for the former owner's statements that passed the fence before the claim;
// after one check it ends their sessions, so a statement blocked in SQL
// cannot hold up a takeover, and none of them commits after the bump.
//
// Row 1 also holds the hash of the owner's acquisition: a random id the
// process draws when it takes the lock, which no other process has. The
// epoch orders owners inside one database; the acquisition names one owner,
// so a database restored in place to a lower epoch can never hand a former
// process's epoch back to it. Every session carries the hash beside the
// epoch, and the trigger compares both. The acquisition itself is the token
// the service sends the reproduction executor, which asks this database,
// through agent_core_owner_check, whether its holder is the current owner
// (ownerCheckSql). A dump of the database holds only the hash, never a
// usable token.

export interface OwnershipSettings {
  /** How often the holder checks its lock and a waiting copy tries again, and how long one check may take. */
  checkSeconds: number;
  /** How long Postgres keeps the lock of a holder it hears nothing from. */
  timeoutSeconds: number;
}

export const defaultOwnership: OwnershipSettings = { checkSeconds: 10, timeoutSeconds: 60 };

/** Why a held lock was lost: its connection ended or failed, a check failed or took too long, or the lock was gone. */
export type LostReason = "connection-ended" | "connection-failed" | "check-failed" | "lock-gone";

export interface Ownership {
  /** This owner's epoch: the value of agent_core_owner.epoch it set, which its sessions carry. */
  readonly epoch: string;
  /**
   * A random id for this acquisition of the lock, drawn when it was taken; no other process has it. Row 1 holds its
   * hash, and the service sends it to the reproduction executor as its owner token (ADR 0050).
   */
  readonly acquisition: string;
  /** Resolves once, when the lock is lost after it was held. A release never resolves it. */
  readonly lost: Promise<LostReason>;
  /**
   * Puts the fence trigger on every table in the schema, once they all exist, and creates the executor's owner check,
   * granted to `checkRole` when one is given; the number of tables.
   */
  fence(checkRole?: string): Promise<number>;
  /** The startup options every database session of this owner opens with: its epoch, its name and the bounds on a dead peer. */
  sessionOptions(kind: "service" | "sweeps"): string;
  /** The application name those sessions carry (sessionName). */
  sessionName(kind: "service" | "sweeps"): string;
  /** Ends the lock session, which releases the lock at once. */
  release(): Promise<void>;
}

/**
 * What a copy waits for: the lock's holder, by its team from its lock session's name when Postgres shows it; or, with
 * `bound`, the team the schema belongs to, which is not this copy's, so it never takes it; with `orphaned`, a schema
 * owned before whose identity is missing, which no copy takes until an operator restores it; or, once it holds the
 * lock, the count of sessions holding the epoch row that are not its displaced owner's and so are not its to end.
 */
export interface Holder { team?: string; sessions?: number; bound?: boolean; orphaned?: boolean }

/**
 * The lock's key: the schema, hashed to a signed 64-bit integer. Postgres
 * scopes an advisory lock to its database, so the lock is the database and
 * the schema, what the service changes; the team is not in it, since two
 * teams on one database and schema would share every table.
 */
export function ownershipKey(schema: string): string {
  return createHash("sha256").update(`agent-core owner\0${schema}`).digest().readBigInt64BE(0).toString();
}

/**
 * The application name every database session of an owner opens with: "agent-core:<kind>:<schema tag>:<epoch>". The
 * tag is 8 hex characters of the lock key's hash, so the name says which schema's service the session is and of which
 * owner, and holds no host, user, secret or schema name. A new owner ends only sessions with this name and an older
 * epoch; any other session is not its to end.
 */
export function sessionName(schema: string, epoch: string, kind: "service" | "sweeps"): string {
  return `agent-core:${kind}:${schemaTag(schema)}:${epoch}`;
}
const schemaTag = (schema: string): string => createHash("sha256").update(`agent-core owner\0${schema}`).digest("hex").slice(0, 8);

export { fencedCode };

/** SHA-256 of an acquisition, in hex: what row 1 and every session of its owner hold, never the acquisition itself. */
export const acquisitionHash = (acquisition: string): string => createHash("sha256").update(acquisition, "utf8").digest("hex");

/** The owner check's error code: the token does not name the schema's current owner. */
export const notOwnerCode = "AC049";

const identifier = (schema: string): string => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error("the ownership schema must be a plain identifier");
  return `"${schema}"`;
};

/** A query on the lock connection that may wait longer than one check: the epoch bump and the fence's DDL wait for the old owner's statements. */
const long = (text: string, settings: OwnershipSettings, values?: unknown[]): pg.QueryConfig => ({ text, ...(values === undefined ? {} : { values }), query_timeout: settings.timeoutSeconds * 3000 } as pg.QueryConfig);

const appName = (team: string) => `agent-core ownership ${team}`;

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** A connection of its own, with the session settings that bound how long a cut-off holder keeps the lock. */
async function connect(database: Config["database"], settings: OwnershipSettings, team: string): Promise<pg.Client> {
  const checkMs = settings.checkSeconds * 1000;
  const timeoutMs = settings.timeoutSeconds * 1000;
  const client = new pg.Client({
    ...database,
    application_name: appName(team),
    // This end: the kernel probes an idle connection after one check interval.
    keepAlive: true,
    keepAliveInitialDelayMillis: checkMs,
    connectionTimeoutMillis: checkMs,
    query_timeout: checkMs,
  });
  // Until the holder watches it, an error only fails the call in progress.
  client.on("error", () => undefined);
  try {
    await client.connect();
    // Postgres's end: the session ends after the timeout with nothing from this process, and its keepalive probes,
    // and any data it sent, give up within the same time. idle_session_timeout needs Postgres 14 or later.
    const count = Math.max(1, Math.floor(settings.timeoutSeconds / settings.checkSeconds) - 1);
    // Its own statements' bounds are client-side (query_timeout, and lock_timeout where the bump sets it), so a role's or
    // database's default statement_timeout or lock_timeout, as a managed Postgres may set, never cancels them.
    await client.query(`set statement_timeout = 0; set lock_timeout = 0; set idle_session_timeout = ${String(timeoutMs)}; set tcp_keepalives_idle = ${String(settings.checkSeconds)}; set tcp_keepalives_interval = ${String(settings.checkSeconds)}; set tcp_keepalives_count = ${String(count)}; set tcp_user_timeout = ${String(timeoutMs)}`);
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
  return client;
}

/**
 * Takes the deployment's lock, waiting as long as another process holds it. A
 * failure on the first try throws. Once waiting it never gives up, so a
 * replacement waits out its predecessor's drain. It logs `ownership-waiting`
 * and calls `onWaiting` once, when it finds the lock held, then
 * `ownership-check-failed` for each failed try and `ownership-acquired` with
 * the time it waited.
 */
export async function acquireOwnership(options: { database: Config["database"]; team: string; schema: string; settings: OwnershipSettings; log: (line: Record<string, unknown>) => void; onWaiting?: (holder: Holder) => void }): Promise<Ownership> {
  const { settings, log } = options;
  const key = ownershipKey(options.schema);
  const checkMs = settings.checkSeconds * 1000;
  const startedAt = Date.now();
  // This acquisition of the lock. The bump writes its hash into row 1, so it is drawn before; a try that does not
  // take the lock writes nothing, and the next one uses it.
  const acquisition = randomUUID();
  let waiting = false;
  let reportedBound: string | undefined;
  let client: pg.Client | undefined;
  /** The schema belongs to another team: waits, not ready, however long its holder is away, and says so once. */
  const bound = (team: string): void => {
    waiting = true;
    if (reportedBound === team) return;
    reportedBound = team;
    log({ event: "ownership-waiting", ownershipCheckSeconds: settings.checkSeconds, ownershipTimeoutSeconds: settings.timeoutSeconds, holderTeam: team, sameTeam: false, reason: "schema-bound" });
    options.onWaiting?.({ team, bound: true });
  };
  /** The schema was owned before and its identity is gone: no copy takes it, whatever its team, until an operator restores it. */
  const orphaned = (): void => {
    waiting = true;
    if (reportedBound === "") return;
    reportedBound = "";
    log({ event: "ownership-waiting", ownershipCheckSeconds: settings.checkSeconds, ownershipTimeoutSeconds: settings.timeoutSeconds, reason: "identity-missing" });
    options.onWaiting?.({ orphaned: true });
  };
  for (;;) {
    try {
      client ??= await connect(options.database, settings, options.team);
      // A schema bound to another team is never taken, so this copy runs nothing against that team's rows (ADR 0050).
      const owner = await binding(client, options.schema);
      if (owner !== undefined && "orphaned" in owner) {
        orphaned();
      } else if (owner !== undefined && owner.team !== options.team) {
        bound(owner.team);
      } else {
        const { rows } = await client.query<{ held: boolean }>("select pg_try_advisory_lock($1::bigint) as held", [key]);
        if (rows[0]?.held === true) {
          const claimed = await bump(client, options.schema, options.team, acquisitionHash(acquisition), settings, log, (sessions) => { options.onWaiting?.({ team: options.team, sessions }); });
          if ("epoch" in claimed) {
            log({ event: "ownership-acquired", waitedMs: Date.now() - startedAt });
            return watch(client, options.schema, claimed.epoch, acquisition, settings, log);
          }
          // Bound to another team, or found without its identity, under the lock: let the lock go at once, before any write.
          await client.query("select pg_advisory_unlock($1::bigint)", [key]);
          if ("bound" in claimed) bound(claimed.bound);
          else orphaned();
        } else if (!waiting) {
          const holder = await holderOf(client, key);
          waiting = true;
          // Another copy of this deployment, or another deployment pointed at the same database and schema: the operator
          // reads which from the holder's team. Two teams must not share one (docs/operating.md#running-one-copy).
          log({ event: "ownership-waiting", ownershipCheckSeconds: settings.checkSeconds, ownershipTimeoutSeconds: settings.timeoutSeconds, holderTeam: holder.team ?? "unknown", sameTeam: holder.team === options.team });
          options.onWaiting?.(holder);
        }
      }
    } catch (error) {
      await client?.end().catch(() => undefined);
      client = undefined;
      // A copy that never reached Postgres fails its start-up, as a database failure always did. One that found the
      // lock held keeps waiting through a database restart or failover, so it can take over once the holder is gone.
      if (!waiting) throw error;
      log({ event: "ownership-check-failed", ...classifyError(error).log });
    }
    await sleep(checkMs);
  }
}

/**
 * The team the schema is bound to, from agent_core_identity; undefined before it was first claimed; orphaned when it
 * was owned before (agent_core_owner has rows) and its identity is gone. Checked again under the lock (bump).
 */
async function binding(client: pg.Client, schema: string): Promise<{ team: string } | { orphaned: true } | undefined> {
  const s = identifier(schema);
  const { rows } = await client.query<{ identity: boolean; owner: boolean }>(`select to_regclass($1) is not null as identity, to_regclass($2) is not null as owner`, [`${s}.agent_core_identity`, `${s}.agent_core_owner`]);
  const team = rows[0]?.identity === true ? (await client.query<{ team: string }>(`select team from ${s}.agent_core_identity where id = 1`)).rows[0]?.team : undefined;
  if (team !== undefined) return { team };
  return rows[0]?.owner === true && await ownedBefore(client, s, (text, values) => client.query(text, values)) ? { orphaned: true } : undefined;
}

/** Whether the schema has been owned before: its epoch table has rows, which only an owner's bump writes. */
async function ownedBefore(client: pg.Client, s: string, query: (text: string, values?: unknown[]) => Promise<pg.QueryResult>): Promise<boolean> {
  const { rows } = await query(`select to_regclass($1) is not null as present`, [`${s}.agent_core_owner`]);
  if ((rows[0] as { present?: boolean } | undefined)?.present !== true) return false;
  return ((await query(`select exists (select 1 from ${s}.agent_core_owner) as owned`)).rows[0] as { owned?: boolean } | undefined)?.owned === true;
}

/** The lock's holder, from its session's application name; Postgres may hide another role's sessions. */
async function holderOf(client: pg.Client, key: string): Promise<Holder> {
  const { rows } = await client.query<{ name: string | null }>(`select a.application_name as name from pg_locks l join pg_stat_activity a on a.pid = l.pid
    where l.locktype = 'advisory' and l.granted and l.objsubid = 1 and ((l.classid::bigint << 32) | l.objid::bigint) = $1::bigint
    and l.database = (select oid from pg_database where datname = current_database()) limit 1`, [key]);
  const name = rows[0]?.name ?? "";
  const team = name.startsWith(appName("")) ? name.slice(appName("").length) : "";
  return /^[a-z0-9][a-z0-9-]{0,40}$/.test(team) ? { team } : {};
}

/** Postgres's code for a lock wait that reached lock_timeout. */
const lockTimeout = "55P03";

/**
 * The new owner's first writes: the claim, then the epoch and this owner's
 * acquisition hash (see the top of this file). The claim waits for nothing,
 * and from its commit on the fence and the owner check refuse every
 * statement of a former owner. The bump waits up to one check for the former
 * owner's statements that passed the fence before the claim, and for an
 * executor's check in progress; then it ends the sessions holding the epoch
 * row that carry this schema's service name and an older epoch, and tries
 * again. It never ends any other session: one without that name, such as
 * an operator's or an executor's, is waited for, and `blocked`
 * reports how many there are. Ending a session needs the same database role
 * as it, or pg_signal_backend; a refusal is waited out too.
 */
async function bump(client: pg.Client, schema: string, team: string, hash: string, settings: OwnershipSettings, log: (line: Record<string, unknown>) => void, blocked: (sessions: number) => void): Promise<{ epoch: string } | { bound: string } | { orphaned: true }> {
  const s = identifier(schema);
  const table = `${s}.agent_core_owner`;
  const checkMs = settings.checkSeconds * 1000;
  await client.query(long(`create schema if not exists ${s}`, settings));
  // The team the schema belongs to, written once by its first owner. Changing it is an operator's act
  // (docs/operating.md); no copy of the service ever does.
  await client.query(long(`create table if not exists ${s}.agent_core_identity (id integer primary key check (id = 1), team text not null, since timestamptz not null default now())`, settings));
  const read = async () => (await client.query<{ team: string }>(long(`select team from ${s}.agent_core_identity where id = 1`, settings))).rows[0];
  if (await read() === undefined) {
    // Only a first claim writes the identity. A schema owned before whose identity is gone is not rebound by whichever
    // team's copy comes next: it waits for an operator to restore it (docs/operating.md).
    if (await ownedBefore(client, s, (text, values) => client.query(long(text, settings, values)))) return { orphaned: true };
    await client.query(long(`insert into ${s}.agent_core_identity (id, team) values (1, $1) on conflict (id) do nothing`, settings, [team]));
  }
  const identity = await read();
  if (identity === undefined) throw new Error("the schema's identity was not set");
  // Before any write to the epoch: another team's schema is never claimed.
  if (identity.team !== team) return { bound: identity.team };
  await client.query(long(`create table if not exists ${table} (id integer primary key check (id in (1, 2)), epoch bigint not null, acquisition_hash text, since timestamptz not null default now())`, settings));
  const { rows } = await client.query<{ epoch: string }>(long(`insert into ${table} (id, epoch) select 2, coalesce(max(epoch), 0) + 1 from ${table} on conflict (id) do update set epoch = excluded.epoch, since = now() returning epoch::text as epoch`, settings));
  const epoch = rows[0]?.epoch;
  if (epoch === undefined) throw new Error("the ownership epoch was not set");
  const move = long(`insert into ${table} (id, epoch, acquisition_hash) values (1, $1::bigint, $2) on conflict (id) do update set epoch = excluded.epoch, acquisition_hash = excluded.acquisition_hash, since = now()`, settings, [epoch, hash]);
  const ours = new RegExp(`^agent-core:(?:service|sweeps):${schemaTag(schema)}:([0-9]{1,18})$`);
  // A session this owner may end: a former owner's, by its name and older epoch.
  const endable = (name: string): boolean => { const found = ours.exec(name); return found !== null && BigInt(found[1] ?? "0") < BigInt(epoch); };
  // What was last logged about sessions it would not or could not end, so a long wait logs each change once.
  let reported = "";
  for (;;) {
    try {
      await client.query(`set lock_timeout = ${String(checkMs)}`);
      try {
        await client.query(move);
        return { epoch };
      } finally {
        await client.query("set lock_timeout = 0");
      }
    } catch (error) {
      if ((error as { code?: unknown }).code !== lockTimeout) throw error;
    }
    // The sessions whose transaction holds a lock on the epoch's table, the way the fence's FOR SHARE takes it.
    const { rows: holders } = await client.query<{ pid: number; name: string | null }>(long(`select l.pid, a.application_name as name from pg_locks l left join pg_stat_activity a on a.pid = l.pid
      where l.locktype = 'relation' and l.relation = $1::regclass and l.mode = 'RowShareLock' and l.granted and l.pid <> pg_backend_pid()
      and l.database = (select oid from pg_database where datname = current_database())`, settings, [table]));
    const displaced = holders.filter((holder) => endable(holder.name ?? "")).map((holder) => holder.pid);
    const others = holders.length - displaced.length;
    let refused: Record<string, string | number> | undefined;
    if (displaced.length > 0) {
      try {
        const ended = await client.query<{ ended: boolean }>(long("select pg_terminate_backend(pid, $2::bigint) as ended from unnest($1::int[]) as pid", settings, [displaced, checkMs]));
        log({ event: "ownership-sessions-ended", sessions: ended.rows.length });
      } catch (error) {
        // The displaced owner's sessions under another role, without pg_signal_backend: wait for them instead. Any
        // other error is not a refusal and ends this try, as any failed statement on the lock connection does.
        if ((error as { code?: unknown }).code !== "42501") throw error;
        refused = classifyError(error).log;
      }
    }
    const waitingOn = others + (refused === undefined ? 0 : displaced.length);
    const now = `${String(others)}:${JSON.stringify(refused ?? {})}`;
    if (waitingOn > 0 && now !== reported) {
      reported = now;
      log({ event: "ownership-sessions-not-ended", sessions: waitingOn, ...refused });
      blocked(waitingOn);
    }
  }
}

/** Postgres's role name rule for a role a setting names: plain, so it needs no quoting beyond the double quotes. */
const roleName = (role: string): string => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error("AGENT_CORE_EXECUTOR_DATABASE_ROLE must be a plain role name");
  return `"${role}"`;
};

/**
 * The fence on every table of the schema but the epoch's and the identity's own; statement-level, so it costs one row
 * lock and one read per statement. Then the executor's owner check, in one transaction with its grants, so no other
 * role may run it in between (ADR 0050).
 */
async function fence(client: pg.Client, schema: string, settings: OwnershipSettings, checkRole: string | undefined): Promise<number> {
  const s = identifier(schema);
  const role = checkRole === undefined ? undefined : roleName(checkRole);
  await client.query(long(`create or replace function ${s}.agent_core_owner_fence() returns trigger language plpgsql as $fence$
declare
  mine text := current_setting('agent_core.owner_epoch', true);
  hash text := current_setting('agent_core.owner_acquisition_hash', true);
begin
  -- A session without the setting is not the service's: an operator's, or a release from before the fence.
  if mine is null or mine = '' then return null; end if;
  -- A transaction that is not read committed reads row 2 from a snapshot taken before a new owner's claim, so it
  -- could write between that claim and the bump. The service and Mastra write in read committed only.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'agent-core: the ownership fence needs read committed' using errcode = '${fencedCode}';
  end if;
  -- Row 1 for share: a new owner's bump waits for this statement's transaction. Row 2, the claim, without a lock:
  -- once a new owner has claimed, every statement of a former owner is refused, even before the bump. The epoch and
  -- the acquisition hash must both match: a database restored to a lower epoch can reach a former owner's epoch again.
  perform 1 from ${s}.agent_core_owner where id = 1 and epoch = mine::bigint and acquisition_hash = hash for share;
  if not found or exists (select 1 from ${s}.agent_core_owner where id = 2 and epoch > mine::bigint) then
    raise exception 'agent-core: this process no longer owns the schema' using errcode = '${fencedCode}';
  end if;
  return null;
end $fence$`, settings));
  const { rows } = await client.query<{ name: string }>(long(`select tablename as name from pg_tables where schemaname = $1 and tablename not in ('agent_core_owner', 'agent_core_identity') order by tablename`, settings, [schema]));
  for (const { name } of rows) {
    await client.query(long(`create or replace trigger agent_core_owner_fence before insert or update or delete or truncate on ${s}."${name.replaceAll('"', '""')}" for each statement execute function ${s}.agent_core_owner_fence()`, settings));
  }
  // The executor's check: the fence's own rule, keyed by a token rather than a session's settings. It runs as the
  // service's role (security definer), so the role it is granted to needs no privilege on any table; FOR SHARE needs
  // UPDATE privilege, which the function's owner has. search_path is pinned with pg_temp last, as the Postgres
  // documentation says for a security definer function, and PUBLIC may not run it.
  await client.query("begin");
  try {
    await client.query(long(`create or replace function ${s}.agent_core_owner_check(token text) returns bigint language plpgsql security definer set search_path = pg_catalog, pg_temp as $check$
declare found_epoch bigint;
begin
  select epoch into found_epoch from ${s}.agent_core_owner where id = 1 and acquisition_hash = encode(sha256(convert_to(coalesce(token, ''), 'UTF8')), 'hex') for share;
  if not found or exists (select 1 from ${s}.agent_core_owner where id = 2 and epoch > found_epoch) then
    raise exception 'agent-core: not the current owner' using errcode = '${notOwnerCode}';
  end if;
  return found_epoch;
end $check$`, settings));
    await client.query(long(`revoke all on function ${s}.agent_core_owner_check(text) from public`, settings));
    if (role !== undefined) {
      await client.query(long(`grant usage on schema ${s} to ${role}`, settings));
      await client.query(long(`grant execute on function ${s}.agent_core_owner_check(text) to ${role}`, settings));
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
  return rows.length;
}

/** Holds the lock: checks every interval that this session still holds an advisory lock, and reports a loss once. */
function watch(client: pg.Client, schema: string, epoch: string, acquisition: string, settings: OwnershipSettings, log: (line: Record<string, unknown>) => void): Ownership {
  const checkMs = settings.checkSeconds * 1000;
  const hash = acquisitionHash(acquisition);
  let done = false;
  let checking = false;
  // A long statement of its own on the lock connection (the fence's DDL): the check would queue behind it and time
  // out, which is no loss. The statement's own failure, or the connection's, still is.
  let busy = 0;
  const own = async <T>(work: () => Promise<T>): Promise<T> => {
    busy += 1;
    try { return await work(); } finally { busy -= 1; }
  };
  let resolveLost: (reason: LostReason) => void = () => undefined;
  const lost = new Promise<LostReason>((resolve) => { resolveLost = resolve; });
  const stopWatching = (): void => {
    done = true;
    clearInterval(timer);
  };
  const lose = (reason: LostReason): void => {
    if (done) return;
    stopWatching();
    log({ event: "ownership-lost", reason });
    // Without waiting for a reply that may never come: the socket goes, and the lock with it if Postgres still has it.
    void client.end().catch(() => undefined);
    resolveLost(reason);
  };
  client.removeAllListeners("error");
  client.on("error", () => { lose("connection-failed"); });
  client.on("end", () => { lose("connection-ended"); });
  const timer = setInterval(() => {
    if (done || checking || busy > 0) return;
    checking = true;
    // query_timeout bounds the check to one interval; this session holds no other advisory lock.
    client.query<{ held: boolean }>("select exists (select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted) as held")
      .then(({ rows }) => { if (rows[0]?.held !== true) lose("lock-gone"); }, () => { lose("check-failed"); })
      .finally(() => { checking = false; });
  }, checkMs);
  timer.unref();
  return {
    epoch,
    acquisition,
    lost,
    fence: (checkRole) => own(() => fence(client, schema, settings, checkRole)),
    sessionOptions: (kind) => sessionOptions(epoch, hash, settings, kind, schema),
    sessionName: (kind) => sessionName(schema, epoch, kind),
    async release() {
      if (done) return;
      stopWatching();
      await client.end().catch(() => undefined);
    },
  };
}

/**
 * Every session of an owner carries its epoch and its acquisition's hash,
 * which the fence checks, and its name (sessionName), by which a new owner
 * may end it. Its transactions are read committed unless one asks otherwise,
 * which the fence refuses for a write. Its other settings bound how long a
 * session of a dead or cut-off owner can hold the epoch row and so delay the
 * next owner's bump: an open transaction ends after the ownership timeout
 * idle, and Postgres gives up on an unreachable peer in the same time. A
 * sweep's session also checks every second that its client is still there,
 * so ending the connection stops a statement in progress, even one waiting
 * for a lock.
 */
export function sessionOptions(epoch: string, hash: string, settings: OwnershipSettings, kind: "service" | "sweeps", schema: string): string {
  if (!/^[0-9]{1,18}$/.test(epoch)) throw new Error("the ownership epoch must be a whole number");
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("the acquisition hash must be 64 hex characters");
  const timeoutMs = String(settings.timeoutSeconds * 1000);
  const count = String(Math.max(1, Math.floor(settings.timeoutSeconds / settings.checkSeconds) - 1));
  const check = String(settings.checkSeconds);
  return [`agent_core.owner_epoch=${epoch}`, `agent_core.owner_acquisition_hash=${hash}`, "default_transaction_isolation=read\\ committed", `application_name=${sessionName(schema, epoch, kind)}`, `idle_in_transaction_session_timeout=${timeoutMs}`, `tcp_keepalives_idle=${check}`, `tcp_keepalives_interval=${check}`, `tcp_keepalives_count=${count}`, `tcp_user_timeout=${timeoutMs}`, ...(kind === "sweeps" ? ["client_connection_check_interval=1000"] : [])]
    .map((setting) => `-c ${setting}`).join(" ");
}
