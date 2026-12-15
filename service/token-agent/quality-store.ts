import { classifyError } from "../failures.ts";
import type { CapabilityCount } from "../run.ts";
import type { AnswerOutcome } from "./metrics-catalog.ts";
import type { Via } from "./presence-types.ts";
import { identifier, type Queryable } from "./state.ts";

// Daily answer quality and capability rollups (ADR 0078): zero PII, zero
// customer text, and zero Mastra memory reads so retentionDays=0 agents stay
// fully measured. Writes run asynchronously off the answer hot path behind a
// bounded queue, and hourly sweeps prune rollups past 400 days alongside
// expired triage rows.

const DEFAULT_QUALITY_RETENTION_DAYS = 400;
const capabilityNamePattern = /^[a-z0-9][a-z0-9_:-]{0,127}$/;

const maxPendingWrites = 1024;
const sweepIntervalMs = 3_600_000;

/**
 * One run leg's completed capability calls. A terminal leg also carries its outcome and duration and counts one
 * answer; a leg paused on an approval card carries neither, so its finished calls count without an answer.
 */
export type QualityRecord = {
  agentId: string;
  via: Via;
  capabilities: readonly CapabilityCount[];
  known: { tools: ReadonlySet<string>; skills: ReadonlySet<string> };
  at?: Date | undefined;
} & ({ outcome: AnswerOutcome; durationMs: number } | { outcome?: undefined; durationMs?: undefined });

export interface QualitySweepResult {
  deletedStats: number;
  deletedCapabilities: number;
  deletedTriage: number;
}

export interface QualityStore {
  init(): Promise<void>;
  recordAnswer(entry: QualityRecord): Promise<void>;
  sweep(statsRetentionDays: number, triageRetentionDays: number): Promise<QualitySweepResult>;
}

export interface QualityRecorder {
  record(entry: QualityRecord): void;
  flush(): Promise<void>;
}

function errorFields(error: unknown): { errorClass?: string; errorCode?: string } {
  const fields = classifyError(error).log;
  const errorClass = fields["errorClass"];
  const errorCode = fields["errorCode"];
  return {
    ...(typeof errorClass === "string" ? { errorClass } : {}),
    ...(typeof errorCode === "string" ? { errorCode } : {}),
  };
}

function durationBuckets(durationMs: number): [number, number, number, number, number, number] {
  if (durationMs <= 5_000) return [1, 0, 0, 0, 0, 0];
  if (durationMs <= 15_000) return [0, 1, 0, 0, 0, 0];
  if (durationMs <= 30_000) return [0, 0, 1, 0, 0, 0];
  if (durationMs <= 60_000) return [0, 0, 0, 1, 0, 0];
  if (durationMs <= 120_000) return [0, 0, 0, 0, 1, 0];
  return [0, 0, 0, 0, 0, 1];
}

/** Validates capability names against the run's registered tools/skills and slug regex before Postgres writes. */
function sanitizeCapabilities(
  capabilities: readonly CapabilityCount[],
  known: { tools: ReadonlySet<string>; skills: ReadonlySet<string> },
): CapabilityCount[] {
  const merged = new Map<string, CapabilityCount>();
  for (const cap of capabilities) {
    const calls = Number.isSafeInteger(cap.calls) && cap.calls > 0 ? cap.calls : 0;
    if (calls === 0) continue;
    const failures = Number.isSafeInteger(cap.failures) && cap.failures > 0 ? Math.min(cap.failures, calls) : 0;
    const allowed = cap.name === "unknown"
      || (cap.kind === "skill" ? known.skills.has(cap.name) : known.tools.has(cap.name));
    const name = allowed && capabilityNamePattern.test(cap.name) ? cap.name : "unknown";
    const key = `${cap.kind}:${name}`;
    const existing = merged.get(key);
    if (existing !== undefined) {
      existing.calls += calls;
      existing.failures += failures;
    } else {
      merged.set(key, { kind: cap.kind, name, calls, failures });
    }
  }
  return [...merged.values()];
}

