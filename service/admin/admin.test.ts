import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { sealAdminSecret, slotFingerprint } from "../consumers/admin-secret.ts";
import { parseKeyring } from "../secrets/envelope.ts";
import { reveal } from "../secrets/reveal.ts";
import { seal } from "../secrets/types.ts";
import { parseSelfCheckArgs } from "../token-agent/self-check.ts";
import { postgresStandingApprovals } from "../workspace/standing.ts";
import { bootstrapAdminState, FINGERPRINT_KEY_ENTRY } from "./bootstrap.ts";
import { adminKeys } from "./secrets.ts";
import { checkAdminState } from "./self-check-admin.ts";
import { AdminFenceMissing, mintToken, postgresAdminStore, readEntry } from "./store.ts";

// Admin state boundaries (ADR 0079): which key fingerprints credentials, what a start does when that key changes,
// the fence row every admin write needs, and when a token mint is a replay. Postgres cases run on the database
// AGENT_CORE_TEST_DATABASE_URL names, each in its own schema.

const dirs: string[] = [];
const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 4 });
const schemas: string[] = [];
afterAll(async () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  if (pool === undefined) return;
  for (const schema of schemas) await pool.query(`drop schema if exists "${schema}" cascade`);
  await pool.end();
});

const scratch = (): string => { const dir = mkdtempSync(join(tmpdir(), "admin-")); dirs.push(dir); return dir; };
const put = (dir: string, name: string, text: string): string => { const path = join(dir, name); writeFileSync(path, text, { mode: 0o600 }); return path; };
const hex = (): string => randomBytes(32).toString("hex");
const ring = (active: string, keys: Record<string, string>): string => JSON.stringify({ activeKeyId: active, keys });
const refused = (run: () => unknown): string => { try { run(); return "resolved"; } catch (error) { return (error as Error).message; } };

