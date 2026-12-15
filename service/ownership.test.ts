import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { acquireOwnership, acquisitionHash, fencedCode, type Holder, notOwnerCode, type Ownership, ownershipKey } from "./ownership.ts";
import { until } from "./test/until.ts";

// The ownership lock and its fence (ADR 0050) on a real, throwaway Postgres
// that AGENT_CORE_TEST_DATABASE_URL names; without it the tests are skipped.
// The lock is the database and the schema. Each test uses schemas of its
// own, never agent_memory, which service/main.test.ts runs, so the two files
// never contend for one lock. All names are synthetic.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const settings = { checkSeconds: 1, timeoutSeconds: 3 };
const held: Ownership[] = [];
const clients: (pg.Client | pg.Pool)[] = [];
const schemas: string[] = [];
afterEach(async () => {
  await Promise.all(held.splice(0).map((ownership) => ownership.release()));
  await Promise.all(clients.splice(0).map((client) => client.end().catch(() => undefined)));
});
afterAll(async () => {
  if (url === undefined) return;
  const admin = await client();
  for (const schema of schemas) await admin.query(`drop schema if exists "${schema}" cascade`);
  await admin.end();
});

const schema = () => { const name = `own_${randomUUID().replaceAll("-", "").slice(0, 12)}`; schemas.push(name); return name; };
async function client(options?: string): Promise<pg.Client> {
  const opened = new pg.Client({ connectionString: url ?? "", ...(options === undefined ? {} : { options }) });
  await opened.connect();
  return opened;
}

/** Takes the lock for a team and schema; its log lines, whether it is still waiting, and what it said it waits for. */
function take(team: string, name: string, connectionString = url ?? "") {
  const lines: Record<string, unknown>[] = [];
  const holders: Holder[] = [];
  let waiting = false;
  const taken = acquireOwnership({ database: { connectionString }, team, schema: name, settings, log: (line) => { lines.push(line); }, onWaiting: (holder) => { waiting = true; holders.push(holder); } })
    .then((ownership) => { held.push(ownership); return ownership; });
  return { taken, lines, holders, waiting: () => waiting };
}
const within = <T>(promise: Promise<T>, ms: number) => Promise.race([promise.then(() => "taken"), new Promise((resolve) => setTimeout(() => { resolve("waiting"); }, ms))]);
/** Ends the lock's session from Postgres's side, as an operator, a failover or a network split would. */
async function endLockSession(name: string): Promise<void> {
  const admin = await client();
  await admin.query("select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and objsubid = 1 and database = (select oid from pg_database where datname = current_database()) and ((classid::bigint << 32) | objid::bigint) = $1::bigint", [ownershipKey(name)]);
  await admin.end();
}

