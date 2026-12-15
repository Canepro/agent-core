import { randomUUID } from "node:crypto";
import { registerDerived, releaseDerived } from "../secrets/registered.ts";
import { postgresStandingApprovals } from "../workspace/standing.ts";
import type { PersonalGrant } from "../consumers/personal-token.ts";
import { classifyError } from "../failures.ts";
import { openPersonalToken, sealPersonalToken } from "../consumers/personal-token.ts";
import type { Keyring, SealedBytes } from "../secrets/envelope.ts";
import type { Secret } from "../secrets/types.ts";
import { strictWhole } from "../token-agent/places.ts";
import { identifier, type Queryable } from "../token-agent/state.ts";

// Personal connector tokens (ADR 0072 personal sign-in, ADR 0079 amendment 2; design for decision 542, slice S1):
// custody only. One active row per (connector registration, Rocket.Chat user), sealed under the keyring's
// `connector-oauth/v1` subkey by consumers/personal-token.ts, the only code that sees a token's plain value; what its
// associated data binds, and what sits outside it, is written there.
// A lookup returns only the asker's own row, and only for an agent the person allowed. Revoking erases both
// ciphertexts in the same statement that marks the row revoked. The hourly sweep revokes the rows of a person whose
// Rocket.Chat account is proved gone or deactivated; an account that cannot be read keeps its rows, and a sweep that
// would revoke too many people revokes none.
//
// Bind and revoke serialize on transaction advisory locks, always taken in the order connector, person, pair: a bind
// or a one-person revoke takes the connector and person locks shared and the (connector, person) lock exclusive; a
// connector-wide revoke takes the connector lock exclusive and a person-wide revoke the person lock exclusive. Each
// revoke's update runs after its lock, in a statement whose snapshot sees every bind that committed before it, so no
// replacement committed during a revoke survives it. A bind asks `admit` under its locks whether the operator's
// registry still holds the connector exactly as the sign-in started with it, and stores the digest of that sign-in
// policy (registry.ts, `signInPolicyDigest`). The operator command erases, commits, writes the registry, then erases
// again: a bind racing a remove or a policy change lands before the second erase and goes with it, or is refused
// (personal sign-in slice S2). A command stopped between its registry write and the second erase leaves at most tokens
// whose connector is gone or whose policy the registry no longer accepts: a lookup refuses them and the sweep erases
// them at the next start and every hour (`policies`). Every erased token is handed to `erased` after commit, for the
// RFC 7009 revocation at its issuer (personal-signin.ts); local erasure never waits on the issuer.

export type RevokedReason = "user-disconnect" | "operator" | "rebound" | "refresh-refused" | "issuer-mismatch" | "account-inactive" | "connector-removed" | "max-age";
const revokedReasons: readonly RevokedReason[] = ["user-disconnect", "operator", "rebound", "refresh-refused", "issuer-mismatch", "account-inactive", "connector-removed", "max-age"];

