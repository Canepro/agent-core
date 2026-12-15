// Selects the full desired model set on one provider (ADR 0079 sections 4, 5 & 10):
// sends PUT /v1/admin/providers/:id/selection?dryRun=true with ifRevision first, then applies with PUT.
// On partly-applied or not-applied, re-reads live routes and prints held/not-run/stopped/recovery lines with exit 1.

import { stoppedLine } from "../../../service/admin-client/model-providers.ts";
import type { Context } from "../catalogue.ts";
import { checkModelId, checkProviderId, checkSelectionFile, explainModel, modelsOf } from "../models.ts";
import { type Answer, type Planned, Usage } from "../output.ts";
import { where } from "../shared.ts";

function selectionInput(flags: Context["flags"]): Record<string, unknown>[] {
  const csv = typeof flags["models"] === "string" ? flags["models"] : undefined, file = typeof flags["file"] === "string" ? flags["file"] : undefined, clear = flags["clear"] === true;
  if ([csv !== undefined, file !== undefined, clear].filter(Boolean).length !== 1) throw new Usage("pass exactly one of --models <ids>, --file <path> or --clear");
  if (clear) return [];
  if (csv !== undefined) {
    const ids = csv.split(",").map((s) => s.trim()).filter(Boolean);
    if (ids.length === 0 || new Set(ids).size !== ids.length) throw new Usage("--models must list distinct model ids");
    return ids.map((id) => ({ modelId: checkModelId(id) }));
  }
  return checkSelectionFile(file ?? "");
}

export async function plan(context: Context): Promise<Planned | Answer> {
  const id = checkProviderId(context.args[0] ?? ""), models = selectionInput(context.flags);
  const api = await modelsOf(context);
  const { revision } = await api.providers().catch(explainModel);
  const body = { models, ifRevision: revision };
  const dryLines = await api.previewSelection(id, body).catch(explainModel);
  return {
    summary: `pick ${models.length} model${models.length === 1 ? "" : "s"} on provider ${id}`,
    lines: [`select ${models.length} model${models.length === 1 ? "" : "s"} on provider ${id}`, ...dryLines],
    async apply() {
      const done = await api.select(id, body).catch(explainModel);
      if (done.outcome === "applied") {
        const ev = [...(done.added.length === 0 ? [] : [`added: ${done.added.join(", ")}`]), ...(done.changed.length === 0 ? [] : [`changed: ${done.changed.join(", ")}`]), ...(done.removed.length === 0 ? [] : [`removed: ${done.removed.join(", ")}`]), ...stoppedLine(done.stoppedAgents), ...(done.revision === undefined ? [] : [`revision ${done.revision}`]), ...(done.auditId === undefined ? [] : [`audit ${done.auditId}`])];
        return { state: "OK", answer: `Updated models for provider ${id} on ${context.where}`, evidence: ev, next: `agent-core models list ${id}${where(context)}` };
      }
      const snapshot = await api.liveRoutes(id), live = snapshot?.ids;
      const held = done.notApplied.filter((x) => x.state === "held"), notRun = done.notApplied.filter((x) => x.state === "not-run");
      const liveModels = live?.map((r) => r.slice(id.length + 2));
      const discardCmd = liveModels !== undefined && done.recovery.includes("discard-held")
        ? `agent-core models pick ${id} ${liveModels.length === 0 ? "--clear" : `--models ${liveModels.join(",")}`}${where(context)}` : undefined;
      const ev = [
        ...(done.code === undefined ? [] : [`code: ${done.code}`]),
        `live: ${live === undefined ? "unavailable" : live.length === 0 ? "none" : live.join(", ")}`, ...(done.removed.length === 0 ? [] : [`removed: ${done.removed.join(", ")}`]),
        ...(held.length === 0 ? [] : [`held: ${held.map((x) => `${x.routeId} (${x.reason})`).join(", ")}`]), ...(notRun.length === 0 ? [] : [`not-run: ${notRun.map((x) => `${x.routeId} (${x.reason})`).join(", ")}`]),
        ...(done.hold === undefined ? [] : [`hold: ${done.hold.document} revision ${done.hold.revision} (${done.hold.reason}${done.hold.stopped ? ", stopped" : ""})`]),
        ...stoppedLine(done.stoppedAgents),
        ...(snapshot !== undefined && discardCmd !== undefined ? [`Based on revision ${snapshot.revision}. Check the selection again if it changed.`, `recovery (discard-held): ${discardCmd} --apply`] : []),
        ...(done.recovery.includes("operator-resolve") ? [`recovery (operator-resolve): POST /v1/admin/state/resolve for ${done.hold?.document ?? "routes.admin"}${done.hold === undefined ? "" : ` revision ${done.hold.revision}`} (keep-good or retry)`] : []),
      ];
      return { state: "ATTENTION", answer: `Selection ${done.outcome} for provider ${id} on ${context.where}`, evidence: ev, next: discardCmd ?? `agent-core models list ${id}${where(context)}` };
    },
  };
}