describe.skipIf(url === undefined)("the ownership lock", () => {
  it("is one lock per database and schema: another schema takes its own at once, and another copy of the team waits, then takes over", async () => {
    const shared = schema();
    const first = take("cobalt-harbor", shared);
    const firstOwner = await first.taken;
    const elsewhere = take("cobalt-harbor", schema());
    expect(await within(elsewhere.taken, 2000)).toBe("taken");
    // Each hold of the lock draws its own acquisition, which no copy of the database can repeat, and row 1 holds only
    // its hash, so a dump of the database holds no token the executor would take (ADR 0050).
    expect(firstOwner.acquisition).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const admin = await client();
    clients.push(admin);
    expect((await admin.query(`select acquisition_hash from "${shared}".agent_core_owner where id = 1`)).rows).toEqual([{ acquisition_hash: acquisitionHash(firstOwner.acquisition) }]);
    expect(JSON.stringify((await admin.query(`select * from "${shared}".agent_core_owner`)).rows)).not.toContain(firstOwner.acquisition);
    expect((await elsewhere.taken).acquisition).not.toBe(firstOwner.acquisition);
    const next = take("cobalt-harbor", shared);
    expect(await within(next.taken, 2500)).toBe("waiting");
    expect(next.waiting()).toBe(true);
    expect(next.lines).toEqual([{ event: "ownership-waiting", ownershipCheckSeconds: 1, ownershipTimeoutSeconds: 3, holderTeam: "cobalt-harbor", sameTeam: true }]);
    // A release frees it at once; the waiting copy takes it at its next try, with the next epoch and its own acquisition.
    const releasedAt = Date.now();
    await firstOwner.release();
    const taken = await next.taken;
    expect(Date.now() - releasedAt).toBeLessThan(settings.checkSeconds * 1000 + 1500);
    expect(Number(taken.epoch)).toBe(Number(firstOwner.epoch) + 1);
    expect(taken.acquisition).not.toBe(firstOwner.acquisition);
    expect(next.lines.at(-1)).toEqual({ event: "ownership-acquired", waitedMs: expect.any(Number) as unknown });
  });

  // Review layer on e3f20f95, item 1: a waiting copy of another team took the schema over as soon as the holder let go,
  // and its start-up sweeps then ran on the first team's rows. The schema is now bound to the team that first claimed it.
  it("binds the schema to the team that first claims it: another team's copy waits, never bumps the epoch, while the holder is away and after it is back", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const a = await take("cobalt-harbor", name).taken;
    const epochs = async () => (await admin.query<{ id: number; epoch: string }>(`select id, epoch::text from "${name}".agent_core_owner order by id`)).rows;
    const before = await epochs();
    const other = take("slate-river", name);
    await a.release();
    // The holder is away for several checks: the other team still waits, says why, and writes nothing.
    expect(await within(other.taken, 3500)).toBe("waiting");
    expect(other.lines).toContainEqual({ event: "ownership-waiting", ownershipCheckSeconds: 1, ownershipTimeoutSeconds: 3, holderTeam: "cobalt-harbor", sameTeam: false, reason: "schema-bound" });
    expect(other.holders.at(-1)).toEqual({ team: "cobalt-harbor", bound: true });
    expect(await epochs()).toEqual(before);
    // The schema's own team takes it back at once, though the other copy has waited longer.
    const back = await take("cobalt-harbor", name).taken;
    expect(Number(back.epoch)).toBe(Number(a.epoch) + 1);
    expect(await within(other.taken, 1500)).toBe("waiting");
    // A deliberate rename is an operator's act: with the old team's copy stopped, the binding changes and the other team takes it.
    await back.release();
    await admin.query(`update "${name}".agent_core_identity set team = 'slate-river'`);
    const renamed = await other.taken;
    expect(Number(renamed.epoch)).toBe(Number(back.epoch) + 1);
  });

  // Review of #241 at 1b5be027: a schema owned before whose identity row was deleted was claimed again by whichever team
  // came next, which wrote a new identity with its own team and kept the old team's rows. Only a first claim writes one.
  it("leaves a schema owned before alone when its identity is missing, whichever team asks, until an operator restores it", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const a = await take("cobalt-harbor", name).taken;
    await admin.query(`create table "${name}".items (id text primary key)`);
    await admin.query(`insert into "${name}".items values ('cobalt-row')`);
    await a.release();
    const epochs = async () => (await admin.query<{ id: number; epoch: string }>(`select id, epoch::text from "${name}".agent_core_owner order by id`)).rows;
    const before = await epochs();
    await admin.query(`delete from "${name}".agent_core_identity`);
    const other = take("slate-river", name);
    expect(await within(other.taken, 3500)).toBe("waiting");
    expect(other.lines).toContainEqual({ event: "ownership-waiting", ownershipCheckSeconds: 1, ownershipTimeoutSeconds: 3, reason: "identity-missing" });
    expect(other.holders.at(-1)).toEqual({ orphaned: true });
    // Its own team's copy waits too: the binding is the operator's to restore, not the next copy's to guess.
    const own = take("cobalt-harbor", name);
    expect(await within(own.taken, 2500)).toBe("waiting");
    // With the table dropped as well, the same.
    await admin.query(`drop table "${name}".agent_core_identity`);
    expect(await within(own.taken, 2500)).toBe("waiting");
    expect(await within(other.taken, 10)).toBe("waiting");
    expect(await epochs()).toEqual(before);
    expect((await admin.query(`select id from "${name}".items`)).rows).toEqual([{ id: "cobalt-row" }]);
    // The operator's repair (docs/operating.md): the identity back, with the schema's team.
    await admin.query(`create table if not exists "${name}".agent_core_identity (id integer primary key check (id = 1), team text not null, since timestamptz not null default now())`);
    await admin.query(`insert into "${name}".agent_core_identity (id, team) values (1, 'cobalt-harbor')`);
    const back = await own.taken;
    expect(Number(back.epoch)).toBe(Number(a.epoch) + 1);
    expect(await within(other.taken, 1500)).toBe("waiting");
  });

  it("lets exactly one of two teams racing for a fresh schema claim it; the other waits, bound to the winner", async () => {
    const name = schema();
    const [cobalt, slate] = [take("cobalt-harbor", name), take("slate-river", name)];
    const winner = await Promise.race([cobalt.taken.then(() => cobalt), slate.taken.then(() => slate)]);
    const loser = winner === cobalt ? slate : cobalt;
    const team = winner === cobalt ? "cobalt-harbor" : "slate-river";
    expect(await within(loser.taken, 2500)).toBe("waiting");
    await (await winner.taken).release();
    expect(await within(loser.taken, 2500)).toBe("waiting");
    expect(loser.lines).toContainEqual({ event: "ownership-waiting", ownershipCheckSeconds: 1, ownershipTimeoutSeconds: 3, holderTeam: team, sameTeam: false, reason: "schema-bound" });
  });

  it("fails on its first try when Postgres cannot be reached, rather than waiting", async () => {
    const lines: Record<string, unknown>[] = [];
    await expect(acquireOwnership({ database: { connectionString: "postgres://agent:synthetic@127.0.0.1:1/agent" }, team: "cobalt-harbor", schema: "own_unreached", settings, log: (line) => { lines.push(line); } })).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(lines).toEqual([]);
  });

  it("reports a loss once when Postgres ends its session, and a release reports none", async () => {
    const name = schema();
    const holder = await take("cobalt-harbor", name).taken;
    await endLockSession(name);
    expect(await Promise.race([holder.lost, new Promise((resolve) => setTimeout(() => { resolve("not lost"); }, 3000))])).toMatch(/^(connection-ended|connection-failed|check-failed)$/);
    expect(await within(take("cobalt-harbor", name).taken, 2500)).toBe("taken");
    const released = await take("slate-river", schema()).taken;
    await released.release();
    expect(await Promise.race([released.lost, new Promise((resolve) => setTimeout(() => { resolve("not lost"); }, 2500))])).toBe("not lost");
  });
});