/** The personal-token DDL for one schema, statement by statement, matching deploy/shared-postgres/schema.sql's text. */
export function personalTokenDdl(schema: string): string[] {
  const s = identifier(schema);
  const sealed = (field: string, required: boolean) => required
    ? `${field}_nonce_hex ~ '^[0-9a-f]{24}$' and ${field}_ct_b64 is not null and ${field}_tag_hex ~ '^[0-9a-f]{32}$'`
    : `${field}_nonce_hex is null and ${field}_ct_b64 is null and ${field}_tag_hex is null`;
  return [
    `create table if not exists ${s}.connector_personal_tokens (
  token_id uuid primary key,
  registration_id uuid not null,
  user_id text not null check (char_length(user_id) >= 1 and char_length(user_id) <= 128),
  allowed_agent_ids text[] not null,
  issuer text not null check (char_length(issuer) >= 1 and char_length(issuer) <= 2048),
  scopes text[] not null,
  policy_sha256 text check (policy_sha256 is null or policy_sha256 ~ '^[0-9a-f]{64}$'),
  key_id text check (key_id is null or key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  access_nonce_hex text, access_ct_b64 text, access_tag_hex text,
  refresh_nonce_hex text, refresh_ct_b64 text, refresh_tag_hex text,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text check (revoked_reason is null or revoked_reason in (${revokedReasons.map((r) => `'${r}'`).join(", ")})),
  check ((revoked_at is null and revoked_reason is null and key_id is not null and ${sealed("access", true)}
      and ((${sealed("refresh", false)}) or (${sealed("refresh", true)})))
    or (revoked_at is not null and revoked_reason is not null and key_id is null and ${sealed("access", false)} and ${sealed("refresh", false)})))`,
    // The first custody release stored no policy: its rows get none, which no registry accepts, so the sweep erases
    // them at the first start and a lookup never opens one.
    `alter table ${s}.connector_personal_tokens add column if not exists policy_sha256 text check (policy_sha256 is null or policy_sha256 ~ '^[0-9a-f]{64}$')`,
    `create unique index if not exists connector_personal_tokens_active_idx on ${s}.connector_personal_tokens (registration_id, user_id) where revoked_at is null`,
    `create table if not exists ${s}.connector_oauth_states (
  state_sha256 text primary key check (state_sha256 ~ '^[0-9a-f]{64}$'),
  user_id text not null check (char_length(user_id) >= 1 and char_length(user_id) <= 128),
  username text not null check (char_length(username) >= 1 and char_length(username) <= 128),
  agent_id text not null check (char_length(agent_id) >= 1 and char_length(agent_id) <= 128),
  agent_name text not null check (char_length(agent_name) >= 1 and char_length(agent_name) <= 128),
  room_id text not null check (char_length(room_id) >= 1 and char_length(room_id) <= 128),
  message_id text check (message_id is null or (char_length(message_id) >= 1 and char_length(message_id) <= 128)),
  registration_id uuid not null,
  issuer text not null check (char_length(issuer) >= 1 and char_length(issuer) <= 2048),
  key_id text not null check (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  verifier_nonce_hex text not null check (verifier_nonce_hex ~ '^[0-9a-f]{24}$'),
  verifier_ct_b64 text not null,
  verifier_tag_hex text not null check (verifier_tag_hex ~ '^[0-9a-f]{32}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null)`,
    `create index if not exists connector_oauth_states_expires_idx on ${s}.connector_oauth_states (expires_at)`,
    // The first custody release made this table without the card's columns, and nothing can use a row that lacks any
    // of them: in one statement, under the table's lock, a table missing any of the four has its rows dropped and each
    // missing column added with the same checks as above.
    `do $$ begin
  lock table ${s}.connector_oauth_states in access exclusive mode;
  if (select count(*) from pg_attribute where attrelid = '${s}.connector_oauth_states'::regclass
      and attname in ('username', 'agent_name', 'room_id', 'message_id') and not attisdropped) < 4 then
    delete from ${s}.connector_oauth_states;
    alter table ${s}.connector_oauth_states
      add column if not exists username text not null check (char_length(username) >= 1 and char_length(username) <= 128),
      add column if not exists agent_name text not null check (char_length(agent_name) >= 1 and char_length(agent_name) <= 128),
      add column if not exists room_id text not null check (char_length(room_id) >= 1 and char_length(room_id) <= 128),
      add column if not exists message_id text check (message_id is null or (char_length(message_id) >= 1 and char_length(message_id) <= 128));
  end if;
end $$`,
  ];
}

/** Creates both tables and their indexes when absent; runs at start before the ownership fence. */
export async function initPersonalTokens(db: Queryable, schema: string): Promise<void> {
  for (const statement of personalTokenDdl(schema)) await db.query(statement);
}

/** Who a row belongs to: the connector registration and the verified Rocket.Chat user. */
export interface PersonalOwner { readonly registrationId: string; readonly userId: string }

export interface PersonalBinding extends PersonalOwner {
  /** The agent the person signed in from: allowed at once. */
  readonly agentId: string;
  readonly issuer: string;
  /** The digest of the sign-in policy the person signed in under (registry.ts, `signInPolicyDigest`). */
  readonly policy: string;
  readonly scopes: readonly string[];
  readonly access: Secret;
  readonly refresh?: Secret | undefined;
  readonly expiresAt?: Date | undefined;
}

export type PersonalLookup =
  | { readonly ok: true; readonly tokenId: string; reconnect(): Promise<boolean>; readonly issuer: string; readonly scopes: readonly string[]; readonly access: Secret; readonly refresh: Secret | undefined; readonly expiresAt: Date | undefined }
  | { readonly ok: false; readonly reason: "personal-token-required" | "personal-token-revoked" | "personal-agent-not-allowed" | "personal-unavailable" | "token-unsupported" };

/** Where the engine keeps personal tokens: its schema, keyring and the Rocket.Chat workspace (its URL's origin). */
export interface PersonalCustody { readonly schema: string; readonly keyring: Keyring; readonly workspace: string }

type Field = "access" | "refresh";
// The associated data and what sits outside it: consumers/personal-token.ts.
const address = (at: PersonalCustody, tokenId: string, owner: PersonalOwner, issuer: string, field: Field) =>
  ({ workspace: at.workspace, schema: at.schema, tokenId, registrationId: owner.registrationId, userId: owner.userId, issuer, field });
