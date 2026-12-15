import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { refuseKeyShapedRoute } from "../config.ts";
import { openAdminSecret, sealAdminSecret, slotFingerprint } from "../consumers/admin-secret.ts";
import { dataPolicySchema, providerPattern, routeDestination } from "../model-catalogue.ts";
import { offline, refuseOfflineRoute } from "../offline.ts";
import type { Keyring, SlotAddress } from "../secrets/envelope.ts";
import { registerDerived } from "../secrets/registered.ts";
import type { Secret } from "../secrets/types.ts";
import { SettingRefusal } from "../setting-error.ts";
import { identifier, type Queryable } from "../token-agent/state.ts";
import { ChangeRefused, type DocumentSpec, type PublishOutcome } from "./coordinator.ts";

// The administrator's model providers (ADR 0079, "the administrator chooses the models", section 1): the
// `routes.admin` document `('route', 'admin')` holds `{ providers, routes }`, each keyed by id. Providers and their
// keys live here; the routes on them are checked and joined to the catalogue by admin/admin-routes.ts.
//
// A provider's key is an `admin_secrets` row of kind `model_route`, sealed only (`sealed-db`), in the slot
// `<provider id>:<d>`, where `<d>` is the first 32 hex characters of the SHA-256 of `[provider, url, plainHttp, api]`.
// The AES-GCM associated data and the slot fingerprint bind that slot id, so a row cannot be moved to another
// destination without sealing it again. Before a key goes into any header the engine computes `<d>` from the live
// entry and opens only that slot: a slot under another digest sends nothing and reads `unreadable`
// (`provider-key-destination-changed`). Any change to the four fields erases the slot in the same commit (`alongside`),
// so a caller can move a provider but never take its key along. Every key load registers the key with the scanner
// before anything can use or log it.

export const ROUTES_ADMIN_DOCUMENT = "routes.admin";

/** A provider id: lowercase letters, digits and hyphens, at most 63 characters so `@<id>` fits every 64-character provider field. */
export const providerIdPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const providerEntrySchema = z.strictObject({
  id: z.string().regex(providerIdPattern),
  provider: z.string().regex(providerPattern),
  url: z.string().max(2048).optional(),
  plainHttp: z.string().max(2048).optional(),
  api: z.enum(["chat", "responses"]).optional(),
  dataPolicy: dataPolicySchema,
});
export type ProviderEntry = z.infer<typeof providerEntrySchema>;
export interface AdminRoutes { readonly providers: readonly ProviderEntry[]; readonly routes: readonly Record<string, unknown>[] }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The published document, or the empty one. */
export const adminRoutesOf = (payload: unknown): AdminRoutes => isRecord(payload) && Array.isArray(payload["providers"]) && Array.isArray(payload["routes"])
  ? payload as unknown as AdminRoutes : { providers: [], routes: [] };

/** The 128-bit digest of where a provider sends: the form shows it, and a key write must name it. */
export function destinationDigest(entry: Pick<ProviderEntry, "provider" | "url" | "plainHttp" | "api">): string {
  return createHash("sha256").update(JSON.stringify([entry.provider, entry.url ?? null, entry.plainHttp ?? null, entry.api ?? null])).digest("hex").slice(0, 32);
}
export const slotIdOf = (entry: ProviderEntry): string => `${entry.id}:${destinationDigest(entry)}`;

/**
 * One provider entry checked as the routes file checks a route's destination (model-catalogue.ts routeDestination):
 * a known kind or its own url, the url rules, no other provider's origin and the declared data policy; its id and kind
 * never shaped like a key, and, while AGENT_CORE_OFFLINE is on, operator-local as the offline profile requires of every
 * route (offline.ts refuseOfflineRoute: `offline-public-destination`). Answers the entry with its url as the file would
 * send to it.
 */
export function checkedEntry(raw: unknown): ProviderEntry {
  const parsed = providerEntrySchema.safeParse(raw);
  if (!parsed.success) throw new ChangeRefused("invalid-body", 400);
  const entry = parsed.data;
  try {
    refuseKeyShapedRoute([entry.id, entry.provider], [ROUTES_ADMIN_DOCUMENT], "provider id or kind");
    const { url, dataPolicy } = routeDestination(entry, ROUTES_ADMIN_DOCUMENT, "provider");
    refuseOfflineRoute({ url, dataPolicy }, { policy: ROUTES_ADMIN_DOCUMENT, url: ROUTES_ADMIN_DOCUMENT }, "provider.", offline());
    return url === undefined ? entry : { ...entry, url };
  } catch (error) {
    throw new ChangeRefused(error instanceof SettingRefusal ? String(error.reason) : "provider-destination-invalid", 400);
  }
}

