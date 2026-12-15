import { unreportedWords } from "../../../service/usage.ts";
import type { Context } from "../catalogue.ts";
import type { Answer } from "../output.ts";
import { driverOf, step } from "../shared.ts";

export async function run(context: Context): Promise<Answer> {
  const usage = await step(driverOf(context), "usage")();
  const evidence: string[] = [];
  const completion = usage.consistency;
  if (completion?.source === "database") evidence.push("Read directly from the database because the service is unreachable. This reading may trail pending writes; the interval is incomplete.");
  else if (completion !== undefined) evidence.push(`${completion.settled ? "Already queued count writes settled." : "Count writes did not settle within two seconds; the interval is incomplete."} ${String(completion.failedWrites ?? 0)} count writes have failed since the service started.`);
  for (const [name, period] of [["Today", usage.today], ["Last seven days", usage.lastSevenDays], ["Month so far", usage.month]] as const) {
    const total = period.total;
    evidence.push(`${name} (UTC): ${total.calls} calls; ${total.inputTokens} input, ${total.cachedInputTokens} cached input, ${total.outputTokens} output tokens${period.estimate === undefined ? "" : `; estimated ${period.atLeast === true ? "at least " : ""}${period.estimatedCost ?? String(period.estimate)} ${usage.currency ?? ""}`}`);
    for (const row of period.rows) evidence.push(`  ${row.purpose} / ${row.model}: ${row.calls} calls; ${row.inputTokens} input, ${row.cachedInputTokens} cached input, ${row.outputTokens} output tokens${row.estimate === undefined ? "" : `; estimated ${row.atLeast === true ? "at least " : ""}${row.estimatedCost ?? String(row.estimate)} ${usage.currency ?? ""}`}`);
    if (total.unreportedCalls !== "0") evidence.push(`  ${unreportedWords(total.unreportedCalls)}`);
  }
  if (usage.currency !== undefined) evidence.push("Costs use the configured prices. The provider's bill is the truth.");
  if (usage.currency !== undefined && usage.month.estimate === undefined) evidence.push("Some model use has no price; a complete monthly estimate is unavailable.");
  if (usage.budget !== undefined) {
    const budget = usage.budget;
    const projection = budget.projected === undefined ? "too early to project" : `projected month end ${String(budget.projected)} ${usage.currency ?? ""}${budget.atLeast === true ? " from known use only" : ""}`;
    evidence.push(`Monthly budget: ${budget.exactAmount ?? String(budget.amount)} ${usage.currency ?? ""}; ${budget.atLeast === true ? "at least " : ""}${budget.percentText ?? String(Math.floor((budget.percent ?? 0) * 10) / 10)} percent used; ${projection}. The bot keeps answering.`);
  }
  return { state: completion?.settled === false || (completion?.failedWrites ?? 0) > 0 || (usage.budget !== undefined && usage.budget.state !== "below") || usage.month.total.unreportedCalls !== "0" || (usage.currency !== undefined && usage.month.estimate === undefined) ? "ATTENTION" : "OK", answer: `Model usage on ${context.where}`, evidence, usage };
}