// The fence: a deletion the old owner sent before it lost the lock, still blocked in SQL when the new owner takes
// over and writes, is refused by Postgres once it runs, and the new owner's row survives. Without the fence, the
// old deletion deletes the new owner's row.
describe.skipIf(url === undefined)("the ownership fence", () => {
  it("refuses the old owner's deletion that was blocked in SQL when the new owner took over, and keeps the new owner's row", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const a = await take("cobalt-harbor", name).taken;
    await admin.query(`create table "${name}".items (id text primary key, owner text not null)`);
    await admin.query(`create table "${name}".gate (open boolean)`);
    expect(await a.fence()).toBe(2);
    await admin.query(`insert into "${name}".items values ('thread-1', 'old')`);
    const oldSession = await client(a.sessionOptions("service"));
    clients.push(oldSession);
    // The old owner's deletion takes items' lock, then waits in SQL for gate's, before its fence trigger has run.
    const blocker = await client();
    clients.push(blocker);
    await blocker.query(`begin; lock table "${name}".gate in access exclusive mode`);
    const deletion = oldSession.query(`delete from "${name}".items using "${name}".gate where items.id = 'thread-1'`).then(() => "deleted", (error: unknown) => (error as { code?: string }).code);
    await until(async () => (await admin.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like 'delete from%items using%'")).rows.length > 0, "the delete to wait on its lock", 5000);
    // The old owner loses the lock; the new owner takes it, bumps the epoch, and writes the thread again.
    await endLockSession(name);
    await a.lost;
    const b = await take("cobalt-harbor", name).taken;
    expect(Number(b.epoch)).toBe(Number(a.epoch) + 1);
    const newSession = await client(b.sessionOptions("service"));
    clients.push(newSession);
    await newSession.query(`insert into "${name}".items values ('thread-1', 'new') on conflict (id) do update set owner = 'new'`);
    // The old deletion is released. Postgres refuses it, and the new owner's row is still there.
    await blocker.query("commit");
    expect(await deletion).toBe(fencedCode);
    expect((await admin.query(`select owner from "${name}".items`)).rows).toEqual([{ owner: "new" }]);
    // Every later write from the old owner's sessions is refused as well; a session without an epoch, such as an operator's, is not fenced.
    await expect(oldSession.query(`delete from "${name}".items`)).rejects.toMatchObject({ code: fencedCode });
    await expect(oldSession.query(`truncate "${name}".items`)).rejects.toMatchObject({ code: fencedCode });
    await admin.query(`update "${name}".gate set open = true`);
  });

  it("waits at most one check for an old owner's transaction past the fence, then ends its session, so nothing of the old owner commits after the new owner starts", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const a = await take("cobalt-harbor", name).taken;
    await admin.query(`create table "${name}".items (id text primary key)`);
    await a.fence();
    const oldSession = await client(a.sessionOptions("service"));
    clients.push(oldSession);
    oldSession.on("error", () => undefined);
    // An old transaction that passed the fence holds the epoch row and sits idle, as in a frozen process.
    await oldSession.query(`begin; insert into "${name}".items values ('before')`);
    await endLockSession(name);
    await a.lost;
    const startedAt = Date.now();
    const next = take("cobalt-harbor", name);
    // The new owner has the lock and its claim, and waits in its bump. Meanwhile a statement the old owner starts now
    // is refused at once, before the bump: the claim fences it.
    await until(async () => (await admin.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like 'insert into%agent_core_owner%'")).rows.length > 0, "the claim to wait on its lock", 5000);
    const another = await client(a.sessionOptions("service"));
    clients.push(another);
    await expect(another.query(`insert into "${name}".items values ('during')`)).rejects.toMatchObject({ code: fencedCode });
    const b = await next.taken;
    // One check of waiting, then the old session is ended and the bump goes through.
    expect(Date.now() - startedAt).toBeLessThan(settings.checkSeconds * 1000 + 2000);
    expect(Number(b.epoch)).toBe(Number(a.epoch) + 1);
    expect(next.lines).toContainEqual(expect.objectContaining({ event: "ownership-sessions-ended" }));
    await expect(oldSession.query("commit")).rejects.toThrow();
    await expect(another.query(`insert into "${name}".items values ('after')`)).rejects.toMatchObject({ code: fencedCode });
    expect((await admin.query(`select id from "${name}".items`)).rows).toEqual([]);
  });

  it("takes over within two checks when the old owner's write passed the fence and then blocked on another row, with its SQL connection still open", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const a = await take("cobalt-harbor", name).taken;
    await admin.query(`create table "${name}".items (id text primary key, owner text not null)`);
    await a.fence();
    await admin.query(`insert into "${name}".items values ('thread-1', 'old'), ('thread-2', 'old')`);
    // Another session holds thread-2's row, so the old owner's update passes the fence, takes the epoch row, and blocks.
    const blocker = await client();
    clients.push(blocker);
    await blocker.query(`begin; select 1 from "${name}".items where id = 'thread-2' for update`);
    const oldSession = await client(a.sessionOptions("service"));
    clients.push(oldSession);
    oldSession.on("error", () => undefined);
    const update = oldSession.query(`update "${name}".items set owner = 'old-late'`).then(() => "updated", (error: unknown) => (error as { code?: string }).code ?? "failed");
    await until(async () => (await admin.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like 'update%items set owner%'")).rows.length > 0, "the update to wait on its lock", 5000);
    // The old owner loses only its lock connection; the blocked statement's connection stays open and active.
    const lostAt = Date.now();
    await endLockSession(name);
    await a.lost;
    const next = take("cobalt-harbor", name);
    const b = await next.taken;
    // Within one check to see the lock free and one check of waiting in the bump, with scheduling slack.
    expect(Date.now() - lostAt).toBeLessThan(2 * settings.checkSeconds * 1000 + 2000);
    expect(Number(b.epoch)).toBe(Number(a.epoch) + 1);
    expect(next.lines).toContainEqual({ event: "ownership-sessions-ended", sessions: 1 });
    // The blocked statement ended with its session; it changed nothing, and the old owner's later writes are refused.
    expect(await update).not.toBe("updated");
    await blocker.query("commit");
    expect((await admin.query(`select id, owner from "${name}".items order by id`)).rows).toEqual([{ id: "thread-1", owner: "old" }, { id: "thread-2", owner: "old" }]);
    const later = await client(a.sessionOptions("service"));
    clients.push(later);
    await expect(later.query(`delete from "${name}".items`)).rejects.toMatchObject({ code: fencedCode });
  });

  // Review of #241 at e3f20f95: the takeover ended every session that held a lock on the epoch's table, an operator's
  // included, even one whose SELECT ... FOR UPDATE matched no row. It now ends only sessions named as this schema's
  // service with an older epoch (ownership.ts sessionName), and waits for any other.
  it("ends only the displaced owner's sessions: an operator's beside them survives, and one holding the epoch row is waited for, not ended", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const a = await take("cobalt-harbor", name).taken;
    await admin.query(`create table "${name}".items (id text primary key)`);
    await a.fence();
    // A real blocker, the old owner's transaction past the fence; and beside it an operator's transaction that locks
    // the epoch's table but no row of it.
    const oldSession = await client(a.sessionOptions("service"));
    clients.push(oldSession);
    oldSession.on("error", () => undefined);
    await oldSession.query(`begin; insert into "${name}".items values ('before')`);
    const operator = await client();
    clients.push(operator);
    await operator.query(`begin; select * from "${name}".agent_core_owner where id = 99 for update`);
    await endLockSession(name);
    await a.lost;
    const next = take("cobalt-harbor", name);
    const b = await next.taken;
    expect(next.lines).toContainEqual({ event: "ownership-sessions-ended", sessions: 1 });
    await expect(oldSession.query("commit")).rejects.toThrow();
    expect((await operator.query("select 1 as alive")).rows).toEqual([{ alive: 1 }]);
    await operator.query("rollback");
    // An operator's session that holds the epoch row itself is not the new owner's to end: it waits, unready, says so,
    // and takes over once the operator lets go.
    await operator.query(`begin; select * from "${name}".agent_core_owner where id = 1 for share`);
    await endLockSession(name);
    await b.lost;
    const third = take("cobalt-harbor", name);
    expect(await within(third.taken, 2500)).toBe("waiting");
    expect(third.lines).toContainEqual({ event: "ownership-sessions-not-ended", sessions: 1 });
    expect(third.holders).toEqual([{ team: "cobalt-harbor", sessions: 1 }]);
    expect((await operator.query("select 1 as alive")).rows).toEqual([{ alive: 1 }]);
    await operator.query("commit");
    expect(Number((await third.taken).epoch)).toBe(Number(b.epoch) + 1);
  });

  // Review layer on e3f20f95, item 10: a default statement_timeout shorter than one check, as a managed Postgres may
  // set, cancelled the bump with 57014 before its lock_timeout, so the blocking session was never ended.
  it("ends a former owner's blocking session even when the database's default statement_timeout is shorter than a check", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const a = await take("cobalt-harbor", name).taken;
    await admin.query(`create table "${name}".items (id text primary key)`);
    await a.fence();
    const oldSession = await client(a.sessionOptions("service"));
    clients.push(oldSession);
    oldSession.on("error", () => undefined);
    await oldSession.query(`begin; insert into "${name}".items values ('before')`);
    await endLockSession(name);
    await a.lost;
    const short = `${url ?? ""}${(url ?? "").includes("?") ? "&" : "?"}options=${encodeURIComponent("-c statement_timeout=300")}`;
    const next = take("cobalt-harbor", name, short);
    const b = await next.taken;
    expect(Number(b.epoch)).toBe(Number(a.epoch) + 1);
    expect(next.lines).toContainEqual({ event: "ownership-sessions-ended", sessions: 1 });
    expect((await admin.query(`select id from "${name}".items`)).rows).toEqual([]);
  });

  // Review layer on e3f20f95, item 9: the holder's lock check queued behind the fence's own DDL on the lock connection,
  // timed out after one check, and the new owner declared its own lock lost.
  it("keeps its lock while the fence's DDL waits longer than a check for another session's table lock", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const a = await take("cobalt-harbor", name).taken;
    let lost = false;
    void a.lost.then(() => { lost = true; });
    await admin.query(`create table "${name}".items (id text primary key)`);
    const blocker = await client();
    clients.push(blocker);
    await blocker.query(`begin; lock table "${name}".items in access exclusive mode`);
    const fenced = a.fence();
    await new Promise((resolve) => setTimeout(resolve, settings.checkSeconds * 2500));
    expect(lost).toBe(false);
    await blocker.query("commit");
    expect(await fenced).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, settings.checkSeconds * 1500));
    expect(lost).toBe(false);
  });
});

