// Adds or updates a model provider and seals its API key from piped stdin in one queued change
// (ADR 0079 sections 1 & 10). PUT /v1/admin/providers/:id takes no query string (no ?dryRun=true), so
// plan previews against GET /v1/admin/providers and apply sends PUT with If-Match.

import { bearerFromStdin } from "../../../service/admin-client/bearer.ts";
import { AdminError } from "../../../service/admin-client/client.ts";
import { policyText, providerKindShape, providerWriteLines } from "../../../service/admin-client/model-providers.ts";
import type { Secret } from "../../../service/secrets/types.ts";
import { containsSecretShape } from "../../../service/tools/secret-shapes.ts";
import type { Context } from "../catalogue.ts";
import { checkProviderId, explainModel, modelsOf } from "../models.ts";
import { type Answer, type Planned, Problem, Usage } from "../output.ts";
import { where } from "../shared.ts";

function buildPolicy(flags: Context["flags"]): Record<string, unknown> {
  const policy: Record<string, unknown> = {}, cls = flags["data-policy"], dc = flags["data-collection"], zdr = flags["zdr"];
  if (typeof cls === "string") { if (cls !== "operator-local" && cls !== "provider-attested") throw new Usage("--data-policy must be operator-local or provider-attested"); policy["class"] = cls; }
  if (typeof dc === "string") { if (dc !== "deny" && dc !== "allow") throw new Usage("--data-collection must be deny or allow"); policy["dataCollection"] = dc; }
  if (typeof zdr === "string") { if (zdr !== "true" && zdr !== "false") throw new Usage("--zdr must be true or false"); policy["zdr"] = zdr === "true"; }
  if (Object.keys(policy).length === 0) throw new Usage("declare a data policy with --data-policy, --data-collection or --zdr");
  return policy;
}

export async function plan(context: Context): Promise<Planned | Answer> {
  const id = checkProviderId(context.args[0] ?? ""), kind = context.flags["kind"];
  if (typeof kind !== "string" || !providerKindShape.test(kind) || containsSecretShape(kind)) throw new Usage("pass --kind <provider> (lowercase letters, digits and hyphens, never a key)");
  const url = typeof context.flags["url"] === "string" ? context.flags["url"] : undefined;
  const plainHttp = typeof context.flags["plain-http"] === "string" ? context.flags["plain-http"] : undefined;
  const api = context.flags["api"];
  if (typeof api === "string" && api !== "chat" && api !== "responses") throw new Usage("--api must be chat or responses");
  const dataPolicy = buildPolicy(context.flags);
  if (context.target?.settings["token-file"] === "-") throw new Usage("models provider-set reads the provider key from stdin, so the target's admin token must come from an owner-only file (--token-file <file>)");
  let key: Secret;
  try { key = await bearerFromStdin(); } catch (error) {
    if (error instanceof AdminError && error.code === "token-stdin-terminal") throw new Usage("pipe the provider key on stdin (never on a terminal or as a flag)");
    throw new Problem("BLOCKED", `The provider key on stdin: ${error instanceof AdminError ? error.code : "unreadable"}`);
  }
  const models = await modelsOf(context);
  if (models.holds(key)) throw new Problem("BLOCKED", "The provider key on stdin is the target's own admin bearer; pass the provider's API key instead");
  const { items, revision } = await models.providers().catch(explainModel);
  const existing = items.find((item) => item.id === id);
  const body = { provider: kind, ...(url === undefined ? {} : { url }), ...(plainHttp === undefined ? {} : { plainHttp }), ...(typeof api === "string" ? { api } : {}), dataPolicy, key };
  return {
    summary: `set provider ${id}`,
    lines: [
      `${existing === undefined ? "add" : "update"} provider ${id} (${kind})`,
      `destination: ${url ?? "provider fixed base"}${typeof api === "string" ? `, api ${api}` : ""}`,
      `data policy: ${policyText(dataPolicy)}`,
      "key: from stdin (sealed in the engine's database)",
      ...(revision > 0 ? [`base revision: ${revision}`] : []),
    ],
    async apply() {
      const done = await models.setProvider(id, body, revision).catch(explainModel);
      return { state: done.applied ? "OK" : "ATTENTION", answer: done.applied ? `Saved provider ${id} on ${context.where}` : `Provider ${id} was not applied on ${context.where}`, evidence: providerWriteLines(done), next: `agent-core models list ${id}${where(context)}` };
    },
  };
}