const sealValue = (at: PersonalCustody, tokenId: string, owner: PersonalOwner, issuer: string, field: Field, value: Secret): SealedBytes =>
  sealPersonalToken(at.keyring, address(at, tokenId, owner, issuer, field), value);
const columns = (sealed: SealedBytes | undefined) => [sealed?.nonceHex ?? null, sealed?.ciphertextB64 ?? null, sealed?.tagHex ?? null];
const erase = "key_id = null, access_nonce_hex = null, access_ct_b64 = null, access_tag_hex = null, refresh_nonce_hex = null, refresh_ct_b64 = null, refresh_tag_hex = null";

/** A token a revoke or rebind erased, as it was sealed: handed to `erased` after commit for revocation at its issuer. */
export interface ErasedToken extends PersonalOwner {
  readonly tokenId: string;
  readonly issuer: string;
  readonly access: SealedBytes;
  readonly refresh?: SealedBytes | undefined;
}
/** What a revoke does after its commit: the issuer revocation of the tokens it erased. */
export interface RevokeHooks {
  readonly erased?: ((tokens: readonly ErasedToken[]) => void | Promise<void>) | undefined;
}
const sealedColumns = "key_id, access_nonce_hex, access_ct_b64, access_tag_hex, refresh_nonce_hex, refresh_ct_b64, refresh_tag_hex";
const erasedToken = (row: Record<string, unknown>): ErasedToken => {
  const sealed = (field: Field): SealedBytes | undefined => typeof row[`${field}_ct_b64`] !== "string" ? undefined
    : { keyId: String(row["key_id"]), nonceHex: String(row[`${field}_nonce_hex`]), ciphertextB64: String(row[`${field}_ct_b64`]), tagHex: String(row[`${field}_tag_hex`]) };
  const access = sealed("access");
  if (access === undefined) throw new Error("personal-token-row-invalid");
  return { tokenId: String(row["token_id"]), registrationId: String(row["registration_id"]), userId: String(row["user_id"]), issuer: String(row["issuer"]), access, refresh: sealed("refresh") };
};
/** Opens one value of an erased token, for its issuer revocation only. */
export const openErased = (at: PersonalCustody, token: ErasedToken, field: Field): Secret | undefined => {
  const sealed = field === "access" ? token.access : token.refresh;
  return sealed === undefined ? undefined : openPersonalToken(at.keyring, address(at, token.tokenId, token, token.issuer, field), sealed);
};
/**
 * Marks the rows `where` selects revoked and erases them in one statement, returning each as it was sealed. The rows
 * are read and locked first in the same statement, so the erased values handed back are exactly the ones overwritten.
 */
async function revokeRows(tx: Queryable, schema: string, where: string, reason: string, params: unknown[]): Promise<ErasedToken[]> {
  const table = `${identifier(schema)}.connector_personal_tokens`;
  const { rows } = await tx.query(`with prior as (select token_id, registration_id, user_id, issuer, ${sealedColumns} from ${table} where revoked_at is null and ${where} for update)
    update ${table} t set revoked_at = now(), revoked_reason = $1, ${erase} from prior where t.token_id = prior.token_id
    returning prior.token_id, prior.registration_id, prior.user_id, prior.issuer, ${sealedColumns.split(", ").map((c) => `prior.${c}`).join(", ")}`, [reason, ...params]);
  const gone = rows.map(erasedToken);
  // The CLI also erases bindings. Retire grants while still holding the custody lock so a new sign-in
  // cannot lose a new grant to a late withdrawal. Older installations may have no approvals table yet.
  if (gone.length && (await tx.query("select to_regclass($1) as standing", [`${identifier(schema)}.workspace_standing_approvals`])).rows[0]?.["standing"]) {
    const rules = postgresStandingApprovals(tx, schema);
    for (const { registrationId, userId } of gone)
      await rules.withdrawConnectorStanding({ registrationId, requesterUserId: userId }, "credential-changed");
  }
  return gone;
}

/** Hands erased tokens on after commit; the erase stands whatever the hook does. */
async function afterErase(hook: RevokeHooks["erased"], tokens: readonly ErasedToken[]): Promise<void> {
  for (const token of tokens) retire(token, token.tokenId);
  try { await hook?.(tokens); } catch { /* The issuer revocation is best effort and logs its own counts. */ }
}

/** A pool or anything else that hands out one connection for a transaction (pg.Pool). */
export interface Transactional { connect(): Promise<Queryable & { release(error?: Error | boolean): void }> }

/** Runs `work` in one read committed transaction on one connection; rolls back on any throw. */
export async function inTransaction<T>(pool: Transactional, work: (tx: Queryable) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let committed = false;
  let broken: Error | undefined;
  try {
    await client.query("begin isolation level read committed");
    const result = await work(client);
    await client.query("commit");
    committed = true;
    return result;
  } finally {
    if (!committed) await client.query("rollback").catch((error: unknown) => { broken = error instanceof Error ? error : new Error("rollback-failed"); });
    client.release(broken);
  }
}

