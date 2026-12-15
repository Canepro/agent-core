import { HttpStatusCode, type ILogger } from "@rocket.chat/apps-engine/definition/accessors";
import type { IApiEndpoint } from "@rocket.chat/apps-engine/definition/api";
import { isPerson } from "./notify.ts";
import { agentPattern, idPattern, sendToEngine } from "./relay.ts";
import { answer, signedEndpoint } from "./signed-endpoint.ts";

// The 64 KiB record cap used by service/token-agent/ingress.ts plus 4 KiB for the envelope, including editor and roles.
const pageEntryCheckBodyBytes = (64 + 4) * 1024;

function shape(body: Record<string, unknown>) {
  if (Object.keys(body).some((key) => !["kind", "nonce", "editorId", "manageAgentRoles", "engineId", "agentId", "record"].includes(key))) return undefined;
  const { kind, editorId, manageAgentRoles, engineId, agentId, record } = body;
  if (kind !== "page-entry-check" || typeof editorId !== "string" || !idPattern.test(editorId)) return undefined;
  if (!Array.isArray(manageAgentRoles) || manageAgentRoles.length > 50 ||
    !manageAgentRoles.every((role): role is string => typeof role === "string" && role.length > 0 && role.length <= 64)) return undefined;
  if (typeof engineId !== "string" || !idPattern.test(engineId)) return undefined;
  if (typeof agentId !== "string" || !agentPattern.test(agentId) || typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
  return { editorId, manageAgentRoles, engineId, agentId, record };
}

const unavailable = () => answer(HttpStatusCode.SERVICE_UNAVAILABLE, { error: "entry check unavailable" });

/**
 * The relay trusts the server's authentication, licence check, authorization for this agentId and signed role list.
 * It checks that the named editor is a live, active user who holds one of those roles.
 */
export function entryCheckEndpoint(logger: () => ILogger): IApiEndpoint {
  return signedEndpoint("entry-check", logger, pageEntryCheckBodyBytes, shape, async ({ editorId, manageAgentRoles, engineId, agentId, record }, read, refused, _modify, http) => {
    try {
      const editor = await read.getUserReader().getById(editorId);
      if (!isPerson(editor) || editor.id !== editorId || !editor.roles.some((role) => manageAgentRoles.includes(role))) return refused(HttpStatusCode.FORBIDDEN, "editor");
      const sent = await sendToEngine(read, http, { kind: "entry-check", engineId, agentId, record });
      if (sent === undefined) return unavailable();
      const { statusCode, answer: verdict } = sent;
      const { outcome, reason, advice } = verdict;
      if (statusCode === 200 && outcome === "ok" && Object.keys(verdict).length === 1) return answer(HttpStatusCode.OK, verdict);
      if (outcome !== "refused" || typeof reason !== "string" || !reason || (advice !== undefined && typeof advice !== "string")) return unavailable();
      if (Object.keys(verdict).some((key) => !["outcome", "reason", "advice"].includes(key))) return unavailable();
      if (reason === "engine-mismatch") return statusCode === 409 ? answer(HttpStatusCode.CONFLICT, verdict) : unavailable();
      if (reason === "unknown-agent") return statusCode === 400 ? answer(HttpStatusCode.BAD_REQUEST, verdict) : unavailable();
      if (statusCode === 200) return answer(HttpStatusCode.OK, verdict);
    } catch { return unavailable(); }
    return unavailable();
  });
}
