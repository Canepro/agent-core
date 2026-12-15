import type pg from "pg";
import { postgresAdminStore } from "../admin/store.ts";
import { initPersonalTokens } from "../connectors/personal-tokens.ts";
import type { LessonsSettings } from "../config.ts";
import { postgresLedger } from "../ledger.ts";
import { postgresLessonsStore } from "../lessons.ts";
import { postgresQuestionLog } from "../limits.ts";
import { postgresVoteLog } from "../votes.ts";
import { postgresVoteTriageStore } from "../vote-triage.ts";
import { postgresWorkspaceActionStore } from "../workspace/store.ts";
import { postgresSpend, postgresTokenUsage } from "./accounting.ts";
import { postgresTaintStore } from "./data-guard.ts";
import { personalShares } from "./personal-share.ts";
import { postgresPlaceStore } from "./place-store.ts";
import { postgresQualityStore } from "./quality-store.ts";
import { postgresPresenceStore } from "./state.ts";

// Where the engine makes or upgrades every table of its own schema at start (schema-spec.ts lists them), in two
// steps main.ts takes in this order: the tables before its first fence, then, once the registry names the first
// agent, the tables whose older rows take that agent's id. tools/deploy/postgres-schema.test.ts proves each
// createOnStart mark against both, so an initializer added to either is checked; one added anywhere else is not part
// of the start.

/** Mastra's query surface (PostgresStore.db), which the ledger, question and vote logs take. */
export type EngineSql = Parameters<typeof postgresLedger>[0] & Parameters<typeof postgresQuestionLog>[0] & Parameters<typeof postgresVoteLog>[0];

/** The tables the registry and the admin layer need, made or upgraded before the first fence; returns their stores. */
export async function startEngineTables(pool: pg.Pool, schema: string, lessonsConfig?: LessonsSettings) {
  const store = postgresPresenceStore(pool, schema);
  await store.init();
  const actions = postgresWorkspaceActionStore(pool, schema);
  await actions.init();
  const places = postgresPlaceStore(pool, schema);
  await places.init();
  const adminStore = postgresAdminStore(pool, schema);
  await adminStore.init();
  await initPersonalTokens(pool, schema);
  const taint = postgresTaintStore(pool, schema);
  await taint.init();
  const shares = personalShares(pool, schema, taint);
  await shares.init();
  const qualityStore = postgresQualityStore(pool, schema);
  await qualityStore.init();
  const voteTriageStore = postgresVoteTriageStore(pool, schema);
  await voteTriageStore.init();
  const lessonsStore = postgresLessonsStore(pool, schema, lessonsConfig);
  await lessonsStore.init();
  return { store, actions, shares, places, adminStore, qualityStore, voteTriageStore, taint, lessonsStore };
}

export interface AgentTableSettings {
  readonly ledgerRetentionDays: number;
  readonly votesRetentionDays: () => number;
  readonly usageRetentionDays: number;
  readonly hostBudgetNanoUsd: number | undefined;
  /** The agent whose id an older table's new agent_id column gives its rows (agent-id.ts); each agent's stores set it again. */
  readonly agentId: string;
}

/**
 * The tables every agent writes, made or upgraded before any agent is built or runs (ADR 0072): a call that may act
 * never meets a table that cannot take its receipt, and a failed upgrade stops start-up here. Returns the host's
 * ledger and vote log for the sweepers, and the spend book.
 */
export async function startAgentTables(pool: pg.Pool, sql: EngineSql, schema: string, settings: AgentTableSettings) {
  const hostLedger = await postgresLedger(sql, schema, settings.ledgerRetentionDays, settings.agentId);
  const hostVotes = await postgresVoteLog(sql, schema, settings.votesRetentionDays, settings.agentId);
  // Each agent opens its own usage and question stores when it is built; these make or upgrade their tables now.
  await postgresTokenUsage(pool, schema, settings.usageRetentionDays, settings.agentId);
  await postgresQuestionLog(sql, schema, settings.agentId);
  const spendBook = await postgresSpend(pool, schema, settings.hostBudgetNanoUsd);
  return { hostLedger, hostVotes, spendBook };
}
