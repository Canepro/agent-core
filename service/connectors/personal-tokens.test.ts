import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { EnvelopeError, parseKeyring } from "../secrets/envelope.ts";
import { reveal } from "../secrets/reveal.ts";
import { seal } from "../secrets/types.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { deferred } from "../test/interleavings.ts";
import { personalSignIn } from "./personal-signin.ts";
import { readAccountStatus } from "../token-agent/transport.ts";
import { connectorCommand } from "./command.ts";
import { bindPersonalToken, breakerTrips, defaultSweepLimits, initPersonalTokens, type PersonalCustody, personalSweepLimits, personalToken, personalTokenSweeper, revokePersonalTokens, sweepLeavers, type Transactional } from "./personal-tokens.ts";
import { acceptedSignInPolicies, addConnector, addPersonalConnector, find, readStampedRegistry, registeredPolicies, signInPolicyDigest, writeRegistry } from "./registry.ts";

// Personal token custody (decision 542, slice S1) on the Postgres AGENT_CORE_TEST_DATABASE_URL names, each case in
// its own schema: a lookup returns only the asker's row, a sealed value opens only where it was sealed, revoking
// erases it, and the leaver sweep revokes only accounts that are gone or deactivated.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 4 });
const schemas: string[] = [];
const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  if (pool === undefined) return;
  for (const schema of schemas) await pool.query(`drop schema if exists "${schema}" cascade`);
  await pool.end();
});

const keyring = parseKeyring(JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(32).toString("base64") } }));
const workspace = "https://chat.example.test";
const [connectorA, connectorB] = [randomUUID(), randomUUID()];
const [alice, bob, carol] = ["aliceUserId00001", "bobUserId0000002", "carolUserId00003"];