export function postgresQualityStore(db: Queryable, schema: string): QualityStore {
  const s = identifier(schema);
  const stats = `${s}.token_agent_daily_stats`;
  const caps = `${s}.token_agent_capability_daily`;
  const triage = `${s}.agent_core_vote_triage`;
  return {
    async init() {
      await db.query(`create table if not exists ${stats} (
        agent_id text not null,
        day date not null,
        via text not null check (via in ('live', 'catch-up', 'slash', 'retry', 'approval')),
        outcome text not null check (outcome in ('ok', 'failed', 'aborted', 'fallback_plain')),
        answers bigint not null default 0,
        duration_ms_sum bigint not null default 0,
        duration_ms_count bigint not null default 0,
        b_le_5s bigint not null default 0,
        b_5_15s bigint not null default 0,
        b_15_30s bigint not null default 0,
        b_30_60s bigint not null default 0,
        b_60_120s bigint not null default 0,
        b_gt_120s bigint not null default 0,
        primary key (agent_id, day, via, outcome),
        check (
          answers >= 0
          and duration_ms_sum >= 0
          and duration_ms_count >= 0
          and b_le_5s >= 0
          and b_5_15s >= 0
          and b_15_30s >= 0
          and b_30_60s >= 0
          and b_60_120s >= 0
          and b_gt_120s >= 0
          and b_le_5s + b_5_15s + b_15_30s + b_30_60s + b_60_120s + b_gt_120s = duration_ms_count
        ))`);
      await db.query(`create table if not exists ${caps} (
        agent_id text not null,
        day date not null,
        kind text not null check (kind in ('skill', 'tool')),
        name text not null check (char_length(name) >= 1 and char_length(name) <= 128 and name ~ '^[a-z0-9][a-z0-9_:-]{0,127}$'),
        calls bigint not null default 0 check (calls >= 0),
        failures bigint not null default 0 check (failures >= 0 and failures <= calls),
        primary key (agent_id, day, kind, name))`);
    },
    async recordAnswer(entry) {
      const day = (entry.at ?? new Date()).toISOString().slice(0, 10);
      if (entry.outcome !== undefined) {
        const ms = Number.isFinite(entry.durationMs) && entry.durationMs > 0 ? Math.round(entry.durationMs) : 0;
        const buckets = durationBuckets(ms);
        await db.query(
          `insert into ${stats} (
            agent_id, day, via, outcome, answers, duration_ms_sum, duration_ms_count,
            b_le_5s, b_5_15s, b_15_30s, b_30_60s, b_60_120s, b_gt_120s
          ) values ($1, $2::date, $3, $4, 1, $5, 1, $6, $7, $8, $9, $10, $11)
          on conflict (agent_id, day, via, outcome) do update set
            answers = ${stats}.answers + 1,
            duration_ms_sum = ${stats}.duration_ms_sum + excluded.duration_ms_sum,
            duration_ms_count = ${stats}.duration_ms_count + 1,
            b_le_5s = ${stats}.b_le_5s + excluded.b_le_5s,
            b_5_15s = ${stats}.b_5_15s + excluded.b_5_15s,
            b_15_30s = ${stats}.b_15_30s + excluded.b_15_30s,
            b_30_60s = ${stats}.b_30_60s + excluded.b_30_60s,
            b_60_120s = ${stats}.b_60_120s + excluded.b_60_120s,
            b_gt_120s = ${stats}.b_gt_120s + excluded.b_gt_120s`,
          [entry.agentId, day, entry.via, entry.outcome, ms, ...buckets],
        );
      }
      const safe = sanitizeCapabilities(entry.capabilities, entry.known);
      if (safe.length === 0) return;
      await db.query(
        `insert into ${caps} (agent_id, day, kind, name, calls, failures)
        select $1, $2::date, k, n, c, f
        from unnest($3::text[], $4::text[], $5::bigint[], $6::bigint[]) as t(k, n, c, f)
        on conflict (agent_id, day, kind, name) do update set
          calls = ${caps}.calls + excluded.calls,
          failures = ${caps}.failures + excluded.failures`,
        [
          entry.agentId,
          day,
          safe.map((c) => c.kind),
          safe.map((c) => c.name),
          safe.map((c) => c.calls),
          safe.map((c) => c.failures),
        ],
      );
    },
    async sweep(statsRetentionDays, triageRetentionDays) {
      if (!Number.isInteger(statsRetentionDays) || statsRetentionDays < 1) throw new Error("quality stats retention must be a whole number of days");
      if (!Number.isInteger(triageRetentionDays) || triageRetentionDays < 1) throw new Error("vote triage retention must be a whole number of days");
      const statsRes = await db.query(`delete from ${stats} where day < ((now() at time zone 'utc')::date - $1::integer)`, [statsRetentionDays]);
      const capsRes = await db.query(`delete from ${caps} where day < ((now() at time zone 'utc')::date - $1::integer)`, [statsRetentionDays]);
      let deletedTriage = 0;
      try {
        const triageRes = await db.query(`delete from ${triage} where triaged_at < now() - make_interval(days => $1)`, [triageRetentionDays]);
        deletedTriage = triageRes.rowCount ?? 0;
      } catch (error) {
        if ((error as { code?: unknown }).code !== "42P01") throw error;
      }
      return {
        deletedStats: statsRes.rowCount ?? 0,
        deletedCapabilities: capsRes.rowCount ?? 0,
        deletedTriage,
      };
    },
  };
}