// The fence compares the acquisition as well as the epoch, refuses a write in any transaction that is not read
// committed, and the executor's owner check is the fence's own rule, run through a security definer function that its
// role may call and nothing else (ADR 0050).
describe.skipIf(url === undefined)("the fence and the owner check", () => {
  // The research prototype's T5: a former owner's REPEATABLE READ transaction, opened before a new owner's claim, read
  // the claim row from its snapshot and wrote after the claim and before the bump. The fence now refuses that write.
  it("refuses a former owner's write in a repeatable read transaction opened before the claim, and the new owner's writes pass", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const a = await take("cobalt-harbor", name).taken;
    await admin.query(`create table "${name}".items (id text primary key)`);
    await a.fence();
    // Before any takeover the owner's sessions write in read committed, their default, as Mastra's do.
    const rc = await client(a.sessionOptions("service"));
    clients.push(rc);
    expect((await rc.query("show default_transaction_isolation")).rows).toEqual([{ default_transaction_isolation: "read committed" }]);
    await rc.query(`insert into "${name}".items values ('before')`);
    // The former owner's repeatable read transaction takes its snapshot now, before the claim.
    const rr = await client(a.sessionOptions("service"));
    clients.push(rr);
    await rr.query("begin isolation level repeatable read");
    await rr.query(`select count(*) from "${name}".items`);
    // An operator's session holds the epoch row, so the new owner's bump waits after its claim: the window T5 used.
    const operator = await client();
    clients.push(operator);
    await operator.query(`begin; select 1 from "${name}".agent_core_owner where id = 1 for share`);
    await endLockSession(name);
    await a.lost;
    const next = take("cobalt-harbor", name);
    await until(async () => (await admin.query<{ epoch: string }>(`select epoch::text as epoch from "${name}".agent_core_owner where id = 2`)).rows[0]?.epoch === String(Number(a.epoch) + 1), "the epoch bump", 5000);
    await expect(rr.query(`insert into "${name}".items values ('late')`)).rejects.toMatchObject({ code: fencedCode });
    await rr.query("rollback");
    await expect(rc.query(`insert into "${name}".items values ('late-rc')`)).rejects.toMatchObject({ code: fencedCode });
    await operator.query("commit");
    const b = await next.taken;
    // The new owner's writes pass, a plain statement and an explicit transaction alike.
    const mine = await client(b.sessionOptions("service"));
    clients.push(mine);
    await mine.query(`insert into "${name}".items values ('after')`);
    await mine.query("begin");
    await mine.query(`insert into "${name}".items values ('after-tx')`);
    await mine.query("commit");
    expect((await admin.query(`select id from "${name}".items order by id`)).rows).toEqual([{ id: "after" }, { id: "after-tx" }, { id: "before" }]);
  });

  // A database restored in place to a lower epoch can reach a former process's epoch again. The epoch alone would let
  // that process's sessions write; the acquisition hash beside it does not.
  it("refuses a former process's sessions when a database restored to a lower epoch reaches their epoch again", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const backup = await take("cobalt-harbor", name).taken;
    await admin.query(`create table "${name}".items (id text primary key)`);
    await backup.fence();
    const saved = (await admin.query<{ id: number; epoch: string; hash: string | null }>(`select id, epoch::text as epoch, acquisition_hash as hash from "${name}".agent_core_owner order by id`)).rows;
    await backup.release();
    const middle = await take("cobalt-harbor", name).taken;
    await middle.release();
    const a = await take("cobalt-harbor", name).taken;
    expect(Number(a.epoch)).toBe(Number(backup.epoch) + 2);
    const former = await client(a.sessionOptions("service"));
    clients.push(former);
    await former.query(`insert into "${name}".items values ('a')`);
    // The restore: the owner rows go back to the backup's, two epochs lower, while the former process still runs.
    await endLockSession(name);
    await a.lost;
    for (const row of saved) await admin.query(`update "${name}".agent_core_owner set epoch = $2, acquisition_hash = $3 where id = $1`, [row.id, row.epoch, row.hash]);
    // The next start bumps from the backup's epoch: one below the former process's, then to it.
    const between = await take("cobalt-harbor", name).taken;
    await between.release();
    const b = await take("cobalt-harbor", name).taken;
    expect(b.epoch).toBe(a.epoch);
    await expect(former.query(`insert into "${name}".items values ('a-late')`)).rejects.toMatchObject({ code: fencedCode });
    const mine = await client(b.sessionOptions("service"));
    clients.push(mine);
    await mine.query(`insert into "${name}".items values ('b')`);
    expect((await admin.query(`select id from "${name}".items order by id`)).rows).toEqual([{ id: "a" }, { id: "b" }]);
  });

  it("lets a role with only EXECUTE on the owner check pass it for the current owner, and read or write no table", async () => {
    const name = schema();
    const admin = await client();
    clients.push(admin);
    const role = `own_exec_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const other = `${role}_x`;
    await admin.query(`create role "${role}" login password 'synthetic'`);
    await admin.query(`create role "${other}" login password 'synthetic'`);
    try {
      const a = await take("cobalt-harbor", name).taken;
      await admin.query(`create table "${name}".items (id text primary key)`);
      await a.fence(role);
      // The login in the URL itself: node-postgres takes a connection string's user over a separate one.
      const as = async (login: string) => { const at = new URL(url ?? ""); at.username = login; at.password = "synthetic"; const opened = new pg.Client({ connectionString: at.toString() }); await opened.connect(); clients.push(opened); return opened; };
      const executor = await as(role);
      const check = `select "${name}".agent_core_owner_check($1) as epoch`;
      expect((await executor.query(check, [a.acquisition])).rows).toEqual([{ epoch: a.epoch }]);
      await expect(executor.query(check, [randomUUID()])).rejects.toMatchObject({ code: notOwnerCode });
      await expect(executor.query(`select * from "${name}".agent_core_owner`)).rejects.toMatchObject({ code: "42501" });
      await expect(executor.query(`select * from "${name}".agent_core_identity`)).rejects.toMatchObject({ code: "42501" });
      await expect(executor.query(`select * from "${name}".items`)).rejects.toMatchObject({ code: "42501" });
      await expect(executor.query(`insert into "${name}".items values ('x')`)).rejects.toMatchObject({ code: "42501" });
      await expect(executor.query(`update "${name}".agent_core_owner set epoch = 0`)).rejects.toMatchObject({ code: "42501" });
      // PUBLIC may not run it: a role it was not granted to cannot ask at all.
      const stranger = await as(other);
      await expect(stranger.query(check, [a.acquisition])).rejects.toMatchObject({ code: "42501" });
      // The function runs with a pinned search_path, pg_temp last.
      expect((await admin.query(`select prosecdef, proconfig from pg_proc where oid = $1::regprocedure`, [`"${name}".agent_core_owner_check(text)`])).rows).toEqual([{ prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] }]);
      // A new owner's start-up recreates it and grants it again; the old owner's token no longer passes.
      await endLockSession(name);
      await a.lost;
      const b = await take("cobalt-harbor", name).taken;
      await b.fence(role);
      await expect(executor.query(check, [a.acquisition])).rejects.toMatchObject({ code: notOwnerCode });
      expect((await executor.query(check, [b.acquisition])).rows).toEqual([{ epoch: b.epoch }]);
    } finally {
      await Promise.all(clients.splice(0).map((opened) => opened.end().catch(() => undefined)));
      const cleanup = await client();
      await cleanup.query(`drop owned by "${role}", "${other}"`);
      await cleanup.query(`drop role "${role}"`);
      await cleanup.query(`drop role "${other}"`);
      await cleanup.end();
    }
  });
});
