// The legacy usage tables as the retired dedicated writer left them, so a test
// can seed what readUsage and the operator CLI still read. Nothing in the
// product writes these tables now; the shared engine has its own.
import type { Sql } from "../ledger.ts";
import { type UsageStore, usageValues } from "../usage.ts";

const columns = "input_tokens, cached_input_tokens, output_tokens, calls, unreported_calls";
const counts = columns.split(", ").map((name) => `${name} bigint not null`).join(", ");
const increment = columns.split(", ").map((name) => `${name} = existing.${name} + excluded.${name}`).join(", ");

export async function legacyUsage(sql: Pick<Sql, "none">, schema: string, agentId: string): Promise<UsageStore> {
  const s = `"${schema}"`;
  await sql.none(`create table if not exists ${s}.agent_core_model_usage (day date not null, model text not null, purpose text not null, ${counts}, agent_id text not null, primary key (day, model, purpose))`);
  await sql.none(`create table if not exists ${s}.agent_core_model_usage_totals (model text not null, purpose text not null, ${counts}, agent_id text not null, primary key (model, purpose))`);
  return {
    async write(call) {
      await sql.none(`with daily as (
        insert into ${s}.agent_core_model_usage as existing (day, model, purpose, ${columns}, agent_id) values ($1::date, $2, $3, $4, $5, $6, 1, $7, $8)
        on conflict (day, model, purpose) do update set ${increment}
      ) insert into ${s}.agent_core_model_usage_totals as existing (model, purpose, ${columns}, agent_id) values ($2, $3, $4, $5, $6, 1, $7, $8)
        on conflict (model, purpose) do update set ${increment}`, usageValues(call, agentId));
    },
    sweep: () => Promise.resolve(0),
  };
}
