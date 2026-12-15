import { createHash } from "node:crypto";
import { canonical, checkArguments, stripNullishOptionalArguments } from "../connections/listing.ts";
import type { ActingTool } from "../connectors/runtime.ts";
import { connectorApprovalBlocks, connectorApprovalText, renderArguments } from "../token-agent/approval-blocks.ts";
import type { ApprovalSubject, Canonical, Scope } from "./subject.ts";

// A connector tool that may act, as an approval card's subject (ADR 0072 P3), on the shared card, store and click path
// (subject.ts). Its arguments are made canonical against the operator's stored definition and hashed, as ADR 0072 fixes
// it, with the registration, the public endpoint, the listed tool, the definition digest, the agent, room, thread and
// asker, and the credential mode and generation (`args_sha256`); its subject key binds the registration, the listed tool,
// the definition digest, the credential mode and generation and the personal sign-in when present, so a changed definition, a reseeded credential or another account matches no card, approved row or rule. Its card is drawn from the registry and the canonical arguments alone. Which choices a card may offer follow
// the tool's live class and its connector's policy, read again at every use: `ask-once` is once only, `ask` once or
// this conversation, `routine` also always in this room only while the connector's policy allows that on its shared
// credential. `free-read` never pauses, so it has no card choices and no standing rule.

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** What a subject key binds of a tool (ADR 0072): its registration, listed name, digest and credential mode and generation. */
export type SubjectParts = Pick<ActingTool, "registrationId" | "tool" | "digest" | "credentialMode" | "credentialGeneration">;

/**
 * The key a connector call's card row and standing rule carry (ADR 0072):
 * `sha256(canonical([registrationId, toolName, definitionDigest, credentialMode, credentialGeneration, personalSubject ?? null]))`.
 */
export function connectorSubjectKey(tool: SubjectParts, personalSubject: string | null = null): string {
  return sha256(canonical([tool.registrationId, tool.tool, tool.digest, tool.credentialMode, tool.credentialGeneration, personalSubject]));
}

/** The call a hash binds beyond the tool: the agent, the room, the thread and the person who asked. */
export interface CallContext { agentId: string; roomId: string; threadId: string; requesterUserId: string }

/**
 * A connector call's `args_sha256` (ADR 0072), the same at the card, the standing check and the run:
 * `sha256(canonical(["connector-tool/v1", registrationId, origin + publicPath, toolName, definitionDigest, canonicalArgs,
 * agentId, roomId, threadId, requesterUserId, credentialMode, credentialGeneration, personalSubject ?? null]))`.
 */
export function connectorArgsSha256(tool: SubjectParts & Pick<ActingTool, "endpoint">, args: Record<string, unknown>, context: CallContext, personalSubject: string | null = null): string {
  return sha256(canonical(["connector-tool/v1", tool.registrationId, tool.endpoint, tool.tool, tool.digest, args, context.agentId, context.roomId, context.threadId,
    context.requesterUserId, tool.credentialMode, tool.credentialGeneration, personalSubject]));
}

/** The digest of a call the gate could not make canonical (no tool, or arguments it refuses): never an approved row's. */
export const uncheckedArgsSha256 = (toolId: string, input: unknown, context: CallContext): string =>
  sha256(canonical(["connector-tool/unchecked", toolId, input === undefined ? null : input, context.agentId, context.roomId, context.threadId, context.requesterUserId]));

const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * A call's arguments as they will be sent: optional nulls the schema refuses dropped, then every value checked against
 * the stored definition and its narrowed arguments, exactly as the wire client checks them; a refusal throws.
 */
export function connectorArguments(tool: Pick<ActingTool, "definition" | "arguments">, input: unknown): Record<string, unknown> {
  const args = stripNullishOptionalArguments(tool.definition, tool.arguments, record(input));
  checkArguments(tool.definition, tool.arguments, args);
  return args;
}

/** The choices a card for this tool may offer now: none beyond once for `ask-once`, a refused tool or no approver at all. */
export function connectorScopes(tool: Pick<ActingTool, "class" | "policy"> | undefined): ReadonlySet<Scope> {
  if (tool === undefined || tool.policy.approvers === "nobody") return new Set<Scope>(["once"]);
  if (tool.class === "ask") return new Set<Scope>(["once", "thread"]);
  if (tool.class === "routine") return new Set<Scope>(tool.policy.roomStandingOnShared ? ["once", "thread", "room"] : ["once", "thread"]);
  return new Set<Scope>(["once"]);
}

/**
 * The connector subject over the runtime's live view (`live`, connectors/runtime.ts acting) and the host's card byte cap.
 * Every answer reads the tool again, so a reclassified, relisted or removed tool takes its card's choices with it.
 */
export function connectorSubject(live: (toolId: string) => ActingTool | undefined, cardMaxBytes: number): ApprovalSubject {
  return {
    kind: "connector-tool",
    canonical: (call): Canonical => {
      const tool = live(call.toolName);
      if (tool === undefined) return { ok: false, reason: "tool-unavailable" };
      // The hash binds the agent, room, thread and asker: a call without them gets no card.
      if (call.context === undefined) return { ok: false, reason: "context-missing" };
      let args: Record<string, unknown>;
      try { args = connectorArguments(tool, call.args); } catch { return { ok: false, reason: "arguments-refused" }; }
      // Never cut: a call whose card would pass the byte cap is refused before any card (ADR 0072 P3).
      if (Buffer.byteLength(renderArguments(args)) > cardMaxBytes) return { ok: false, reason: "too-large-to-show" };
      return { ok: true, args, argsSha256: connectorArgsSha256(tool, args, call.context) };
    },
    card: (call, offered, linkHosts) => {
      const tool = live(call.toolName);
      if (tool === undefined || tool.class === "free-read") throw new Error("connector-card-unavailable");
      const rendered = renderArguments(call.args);
      if (Buffer.byteLength(rendered) > cardMaxBytes) throw new Error("too-large-to-show");
      const card = { agentId: call.agentId, actionId: call.actionId, offered, hours: call.hours, connector: tool.connector, host: tool.host, tool: tool.tool, class: tool.class, approvers: tool.policy.approvers,
        personal: tool.credentialMode === "personal", anonymous: tool.credentialMode === "none", rendered, dm: call.dm === true };
      return { msg: connectorApprovalText(card, linkHosts), blocks: connectorApprovalBlocks(call.steps, card, call.appId, linkHosts) };
    },
    scopes: (call) => connectorScopes(live(call.toolName)),
    standing: (call) => {
      const tool = live(call.toolName);
      if (tool === undefined || (tool.class !== "ask" && tool.class !== "routine") || tool.policy.approvers === "nobody") return undefined;
      return { kind: "connector-tool", subjectKey: tool.credentialMode === "personal" ? call.subjectKey : connectorSubjectKey(tool), registrationId: tool.registrationId };
    },
  };
}
