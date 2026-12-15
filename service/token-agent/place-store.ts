import { alterBriefly } from "../agent-id.ts";
import { SEAT_REPORT_CONTRACT_VERSIONS } from "./page-report-contract.ts";
import { type PeerSnapshot, validatePeerSnapshot } from "./places.ts";
import { identifier, type Queryable } from "./state.ts";

// The place tables (ADR 0075): a retirement tombstone written before a token
// is removed, the first time a place bound, and the last validated page
// limits so a restart can send its first report at the page's ceiling.
// A failed write returns false and never throws into a report or a release.
// Each tombstone names the source that retired it (ADR 0079 section 3): the
// page's own reads and its report see only `page` rows, so a file or admin
// id never reaches the page. Nothing here deletes a tombstone.

/** Who made an agent: the operator's registry file, the Agents page, or an admin document. */
export type AgentSource = "page" | "file" | "admin";

export interface RetiredSeat {
  agentId: string;
  botUserId: string;
  operationId: string | undefined;
  releasedAt: string | undefined;
  releaseAckedAt: string | undefined;
}

export interface PlaceStore {
  init(): Promise<void>;
  boundIds(): Promise<ReadonlySet<string>>;
  /** Records the first bind. A later call leaves the original time in place. */
  remember(agentId: string): Promise<boolean>;
  /** True when the page seat is retired, false when it is not, or "unavailable" when the table cannot be read. */
  isRetired(agentId: string): Promise<boolean | "unavailable">;
  /** Writes the tombstone, `page` unless named. False when the write fails; the caller keeps the agent stopped and tries again. */
  retire(agentId: string, botUserId: string, operationId: string | undefined, source?: AgentSource): Promise<boolean>;
  markReleased(agentId: string): Promise<boolean>;
  markAcked(agentId: string): Promise<boolean>;
  /** Page tombstones the page has not acknowledged, oldest first. */
  unacked(): Promise<readonly RetiredSeat[]>;
  /**
   * The saved peer row. `undefined` when none is stored. `"invalid"` when a row is stored but a ceiling or the
   * version list is outside the ranges a report reply may set. A thrown error is a failed read.
   */
  readPeer(engineId: string, pageOrigin: string, knownVersions?: readonly string[]): Promise<PeerSnapshot | "invalid" | undefined>;
  /** False when the write fails. The caller keeps the in-memory snapshot either way. */
  writePeer(engineId: string, pageOrigin: string, peer: PeerSnapshot): Promise<boolean>;
}

/** The tombstone source column and the id ledger, as the start makes them; the restore tool adds them the same way. */
export const retiredSourceSql = (retired: string): string => `alter table ${retired} add column if not exists source text not null default 'page' check (source in ('page', 'file', 'admin'))`;
export const agentIdsTableSql = (s: string): string => `create table if not exists ${s}.token_agent_ids (
        agent_id text primary key, source text not null check (source in ('page', 'file', 'admin')),
        bot_user_id text, first_started_at timestamptz not null)`;

const text = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const stamp = (value: unknown): string | undefined => value instanceof Date ? value.toISOString() : text(value);

