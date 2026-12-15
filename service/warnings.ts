import type { FailureCategory } from "./failures.ts";
import { checkedUsage } from "./usage.ts";
import type { Connection } from "./health.ts";
import { catalogue } from "./tools/catalogue.ts";

export interface Warning { id: string; sentence: string }
export interface AnswerFailures { count: number; category?: FailureCategory }

const names: Record<string, string> = { model: "Model provider", rocketchat: "Answer delivery", github: "GitHub", jira: "Jira", database: "Database" };

/** Fixed state words only: probe details and exception messages never become alerts. */
export function currentWarnings(health: Record<string, unknown>, connections: Record<string, Connection>, answers: AnswerFailures): Warning[] {
  const warnings = Object.entries(connections).filter(([, value]) => value.status === "degraded").map(([name]) => ({
    id: `connection:${name}`, sentence: `${names[name] ?? "A service connection"} is not working.`,
  }));
  if (answers.count >= 3 && answers.category !== undefined) warnings.push({ id: "answers", sentence: `Answers keep failing: ${answers.category}.` });
  const off = health["toolsOff"];
  const tools = Array.isArray(off) ? [...new Set(off.filter((name): name is string => typeof name === "string" && Object.hasOwn(catalogue, name)))].sort() : [];
  if (tools.length > 0) warnings.push({ id: "host-tools-off", sentence: `Tools switched off on the host: ${tools.join(", ")}.` });
  const usage = checkedUsage(health["modelUsage"]);
  if (usage?.budget?.state === "warning" || usage?.budget?.state === "exhausted") warnings.push({ id: "model-budget-warning", sentence: "Estimated model use has reached the monthly budget warning threshold. The bot keeps answering." });
  if (usage?.budget?.state === "exhausted") warnings.push({ id: "model-budget-exhausted", sentence: "Estimated model use has reached the monthly budget. The bot keeps answering." });
  if (usage !== undefined && usage.unreportedCalls !== "0") warnings.push({ id: "model-usage-incomplete", sentence: "Some model calls did not report tokens. Monthly model use is incomplete." });
  if (usage?.unpriced === true) warnings.push({ id: "model-usage-unpriced", sentence: "Some model use has no configured price. The monthly estimate is incomplete." });
  if (Object.hasOwn(health, "modelUsage") && usage === undefined) warnings.push({ id: "model-usage-unavailable", sentence: "Model usage could not be read. The bot keeps answering." });
  return warnings;
}
