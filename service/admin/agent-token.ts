import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { openAdminSecret, sealAdminSecret, slotFingerprint } from "../consumers/admin-secret.ts";
import { rocketChatToken } from "../consumers/rocketchat-token.ts";
import { readSealedFile } from "../consumers/sealed-file.ts";
import { type Secret, seal } from "../secrets/types.ts";
import type { Fetch } from "../tools/http.ts";
import { botAccountRefusal } from "../token-agent/places.ts";
import { ROOM_MEMBERSHIP_PERMISSIONS, type RoomMembershipPermissions } from "../token-agent/room-scope.ts";
import { identifier, type Queryable } from "../token-agent/state.ts";
import type { AdminKeys } from "./secrets.ts";

// An admin agent's bot token (ADR 0079 amendment, section 1): one `admin_secrets` slot of kind `agent_token`, keyed by
// the agent id, in one of two forms. `host-ref` is exactly `file:<agentId>.token`, read with readSealedFile() from the
// one folder the operator sets, TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR; `sealed-db` is a pasted personal access token
// sealed under the admin KEK. Before a token is stored the workspace confirms it (`/me` names the agent's bot, which
// users.info shows as an active bot with allowed roles only). A slot that cannot be opened holds its agent; nothing
// falls back. The value, its fingerprint, key id and reference never leave this module: a reader sees `set`,
// `missing` or `unreadable`.

export const AGENT_TOKEN_SLOT = "agent_token";
export type AgentTokenCustody = "host-ref" | "sealed-db";
export type TokenDisplay = "set" | "missing" | "unreadable";

/** The one reference an agent's `host-ref` slot may hold. */
export const agentTokenRef = (agentId: string): string => `file:${agentId}.token`;

const usable = (value: string): boolean => value !== "" && /^[\x21-\x7e]+$/.test(value);

/**
 * TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR, its real path: unset, none. It must be an absolute folder that neither is, holds,
 * nor sits inside any of `others` (the claimed-tokens folder, the connector secrets folder, the admin secret folder, the
 * workspace root and the added-skills folder), each compared by real path, so a link cannot make two of them meet.
 */
export function agentTokensDir(env: NodeJS.ProcessEnv, others: readonly (string | undefined)[]): string | undefined {
  const raw = env["TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR"] ?? "";
  if (raw === "") return undefined;
  const refused = new Error("setting-invalid: TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR");
  let dir: string;
  try {
    if (!isAbsolute(raw) || !statSync(raw).isDirectory()) throw refused;
    dir = realpathSync(raw);
  } catch { throw refused; }
  const within = (inner: string, outer: string): boolean => { const path = relative(outer, inner); return path === "" || (!path.startsWith("..") && !isAbsolute(path)); };
  for (const other of others) {
    if (other === undefined || other === "") continue;
    let real: string;
    try { real = realpathSync(other); } catch { continue; }
    if (within(dir, real) || within(real, dir)) throw refused;
  }
  return dir;
}

/** Reads `<dir>/<agentId>.token` through the sealed-file reader, which pins the file to the folder after every link. */
export function readAgentTokenFile(dir: string, agentId: string): Secret {
  return seal(readSealedFile(join(dir, `${agentId}.token`), usable).value);
}

export interface TokenSlot { readonly custody: AgentTokenCustody; readonly generation: number }

/** What a create or token change was handed: the custody, and for `sealed-db` the pasted token. */
export type TokenInput = { readonly custody: "host-ref" } | { readonly custody: "sealed-db"; readonly token: Secret };

/** Why a token cannot be stored, as a fixed code the route answers with. */
export type TokenRefusal = "sealed-secrets-disabled" | "token-dir-unset" | "token-unreadable" | "identity-mismatch" | "agent-not-bot" | "identity-unconfirmed";
export class TokenRefused extends Error {
  override name = "TokenRefused";
  readonly code: TokenRefusal;
  constructor(code: TokenRefusal) { super(code); this.code = code; }
}

export interface AgentTokenDeps {
  readonly schema: string;
  readonly keys: AdminKeys | undefined;
  readonly dir: string | undefined;
  readonly rcUrl: string;
  readonly fetch: Fetch;
  readonly allowedBotRoles: readonly string[];
}

const slotRow = "custody_mode, secret_ref, key_id, nonce_hex, ciphertext_b64, tag_hex, generation";

