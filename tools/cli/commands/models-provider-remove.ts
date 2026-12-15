// Removes a model provider, every route on it, and its sealed key slot in one commit (ADR 0079 sections 1 & 10).
// DELETE /v1/admin/providers/:id takes no query string (no ?dryRun=true), so plan previews against GET /v1/admin/providers.

import { providerLine, providerWriteLines } from "../../../service/admin-client/model-providers.ts";
import type { Context } from "../catalogue.ts";
import { checkProviderId, explainModel, modelsOf } from "../models.ts";
import { type Answer, type Planned, Problem } from "../output.ts";
import { where } from "../shared.ts";

export async function plan(context: Context): Promise<Planned | Answer> {
  const id = checkProviderId(context.args[0] ?? "");
  const api = await modelsOf(context);
  const { items, revision } = await api.providers().catch(explainModel);
  const found = items.find((item) => item.id === id);
  if (found === undefined) throw new Problem("BLOCKED", "The engine answered 404: provider-not-found. No provider with that id exists.");
  return {
    summary: `remove provider ${id}`,
    lines: [
      `remove provider ${providerLine(found)} and every route on it`,
      "its sealed key slot is erased in the same commit",
      ...(revision > 0 ? [`base revision: ${revision}`] : []),
    ],
    async apply() {
      const done = await api.removeProvider(id, revision).catch(explainModel);
      return { state: done.applied ? "OK" : "ATTENTION", answer: done.applied ? `Removed provider ${id} on ${context.where}` : `Removal of provider ${id} was not applied on ${context.where}`, evidence: providerWriteLines(done), next: `agent-core models providers${where(context)}` };
    },
  };
}
