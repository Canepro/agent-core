import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { type Secret, seal } from "../secrets/types.ts";
import { alterBriefly } from "../agent-id.ts";
import { identifier, type Queryable } from "../token-agent/state.ts";

// The admin tables (ADR 0079), in the same shape as deploy/shared-postgres/schema.sql, created after the ownership
// lock and before the fence (ADR 0050) like every other engine table. Every admin write runs in one read committed
// transaction whose first statement locks the row ('host', '_fence'); a missing fence row rolls back with no write,
// since `for update` on an absent row locks nothing and would let two writers interleave. An in-process queue orders
// this process's own writers before they reach the lock.

export type ConfigNamespace = "host" | "route" | "connector" | "connector_zone" | "connector_drops" | "tool_builtin" | "agent_override" | "agent" | "skill";
export type ConfigSource = "gitops-locked" | "bootstrap-mutable" | "admin-api";
export interface UpdatedBy { readonly kind: "bootstrap" | "operator-token" | "rc-admin"; readonly id: string }

export interface ConfigEntry { readonly revision: number; readonly source: ConfigSource; readonly payload: unknown }

export class AdminFenceMissing extends Error {
  override name = "AdminFenceMissing";
  readonly code = "admin-fence-missing";
  constructor() { super("admin-fence-missing"); }
}