/** Takes the custody locks for one revoke or bind (see the header): connector, then person, then the pair. */
async function lockFor(tx: Queryable, schema: string, which: { readonly registrationId?: string | undefined; readonly userId?: string | undefined }): Promise<void> {
  const { registrationId, userId } = which;
  const space = (kind: string) => `agent-core:personal-token:${kind}:${schema}`;
  const pair = registrationId !== undefined && userId !== undefined;
  if (registrationId !== undefined) await tx.query(`select pg_advisory_xact_lock${pair || userId !== undefined ? "_shared" : ""}(hashtext($1), hashtext($2))`, [space("connector"), registrationId]);
  if (userId !== undefined) await tx.query(`select pg_advisory_xact_lock${pair || registrationId !== undefined ? "_shared" : ""}(hashtext($1), hashtext($2))`, [space("person"), userId]);
  if (pair) await tx.query("select pg_advisory_xact_lock(hashtext($1), hashtext($2))", [space("pair"), `${registrationId}:${userId}`]);
}

/**
 * Binds a new token to the person and connector: a new `token_id` row, the previous active row revoked as `rebound`
 * and erased in the same transaction. The agents the person allowed carry over, with the signing-in agent added.
 * `admit`, asked under the locks, refuses the bind (`personal-connector-changed`) when the operator's registry no
 * longer holds the connector as the sign-in started with it; the rebound token goes to `erased` after commit.
 */
export async function bindPersonalToken(pool: Transactional, at: PersonalCustody, binding: PersonalBinding, admit: () => boolean = () => true,
  erased?: RevokeHooks["erased"]): Promise<string> {
  const table = `${identifier(at.schema)}.connector_personal_tokens`;
  const tokenId = randomUUID();
  const access = sealValue(at, tokenId, binding, binding.issuer, "access", binding.access);
  const refresh = binding.refresh === undefined ? undefined : sealValue(at, tokenId, binding, binding.issuer, "refresh", binding.refresh);
  let rebound: ErasedToken[] = [];
  const bound = await inTransaction(pool, async (tx) => {
    await lockFor(tx, at.schema, binding);
    if (!admit()) throw new Error("personal-connector-changed");
    const { rows } = await tx.query(`select allowed_agent_ids from ${table} where registration_id = $1 and user_id = $2 and revoked_at is null`, [binding.registrationId, binding.userId]);
    rebound = await revokeRows(tx, at.schema, "registration_id = $2 and user_id = $3", "rebound", [binding.registrationId, binding.userId]);
    const allowed = new Set<string>(rows.flatMap((row) => row["allowed_agent_ids"] as string[]));
    allowed.add(binding.agentId);
    // created_at is the moment of the insert, after the locks: the sweep compares it with when it read the account.
    await tx.query(`insert into ${table} (token_id, registration_id, user_id, allowed_agent_ids, issuer, scopes, policy_sha256, key_id,
      access_nonce_hex, access_ct_b64, access_tag_hex, refresh_nonce_hex, refresh_ct_b64, refresh_tag_hex, expires_at, created_at)
      values ($1, $2, $3, $4::text[], $5, $6::text[], $7, $8, $9, $10, $11, $12, $13, $14, $15, clock_timestamp())`,
    [tokenId, binding.registrationId, binding.userId, [...allowed], binding.issuer, [...binding.scopes], binding.policy, access.keyId,
      ...columns(access), ...columns(refresh), binding.expiresAt ?? null]);
    return tokenId;
  });
  if (rebound.length > 0) await afterErase(erased, rebound);
  return bound;
}

export interface PersonalAsker extends PersonalOwner { readonly agentId: string }

export function personalMaxDays(env: NodeJS.ProcessEnv): number {
  return strictWhole(env["TOKEN_AGENT_PERSONAL_TOKEN_MAX_DAYS"], "TOKEN_AGENT_PERSONAL_TOKEN_MAX_DAYS", 1, 365, 90);
}

/** Presence and approval checks read only the active id. No ciphertext or issuer contact. */
export async function personalTokenHeld(db: Queryable, schema: string, who: PersonalAsker): Promise<string | undefined> {
  const { rows } = await db.query(`select token_id from ${identifier(schema)}.connector_personal_tokens
    where registration_id=$1 and user_id=$2 and revoked_at is null and $3=any(allowed_agent_ids)`, [who.registrationId, who.userId, who.agentId]);
  return typeof rows[0]?.["token_id"] === "string" ? rows[0]["token_id"] : undefined;
}

