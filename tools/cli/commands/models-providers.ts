// Lists configured model providers and each key's state through the admin API (ADR 0079 section 10).

import { providerLine } from "../../../service/admin-client/model-providers.ts";
import type { Context } from "../catalogue.ts";
import { explainModel, modelsOf } from "../models.ts";
import type { Answer } from "../output.ts";

export async function run(context: Context): Promise<Answer> {
  const { items } = await (await modelsOf(context)).providers().catch(explainModel);
  const bad = items.filter((item) => item.key !== "set").length;
  const answer = `${items.length} model provider${items.length === 1 ? "" : "s"} on ${context.where}${bad === 0 ? "" : `, ${bad} ${bad === 1 ? "key needs" : "keys need"} attention`}`;
  return { state: items.length === 0 || bad > 0 ? "ATTENTION" : "OK", answer, evidence: items.map(providerLine), rows: items };
}