export function agentTokens(deps: AgentTokenDeps) {
  const table = `${identifier(deps.schema)}.admin_secrets`;
  const address = (agentId: string, generation: number) => ({ schema: deps.schema, slotKind: AGENT_TOKEN_SLOT, slotId: agentId, registrationId: null, generation });
  /** The token a caller handed over, read now: the operator's file, or the pasted value. */
  const value = (agentId: string, input: TokenInput): Secret => {
    if (input.custody === "sealed-db") {
      if (deps.keys?.keyring === undefined) throw new TokenRefused("sealed-secrets-disabled");
      return input.token;
    }
    if (deps.dir === undefined) throw new TokenRefused("token-dir-unset");
    try { return readAgentTokenFile(deps.dir, agentId); } catch { throw new TokenRefused("token-unreadable"); }
  };
  /** One stored slot's value, or why there is none. */
  const open = (agentId: string, row: Record<string, unknown> | undefined): Secret | "missing" | "unreadable" => {
    if (row === undefined) return "missing";
    try {
      if (row["custody_mode"] === "host-ref") {
        if (row["secret_ref"] !== agentTokenRef(agentId) || deps.dir === undefined) return "unreadable";
        return readAgentTokenFile(deps.dir, agentId);
      }
      const ring = deps.keys?.keyring;
      if (ring === undefined) return "unreadable";
      return openAdminSecret(ring, address(agentId, Number(row["generation"])), {
        keyId: String(row["key_id"]), nonceHex: String(row["nonce_hex"]), ciphertextB64: String(row["ciphertext_b64"]), tagHex: String(row["tag_hex"]),
      });
    } catch { return "unreadable"; }
  };
  const read = async (db: Queryable, agentId: string): Promise<Secret | "missing" | "unreadable"> => {
    const { rows } = await db.query(`select ${slotRow} from ${table} where slot_kind = $1 and slot_id = $2`, [AGENT_TOKEN_SLOT, agentId]);
    return open(agentId, rows[0]);
  };
  return {
    value,
    /**
     * Whether the token is `botUserId`'s and that account an active bot with allowed roles: `/me` through the token, then
     * users.info, as a page claim is confirmed (token-claim.ts). Nothing is stored. Answers the bot's username, which
     * the agent then carries, so it answers `/agent <name>` only by the name its account has.
     */
    async confirm(token: Secret, botUserId: string): Promise<{ username: string }> {
      const credential = rocketChatToken({ url: deps.rcUrl, userId: botUserId, token, fetch: deps.fetch });
      const read = async (path: string): Promise<{ status: number; body: Record<string, unknown> | undefined }> => {
        const response = await credential.fetch(`${deps.rcUrl}${path}`, { signal: AbortSignal.timeout(10_000) });
        const body: unknown = await response.json().catch(() => undefined);
        return { status: response.status, body: typeof body === "object" && body !== null ? body as Record<string, unknown> : undefined };
      };
      let me: Awaited<ReturnType<typeof read>>;
      try { me = await read("/api/v1/me"); } catch { throw new TokenRefused("identity-unconfirmed"); }
      // Rocket.Chat signs a request in by the user id and token together, so a token of another user answers 401, as a
      // dead one does: either way the token does not act as this bot.
      if (me.status === 401 || me.status === 403) throw new TokenRefused("identity-mismatch");
      if (me.status !== 200) throw new TokenRefused("identity-unconfirmed");
      if (me.body?.["_id"] !== botUserId) throw new TokenRefused("identity-mismatch");
      const username = me.body["username"];
      if (typeof username !== "string" || username === "") throw new TokenRefused("identity-unconfirmed");
      let info: Awaited<ReturnType<typeof read>>;
      try { info = await read(`/api/v1/users.info?userId=${encodeURIComponent(botUserId)}`); } catch { throw new TokenRefused("identity-unconfirmed"); }
      const user = info.body?.["user"] as { active?: unknown; roles?: unknown } | undefined;
      const roles = Array.isArray(user?.roles) && user.roles.every((role) => typeof role === "string") ? user.roles : undefined;
      if (info.status !== 200 || botAccountRefusal({ active: user?.active === true, roles }, deps.allowedBotRoles) !== undefined) throw new TokenRefused("agent-not-bot");
      return { username };
    },
    /** Stores the slot inside the caller's fenced transaction, at `generation`, so a sealed value is bound to it. */
    async write(tx: Queryable, agentId: string, input: TokenInput, token: Secret, generation: number): Promise<void> {
      const keys = deps.keys;
      if (keys === undefined) throw new TokenRefused("sealed-secrets-disabled");
      const fingerprint = slotFingerprint(keys.fingerprint.key, { slotKind: AGENT_TOKEN_SLOT, slotId: agentId, registrationId: null }, token);
      const sealed = input.custody === "sealed-db" && keys.keyring !== undefined ? sealAdminSecret(keys.keyring, address(agentId, generation), token) : undefined;
      await tx.query(`insert into ${table} (slot_kind, slot_id, custody_mode, secret_ref, key_id, nonce_hex, ciphertext_b64, tag_hex, fingerprint_hmac, generation)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        on conflict (slot_kind, slot_id) do update set custody_mode = excluded.custody_mode, secret_ref = excluded.secret_ref, key_id = excluded.key_id,
          nonce_hex = excluded.nonce_hex, ciphertext_b64 = excluded.ciphertext_b64, tag_hex = excluded.tag_hex,
          fingerprint_hmac = excluded.fingerprint_hmac, generation = excluded.generation, updated_at = now()`,
      [AGENT_TOKEN_SLOT, agentId, input.custody, sealed === undefined ? agentTokenRef(agentId) : null, sealed?.keyId ?? null, sealed?.nonceHex ?? null,
        sealed?.ciphertextB64 ?? null, sealed?.tagHex ?? null, fingerprint, generation]);
    },
    /** The agent's token now, or why there is none: an agent whose slot cannot be opened is held, never started. */
    read,
    /** The slot's row as stored, sealed, to put back unchanged if the change that replaces it is refused. */
    async stored(db: Queryable, agentId: string): Promise<Record<string, unknown> | undefined> {
      const { rows } = await db.query(`select ${slotRow}, fingerprint_hmac from ${table} where slot_kind = $1 and slot_id = $2`, [AGENT_TOKEN_SLOT, agentId]);
      return rows[0];
    },
    /** Puts back a row `stored` read, inside the caller's fenced transaction. */
    async restore(tx: Queryable, agentId: string, row: Record<string, unknown>): Promise<void> {
      await tx.query(`update ${table} set custody_mode = $3, secret_ref = $4, key_id = $5, nonce_hex = $6, ciphertext_b64 = $7, tag_hex = $8, generation = $9,
        fingerprint_hmac = $10, updated_at = now() where slot_kind = $1 and slot_id = $2`, [AGENT_TOKEN_SLOT, agentId, ...["custody_mode", "secret_ref", "key_id",
        "nonce_hex", "ciphertext_b64", "tag_hex", "generation", "fingerprint_hmac"].map((column) => row[column])]);
    },
    /** What `GET /agents/:id` shows: never a fingerprint, key id or reference. */
    async display(db: Queryable, agentId: string): Promise<TokenDisplay> {
      const now = await read(db, agentId);
      return typeof now === "string" ? now : "set";
    },
    /** Which of `agentIds` still have a slot, read without opening one. */
    async present(db: Queryable, agentIds: readonly string[]): Promise<string[]> {
      if (agentIds.length === 0) return [];
      const { rows } = await db.query(`select slot_id from ${table} where slot_kind = $1 and slot_id = any($2)`, [AGENT_TOKEN_SLOT, [...agentIds]]);
      return rows.map((row) => String(row["slot_id"]));
    },
    /** Erases the slot inside the caller's fenced transaction, once its retirement proved the token dead. */
    async erase(db: Queryable, agentId: string): Promise<void> {
      await db.query(`delete from ${table} where slot_kind = $1 and slot_id = $2`, [AGENT_TOKEN_SLOT, agentId]);
    },
    /** Reads Rocket.Chat's live role grants for room-membership permissions using this agent's stored bot token. */
    async roomPermissionsFor(db: Queryable, agentId: string, botUserId: string): Promise<RoomMembershipPermissions | undefined> {
      const token = await read(db, agentId);
      if (typeof token === "string") return undefined;
      const credential = rocketChatToken({ url: deps.rcUrl, userId: botUserId, token, fetch: deps.fetch });
      let response: Response;
      try { response = await credential.fetch(`${deps.rcUrl}/api/v1/permissions.listAll`, { signal: AbortSignal.timeout(10_000) }); } catch { return undefined; }
      if (response.status !== 200) return undefined;
      const body: unknown = await response.json().catch(() => undefined);
      const list = typeof body === "object" && body !== null && Array.isArray((body as Record<string, unknown>)["update"])
        ? (body as Record<string, unknown>)["update"] as unknown[] : undefined;
      if (list === undefined) return undefined;
      const grants = new Map<string, string[]>();
      for (const entry of list) {
        if (typeof entry !== "object" || entry === null) continue;
        const row = entry as Record<string, unknown>;
        if (typeof row["_id"] === "string" && Array.isArray(row["roles"]) && row["roles"].every((r): r is string => typeof r === "string")) {
          grants.set(row["_id"], row["roles"]);
        }
      }
      if (ROOM_MEMBERSHIP_PERMISSIONS.some((name) => !grants.has(name))) return undefined;
      return {
        "add-user-to-any-c-room": grants.get("add-user-to-any-c-room") ?? [],
        "add-user-to-any-p-room": grants.get("add-user-to-any-p-room") ?? [],
        "add-user-to-joined-room": grants.get("add-user-to-joined-room") ?? [],
        "remove-user": grants.get("remove-user") ?? [],
      };
    },
  };
}

export type AgentTokens = ReturnType<typeof agentTokens>;