/** Bounded, non-blocking host-scoped recorder; write errors log class/code only and never fail an answer. */
export function qualityRecorder(store: Pick<QualityStore, "recordAnswer">, log: (line: Record<string, unknown>) => void): QualityRecorder {
  const pending = new Set<Promise<void>>();
  const onFailure = (error?: unknown): void => {
    log({ event: "quality-stats-write-failed", ...(error === undefined ? {} : errorFields(error)) });
  };
  return {
    record(entry) {
      if (pending.size >= maxPendingWrites) {
        onFailure();
        return;
      }
      const stamped: QualityRecord = { ...entry, at: entry.at ?? new Date() };
      const work = Promise.resolve().then(() => store.recordAnswer(stamped)).catch(onFailure).finally(() => { pending.delete(work); });
      pending.add(work);
    },
    async flush() {
      await Promise.all([...pending]);
    },
  };
}

/** Sweeps daily stats/capabilities (400d default) and vote triage rows now and every hour; stop() awaits any running sweep. */
export function qualitySweeper(deps: {
  store: Pick<QualityStore, "sweep">;
  statsRetentionDays?: number | undefined;
  /** Read at each sweep, so a vote retention an administrator sets reaches the triage rows too. */
  triageRetentionDays: () => number;
  log: (line: Record<string, unknown>) => void;
}): { stop(): Promise<void> } {
  const statsRetentionDays = deps.statsRetentionDays ?? DEFAULT_QUALITY_RETENTION_DAYS;
  let stopped = false;
  let running: Promise<void> | undefined;
  const tick = (): void => {
    if (stopped || running !== undefined) return;
    const triageRetentionDays = deps.triageRetentionDays();
    running = deps.store.sweep(statsRetentionDays, triageRetentionDays)
      .then(({ deletedStats, deletedCapabilities, deletedTriage }) => {
        deps.log({ event: "quality-stats-swept", deletedStats, deletedCapabilities, deletedTriage, statsRetentionDays, triageRetentionDays });
      })
      .catch((error: unknown) => {
        deps.log({ event: "quality-stats-sweep-failed", ...errorFields(error) });
      })
      .finally(() => { running = undefined; });
  };
  const timer = setInterval(tick, sweepIntervalMs);
  timer.unref();
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