/** A person's command or button can end only the exact sign-in they saw. Check again after waiting for custody. */
export async function disconnectPersonalToken(db: Transactional, schema: string, who: PersonalAsker, tokenId: string,
  current: () => boolean, erased: RevokeHooks["erased"]): Promise<boolean> {
  const gone = await inTransaction(db, async tx => {
    await lockFor(tx, schema, who);
    if (!current()) return [];
    return revokeRows(tx, schema, "registration_id=$2 and user_id=$3 and token_id=$4 and $5=any(allowed_agent_ids)",
      "user-disconnect", [who.registrationId, who.userId, tokenId, who.agentId]);
  });
  if (gone.length) await afterErase(erased, gone);
  return gone.length > 0;
}

/** The access envelope's fresh nonce identifies each rotation, even when the binding id stays the same. */
async function rejectPersonalToken(db: Transactional, schema: string, owner: PersonalOwner, tokenId: string, generation: string, erased: RevokeHooks["erased"]): Promise<boolean> {
  const gone = await inTransaction(db, async tx => {
    await lockFor(tx, schema, owner);
    return revokeRows(tx, schema, "registration_id=$2 and user_id=$3 and token_id=$4 and access_nonce_hex=$5", "refresh-refused", [owner.registrationId, owner.userId, tokenId, generation]);
  });
  if (gone.length) await afterErase(erased, gone);
  return gone.length > 0;
}

/** A card can expand only the exact active binding that produced it. */
export function allowPersonalAgent(db: Transactional, schema: string, who: PersonalAsker, tokenId: string): Promise<boolean> {
  return inTransaction(db, async tx => {
    await lockFor(tx, schema, who);
    const result = await tx.query(`update ${identifier(schema)}.connector_personal_tokens set allowed_agent_ids=array_append(allowed_agent_ids,$3)
      where registration_id=$1 and user_id=$2 and token_id=$4 and revoked_at is null and not ($3=any(allowed_agent_ids))`,
    [who.registrationId, who.userId, who.agentId, tokenId]);
    return result.rowCount === 1;
  });
}

interface Pair { access: Secret; refresh?: Secret | undefined }
interface UsePolicy {
  maxDays: number;
  current(): boolean;
  rotate(refresh: Secret, scopes: readonly string[]): Promise<PersonalGrant | undefined>;
  discard(grant: PersonalGrant): Promise<void>;
}

// Remember only sealed handles for values registered here. A CLI revoke in a separate process leaves
// protection in place until this process next sees that the binding went away.
const held = new Map<string, Pair & { tokenId: string }>();
const ownerKey = (owner: PersonalOwner) => JSON.stringify([owner.registrationId, owner.userId]);
function retire(owner: PersonalOwner, tokenId: string) {
  const key = ownerKey(owner), old = held.get(key);
  if (old?.tokenId !== tokenId) return;
  releaseDerived("personal:" + tokenId, old.access);
  if (old.refresh) releaseDerived("personal:" + tokenId, old.refresh);
  held.delete(key);
}
function protect(owner: PersonalOwner, tokenId: string, pair: Pair) {
  const source = "personal:" + tokenId;
  registerDerived(source, pair.access);
  try { if (pair.refresh) registerDerived(source, pair.refresh); }
  catch (error) { releaseDerived(source, pair.access); throw error; }
  held.set(ownerKey(owner), { tokenId, access: pair.access, refresh: pair.refresh });
}

/** Read the asker's own binding under the same locks as bind. A waiter sees the committed rotation
 * or revoke and never starts a second refresh for the same expiry. */
