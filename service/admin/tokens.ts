import { randomUUID } from "node:crypto";
import type { Queryable } from "../token-agent/state.ts";
import { type ActiveToken, activeTokens, type AdminStore, insertAudit, mintToken, type MintResult, revokeToken, tokenById, touchToken, type UpdatedBy } from "./store.ts";

// Operator tokens for the admin listener (ADR 0079, design S1). Only SHA-256 hashes are stored. The listener checks a
// bearer against an in-memory copy of the active hashes, so a request that fails sign-in never reaches the database:
// the copy is read at start and every 30 seconds, a mint adds its token once committed, a revoke drops it at once and
// for good, and expiry is checked on every lookup. One engine process owns a schema (ADR 0050), so this copy is the
// only one. A mint and a revoke each write their audit row in the same fenced transaction as the token change.

export const tokenScopes = ["read:ops", "write:quality", "write:workspace", "operator:admin"] as const;
export type TokenScope = typeof tokenScopes[number];

export interface TokenCache {
  /** The active token whose hash this is, or undefined; expired tokens are misses. */
  lookup(hashHex: string): ActiveToken | undefined;
  refresh(): Promise<void>;
  add(token: ActiveToken): void;
  remove(tokenId: string): void;
  /**
   * Records a successful use in `last_used_at`, at most once per token every `touchMs` (5 minutes), through the fenced
   * store like every other admin_tokens write, and never awaited by the request.
   */
  noteUse(tokenId: string): void;
  /** Starts the 30-second refresh; the returned function stops it. */
  start(log: (line: Record<string, unknown>) => void): () => void;
}

export function tokenCache(store: AdminStore, db: Queryable, options: { refreshMs?: number; touchMs?: number; now?: () => number; log?: (line: Record<string, unknown>) => void } = {}): TokenCache {
  const now = options.now ?? Date.now;
  const schema = store.schema;
  const touched = new Map<string, number>();
  let byHash = new Map<string, ActiveToken>();
  // Revocation is final, so a refresh that read the table before a revoke committed can never bring the token back.
  const revoked = new Set<string>();
  // A mint is added once committed, with a sequence number. A refresh keeps every token added after it began, since
  // its read may predate that commit; tokens added before it began are in what it read.
  let sequence = 0;
  const added = new Map<string, { readonly token: ActiveToken; readonly at: number }>();
  // One refresh at a time: a timer tick or an explicit refresh while one is reading joins it, so no older read can
  // finish after a newer one and replace the cache with rows from before a mint.
  let reading: Promise<void> | undefined;
  const readOnce = async (): Promise<void> => {
    const began = sequence;
    const rows = await activeTokens(db, schema);
    const next = new Map(rows.map((row) => [row.tokenHash, row]));
    for (const [hash, one] of added) {
      if (one.at > began) next.set(hash, one.token);
      else added.delete(hash);
    }
    for (const [hash, token] of next) if (revoked.has(token.tokenId)) next.delete(hash);
    byHash = next;
  };
  const cache: TokenCache = {
    lookup(hashHex) {
      const hit = byHash.get(hashHex);
      if (hit === undefined || revoked.has(hit.tokenId)) return undefined;
      return hit.expiresAt !== undefined && hit.expiresAt <= now() ? undefined : hit;
    },
    refresh() {
      reading ??= readOnce().finally(() => { reading = undefined; });
      return reading;
    },
    add(token) {
      if (revoked.has(token.tokenId)) return;
      sequence += 1;
      added.set(token.tokenHash, { token, at: sequence });
      byHash.set(token.tokenHash, token);
    },
    remove(tokenId) {
      revoked.add(tokenId);
      touched.delete(tokenId);
      for (const [hash, token] of byHash) if (token.tokenId === tokenId) byHash.delete(hash);
    },
    noteUse(tokenId) {
      const at = now();
      if (at - (touched.get(tokenId) ?? -Infinity) < (options.touchMs ?? 5 * 60_000)) return;
      touched.set(tokenId, at);
      store.withFence((tx) => touchToken(tx, schema, tokenId)).catch(() => { touched.delete(tokenId); options.log?.({ event: "admin-token-touch-failed" }); });
    },
    start(log) {
      const timer = setInterval(() => {
        cache.refresh().catch(() => { log({ event: "admin-token-refresh-failed" }); });
      }, options.refreshMs ?? 30_000);
      timer.unref();
      return () => { clearInterval(timer); };
    },
  };
  return cache;
}

export interface MintInput {
  readonly label: string;
  readonly scopes: readonly TokenScope[];
  readonly expiresDays: number;
  readonly idempotencyId?: string | undefined;
}

/** Mints one token with its audit row in one fenced transaction; a replay writes nothing and carries no token. */
export async function mintAdminToken(store: AdminStore, db: Queryable, cache: TokenCache, actor: UpdatedBy, input: MintInput): Promise<MintResult & { readonly auditId: string | null }> {
  const auditId = randomUUID();
  const result = await store.withFence(async (tx) => {
    const minted = await mintToken(tx, store.schema, { label: input.label, scopes: input.scopes, expiresDays: input.expiresDays, actorId: actor.id, idempotencyId: input.idempotencyId, auditId });
    if (!minted.replayed) await insertAudit(tx, store.schema, { auditId, actor, surface: "api", action: "token-mint", target: "token", key: minted.tokenId, outcome: "applied" });
    return minted;
  });
  if (result.replayed) return result;
  // Committed: the new token works at once, not only after the next refresh. A failed read leaves that refresh to add it.
  const row = await tokenById(db, store.schema, result.tokenId).catch(() => undefined);
  if (row !== undefined) cache.add(row);
  return { ...result, auditId };
}

/** Revokes one token with its audit row in one fenced transaction, then drops it from the cache; false when it was not active. */
export async function revokeAdminToken(store: AdminStore, cache: TokenCache, actor: UpdatedBy, tokenId: string): Promise<{ readonly revoked: boolean; readonly auditId: string }> {
  const auditId = randomUUID();
  const revoked = await store.withFence(async (tx) => {
    const done = await revokeToken(tx, store.schema, tokenId);
    if (done) await insertAudit(tx, store.schema, { auditId, actor, surface: "api", action: "token-revoke", target: "token", key: tokenId, outcome: "applied" });
    return done;
  });
  cache.remove(tokenId);
  return { revoked, auditId };
}