/** A route names its destination only through its provider. */
const destinationFields = ["url", "provider", "plainHttp", "api"];

/**
 * What joins the admin routes to the engine (admin/admin-routes.ts, wired in token-agent/main.ts): the route checks a
 * prepared document must pass, the in-queue admission (the routes limit and a relay app's ceilings), and the applier
 * that publishes the joined catalogue. Absent, routes are only checked for their shape and provider, and a publish only
 * lets the coordinator mark the revision good (the provider slice, before admin routes reached the catalogue).
 */
export interface AdminRoutesEngine {
  readonly check?: ((doc: AdminRoutes) => { readonly ok: true } | { readonly ok: false; readonly code: string; readonly fields: readonly string[] }) | undefined;
  readonly admit?: DocumentSpec["admit"];
  readonly publish?: DocumentSpec["publish"];
}

/** The `routes.admin` document: its providers checked one by one, and every route on a provider it holds. */
export function routesAdminDocumentSpec(engine: AdminRoutesEngine = {}): DocumentSpec {
  const prepare: DocumentSpec["prepare"] = (payload) => {
    if (!isRecord(payload) || Object.keys(payload).some((key) => key !== "providers" && key !== "routes")) return { ok: false, code: "invalid" };
    const { providers, routes } = adminRoutesOf(payload);
    if (!Array.isArray(payload["providers"]) || !Array.isArray(payload["routes"]) || providers.length > 64 || routes.length > 256) return { ok: false, code: "invalid" };
    const ids = new Set<string>();
    try {
      for (const entry of providers) {
        const checked = checkedEntry(entry);
        if (ids.has(checked.id) || checked.url !== entry.url) return { ok: false, code: "invalid", fields: ["providers"] };
        ids.add(checked.id);
      }
    } catch (error) {
      return { ok: false, code: error instanceof ChangeRefused ? error.code : "invalid", fields: ["providers"] };
    }
    const routeIds = new Set<string>();
    for (const route of routes) {
      if (!isRecord(route)) return { ok: false, code: "invalid", fields: ["routes"] };
      if (destinationFields.some((field) => field in route)) return { ok: false, code: "route-destination-from-provider", fields: ["routes"] };
      const { id, providerId } = route;
      if (typeof id !== "string" || routeIds.has(id) || typeof providerId !== "string" || !ids.has(providerId)) return { ok: false, code: "invalid", fields: ["routes"] };
      routeIds.add(id);
    }
    const checked = engine.check?.({ providers, routes });
    if (checked !== undefined && !checked.ok) return { ok: false, code: checked.code, fields: checked.fields };
    return { ok: true, payload };
  };
  return {
    name: ROUTES_ADMIN_DOCUMENT, kind: "routes.admin", namespace: "route", key: "admin", prepare,
    publish: engine.publish ?? (() => Promise.resolve<PublishOutcome>({ outcome: "applied" })),
    ...(engine.admit === undefined ? {} : { admit: engine.admit }),
  };
}

/** Puts one provider entry in place of the one with its id, or adds it. */
export const withProvider = (entry: ProviderEntry) => (current: unknown): AdminRoutes => {
  const doc = adminRoutesOf(current);
  const found = doc.providers.some((one) => one.id === entry.id);
  return { providers: found ? doc.providers.map((one) => one.id === entry.id ? entry : one) : [...doc.providers, entry], routes: doc.routes };
};

/** Drops a provider and every route on it, a pure narrowing; a provider that is not there is `404`. */
export const withoutProvider = (id: string) => (current: unknown): AdminRoutes => {
  const doc = adminRoutesOf(current);
  if (!doc.providers.some((one) => one.id === id)) throw new ChangeRefused("provider-not-found", 404);
  return { providers: doc.providers.filter((one) => one.id !== id), routes: doc.routes.filter((route) => route["providerId"] !== id) };
};

// ---- Keys ----

/** What sealing and opening a provider key needs: the schema, the admin keyring and the fingerprint key. */
export interface KeyCustody { readonly schema: string; readonly ring: Keyring; readonly fingerprint: Buffer }

export type KeyRead =
  /** `version` is the slot's keyed fingerprint: it names this key at this destination, and no other key has it. */
  | { readonly state: "set"; readonly key: Secret; readonly version: string }
  | { readonly state: "missing" }
  | { readonly state: "unreadable"; readonly reason: "provider-key-destination-changed" | "provider-key-unreadable" };

const slotKind = "model_route";
const addressOf = (schema: string, slotId: string, generation: number): SlotAddress => ({ schema, slotKind, slotId, registrationId: null, generation });
const slotsLike = (id: string): string => `${id}:%`;