export async function personalToken(db: Queryable & Transactional, at: PersonalCustody,
  asker: PersonalAsker & { readonly issuer: string; readonly policies: readonly string[] },
  erased?: RevokeHooks["erased"], policy?: UsePolicy): Promise<PersonalLookup> {
  const table = `${identifier(at.schema)}.connector_personal_tokens`;
  let gone: ErasedToken[] = [];
  const revoked = { ok: false, reason: "personal-token-revoked" } as const;
  const unavailable = { ok: false, reason: "personal-unavailable" } as const;
  const result = await inTransaction<PersonalLookup>(db, async tx => {
    await lockFor(tx, at.schema, asker);
    const { rows } = await tx.query(`select *, created_at < clock_timestamp()-make_interval(days => $3) as aged,
      expires_at <= clock_timestamp()+interval '60 seconds' as due from ${table}
      where registration_id=$1 and user_id=$2 and revoked_at is null for update`,
    [asker.registrationId, asker.userId, policy?.maxDays ?? 90]);
    const row = rows[0], prior = held.get(ownerKey(asker));
    if (prior && prior.tokenId !== row?.["token_id"]) retire(asker, prior.tokenId);
    if (row === undefined) {
      const previous = await tx.query(`select 1 from ${table} where registration_id=$1 and user_id=$2 limit 1`, [asker.registrationId, asker.userId]);
      return previous.rows.length ? revoked : { ok: false, reason: "personal-token-required" };
    }
    if (policy && !policy.current()) return unavailable;
    const tokenId = String(row["token_id"]), issuer = asker.issuer;
    const end = async (reason: RevokedReason) => {
      gone = await revokeRows(tx, at.schema, "token_id=$2", reason, [tokenId]);
      return revoked;
    };
    if (row["issuer"] !== issuer) return end("issuer-mismatch");
    if (!asker.policies.includes(String(row["policy_sha256"]))) return end("operator");
    if (row["aged"] === true) return end("max-age");
    if (!(row["allowed_agent_ids"] as string[]).includes(asker.agentId)) return { ok: false, reason: "personal-agent-not-allowed" };
    const sealed = erasedToken(row);
    let generation = sealed.access.nonceHex;
    const access = openErased(at, sealed, "access");
    if (access === undefined) throw new Error("personal-token-row-invalid");
    const refresh = openErased(at, sealed, "refresh"), scopes = row["scopes"] as string[];
    const expiresAt = row["expires_at"] instanceof Date ? row["expires_at"] : undefined;
    const pair = { access, refresh, scopes, expiresAt };
    try { protect(asker, tokenId, pair); } catch { return { ok: false, reason: "token-unsupported" }; }
    if (row["due"] === true) {
      if (!refresh || !policy) return end("refresh-refused");
      const fresh = await policy.rotate(refresh, scopes);
      if (!fresh) return end("refresh-refused");
      retire(asker, tokenId);
      try { protect(asker, tokenId, fresh); }
      catch { void policy.discard(fresh); return end("refresh-refused"); }
      const next = sealValue(at, tokenId, asker, issuer, "access", fresh.access);
      const nextRefresh = fresh.refresh && sealValue(at, tokenId, asker, issuer, "refresh", fresh.refresh);
      const saved = await tx.query(`update ${table} set key_id=$2, access_nonce_hex=$3, access_ct_b64=$4, access_tag_hex=$5,
        refresh_nonce_hex=$6, refresh_ct_b64=$7, refresh_tag_hex=$8, scopes=$9, expires_at=$10
        where token_id=$1 and revoked_at is null`, [tokenId, next.keyId, ...columns(next), ...columns(nextRefresh), fresh.scopes, fresh.expiresAt ?? null]);
      if (saved.rowCount !== 1) {
        retire(asker, tokenId);
        void policy.discard(fresh);
        return revoked;
      }
      generation = next.nonceHex;
      Object.assign(pair, { access: fresh.access, refresh: fresh.refresh, scopes: fresh.scopes, expiresAt: fresh.expiresAt });
    }
    if (policy && !policy.current()) return unavailable;
    await tx.query(`update ${table} set last_used_at=clock_timestamp() where token_id=$1 and revoked_at is null
      and (last_used_at is null or last_used_at < clock_timestamp()-interval '5 minutes')`, [tokenId]);
    return { ok: true, tokenId, issuer, ...pair, reconnect: () => rejectPersonalToken(db, at.schema, asker, tokenId, generation, erased) };
  });
  if (gone.length) await afterErase(erased, gone);
  return result;
}

/**
 * Revokes and erases the active rows of one connector or one person, or both; returns how many. Never all rows. With
 * `createdBefore`, only rows bound before that moment go: a sweep never revokes a sign-in newer than its account read.
 */
export async function revokePersonalTokens(pool: Transactional, schema: string, which: { readonly registrationId: string; readonly userId?: string | undefined } | { readonly userId: string },
  reason: RevokedReason, createdBefore?: Date, hooks: RevokeHooks = {}): Promise<number> {
  const registrationId = "registrationId" in which ? which.registrationId : undefined;
  const userId = which.userId;
  if (registrationId === undefined && userId === undefined) throw new Error("personal-token-revoke-unscoped");
  const tokens = await inTransaction(pool, async (tx) => {
    await lockFor(tx, schema, { registrationId, userId });
    return revokeRows(tx, schema, "($2::uuid is null or registration_id = $2::uuid) and ($3::text is null or user_id = $3::text) and ($4::timestamptz is null or created_at < $4::timestamptz)",
      reason, [registrationId ?? null, userId ?? null, createdBefore ?? null]);
  });
  if (tokens.length > 0) await afterErase(hooks.erased, tokens);
  return tokens.length;
}

/**
 * One person's Rocket.Chat account as the sweep may act on it: `gone` only on proof the user does not exist, `inactive`
 * only on an explicit `active: false`. A reader throws for anything else, and that account is unread.
 */