async function custody(db: pg.Pool): Promise<PersonalCustody> {
  const schema = `personal_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  schemas.push(schema);
  await db.query(`create schema "${schema}"`);
  await initPersonalTokens(db, schema);
  return { schema, keyring, workspace };
}

// The digest of the sign-in policy a token was bound under, and the ones its connector accepts now.
const policy = "5".repeat(64);
const policies = [policy];
const bind = (db: pg.Pool, at: PersonalCustody, userId: string, registrationId: string = connectorA, under = policy) =>
  bindPersonalToken(db, at, { registrationId, userId, agentId: "buddy", issuer: "https://accounts.example.test", policy: under, scopes: ["read"],
    access: seal(`synthetic-access-${userId}`), refresh: seal(`synthetic-refresh-${userId}`) });
const issuer = "https://accounts.example.test";
const opened = async (db: pg.Pool, at: PersonalCustody, userId: string, registrationId: string = connectorA, agentId = "buddy", accepted: readonly string[] = policies) => {
  const found = await personalToken(db, at, { registrationId, userId, agentId, issuer, policies: accepted });
  return found.ok ? reveal(found.access) : found.reason;
};
const refusal = async (run: Promise<unknown>) => { try { await run; return "opened"; } catch (error) { return error instanceof EnvelopeError ? error.reason : String(error); } };
const sealedColumns = async (db: pg.Pool, at: PersonalCustody, userId: string) => (await db.query<Record<string, unknown>>(
  `select key_id, access_ct_b64, refresh_ct_b64, access_nonce_hex, refresh_tag_hex, revoked_reason from "${at.schema}".connector_personal_tokens where user_id = $1`, [userId])).rows;

describe.skipIf(pool === undefined)("personal connector tokens on Postgres", () => {
  async function expiring(db: pg.Pool) {
    const at = await custody(db);
    const fixture = await connectorFixture();
    const { registrationId, personal, ...endpoint } = fixture.register("catalog");
    const who = { agentId: "reader", userId: alice, registrationId };
    const bindDue = (userId: string) => bindPersonalToken(db, at, { ...who, userId, issuer: personal.issuer, policy: signInPolicyDigest(personal, endpoint),
      access: seal("synthetic-initial-access"), refresh: seal("synthetic-initial-refresh"), expiresAt: new Date(Date.now() + 30_000), scopes: ["read"] });
    const id = await bindDue(alice);
    const service = personalSignIn({ pool: db, custody: at, secrets: { dir: undefined }, appId: "relay", log: () => undefined,
      updateCard: () => Promise.resolve(), registryFile: fixture.registryFile, settings: { redirectUrl: workspace, ttlSeconds: 600 } });
    const row = async () => (await db.query<{ revoked_reason: string | null; last_used_at: Date }>(
      `select revoked_reason, last_used_at from "${at.schema}".connector_personal_tokens where token_id=$1`, [id])).rows[0];
    return { fixture, at, id, row, who, bindDue, stored: () => personalToken(db, at, { ...who, issuer: personal.issuer, policies: acceptedSignInPolicies(personal, endpoint) }),
      lookup: (userId = alice) => service.lookupToken({ ...who, userId }) };
  }

  it("A3 refreshes once across pool clients, rotates in place, throttles touches and refuses an unreadable registry", async () => {
    if (!pool) throw new Error("no database");
    const t = await expiring(pool);
    onTestFinished(t.fixture.close);
    const results = await Promise.all([t.lookup(), t.lookup()]);
    expect(t.fixture.refresh.count).toBe(1);
    expect(results.every(r => r.ok && r.tokenId === t.id && reveal(r.access) === t.fixture.refresh.access &&
      r.refresh !== undefined && reveal(r.refresh) === t.fixture.refresh.next)).toBe(true);
    const first = await t.row();
    expect(first?.last_used_at).toBeInstanceOf(Date);
    await t.lookup();
    expect(await t.row()).toEqual(first);
    rmSync(t.fixture.registryFile);
    expect(await t.lookup()).toMatchObject({ ok: false });
    expect((await t.row())?.revoked_reason).toBeNull();
  });

  // The exact revoke connection must wait for an advisory lock, not merely the token row lock.
  async function revoking(db: pg.Pool, schema: string, which: Parameters<typeof revokePersonalTokens>[2]) {
    const client = await db.connect();
    const pid = (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
    const done = revokePersonalTokens({ connect: () => Promise.resolve(client) }, schema, which, "operator");
    await vi.waitFor(async () => {
      const waiting = await db.query("select 1 from pg_locks where pid=$1 and locktype='advisory' and not granted", [pid]);
      expect(waiting.rowCount).toBe(1);
    }, { timeout: 3000 });
    return { done };
  }

  it.each(["pair", "connector", "person"] as const)("A3 a %s revoke waits for rotation and erases the new pair", async (scope) => {
    if (!pool) throw new Error("no database");
    const t = await expiring(pool);
    onTestFinished(t.fixture.close);
    const entered = deferred<undefined>(), release = deferred<undefined>();
    t.fixture.refresh.hold = () => { entered.resolve(undefined); return release.promise; };
    const first = t.lookup();
    await Promise.race([entered.promise, first.then(() => { throw new Error("refresh-skipped"); })]);
    const which = scope === "person" ? { userId: alice } : scope === "connector" ? { registrationId: t.who.registrationId } : t.who;
    const revoke = await revoking(pool, t.at.schema, which).finally(() => { release.resolve(undefined); });
    expect((await first).ok).toBe(true);
    expect(await revoke.done).toBe(1);
    expect(await t.lookup()).toEqual({ ok: false, reason: "personal-token-revoked" });
  });

  it.each(["max-age", "refresh-refused"] as const)("A3 erases on %s", async (reason) => {
    if (!pool) throw new Error("no database");
    const t = await expiring(pool);
    onTestFinished(t.fixture.close);
    if (reason === "max-age") await pool.query(`update "${t.at.schema}".connector_personal_tokens set created_at=now()-interval '91 days'`);
    else t.fixture.refresh.failure = { status: 400, error: "invalid_grant" };
    expect(await t.lookup()).toEqual({ ok: false, reason: "personal-token-revoked" });
    expect((await t.row())?.revoked_reason).toBe(reason);
    expect(t.fixture.refresh.count).toBe(reason === "max-age" ? 0 : 1);
  });

  it("A3 admits one refresh after an issuer outage until that probe succeeds", async () => {
    if (!pool) throw new Error("no database");
    const t = await expiring(pool);
    onTestFinished(t.fixture.close);
    const others = Array.from({ length: 10 }, (_, i) => "waiting-" + String(i));
    await Promise.all(others.map(t.bindDue));
    t.fixture.refresh.failure = { status: 503, error: "temporarily_unavailable" };
    expect(await t.lookup()).toMatchObject({ reason: "personal-unavailable" });
    t.fixture.refresh.failure = undefined;
    await new Promise<void>(resolve => setTimeout(resolve, 5100));
    const entered = deferred<undefined>(), release = deferred<undefined>();
    t.fixture.refresh.hold = () => {
      entered.resolve(undefined);
      return t.fixture.refresh.count === 2 ? release.promise : Promise.resolve();
    };
    const probe = t.lookup();
    await Promise.race([entered.promise, probe.then(() => { throw new Error("refresh-skipped"); })]);
    try {
      const waiting = await Promise.all(others.map(t.lookup));
      expect(waiting.every(r => !r.ok && r.reason === "personal-unavailable")).toBe(true);
      expect(t.fixture.refresh.count).toBe(2);
      expect(pool.totalCount - pool.idleCount).toBe(1);
    } finally { release.resolve(undefined); await probe; }
    expect((await t.lookup(others[0])).ok).toBe(true);
    expect(t.fixture.refresh.count).toBe(3);
  }, 20_000);

  it("A3 ten waiting lookups for one refresh leave the other pool clients free", async () => {
    if (!pool) throw new Error("no database");
    const t = await expiring(pool);
    onTestFinished(t.fixture.close);
    const entered = deferred<undefined>(), release = deferred<undefined>();
    t.fixture.refresh.hold = () => { entered.resolve(undefined); return release.promise; };
    const first = t.lookup();
    await Promise.race([entered.promise, first.then(() => { throw new Error("refresh-skipped"); })]);
    const waiting = Array.from({ length: 10 }, () => t.lookup());
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(pool.waitingCount).toBe(0);
      expect(pool.totalCount - pool.idleCount).toBe(1);
      expect(await t.lookup(bob)).toMatchObject({ reason: "personal-token-required" });
    } finally {
      release.resolve(undefined);
      await Promise.all([first, ...waiting]);
    }
    expect(t.fixture.refresh.count).toBe(1);
  });

  it("A3 a hung issuer releases custody for a waiting revoke and a racing lookup sees the revocation", async () => {
    if (!pool) throw new Error("no database");
    const t = await expiring(pool);
    onTestFinished(t.fixture.close);
    const entered = deferred<undefined>(), release = deferred<undefined>();
    t.fixture.refresh.hold = () => { entered.resolve(undefined); return release.promise; };
    const first = t.lookup().catch(() => ({ ok: false }));
    await Promise.race([entered.promise, first.then(() => { throw new Error("refresh-skipped"); })]);
    try {
      const { done } = await revoking(pool, t.at.schema, t.who);
      const racing = t.stored();
      expect((await first).ok).toBe(false);
      expect(await done).toBe(1);
      expect(await racing).toEqual({ ok: false, reason: "personal-token-revoked" });
      const checkout = vi.spyOn(pool, "connect");
      try {
        expect(await t.lookup(bob)).toEqual({ ok: false, reason: "personal-unavailable" });
        expect(checkout).not.toHaveBeenCalled();
        expect(t.fixture.refresh.count).toBe(1);
      } finally { checkout.mockRestore(); }
    } finally { release.resolve(undefined); }
  }, 15_000);

  it("returns only the asker's own row, for an agent the person allowed", async () => {
    if (pool === undefined) throw new Error("no test database");
    const at = await custody(pool);
    await bind(pool, at, alice);
    await bind(pool, at, bob);
    expect(await opened(pool, at, alice)).toBe(`synthetic-access-${alice}`);
    expect(await opened(pool, at, bob)).toBe(`synthetic-access-${bob}`);
    expect(await opened(pool, at, carol)).toBe("personal-token-required");
    expect(await opened(pool, at, alice, connectorB)).toBe("personal-token-required");
    expect(await opened(pool, at, alice, connectorA, "other-agent")).toBe("personal-agent-not-allowed");
    // A new sign-in replaces the row: a new token id, the old one revoked and erased.
    const first = await personalToken(pool, at, { registrationId: connectorA, userId: alice, agentId: "buddy", issuer, policies });
    await bind(pool, at, alice);
    const second = await personalToken(pool, at, { registrationId: connectorA, userId: alice, agentId: "buddy", issuer, policies });
    expect(first.ok && second.ok && first.tokenId !== second.tokenId).toBe(true);
    expect((await sealedColumns(pool, at, alice)).filter((row) => row["revoked_reason"] === "rebound"))
      .toEqual([{ key_id: null, access_ct_b64: null, refresh_ct_b64: null, access_nonce_hex: null, refresh_tag_hex: null, revoked_reason: "rebound" }]);
  });

  it("refuses to open a row moved to another person, connector, schema or Rocket.Chat workspace", async () => {
    if (pool === undefined) throw new Error("no test database");
    const at = await custody(pool);
    await bind(pool, at, alice);
    const lookup = (custodyAt: PersonalCustody, userId: string, registrationId: string) => personalToken(pool, custodyAt, { registrationId, userId, agentId: "buddy", issuer, policies });
    expect(await refusal(lookup({ ...at, workspace: "https://other-chat.example.test" }, alice, connectorA))).toBe("open-failed");
    // The access and refresh values swapped within their own row.
    const swapped = await custody(pool);
    await bind(pool, swapped, alice);
    expect(await refusal(lookup(swapped, alice, connectorA))).toBe("opened");
    await pool.query(`update "${swapped.schema}".connector_personal_tokens set access_nonce_hex = refresh_nonce_hex, access_ct_b64 = refresh_ct_b64,
      access_tag_hex = refresh_tag_hex, refresh_nonce_hex = access_nonce_hex, refresh_ct_b64 = access_ct_b64, refresh_tag_hex = access_tag_hex`);
    expect(await refusal(lookup(swapped, alice, connectorA))).toBe("open-failed");
    const other = await custody(pool);
    await pool.query(`insert into "${other.schema}".connector_personal_tokens select * from "${at.schema}".connector_personal_tokens`);
    expect(await refusal(lookup(other, alice, connectorA))).toBe("open-failed");
    await pool.query(`update "${at.schema}".connector_personal_tokens set registration_id = $1`, [connectorB]);
    expect(await refusal(lookup(at, alice, connectorB))).toBe("open-failed");
    await pool.query(`update "${at.schema}".connector_personal_tokens set registration_id = $1, user_id = $2`, [connectorA, carol]);
    expect(await refusal(lookup(at, carol, connectorA))).toBe("open-failed");
  });

  it("erases the sealed bytes when an operator revokes one person's token, and every person's when the connector is removed", async () => {
    if (pool === undefined) throw new Error("no test database");
    const at = await custody(pool);
    const dir = mkdtempSync(join(tmpdir(), "personal-")); dirs.push(dir);
    const registryFile = join(dir, "connectors.json");
    const { registry, stamp } = readStampedRegistry(registryFile);
    const saved = addConnector(registry, { name: "catalog", url: "https://catalog.example.test/mcp", auth: "none" });
    writeRegistry(registryFile, saved, stamp);
    const registrationId = find(saved, "catalog").registrationId;
    await bind(pool, at, alice, registrationId);
    await bind(pool, at, bob, registrationId);
    const context = { registryFile, secrets: { dir: undefined }, personal: () => Promise.resolve({ db: pool, schema: at.schema, close: () => Promise.resolve() }) };
    // Without the engine's keyring the command cannot open a token to hand it back to its provider, and says so.
    const answer = await connectorCommand(["revoke", "--name", "catalog", "--user", alice], context);
    expect(answer).toEqual({ ok: true, connector: "catalog", user: alice, erased: 1, revokedAtProvider: 0, skipped: 1, skippedBecause: { "no-keyring": 1 } });
    expect(await sealedColumns(pool, at, alice))
      .toEqual([{ key_id: null, access_ct_b64: null, refresh_ct_b64: null, access_nonce_hex: null, refresh_tag_hex: null, revoked_reason: "operator" }]);
    expect(await opened(pool, at, alice, registrationId)).toBe("personal-token-revoked");
    expect(await opened(pool, at, bob, registrationId)).toBe(`synthetic-access-${bob}`);
    // A removal whose erase fails keeps the connector; one that erases leaves no personal row that holds a token.
    const failing = { registryFile, secrets: { dir: undefined }, personal: () => Promise.reject(new Error("database-unavailable")) };
    expect(await connectorCommand(["remove", "--name", "catalog"], failing)).toEqual({ ok: false, reason: "connector-command-failed" });
    expect(readStampedRegistry(registryFile).registry.connectors.map((c) => c.name)).toEqual(["catalog"]);
    expect(await connectorCommand(["remove", "--name", "catalog"], context)).toEqual({ ok: true, connector: "catalog", removed: true, erased: 1, revokedAtProvider: 0, skipped: 1, skippedBecause: { "no-keyring": 1 } });
    expect((await pool.query(`select count(*)::int as held from "${at.schema}".connector_personal_tokens
      where registration_id = $1 and (revoked_at is null or key_id is not null or access_ct_b64 is not null or refresh_ct_b64 is not null)`, [registrationId])).rows)
      .toEqual([{ held: 0 }]);
    expect(await opened(pool, at, bob, registrationId)).toBe("personal-token-revoked");
  });

  it("erases what a policy change or a remove stopped after its registry write left behind, and keeps a sign-in made under the new policy", async () => {
    if (pool === undefined) throw new Error("no test database");
    const at = await custody(pool);
    const dir = mkdtempSync(join(tmpdir(), "personal-")); dirs.push(dir);
    const registryFile = join(dir, "connectors.json");
    const personal = { issuer, authorizationEndpoint: `${issuer}/authorize`, tokenEndpoint: `${issuer}/token`, clientId: "synthetic-client", tokenAuth: "none" as const,
      issParameter: true, scopes: ["read"], emailMatch: "off" as const };
    let { registry, stamp } = readStampedRegistry(registryFile);
    for (const name of ["zoho", "crm"]) {
      registry = addPersonalConnector(registry, { name, url: `https://${name}.example.test/mcp`, personal });
      writeRegistry(registryFile, registry, stamp);
      stamp = readStampedRegistry(registryFile).stamp;
    }
    const [zoho, crm] = [find(registry, "zoho").registrationId, find(registry, "crm").registrationId];
    const loose = signInPolicyDigest(personal, find(registry, "zoho"));
    // Carol signed in to crm under the first custody release, which stored no policy.
    await bind(pool, at, carol, crm, loose);
    await pool.query(`alter table "${at.schema}".connector_personal_tokens drop column policy_sha256`);
    await initPersonalTokens(pool, at.schema);
    // The operator turns zoho's email rule on. The first erase commits, Alice's Connect was admitted under the old
    // rule and binds, the registry is written, and the database is gone before the second erase.
    let connects = 0;
    const flaky: Transactional = { connect: async () => {
      connects += 1;
      if (connects === 1) return pool.connect();
      await bind(pool, at, alice, zoho, loose);
      throw new Error("database-unavailable");
    } };
    const context = { registryFile, secrets: { dir: undefined }, personal: () => Promise.resolve({ db: flaky, schema: at.schema, close: () => Promise.resolve() }) };
    expect(await connectorCommand(["personal", "--name", "zoho", "--email-match", "required"], context)).toEqual({ ok: false, reason: "connector-command-failed" });
    const strict = find(readStampedRegistry(registryFile).registry, "zoho").personal;
    if (strict?.emailMatch !== "required") throw new Error("the registry was not written");
    // Bob signs in under the new rule; Carol's crm connector was removed by hand, leaving her token.
    await bind(pool, at, bob, zoho, signInPolicyDigest(strict, find(registry, "zoho")));
    await bind(pool, at, carol, connectorB, loose);
    // A sweep that cannot read the registry erases nothing and counts as failed, as does one whose erase fails.
    const failures: number[] = [];
    const reads = async (status: () => ReadonlyMap<string, readonly string[]> | undefined) => {
      let settled!: () => void;
      const swept = new Promise<void>((resolve) => { settled = resolve; });
      const sweeper = personalTokenSweeper({ db: pool, schema: at.schema, account: () => () => Promise.resolve("active" as const), log: () => undefined,
        failed: (n) => { failures.push(n); settled(); }, policies: status });
      await swept;
      await sweeper.stop();
    };
    await reads(() => undefined);
    await reads(() => { throw new Error("registry-unreadable"); });
    expect(failures).toEqual([1, 1]);
    expect((await pool.query(`select count(*)::int as held from "${at.schema}".connector_personal_tokens where revoked_at is null`)).rows).toEqual([{ held: 4 }]);
    // The next start erases the old-rule, policy-less and unregistered tokens and keeps Bob's.
    await reads(() => registeredPolicies(registryFile));
    expect(failures).toEqual([1, 1, 0]);
    expect((await sealedColumns(pool, at, alice)).map((row) => row["revoked_reason"])).toEqual(["operator"]);
    expect((await sealedColumns(pool, at, carol)).map((row) => row["revoked_reason"]).sort()).toEqual(["connector-removed", "operator"]);
    const accepted = acceptedSignInPolicies(strict, find(registry, "zoho"));
    expect(await opened(pool, at, bob, zoho, "buddy", accepted)).toBe(`synthetic-access-${bob}`);
    // No lookup opens one meanwhile: it is erased when asked for.
    await bind(pool, at, alice, zoho, loose);
    expect(await opened(pool, at, alice, zoho, "buddy", accepted)).toBe("personal-token-revoked");
    expect((await sealedColumns(pool, at, alice)).map((row) => [row["revoked_reason"], row["access_ct_b64"]])).toEqual([["operator", null], ["operator", null]]);
  });

  it("upgrades a first-release states table, empty or not: its links are dropped and the card's columns come with their checks", async () => {
    if (pool === undefined) throw new Error("no test database");
    for (const rows of [0, 1]) {
      const schema = `personal_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      schemas.push(schema);
      await pool.query(`create schema "${schema}"`);
      // The table as the first custody release made it.
      await pool.query(`create table "${schema}".connector_oauth_states (state_sha256 text primary key, user_id text not null, agent_id text not null, registration_id uuid not null,
        issuer text not null, key_id text not null, verifier_nonce_hex text not null, verifier_ct_b64 text not null, verifier_tag_hex text not null,
        created_at timestamptz not null default now(), expires_at timestamptz not null)`);
      if (rows > 0) await pool.query(`insert into "${schema}".connector_oauth_states values ($1, $2, 'buddy', $3, $4, 'k1', $5, 'c3ludGhldGlj', $6, now(), now() + interval '10 minutes')`,
        ["a".repeat(64), alice, connectorA, issuer, "0".repeat(24), "0".repeat(32)]);
      await initPersonalTokens(pool, schema);
      expect((await pool.query(`select count(*)::int as n from "${schema}".connector_oauth_states`)).rows).toEqual([{ n: 0 }]);
      const insert = (username: string | null) => pool.query(`insert into "${schema}".connector_oauth_states (state_sha256, user_id, username, agent_id, agent_name, room_id, registration_id, issuer,
        key_id, verifier_nonce_hex, verifier_ct_b64, verifier_tag_hex, expires_at) values ($1, $2, $3, 'buddy', 'Buddy', 'dm-1', $4, $5, 'k1', $6, 'c3ludGhldGlj', $7, now())`,
      ["b".repeat(64), alice, username, connectorA, issuer, "0".repeat(24), "0".repeat(32)]);
      await expect(insert("u".repeat(129))).rejects.toThrow(/check constraint/);
      await expect(insert(null)).rejects.toThrow(/null value/);
      await insert("alice");
    }
  });

  it("revokes only proved leavers, keeps unread accounts, and revokes nobody past the breaker", async () => {
    if (pool === undefined) throw new Error("no test database");
    const at = await custody(pool);
    const [dave, erin, frank, grace] = ["daveUserId000004", "erinUserId000005", "frankUserId00006", "graceUserId00007"];
    for (const userId of [alice, bob, carol, dave, erin, frank, grace]) await bind(pool, at, userId);
    await bind(pool, at, alice, connectorB);
    // users.info as Rocket.Chat answers it: proof of a leaver for alice and erin; nothing provable for the rest, dave's
    // empty-bodied 404 included.
    const answers: Record<string, [number, unknown]> = {
      [alice]: [400, { success: false, error: "User not found." }], [dave]: [404, {}], [erin]: [200, { success: true, user: { _id: erin, active: false } }],
      [bob]: [200, { success: true, user: { _id: bob, active: true } }], [carol]: [500, {}], [frank]: [200, { success: true, user: { _id: frank } }],
      [grace]: [400, { success: false, error: "Invalid params" }],
    };
    const fetch = (url: string | URL | Request) => {
      const [status, body] = answers[new URL(url instanceof Request ? url.url : url.toString()).searchParams.get("userId") ?? ""] ?? [500, {}];
      return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
    };
    const account = (userId: string) => readAccountStatus({ baseUrl: "https://chat.example.test", fetch }, userId);
    expect(await sweepLeavers(pool, at.schema, account)).toEqual({ revoked: 0, leavers: 2, unread: 4, breaker: true });
    expect(await opened(pool, at, alice)).toBe(`synthetic-access-${alice}`);
    expect(await sweepLeavers(pool, at.schema, account, { maxUsers: 5, maxPercent: 100 })).toEqual({ revoked: 3, leavers: 2, unread: 4, breaker: false });
    for (const [userId, registrationId] of [[alice, connectorA], [alice, connectorB], [erin, connectorA]] as const)
      expect(await opened(pool, at, userId, registrationId)).toBe("personal-token-revoked");
    for (const userId of [bob, carol, dave, frank, grace]) expect(await opened(pool, at, userId)).toBe(`synthetic-access-${userId}`);
    // One more leaver a sweep later trips the breaker: the two revoked in the last 24 hours still count.
    answers[frank] = [200, { success: true, user: { _id: frank, active: false } }];
    expect(await sweepLeavers(pool, at.schema, account)).toEqual({ revoked: 0, leavers: 1, unread: 3, breaker: true });
  });

  it("revokes a replacement bound while the revoke waited, and keeps a sign-in newer than the sweep's account read", async () => {
    if (pool === undefined) throw new Error("no test database");
    const at = await custody(pool);
    await bind(pool, at, alice);
    // Connection one: a rebind held just before its commit. Connection two: an operator revoke of the same pair.
    let atCommit!: () => void, release!: () => void;
    const reached = new Promise<void>((resolve) => { atCommit = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const held: Transactional = { connect: async () => {
      const client = await pool.connect();
      return { release: (error?: Error | boolean) => { client.release(error); },
        query: (text: string, values?: unknown[]) => {
          if (text !== "commit") return client.query(text, values);
          atCommit();
          return gate.then(() => client.query(text, values));
        } };
    } };
    const rebinding = bindPersonalToken(held, at, { registrationId: connectorA, userId: alice, agentId: "buddy", issuer: "https://accounts.example.test", policy, scopes: ["read"], access: seal("synthetic-access-replacement") });
    await reached;
    const revoking = revokePersonalTokens(pool, at.schema, { registrationId: connectorA, userId: alice }, "operator");
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await rebinding;
    expect(await revoking).toBe(1);
    expect(await opened(pool, at, alice)).toBe("personal-token-revoked");
    // The sweep reads bob as gone; bob signs in again before the sweep acts on that read. The new sign-in stays.
    await bind(pool, at, bob);
    const result = await sweepLeavers(pool, at.schema, async (userId) => {
      if (userId === bob) await bindPersonalToken(pool, at, { registrationId: connectorA, userId: bob, agentId: "buddy", issuer: "https://accounts.example.test", policy, scopes: ["read"], access: seal("synthetic-access-bob-again") });
      return "gone";
    });
    expect(result).toEqual({ revoked: 0, leavers: 1, unread: 0, breaker: false });
    expect(await opened(pool, at, bob)).toBe("synthetic-access-bob-again");
  });

  it("skips a tick while a slow sweep still runs, and stop aborts it", async () => {
    if (pool === undefined) throw new Error("no test database");
    const at = await custody(pool);
    await bind(pool, at, alice);
    let reads = 0;
    const slow = (_userId: string, signal: AbortSignal) => { reads += 1; return new Promise<never>((_resolve, reject) => { signal.addEventListener("abort", () => { reject(new Error("aborted")); }); }); };
    const events: unknown[] = [];
    const sweeper = personalTokenSweeper({ db: pool, schema: at.schema, account: () => slow, log: (line) => { events.push(line["event"]); }, everyMs: 50 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    await sweeper.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(reads).toBe(1);
    expect(events.length).toBeGreaterThan(0);
    expect(new Set(events)).toEqual(new Set(["personal-token-sweep-busy"]));
  });
});

describe("the leaver sweep's breaker", () => {
  it("compares the exact share, never trips on one leaver, and reads its limits from the installation", () => {
    const trips = (leavers: number, holders: number) => breakerTrips(leavers, holders, defaultSweepLimits);
    expect([trips(1, 11), trips(2, 11), trips(2, 20), trips(3, 20), trips(5, 100), trips(6, 100)]).toEqual([false, true, false, true, false, true]);
    expect(personalSweepLimits({})).toEqual(defaultSweepLimits);
    expect(personalSweepLimits({ TOKEN_AGENT_PERSONAL_SWEEP_MAX_USERS: "50", TOKEN_AGENT_PERSONAL_SWEEP_MAX_PERCENT: "25" })).toEqual({ maxUsers: 50, maxPercent: 25 });
    expect(() => personalSweepLimits({ TOKEN_AGENT_PERSONAL_SWEEP_MAX_PERCENT: "0.1" })).toThrow("setting-invalid: TOKEN_AGENT_PERSONAL_SWEEP_MAX_PERCENT");
  });
});