interface SlotRow { slot_id: string; generation: number; key_id: string; nonce_hex: string; ciphertext_b64: string; tag_hex: string; fingerprint_hmac: string }
async function slotsOf(db: Queryable, schema: string, id: string): Promise<SlotRow[]> {
  const { rows } = await db.query(`select slot_id, generation, key_id, nonce_hex, ciphertext_b64, tag_hex, fingerprint_hmac from ${identifier(schema)}.admin_secrets
    where slot_kind = $1 and slot_id like $2 and custody_mode = 'sealed-db'`, [slotKind, slotsLike(id)]);
  return rows as unknown as SlotRow[];
}

/** Erases a provider's key slots, all of them or every one but `keep`: a moved or removed provider keeps no key. */
export async function eraseProviderKeys(tx: Queryable, schema: string, id: string, keep?: string): Promise<void> {
  await tx.query(`delete from ${identifier(schema)}.admin_secrets where slot_kind = $1 and slot_id like $2 and slot_id <> $3`, [slotKind, slotsLike(id), keep ?? ""]);
}

/** Seals a key for exactly this entry's destination, in place of any earlier slot, with a raised generation. */
export async function sealProviderKey(tx: Queryable, custody: KeyCustody, entry: ProviderEntry, key: Secret): Promise<number> {
  registerDerived(`admin-provider:${entry.id}`, key);
  const generation = Math.max(0, ...(await slotsOf(tx, custody.schema, entry.id)).map((row) => row.generation)) + 1;
  await eraseProviderKeys(tx, custody.schema, entry.id);
  const slotId = slotIdOf(entry);
  const sealed = sealAdminSecret(custody.ring, addressOf(custody.schema, slotId, generation), key);
  const fingerprint = slotFingerprint(custody.fingerprint, { slotKind, slotId, registrationId: null }, key);
  await tx.query(`insert into ${identifier(custody.schema)}.admin_secrets (slot_kind, slot_id, custody_mode, key_id, nonce_hex, ciphertext_b64, tag_hex, fingerprint_hmac, generation)
    values ($1, $2, 'sealed-db', $3, $4, $5, $6, $7, $8)`, [slotKind, slotId, sealed.keyId, sealed.nonceHex, sealed.ciphertextB64, sealed.tagHex, fingerprint, generation]);
  return generation;
}

/**
 * The live entry's key, registered with the scanner before it is answered; `unreadable` when the provider's slot was
 * sealed for another destination, or does not open or match its fingerprint, and then nothing may be sent.
 */
export async function readProviderKey(db: Queryable, custody: KeyCustody, entry: ProviderEntry): Promise<KeyRead> {
  const rows = await slotsOf(db, custody.schema, entry.id);
  if (rows.length === 0) return { state: "missing" };
  const row = rows.find((one) => one.slot_id === slotIdOf(entry));
  if (row === undefined) return { state: "unreadable", reason: "provider-key-destination-changed" };
  const generation = row.generation;
  try {
    const key = openAdminSecret(custody.ring, addressOf(custody.schema, row.slot_id, generation), { keyId: row.key_id, nonceHex: row.nonce_hex, ciphertextB64: row.ciphertext_b64, tagHex: row.tag_hex });
    registerDerived(`admin-provider:${entry.id}`, key);
    const expected = Buffer.from(slotFingerprint(custody.fingerprint, { slotKind, slotId: row.slot_id, registrationId: null }, key), "hex");
    const stored = Buffer.from(row.fingerprint_hmac, "hex");
    if (stored.length !== expected.length || !timingSafeEqual(stored, expected)) return { state: "unreadable", reason: "provider-key-unreadable" };
    return { state: "set", key, version: row.fingerprint_hmac };
  } catch {
    return { state: "unreadable", reason: "provider-key-unreadable" };
  }
}

/** How a read shows a provider's key: `set`, `missing` or `unreadable`, never a fingerprint, key id or reference. */
export async function keyState(db: Queryable, schema: string, custody: KeyCustody | undefined, entry: ProviderEntry): Promise<KeyRead["state"]> {
  if (custody !== undefined) return (await readProviderKey(db, custody, entry)).state;
  return (await slotsOf(db, schema, entry.id)).length === 0 ? "missing" : "unreadable";
}

/** Opens every provider's key once at start, so each is registered with the scanner before any route line or turn. */
export async function loadProviderKeys(db: Queryable, custody: KeyCustody, document: unknown): Promise<void> {
  for (const entry of adminRoutesOf(document).providers) await readProviderKey(db, custody, entry);
}