export type AccountStatus = "active" | "inactive" | "gone";
export type AccountReader = (userId: string, signal: AbortSignal) => Promise<AccountStatus>;

/** The breaker: a sweep that would revoke more people than this revokes none (decisions 563 and 573). */
export interface SweepLimits { readonly maxUsers: number; readonly maxPercent: number }
export const defaultSweepLimits: SweepLimits = { maxUsers: 5, maxPercent: 10 };

/**
 * The installation's breaker: TOKEN_AGENT_PERSONAL_SWEEP_MAX_USERS (whole, 1 to 100000, default 5) and
 * TOKEN_AGENT_PERSONAL_SWEEP_MAX_PERCENT (whole, 1 to 100, default 10). An invalid value stops startup.
 */
export function personalSweepLimits(env: NodeJS.ProcessEnv): SweepLimits {
  return {
    maxUsers: strictWhole(env["TOKEN_AGENT_PERSONAL_SWEEP_MAX_USERS"], "TOKEN_AGENT_PERSONAL_SWEEP_MAX_USERS", 1, 100_000, defaultSweepLimits.maxUsers),
    maxPercent: strictWhole(env["TOKEN_AGENT_PERSONAL_SWEEP_MAX_PERCENT"], "TOKEN_AGENT_PERSONAL_SWEEP_MAX_PERCENT", 1, 100, defaultSweepLimits.maxPercent),
  };
}

/** Whether `leavers` of `holders` people trips the breaker: one leaver never does; otherwise the exact share counts. */
export const breakerTrips = (leavers: number, holders: number, limits: SweepLimits): boolean =>
  leavers >= 2 && (leavers > limits.maxUsers || leavers * 100 > limits.maxPercent * holders);

export interface SweepResult { readonly revoked: number; readonly leavers: number; readonly unread: number; readonly breaker: boolean }

/**
 * Revokes the rows of every person whose account is gone or deactivated. An account that cannot be read keeps its
 * rows this time (counted in `unread`). When `breakerTrips`, nobody's rows go and `breaker` is set: a wrong answer from
 * Rocket.Chat never signs everyone out. The breaker also counts the people the sweep revoked in the last 24 hours, so
 * one person an hour cannot drain an installation. Each leaver loses only rows bound before the sweep read their
 * account. An aborted sweep (`signal`, the engine stopping) revokes nothing.
 */
export async function sweepLeavers(db: Queryable & Transactional, schema: string, account: AccountReader, limits: SweepLimits = defaultSweepLimits,
  signal: AbortSignal = new AbortController().signal, erased?: RevokeHooks["erased"]): Promise<SweepResult> {
  const table = `${identifier(schema)}.connector_personal_tokens`;
  const { rows } = await db.query(`select distinct user_id from ${table} where revoked_at is null`);
  const recent = Number((await db.query(`select count(distinct user_id)::int as people from ${table}
    where revoked_reason = 'account-inactive' and revoked_at > now() - interval '24 hours'
      and user_id not in (select user_id from ${table} where revoked_at is null)`)).rows[0]?.["people"] ?? 0);
  const leavers: { readonly userId: string; readonly observedAt: Date }[] = [];
  let unread = 0;
  for (const row of rows) {
    const userId = String(row["user_id"]);
    // The database's clock, as created_at uses it, taken before the account is read.
    const observedAt = (await db.query("select clock_timestamp() as at")).rows[0]?.["at"];
    if (!(observedAt instanceof Date)) throw new Error("personal-token-sweep-clock");
    signal.throwIfAborted();
    let status: AccountStatus;
    try { status = await account(userId, signal); } catch { signal.throwIfAborted(); unread += 1; continue; }
    if (status !== "active") leavers.push({ userId, observedAt });
  }
  if (breakerTrips(recent + leavers.length, recent + rows.length, limits)) return { revoked: 0, leavers: leavers.length, unread, breaker: true };
  let revoked = 0;
  for (const { userId, observedAt } of leavers) revoked += await revokePersonalTokens(db, schema, { userId }, "account-inactive", observedAt, { erased });
  return { revoked, leavers: leavers.length, unread, breaker: false };
}

/**
 * Erases the active rows whose connector is gone (`connector-removed`) or whose sign-in policy its connector no longer
 * accepts (`operator`): `policies` is the operator's registry as read after the database clock was taken, so a sign-in
 * bound meanwhile, under a policy newer than that read, stays. Returns how many rows went; undefined, erasing nothing,
 * when the registry cannot be read.
 */
