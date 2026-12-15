// Lists the models a provider's stored key can reach, with labels and route ownership (ADR 0079 sections 2, 3 & 10).

import { listedModelLine } from "../../../service/admin-client/model-providers.ts";
import type { Context } from "../catalogue.ts";
import { checkProviderId, explainModel, modelsOf } from "../models.ts";
import type { Answer } from "../output.ts";
import { where } from "../shared.ts";

export async function run(context: Context): Promise<Answer> {
  const id = checkProviderId(context.args[0] ?? "");
  const result = await (await modelsOf(context)).models(id).catch(explainModel);
  if (!result.listed) {
    return {
      state: "ATTENTION",
      answer: `Provider ${id} on ${context.where} does not publish a model list`,
      evidence: ["type model ids directly with agent-core models pick"],
      rows: [],
      next: `agent-core models providers${where(context)}`,
    };
  }
  const routed = result.models.filter((m) => m.routeId !== undefined).length;
  const answer = `${result.models.length} model${result.models.length === 1 ? "" : "s"} on provider ${id} (${routed} routed)`;
  return { state: result.models.length === 0 ? "ATTENTION" : "OK", answer, evidence: result.models.map(listedModelLine), rows: result.models };
}