async function freshSchema(db: pg.Pool): Promise<string> {
  const schema = `admin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  schemas.push(schema);
  await db.query(`create schema "${schema}"`);
  return schema;
}

describe("admin fingerprint key", () => {
  it("is the KEK's subkey, then the dedicated key file, then <registry>.key, and never the admin bearer token", () => {
    const dir = scratch();
    const registry = join(dir, "connectors.json");
    const token = put(dir, "admin-token", hex());
    const kek = put(dir, "admin-kek", ring("k1", { k1: randomBytes(32).toString("base64") }));
    const dedicated = put(dir, "fingerprint-key", hex());
    const base = { TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_TOKEN_FILE: token };
    expect(adminKeys({ TOKEN_AGENT_ADMIN_TOKEN_FILE: token }, registry)).toBeUndefined();
    expect(refused(() => adminKeys(base, registry))).toBe("setting-missing: TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE");
    expect(refused(() => adminKeys({ TOKEN_AGENT_ADMIN_MODE: "postgres" }, registry))).toBe("setting-invalid: TOKEN_AGENT_ADMIN_MODE");
    put(dir, "connectors.json.key", hex());
    expect(adminKeys(base, registry)?.fingerprint.kind).toBe("registry");
    expect(adminKeys({ ...base, TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE: dedicated }, registry)?.fingerprint.kind).toBe("file");
    const withKek = adminKeys({ ...base, TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE: dedicated, TOKEN_AGENT_ADMIN_KEK_FILE: kek }, registry);
    expect(withKek?.fingerprint).toMatchObject({ kind: "kek", keyId: "k1" });
    expect(withKek?.registryKey?.kind).toBe("registry");
    expect(refused(() => adminKeys({ ...base, TOKEN_AGENT_ADMIN_KEK_FILE: put(dir, "bad-kek", "{}") }, registry))).toBe("setting-invalid: TOKEN_AGENT_ADMIN_KEK_FILE");
    // A malformed dedicated key refuses even beside a KEK, rather than hiding until the KEK is removed.
    expect(refused(() => adminKeys({ ...base, TOKEN_AGENT_ADMIN_KEK_FILE: kek, TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE: put(dir, "bad-key", "not-hex") }, registry))).toBe("setting-invalid: TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE");
  });
});

describe.skipIf(pool === undefined)("admin state on Postgres", () => {
  it("adopts a changed fingerprint key once, keeping generation unless a credential really changed", async () => {
    if (pool === undefined) throw new Error("no test database");
    const schema = await freshSchema(pool);
    const store = postgresAdminStore(pool, schema);
    await store.init();
    const standing = postgresStandingApprovals(pool, schema);
    await standing.initStanding();
    const dir = scratch();
    const secretsDir = scratch();
    const registry = join(dir, "connectors.json");
    put(dir, "connectors.json.key", hex());
    const k1 = randomBytes(32).toString("base64");
    const kekFile = put(dir, "admin-kek", ring("k1", { k1 }));
    const source = { dir: secretsDir, env: {} };
    const onRegistry = adminKeys({ TOKEN_AGENT_ADMIN_MODE: "hybrid" }, registry);
    if (onRegistry === undefined) throw new Error("no keys");
    expect(await bootstrapAdminState(store, onRegistry, source)).toMatchObject({ outcome: "recorded" });

    // Two host references fingerprinted under <registry>.key, one sealed value, and a standing approval for each connector.
    const [same, swapped] = [randomUUID(), randomUUID()];
    const hostRow = async (slotId: string, registrationId: string, value: string): Promise<void> => {
      put(secretsDir, slotId, value);
      await pool.query(`insert into "${schema}".admin_secrets (slot_kind, slot_id, registration_id, custody_mode, secret_ref, fingerprint_hmac) values ('connector_token', $1, $2, 'host-ref', $3, $4)`,
        [slotId, registrationId, `file:${slotId}`, slotFingerprint(onRegistry.fingerprint.key, { slotKind: "connector_token", slotId, registrationId }, seal(value))]);
      await standing.createStanding({ agentId: "agent-1", roomId: "room-1", threadId: "t-1", requesterUserId: "u-1", approverUserId: "u-2", scope: "room", kind: "connector-tool", subjectKey: slotId, registrationId }, 24);
    };
    await hostRow("crm", same, "synthetic-crm-token-000001");
    await hostRow("wiki", swapped, "synthetic-wiki-token-00001");
    const routeAt = { schema, slotKind: "model_route", slotId: "openrouter-main", registrationId: null, generation: 1 };
    const sealed = sealAdminSecret(parseKeyring(ring("k1", { k1 })), routeAt, seal("synthetic-model-key-0000001"));
    await pool.query(`insert into "${schema}".admin_secrets (slot_kind, slot_id, custody_mode, key_id, nonce_hex, ciphertext_b64, tag_hex, fingerprint_hmac) values ('model_route', 'openrouter-main', 'sealed-db', $1, $2, $3, $4, $5)`,
      [sealed.keyId, sealed.nonceHex, sealed.ciphertextB64, sealed.tagHex, "0".repeat(64)]);
    put(secretsDir, "wiki", "synthetic-wiki-token-CHANGED");
    const kekEnv = { TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_KEK_FILE: kekFile };

    // A <registry>.key that exists but cannot be read refuses the adoption it would vouch for, changing nothing.
    chmodSync(join(dir, "connectors.json.key"), 0o644);
    await expect(bootstrapAdminState(store, adminKeys(kekEnv, registry) ?? onRegistry, source)).rejects.toThrow("setting-invalid: TOKEN_AGENT_CONNECTORS_FILE");
    expect(await standing.activeConnectorRules()).toHaveLength(2);
    chmodSync(join(dir, "connectors.json.key"), 0o600);

    // Mounting a KEK moves the fingerprint key: verified and sealed credentials keep their generation; the swapped
    // one gets a new generation but keeps its old fingerprint, so it stays closed until the operator sets it again.
    const onKek = adminKeys(kekEnv, registry);
    if (onKek === undefined) throw new Error("no keys");
    expect(await bootstrapAdminState(store, onKek, source)).toEqual({ outcome: "adopted", remac: 2, changed: 1, unreadable: 0, withdrawn: 1 });
    const fingerprints = async () => (await pool.query<{ slot_id: string; generation: number; fingerprint_hmac: string }>(`select slot_id, generation, fingerprint_hmac from "${schema}".admin_secrets order by slot_id`)).rows;
    const rows = await fingerprints();
    expect(rows.map((r) => [r.slot_id, r.generation])).toEqual([["crm", 1], ["openrouter-main", 1], ["wiki", 2]]);
    const wikiAt = { slotKind: "connector_token", slotId: "wiki", registrationId: swapped };
    expect(rows[0]?.fingerprint_hmac).toBe(slotFingerprint(onKek.fingerprint.key, { slotKind: "connector_token", slotId: "crm", registrationId: same }, seal("synthetic-crm-token-000001")));
    expect(rows[2]?.fingerprint_hmac).toBe(slotFingerprint(onRegistry.fingerprint.key, wikiAt, seal("synthetic-wiki-token-00001")));
    expect((await standing.activeConnectorRules()).map((rule) => rule.registrationId)).toEqual([same]);
    expect((await readEntry(pool, schema, "host", FINGERPRINT_KEY_ENTRY))?.payload).toEqual({ kind: "kek", keyId: "k1", keyDigest: onKek.fingerprint.digest });
    expect(await bootstrapAdminState(store, onKek, source)).toMatchObject({ outcome: "unchanged", remac: 0 });

    // The release check as the CLI runs it: --mode=pre-cutover skips the volumes but still reads the key files and
    // secret folder. A broken KEK fails; a sealed value that does not open or a host reference that does not read
    // degrades before an upgrade and fails after a restore; only a <registry>.key on a skipped volume is left unread.
    const check = (env: NodeJS.ProcessEnv, flag: "pre-cutover" | "post-restore", mountDirs: string[] = []) => {
      const { mode, skipMounts } = parseSelfCheckArgs([`--mode=${flag}`]);
      return checkAdminState({ env, database: { connectionString: url ?? "" }, schema, mode, registryFile: registry, secrets: source, skipMounts, mountDirs, deadlineAt: Date.now() + 10_000 });
    };
    // The swapped host reference, still unverified, degrades the check.
    expect(await check(kekEnv, "pre-cutover")).toMatchObject({ status: "degraded", reason: "admin-secret-fingerprint-mismatch", counts: { sealedSecrets: 1, hostRefSecrets: 2, unopened: 0, unreadable: 0, mismatched: 1, fingerprintKeyChanged: 0 } });
    expect(await check({ ...kekEnv, TOKEN_AGENT_ADMIN_KEK_FILE: join(dir, "absent-kek") }, "pre-cutover")).toMatchObject({ status: "fail", reason: "admin-keys-unavailable" });
    expect(await check({ ...kekEnv, TOKEN_AGENT_ADMIN_KEK_FILE: put(dir, "bad-kek", "{}") }, "pre-cutover")).toMatchObject({ status: "fail", reason: "admin-keys-unavailable" });
    const otherRing = { ...kekEnv, TOKEN_AGENT_ADMIN_KEK_FILE: put(dir, "admin-kek-other", ring("k9", { k9: randomBytes(32).toString("base64") })) };
    expect(await check(otherRing, "pre-cutover")).toMatchObject({ status: "degraded", reason: "admin-secret-unreadable", counts: { unopened: 1, fingerprintKeyChanged: 1 } });
    expect(await check(otherRing, "post-restore")).toMatchObject({ status: "fail", reason: "admin-secret-unreadable" });
    rmSync(join(secretsDir, "crm"));
    expect(await check(kekEnv, "pre-cutover")).toMatchObject({ status: "degraded", reason: "admin-secret-unreadable", counts: { unopened: 0, unreadable: 1 } });
    expect(await check(kekEnv, "post-restore")).toMatchObject({ status: "fail", reason: "admin-secret-unreadable" });
    put(secretsDir, "crm", "synthetic-crm-token-000001");
    expect(await check({ TOKEN_AGENT_ADMIN_MODE: "hybrid" }, "pre-cutover", [dir])).toMatchObject({ status: "skipped", reason: "skip-mounts" });

    // A replaced key the engine no longer holds cannot vouch for anything: host references count as changed and
    // keep their old fingerprints.
    const fingerprintFile = put(dir, "fingerprint-key", hex());
    const lost = adminKeys({ TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE: fingerprintFile }, join(dir, "none.json"));
    if (lost === undefined) throw new Error("no keys");
    expect(await bootstrapAdminState(store, lost, source)).toEqual({ outcome: "adopted", remac: 0, changed: 2, unreadable: 1, withdrawn: 1 });
    expect(await standing.activeConnectorRules()).toEqual([]);
    const afterLost = await fingerprints();
    expect(afterLost.map((r) => [r.slot_id, r.generation])).toEqual([["crm", 2], ["openrouter-main", 1], ["wiki", 3]]);
    expect(afterLost.map((r) => r.fingerprint_hmac)).toEqual(rows.map((r) => r.fingerprint_hmac));

    // The operator sets both host references again under the dedicated key. That key, still mounted when a KEK is
    // added beside it, vouches for what it fingerprinted: no generation moves and no standing approval is withdrawn.
    for (const [slotId, registrationId, value] of [["crm", same, "synthetic-crm-token-000001"], ["wiki", swapped, "synthetic-wiki-token-CHANGED"]] as const) {
      await pool.query(`update "${schema}".admin_secrets set fingerprint_hmac = $2 where slot_id = $1`, [slotId, slotFingerprint(lost.fingerprint.key, { slotKind: "connector_token", slotId, registrationId }, seal(value))]);
    }
    await standing.createStanding({ agentId: "agent-1", roomId: "room-1", threadId: "t-2", requesterUserId: "u-1", approverUserId: "u-2", scope: "room", kind: "connector-tool", subjectKey: "crm", registrationId: same }, 24);
    const upgraded = adminKeys({ ...kekEnv, TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE: fingerprintFile }, join(dir, "none.json"));
    if (upgraded === undefined) throw new Error("no keys");
    expect(await bootstrapAdminState(store, upgraded, source)).toEqual({ outcome: "adopted", remac: 3, changed: 0, unreadable: 0, withdrawn: 0 });
    const after = await pool.query<{ slot_id: string; generation: number }>(`select slot_id, generation from "${schema}".admin_secrets order by slot_id`);
    expect(after.rows.map((r) => [r.slot_id, r.generation])).toEqual([["crm", 2], ["openrouter-main", 1], ["wiki", 3]]);
    expect((await standing.activeConnectorRules()).map((rule) => rule.registrationId)).toEqual([same]);
  });

  it("refuses every admin write with no change when the fence row is missing", async () => {
    if (pool === undefined) throw new Error("no test database");
    const schema = await freshSchema(pool);
    const store = postgresAdminStore(pool, schema);
    await store.init();
    await pool.query(`delete from "${schema}".admin_config_entries where namespace = 'host' and entry_key = '_fence'`);
    await expect(store.withFence(async (tx) => {
      await tx.query(`insert into "${schema}".admin_config_entries (namespace, entry_key, source, payload_json, payload_sha256, updated_by_kind, updated_by_id) values ('host', 'x', 'admin-api', '{}', $1, 'bootstrap', 'engine')`, ["0".repeat(64)]);
    })).rejects.toBeInstanceOf(AdminFenceMissing);
    expect((await pool.query<{ n: number }>(`select count(*)::int as n from "${schema}".admin_config_entries`)).rows[0]?.n).toBe(0);
  });

  it("stores a token's idempotency hash only when the caller sends an idempotency id, and replays only the same mint", async () => {
    if (pool === undefined) throw new Error("no test database");
    const schema = await freshSchema(pool);
    await postgresAdminStore(pool, schema).init();
    interface Change { label?: string; scopes?: string[]; expiresDays?: number | undefined }
    const mint = (idempotencyId?: string, change: Change = {}) => mintToken(pool, schema, { label: "ci", scopes: ["read:ops"], expiresDays: 30, actorId: "root", idempotencyId, auditId: randomUUID(), ...change });
    const first = await mint();
    if (first.replayed) throw new Error("replayed");
    await pool.query(`update "${schema}".admin_tokens set revoked_at = now() where token_id = $1`, [first.tokenId]);
    expect((await mint()).replayed).toBe(false);
    const id = randomUUID();
    const original = await mint(id);
    const retry = await mint(id);
    expect(retry).toMatchObject({ replayed: true, tokenId: original.tokenId });
    const { rows } = await pool.query<{ token_hash: string; idempotency_hash: string | null }>(`select token_hash, idempotency_hash from "${schema}".admin_tokens order by created_at`);
    expect(rows.map((r) => r.idempotency_hash === null)).toEqual([true, true, false]);
    expect(rows[0]?.token_hash).toBe(createHash("sha256").update(reveal(first.token)).digest("hex"));
    expect(JSON.stringify(rows)).not.toContain(reveal(first.token));
    // A replay asking for something else, or of a token since revoked, mints nothing and does not claim success.
    for (const change of [{ label: "other" }, { scopes: ["read:ops", "write:quality"] }, { expiresDays: undefined }]) {
      await expect(mint(id, change)).rejects.toThrow("admin-token-idempotency-mismatch");
    }
    await pool.query(`update "${schema}".admin_tokens set revoked_at = now() where token_id = $1`, [original.tokenId]);
    await expect(mint(id)).rejects.toThrow("admin-token-idempotency-mismatch");
  });
});