export async function revokeStale(db: Queryable & Transactional, schema: string, policies: () => ReadonlyMap<string, readonly string[]> | undefined,
  erased?: RevokeHooks["erased"]): Promise<number | undefined> {
  const table = `${identifier(schema)}.connector_personal_tokens`;
  const readAt = (await db.query("select clock_timestamp() as at")).rows[0]?.["at"];
  if (!(readAt instanceof Date)) throw new Error("personal-token-sweep-clock");
  const accepted = policies();
  if (accepted === undefined) return undefined;
  const { rows } = await db.query(`select distinct registration_id::text as id, policy_sha256 from ${table} where revoked_at is null`);
  let revoked = 0;
  for (const row of rows) {
    const id = String(row["id"]), policy = typeof row["policy_sha256"] === "string" ? row["policy_sha256"] : null;
    const now = accepted.get(id);
    if (policy !== null && now?.includes(policy) === true) continue;
    const tokens = await inTransaction(db, async (tx) => {
      await lockFor(tx, schema, { registrationId: id });
      return revokeRows(tx, schema, "registration_id = $2::uuid and policy_sha256 is not distinct from $3::text and created_at < $4::timestamptz",
        now === undefined ? "connector-removed" : "operator", [id, policy, readAt]);
    });
    if (tokens.length > 0) await afterErase(erased, tokens);
    revoked += tokens.length;
  }
  return revoked;
}

/** How many failed sweeps in a row make the engine log `personal-token-sweep-stalled`; the metric carries the count. */
export const stalledAfter = 3;

/**
 * Runs the leaver sweep now and every hour, after erasing the tokens whose connector or sign-in policy the operator's
 * registry no longer holds (`policies`, undefined while the registry cannot be read, when nothing is erased for it).
 * `account` is undefined while no agent can read accounts. A sweep fails when the registry could not be read or its
 * erase failed, no agent could read, an account stayed unread, the breaker held or the database refused; `failed(n)`
 * gets the number of failed sweeps in a row (0 after a clean one) for the engine's metric, and the third in a row logs
 * `personal-token-sweep-stalled`.
 */
export function personalTokenSweeper(options: { db: Queryable & Transactional; schema: string; account: () => AccountReader | undefined; log: (line: Record<string, unknown>) => void;
  failed?: (inARow: number) => void; limits?: SweepLimits; everyMs?: number; erased?: RevokeHooks["erased"]; policies?: () => ReadonlyMap<string, readonly string[]> | undefined }) {
  const { db, schema, log } = options;
  let inARow = 0;
  const outcome = (clean: boolean): void => {
    inARow = clean ? 0 : inARow + 1;
    options.failed?.(inARow);
    if (inARow === stalledAfter) log({ event: "personal-token-sweep-stalled", failedInARow: inARow });
  };
  const stopping = new AbortController();
  const sweep = async (): Promise<void> => {
    const { policies } = options;
    let reconciled = true;
    if (policies !== undefined) {
      try {
        const erased = await revokeStale(db, schema, policies, options.erased);
        reconciled = erased !== undefined;
        if (erased === undefined) log({ event: "personal-token-reconcile-skipped", reason: "registry-unreadable" });
        else if (erased > 0) log({ event: "personal-token-reconcile", erased });
      } catch (error) { reconciled = false; log({ event: "personal-token-reconcile-failed", ...classifyError(error).log }); }
    }
    const account = options.account();
    if (account === undefined) { log({ event: "personal-token-sweep-skipped", reason: "account-reader-unavailable" }); outcome(false); return; }
    try {
      const result = await sweepLeavers(db, schema, account, options.limits, stopping.signal, options.erased);
      if (result.breaker) log({ event: "personal-token-sweep-breaker", leavers: result.leavers, unread: result.unread });
      else log({ event: "personal-token-sweep", revoked: result.revoked, leavers: result.leavers, unread: result.unread });
      if (result.unread > 0) log({ event: "personal-token-sweep-account-unread", unread: result.unread });
      outcome(reconciled && !result.breaker && result.unread === 0);
    } catch (error) {
      if (stopping.signal.aborted) return;
      log({ event: "personal-token-sweep-failed", ...classifyError(error).log });
      outcome(false);
    }
  };
  // One sweep at a time: a tick that finds the last one still running is skipped and logged.
  let running: Promise<void> | undefined;
  const tick = (): void => {
    if (running !== undefined) { log({ event: "personal-token-sweep-busy" }); return; }
    running = sweep().finally(() => { running = undefined; });
  };
  tick();
  const timer = setInterval(tick, options.everyMs ?? 3_600_000);
  timer.unref();
  return {
    /** Stops the timer, aborts a sweep in progress (its account reads end at once) and waits for it to settle. */
    async stop(): Promise<void> { clearInterval(timer); stopping.abort(); await running; },
  };
}
