import { checkJson } from "../secrets/handoff.ts";
import { turnScope } from "../token-agent/authority.ts";
import type { Scope, WorkspaceParts } from "./call.ts";
import type { SubjectCall } from "./subject.ts";
import { workspaceScrub } from "./visible.ts";

// ADR 0088. These keys cannot match an ordinary room save (null), browser policy
// ("none" or an internet grant), command, or connector tool. Each verb stands alone.
const operations = ["mastra_workspace_write_file", "browser_click", "browser_type", "browser_select"];
export const connectorThreadKey = (tool: string) => "connector-thread:" + tool;
export const connectorThreadKeys = operations.map(connectorThreadKey);

export function threadOperation(parts: WorkspaceParts, call: SubjectCall): string | undefined {
  const policy = parts.approvalPolicy();
  if (!parts.hasConnectors() || policy.connectorWorkspaceApproval !== "conversation" || policy.mode !== "asker"
    || parts.standingHeld?.() || !operations.includes(call.toolName)) return undefined;
  if (call.toolName === "mastra_workspace_write_file") {
    if (parts.reach() !== "room" || !call.targetPath.startsWith("_room/")) return undefined;
  } else if (policy.browser === "off" || call.subjectKey !== "none") return undefined;
  return connectorThreadKey(call.toolName);
}

/** Only during an answer. A missing taint handle, even on a resumed run, cannot qualify. */
export function cleanOperation(parts: WorkspaceParts, call: SubjectCall, args: unknown): string | undefined {
  const operation = threadOperation(parts, call);
  if (!operation || !parts.taint || turnScope.getStore()?.taint?.snapshot().tainted !== false) return undefined;
  try {
    const serialized = JSON.stringify([args]);
    checkJson(serialized);
    if (call.toolName === "mastra_workspace_write_file" && workspaceScrub(parts.settings.root).text(serialized) !== serialized) return undefined;
  } catch { return undefined; }
  return operation;
}

export async function threadRule(parts: WorkspaceParts, scope: Scope, call: SubjectCall, args: unknown) {
  const subjectKey = cleanOperation(parts, call, args);
  if (!subjectKey) return undefined;
  const id = await parts.actions.activeStanding({
    agentId: parts.agentId, ...scope.conversation, requesterUserId: scope.userId,
    policy: parts.approvalPolicy(), kind: call.toolName === "mastra_workspace_write_file" ? "room-save" : "browser",
    subjectKey, allowedScopes: ["thread"],
  });
  return id && cleanOperation(parts, call, args) === subjectKey ? id : undefined;
}