/** The three place tables, in the same shape as deploy/shared-postgres/schema.sql. */
export function postgresPlaceStore(db: Queryable, schema: string): PlaceStore {
  const s = identifier(schema);
  const retired = `${s}.token_agent_retired`;
  const bindings = `${s}.token_agent_bindings`;
  const peer = `${s}.token_agent_peer_state`;
  return {
    async init() {
      await db.query(`create table if not exists ${retired} (
        agent_id text primary key, bot_user_id text not null, retired_at timestamptz not null,
        operation_id text, released_at timestamptz, release_acked_at timestamptz,
        source text not null default 'page' check (source in ('page', 'file', 'admin')))`);
      // A table a release before the source column made gets it with `page` in every row, as all of them were.
      // An ordinary restart finds the column and takes no lock.
      const { rows } = await db.query(`select 1 from information_schema.columns where table_schema = $1 and table_name = 'token_agent_retired' and column_name = 'source'`, [schema]);
      if (rows.length === 0) await alterBriefly((query) => db.query(query), retiredSourceSql(retired));
      await db.query(agentIdsTableSql(s));
      await db.query(`create table if not exists ${bindings} (
        agent_id text primary key, bound_at timestamptz not null)`);
      await db.query(`create table if not exists ${peer} (
        engine_id text not null, page_origin text not null, accepted_report_versions text[] not null,
        max_report_body_bytes integer not null, max_report_seats integer not null, max_model_routes integer not null,
        admin_max_places integer, admin_max_model_routes integer, updated_at timestamptz not null,
        primary key (engine_id, page_origin))`);
    },
    async boundIds() {
      const { rows } = await db.query(`select agent_id from ${bindings}`);
      return new Set(rows.flatMap((row) => { const id = text(row["agent_id"]); return id === undefined ? [] : [id]; }));
    },
    async remember(agentId) {
      try {
        await db.query(`insert into ${bindings} (agent_id, bound_at) values ($1, now()) on conflict do nothing`, [agentId]);
        return true;
      } catch { return false; }
    },
    async isRetired(agentId) {
      try {
        const { rows } = await db.query(`select 1 from ${retired} where agent_id = $1 and source = 'page'`, [agentId]);
        return rows.length > 0;
      } catch { return "unavailable"; }
    },
    async retire(agentId, botUserId, operationId, source = "page") {
      try {
        await db.query(`insert into ${retired} (agent_id, bot_user_id, retired_at, operation_id, source)
          values ($1, $2, now(), $3, $4) on conflict (agent_id) do update set operation_id = coalesce(${retired}.operation_id, excluded.operation_id)`, [agentId, botUserId, operationId ?? null, source]);
        return true;
      } catch { return false; }
    },
    async markReleased(agentId) {
      try {
        await db.query(`update ${retired} set released_at = coalesce(released_at, now()) where agent_id = $1`, [agentId]);
        return true;
      } catch { return false; }
    },
    async markAcked(agentId) {
      try {
        await db.query(`update ${retired} set release_acked_at = coalesce(release_acked_at, now()) where agent_id = $1`, [agentId]);
        return true;
      } catch { return false; }
    },
    async unacked() {
      const { rows } = await db.query(`select agent_id, bot_user_id, operation_id, released_at, release_acked_at from ${retired}
        where release_acked_at is null and source = 'page' order by retired_at, agent_id`);
      return rows.flatMap((row): RetiredSeat[] => {
        const agentId = text(row["agent_id"]);
        const botUserId = text(row["bot_user_id"]);
        if (agentId === undefined || botUserId === undefined) return [];
        return [{ agentId, botUserId, operationId: text(row["operation_id"]), releasedAt: stamp(row["released_at"]), releaseAckedAt: stamp(row["release_acked_at"]) }];
      });
    },
    async readPeer(engineId, pageOrigin, knownVersions = SEAT_REPORT_CONTRACT_VERSIONS) {
      const { rows } = await db.query(`select accepted_report_versions, max_report_body_bytes, max_report_seats, max_model_routes, admin_max_places, admin_max_model_routes
        from ${peer} where engine_id = $1 and page_origin = $2`, [engineId, pageOrigin]);
      const row = rows[0];
      if (row === undefined) return undefined;
      const versions = Array.isArray(row["accepted_report_versions"]) ? row["accepted_report_versions"].filter((version): version is string => typeof version === "string") : [];
      const num = (name: string): number | undefined => typeof row[name] === "number" ? row[name] : undefined;
      const snapshot = validatePeerSnapshot({
        versions, maxReportBodyBytes: num("max_report_body_bytes"), maxReportSeats: num("max_report_seats"), maxModelRoutes: num("max_model_routes"),
        adminMaxPlaces: num("admin_max_places"), adminMaxModelRoutes: num("admin_max_model_routes"),
      }, knownVersions);
      return snapshot ?? "invalid";
    },
    async writePeer(engineId, pageOrigin, snapshot) {
      try {
        await db.query(`insert into ${peer} (
          engine_id, page_origin, accepted_report_versions, max_report_body_bytes, max_report_seats, max_model_routes,
          admin_max_places, admin_max_model_routes, updated_at)
          values ($1, $2, $3, $4, $5, $6, $7, $8, now())
          on conflict (engine_id, page_origin) do update set
            accepted_report_versions = excluded.accepted_report_versions,
            max_report_body_bytes = excluded.max_report_body_bytes,
            max_report_seats = excluded.max_report_seats,
            max_model_routes = excluded.max_model_routes,
            admin_max_places = excluded.admin_max_places,
            admin_max_model_routes = excluded.admin_max_model_routes,
            updated_at = now()`, [
          engineId, pageOrigin, [...snapshot.versions], snapshot.maxReportBodyBytes, snapshot.maxReportSeats, snapshot.maxModelRoutes,
          snapshot.adminMaxPlaces, snapshot.adminMaxModelRoutes,
        ]);
        return true;
      } catch { return false; }
    },
  };
}