export interface AdminStore {
  /** Creates the four tables and three indexes when absent and seeds the fence row. */
  init(): Promise<void>;
  /** Runs `work` inside the fenced write transaction; rolls back on a missing fence row or any throw. */
  withFence<T>(work: (tx: Queryable) => Promise<T>): Promise<T>;
  readonly schema: string;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The admin DDL for one schema, statement by statement, matching schema.sql's text. */
export function adminDdl(schema: string): string[] {
  const s = identifier(schema);
  return [
    `create table if not exists ${s}.admin_config_entries (
  namespace text not null check (namespace in ('host', 'route', 'connector', 'connector_zone', 'connector_drops', 'tool_builtin', 'agent_override', 'agent', 'skill')),
  entry_key text not null check (char_length(entry_key) >= 1 and char_length(entry_key) <= 128),
  revision bigint not null default 1 check (revision >= 1),
  source text not null check (source in ('gitops-locked', 'bootstrap-mutable', 'admin-api')),
  payload_json jsonb not null,
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  bootstrap_sha256 text check (bootstrap_sha256 is null or bootstrap_sha256 ~ '^[0-9a-f]{64}$'),
  disk_sha256 text check (disk_sha256 is null or disk_sha256 ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz not null default now(),
  updated_by_kind text not null check (updated_by_kind in ('bootstrap', 'operator-token', 'rc-admin')),
  updated_by_id text not null check (char_length(updated_by_id) >= 1 and char_length(updated_by_id) <= 128),
  primary key (namespace, entry_key))`,
    `create table if not exists ${s}.admin_secrets (
  slot_kind text not null check (slot_kind in ('model_route', 'connector_token', 'connector_url', 'builtin_github', 'builtin_jira', 'builtin_web', 'agent_token')),
  slot_id text not null check (char_length(slot_id) >= 1 and char_length(slot_id) <= 128 and slot_id ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'),
  registration_id uuid,
  custody_mode text not null check (custody_mode in ('host-ref', 'sealed-db')),
  secret_ref text check (secret_ref is null or secret_ref ~ '^(?:file:[A-Za-z0-9][A-Za-z0-9._-]{0,127}|env:AGENT_CORE_(?:CONNECTOR|ADMIN)_SECRET_[A-Z0-9_]{1,99})$'),
  key_id text check (key_id is null or key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  nonce_hex text, ciphertext_b64 text, tag_hex text,
  fingerprint_hmac text not null check (fingerprint_hmac ~ '^[0-9a-f]{64}$'),
  generation integer not null default 1 check (generation >= 1),
  updated_at timestamptz not null default now(),
  primary key (slot_kind, slot_id),
  check ((slot_kind in ('connector_token', 'connector_url') and registration_id is not null)
    or (slot_kind not in ('connector_token', 'connector_url') and registration_id is null)),
  check ((custody_mode = 'host-ref' and secret_ref is not null and key_id is null and nonce_hex is null and ciphertext_b64 is null and tag_hex is null)
    or (custody_mode = 'sealed-db' and secret_ref is null and key_id is not null and nonce_hex ~ '^[0-9a-f]{24}$' and ciphertext_b64 is not null and tag_hex ~ '^[0-9a-f]{32}$')))`,
    `create table if not exists ${s}.admin_tokens (
  token_id uuid primary key,
  label text not null check (label ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  idempotency_hash text unique check (idempotency_hash is null or idempotency_hash ~ '^[0-9a-f]{64}$'),
  created_audit_id uuid,
  scopes text[] not null check (scopes <@ array['read:ops', 'write:quality', 'write:workspace', 'operator:admin']::text[] and cardinality(scopes) >= 1),
  created_at timestamptz not null default now(), expires_at timestamptz, revoked_at timestamptz, last_used_at timestamptz)`,
    `create index if not exists admin_tokens_active_idx on ${s}.admin_tokens (expires_at) where revoked_at is null`,
    `create table if not exists ${s}.admin_audit_events (
  audit_id uuid primary key,
  at timestamptz not null default now(),
  actor_kind text not null check (actor_kind in ('bootstrap', 'operator-token', 'rc-admin')),
  actor_id text not null check (char_length(actor_id) >= 1 and char_length(actor_id) <= 128),
  surface text not null check (surface in ('bootstrap', 'api', 'cli', 'rc-slash', 'rc-modal')),
  action text not null check (action ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  target_namespace text not null check (target_namespace in ('host', 'route', 'connector', 'connector_zone', 'connector_drops', 'tool_builtin', 'agent_override', 'agent', 'skill', 'secret', 'token', 'quality_triage')),
  target_key text not null check (char_length(target_key) >= 1 and char_length(target_key) <= 128),
  from_revision bigint, to_revision bigint,
  outcome text not null check (outcome in ('applied', 'refused', 'conflict')),
  reason_code text check (reason_code is null or reason_code ~ '^[a-z0-9][a-z0-9_-]{0,63}$'))`,
    `create index if not exists admin_audit_events_at_idx on ${s}.admin_audit_events (at)`,
    `create index if not exists admin_audit_events_target_idx on ${s}.admin_audit_events (target_namespace, target_key, at)`,
  ];
}

/**
 * The three enum checks the agents and skills amendment widens (namespaces `agent` and `skill`, slot kind
 * `agent_token`), with the auto-made names Postgres gave them. `create table if not exists` never changes a check, so a
 * table from an earlier release has each one dropped and added again with the values adminDdl now holds, one short
 * lock at a time (alterBriefly), under the ownership lock; a table that already admits them is left alone.
 */
export const widenedChecks: readonly { readonly table: string; readonly name: string; readonly value: string }[] = [
  { table: "admin_config_entries", name: "admin_config_entries_namespace_check", value: "agent" },
  { table: "admin_secrets", name: "admin_secrets_slot_kind_check", value: "agent_token" },
  { table: "admin_audit_events", name: "admin_audit_events_target_namespace_check", value: "agent" },
];

/** The widened checks a schema still lacks: start-up adds them, and the release self-check counts any left. */
export async function narrowAdminChecks(db: Queryable, schema: string): Promise<typeof widenedChecks> {
  const narrow: (typeof widenedChecks)[number][] = [];
  for (const check of widenedChecks) {
    const { rows } = await db.query(`select pg_get_constraintdef(c.oid) as def from pg_constraint c join pg_class t on t.oid = c.conrelid
      join pg_namespace n on n.oid = t.relnamespace where n.nspname = $1 and t.relname = $2 and c.conname = $3`, [schema, check.table, check.name]);
    const def = rows[0]?.["def"];
    if (typeof def !== "string" || !def.includes(`'${check.value}'`)) narrow.push(check);
  }
  return narrow;
}

async function widenAdminChecks(db: Queryable, schema: string): Promise<void> {
  const ddl = adminDdl(schema).join("\n");
  for (const check of await narrowAdminChecks(db, schema)) {
    const column = check.name.slice(check.table.length + 1, -"_check".length);
    const expression = new RegExp(`\\n  ${column} text not null (check \\(${column} in \\([^)]*\\)\\))`).exec(ddl)?.[1];
    if (expression === undefined) throw new Error("admin-check-missing");
    await alterBriefly((query) => db.query(query), `alter table ${identifier(schema)}.${check.table} drop constraint if exists ${check.name}, add constraint ${check.name} ${expression}`);
  }
}

export function postgresAdminStore(pool: pg.Pool, schema: string): AdminStore {
  const entries = `${identifier(schema)}.admin_config_entries`;
  let queue: Promise<unknown> = Promise.resolve();
  const fenced = async <T>(work: (tx: Queryable) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    let committed = false;
    let broken: Error | undefined;
    try {
      await client.query("begin isolation level read committed");
      const { rows } = await client.query(`select revision from ${entries} where namespace = 'host' and entry_key = '_fence' for update`);
      if (rows.length !== 1) throw new AdminFenceMissing();
      const result = await work(client);
      // The work may not remove the fence row it holds: then nothing it did is kept.
      const bumped = await client.query(`update ${entries} set revision = revision + 1, updated_at = now() where namespace = 'host' and entry_key = '_fence'`);
      if (bumped.rowCount !== 1) throw new AdminFenceMissing();
      await client.query("commit");
      committed = true;
      return result;
    } finally {
      // A connection whose rollback failed is discarded rather than returned to the pool.
      if (!committed) await client.query("rollback").catch((error: unknown) => { broken = error instanceof Error ? error : new Error("rollback-failed"); });
      client.release(broken);
    }
  };
  return {
    schema,
    async init() {
      for (const statement of adminDdl(schema)) await pool.query(statement);
      await widenAdminChecks(pool, schema);
      await pool.query(`insert into ${entries} (namespace, entry_key, source, payload_json, payload_sha256, updated_by_kind, updated_by_id)
        values ('host', '_fence', 'bootstrap-mutable', '{}'::jsonb, $1, 'bootstrap', 'engine') on conflict (namespace, entry_key) do nothing`, [sha256("{}")]);
    },
    withFence<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
      const run = queue.then(() => fenced(work));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}

/** One config entry, or undefined when absent. */
export async function readEntry(db: Queryable, schema: string, namespace: ConfigNamespace, key: string): Promise<ConfigEntry | undefined> {
  const { rows } = await db.query(`select revision, source, payload_json from ${identifier(schema)}.admin_config_entries where namespace = $1 and entry_key = $2`, [namespace, key]);
  const row = rows[0];
  return row === undefined ? undefined : { revision: Number(row["revision"]), source: row["source"] as ConfigSource, payload: row["payload_json"] };
}

/** Inserts or replaces one config entry, raising its revision by one; returns the new revision. */
export async function putEntry(db: Queryable, schema: string, namespace: ConfigNamespace, key: string, payload: unknown, source: ConfigSource, by: UpdatedBy): Promise<number> {
  const text = JSON.stringify(payload);
  const table = `${identifier(schema)}.admin_config_entries`;
  const { rows } = await db.query(`insert into ${table} (namespace, entry_key, source, payload_json, payload_sha256, updated_by_kind, updated_by_id)
    values ($1, $2, $3, $4::jsonb, $5, $6, $7)
    on conflict (namespace, entry_key) do update set source = excluded.source, payload_json = excluded.payload_json,
      payload_sha256 = excluded.payload_sha256, revision = ${table}.revision + 1, updated_at = now(),
      updated_by_kind = excluded.updated_by_kind, updated_by_id = excluded.updated_by_id
    returning revision`, [namespace, key, source, text, sha256(text), by.kind, by.id]);
  return Number(rows[0]?.["revision"]);
}

/**
 * Replaces one config entry only if it still has revision `expected` (absent: only if the entry does not exist yet),
 * raising its revision by one; returns the new revision, or undefined when another write got there first.
 */
export async function commitEntry(tx: Queryable, schema: string, namespace: ConfigNamespace, key: string, expected: number | undefined, payload: unknown, source: ConfigSource, by: UpdatedBy): Promise<number | undefined> {
  const text = JSON.stringify(payload);
  const table = `${identifier(schema)}.admin_config_entries`;
  const { rows } = expected === undefined
    ? await tx.query(`insert into ${table} (namespace, entry_key, source, payload_json, payload_sha256, updated_by_kind, updated_by_id)
        values ($1, $2, $3, $4::jsonb, $5, $6, $7) on conflict (namespace, entry_key) do nothing returning revision`,
    [namespace, key, source, text, sha256(text), by.kind, by.id])
    : await tx.query(`update ${table} set source = $3, payload_json = $4::jsonb, payload_sha256 = $5, revision = revision + 1, updated_at = now(),
        updated_by_kind = $6, updated_by_id = $7 where namespace = $1 and entry_key = $2 and revision = $8 returning revision`,
    [namespace, key, source, text, sha256(text), by.kind, by.id, expected]);
  const revision = rows[0]?.["revision"];
  return revision === undefined ? undefined : Number(revision);
}

/** Removes one config entry; true when it existed. */
export async function deleteEntry(tx: Queryable, schema: string, namespace: ConfigNamespace, key: string): Promise<boolean> {
  const { rowCount } = await tx.query(`delete from ${identifier(schema)}.admin_config_entries where namespace = $1 and entry_key = $2`, [namespace, key]);
  return rowCount === 1;
}

/**
 * The stored idempotency hash of a token mint: SHA-256 of the actor and the client's idempotency id, or null when
 * the caller sent none, so a deliberate second mint with the same label and scopes is never taken for a replay.
 */
export const tokenIdempotencyHash = (actorId: string, idempotencyId: string | undefined): string | null =>
  idempotencyId === undefined ? null : sha256(JSON.stringify([actorId, idempotencyId]));

export type MintResult =
  | { readonly replayed: false; readonly tokenId: string; readonly token: Secret }
  | { readonly replayed: true; readonly tokenId: string; readonly auditId: string | null };

/**
 * Mints an operator token, storing only its SHA-256. A request carrying an idempotency id that was already used by
 * the same actor mints nothing and returns the first mint's id and audit receipt, so a retry across a restart never
 * makes a second bearer. A replay whose label, scopes or expiry differ, or whose first token was revoked, refuses
 * with `admin-token-idempotency-mismatch` rather than report a mint that never happened.
 */
export async function mintToken(db: Queryable, schema: string, input: {
  readonly label: string; readonly scopes: readonly string[]; readonly expiresDays?: number | undefined;
  readonly actorId: string; readonly idempotencyId?: string | undefined; readonly auditId: string;
}): Promise<MintResult> {
  const days = input.expiresDays;
  if (days !== undefined && (!Number.isSafeInteger(days) || days < 1 || days > 3650)) throw new Error("admin-token-expiry-invalid");
  const tokens = `${identifier(schema)}.admin_tokens`;
  const idempotencyHash = tokenIdempotencyHash(input.actorId, input.idempotencyId);
  const token = randomBytes(32).toString("base64url");
  const tokenId = randomUUID();
  const { rows } = await db.query(`insert into ${tokens} (token_id, label, token_hash, idempotency_hash, created_audit_id, scopes, expires_at)
    values ($1, $2, $3, $4, $5, $6::text[], case when $7::int is null then null else now() + make_interval(days => $7::int) end)
    on conflict (idempotency_hash) do nothing returning token_id`,
  [tokenId, input.label, sha256(token), idempotencyHash, input.auditId, [...input.scopes], days ?? null]);
  if (rows.length === 1) return { replayed: false, tokenId, token: seal(token) };
  const existing = await db.query(`select token_id, label, scopes, expires_at, revoked_at, created_audit_id from ${tokens} where idempotency_hash = $1`, [idempotencyHash]);
  const row = existing.rows[0];
  if (row === undefined) throw new Error("admin-token-mint-failed");
  const scopes: unknown = row["scopes"];
  const same = row["revoked_at"] === null && row["label"] === input.label && (row["expires_at"] === null) === (days === undefined)
    && Array.isArray(scopes) && scopes.length === input.scopes.length && scopes.every((scope, i) => scope === input.scopes[i]);
  if (!same) throw new Error("admin-token-idempotency-mismatch");
  return { replayed: true, tokenId: String(row["token_id"]), auditId: typeof row["created_audit_id"] === "string" ? row["created_audit_id"] : null };
}

export type AuditTarget = "host" | "route" | "connector" | "connector_zone" | "connector_drops" | "tool_builtin" | "agent_override" | "agent" | "skill" | "secret" | "token" | "quality_triage";
export interface AuditEvent {
  readonly auditId: string;
  readonly actor: UpdatedBy;
  readonly surface: "bootstrap" | "api" | "cli" | "rc-slash" | "rc-modal";
  readonly action: string;
  readonly target: AuditTarget;
  readonly key: string;
  readonly fromRevision?: number | undefined;
  readonly toRevision?: number | undefined;
  readonly outcome: "applied" | "refused" | "conflict";
  readonly reason?: string | undefined;
}

/** One audit row, written with the change it records inside the same fenced transaction. */
export async function insertAudit(tx: Queryable, schema: string, event: AuditEvent): Promise<void> {
  await tx.query(`insert into ${identifier(schema)}.admin_audit_events
    (audit_id, actor_kind, actor_id, surface, action, target_namespace, target_key, from_revision, to_revision, outcome, reason_code)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
  [event.auditId, event.actor.kind, event.actor.id, event.surface, event.action, event.target, event.key,
    event.fromRevision ?? null, event.toRevision ?? null, event.outcome, event.reason ?? null]);
}

export interface ActiveToken { readonly tokenId: string; readonly tokenHash: string; readonly scopes: readonly string[]; readonly expiresAt: number | undefined }
export interface TokenRow { readonly tokenId: string; readonly label: string; readonly scopes: readonly string[]; readonly createdAt: string; readonly expiresAt: string | null; readonly revokedAt: string | null; readonly createdAuditId: string | null }

const tokenScopes = (value: unknown): string[] => Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];
const iso = (value: unknown): string | null => value instanceof Date ? value.toISOString() : typeof value === "string" ? value : null;

/** Every token neither revoked nor expired, with its hash: the listener's cache reads only this. */
export async function activeTokens(db: Queryable, schema: string): Promise<ActiveToken[]> {
  const { rows } = await db.query(`select token_id, token_hash, scopes, expires_at from ${identifier(schema)}.admin_tokens
    where revoked_at is null and (expires_at is null or expires_at > now())`);
  return rows.map((row) => ({ tokenId: String(row["token_id"]), tokenHash: String(row["token_hash"]), scopes: tokenScopes(row["scopes"]),
    expiresAt: row["expires_at"] instanceof Date ? row["expires_at"].getTime() : undefined }));
}

/** One token's hash, scopes and expiry by id, for the cache once a mint commits. */
export async function tokenById(db: Queryable, schema: string, tokenId: string): Promise<ActiveToken | undefined> {
  const { rows } = await db.query(`select token_id, token_hash, scopes, expires_at from ${identifier(schema)}.admin_tokens
    where token_id = $1 and revoked_at is null and (expires_at is null or expires_at > now())`, [tokenId]);
  const row = rows[0];
  return row === undefined ? undefined : { tokenId: String(row["token_id"]), tokenHash: String(row["token_hash"]), scopes: tokenScopes(row["scopes"]),
    expiresAt: row["expires_at"] instanceof Date ? row["expires_at"].getTime() : undefined };
}

/** Every token's metadata, newest first, never its hash. */
export async function listTokens(db: Queryable, schema: string): Promise<TokenRow[]> {
  const { rows } = await db.query(`select token_id, label, scopes, created_at, expires_at, revoked_at, created_audit_id
    from ${identifier(schema)}.admin_tokens order by created_at desc, token_id limit 500`);
  return rows.map((row) => ({ tokenId: String(row["token_id"]), label: String(row["label"]), scopes: tokenScopes(row["scopes"]),
    createdAt: iso(row["created_at"]) ?? "", expiresAt: iso(row["expires_at"]), revokedAt: iso(row["revoked_at"]),
    createdAuditId: typeof row["created_audit_id"] === "string" ? row["created_audit_id"] : null }));
}

/** Records that a token was used now, inside the caller's fenced transaction; telemetry only, so it is not audited. */
export async function touchToken(db: Queryable, schema: string, tokenId: string): Promise<void> {
  await db.query(`update ${identifier(schema)}.admin_tokens set last_used_at = now() where token_id = $1 and revoked_at is null`, [tokenId]);
}

/** Revokes one token; true when it was active until now, false when it was unknown or already revoked. */
export async function revokeToken(tx: Queryable, schema: string, tokenId: string): Promise<boolean> {
  const { rowCount } = await tx.query(`update ${identifier(schema)}.admin_tokens set revoked_at = now() where token_id = $1 and revoked_at is null`, [tokenId]);
  return rowCount === 1;
}
