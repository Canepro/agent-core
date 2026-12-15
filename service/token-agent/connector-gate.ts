import { randomUUID } from "node:crypto";
import type { RequestContext } from "@mastra/core/request-context";
import type { ConnectorCallGate, GateAttempt } from "../connections/runtime-tools.ts";
import type { PersonalSignInFlow } from "../connectors/personal-signin.ts";
import type { PersonalLookup } from "../connectors/personal-tokens.ts";
import type { SubjectParts } from "../workspace/connector-subject.ts";
import type { ActingTool, ConnectorRuntime, RegistrationState, RegistrationView } from "../connectors/runtime.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { classifyError } from "../failures.ts";
import { noteApproval, noteCapturesEvicted } from "./metrics.ts";
import { checkJson } from "../secrets/handoff.ts";
import { type Conversation, conversationKey } from "../tools/rocketchat.ts";
import { type CallContext, connectorArguments, connectorArgsSha256, connectorScopes, connectorSubject, connectorSubjectKey, uncheckedArgsSha256 } from "../workspace/connector-subject.ts";
import type { AgentWithdrawReason, StandingScope, WithdrawnStanding } from "../workspace/standing.ts";
import type { ActionRow, WorkspaceActionStore } from "../workspace/store.ts";
import type { ApprovalSubject } from "../workspace/subject.ts";
import { ApprovalReplayRefused, runIdKey } from "../workspace/workspace.ts";
import { turnScope } from "./authority.ts";
import { renderArguments } from "./approval-blocks.ts";

// One gate per token agent for connector actions (ADR 0072 P3) and personal reads. Mastra asks it through each compiled tool (connections/runtime-tools.ts):
//
// - requireApproval runs the whole preflight on every class: the tool still open at the digest the answer compiled,
//   the seat, zone and credential checks (the connector's keyed fingerprint), the arguments checked against the stored
//   definition and scanned for registered secrets, no approver at all, and a card that would pass the byte cap. Only
//   then is the attempt captured (`{ personalSubject, subjectKey, argsSha256, actionId }`) and false returned, for a free read or a call a live standing rule covers. A card, or any refusal,
//   returns true; it never throws.
// - beforeApproval turns a recorded refusal into the tool's result, so the run never pauses on it.
// - execute runs `attempt` first: a carded call consumes its approved card once and must still match its subject key;
//   an uncarded call takes its captured attempt, checks the class or the standing rule again, and writes its
//   workspace_actions row with its pre-allocated action id before anything is sent. No attempt fails closed as a
//   replay, which ends the turn.
//
// The approver policy is the connector's: the asker (`askerOnly`), named user ids and `role:<name>` roles, nobody, or
// any eligible asker, each also allowed in the room now. A standing rule counts only while its scope is one the tool's
// live class and policy still offer, its approver passes that policy now, and no withdrawal for its registration is
// still on its way to Postgres or failed (`held`, host.ts): until one lands, every call of that connector asks.

type Context = RequestContext | Readonly<Record<string, unknown>> | undefined;
// Mastra hands requireApproval and beforeApproval the request context as a plain object, and execute the context itself.
const read = (context: Context, key: string): unknown => typeof (context as RequestContext | undefined)?.get === "function" ? (context as RequestContext).get(key) : (context as Record<string, unknown> | undefined)?.[key];

export interface CallScope { runId: string; roomId: string; threadId: string; replyId: string; userId: string }
export function scopeOf(context: unknown): CallScope | undefined {
  const conversation = read(context as Context, conversationKey) as Conversation | undefined;
  const runId = read(context as Context, runIdKey);
  if (conversation?.replyId === undefined || conversation.userId === undefined || typeof runId !== "string") return undefined;
  return { runId, roomId: conversation.roomId, threadId: conversation.threadId, replyId: conversation.replyId, userId: conversation.userId };
}

/** What a preflight captured for one call: an uncarded attempt, a card to come, or a refusal for beforeApproval. */
type Captured =
  | { kind: "free-read" | "standing"; actionId: string; argsSha256: string; subjectKey: string; personalSubject: string | null; standingApprovalId?: string }
  | { kind: "card"; personalSubject: string | null; argsSha256: string; dataGuard?: boolean; needsNamedApprover?: boolean; taintSources?: readonly string[]; recalled?: boolean }
  | { kind: "refused"; code: string };

/** The fixed line the model reads for a call the gate refused before it left; never a server's text. */
const lines: Readonly<Record<string, string>> = {
  "personal-token-required": "This tool uses the asker's own account, and they have not signed in to it yet. Tell them to sign in from the card in their direct message with you, then ask again.",
  "personal-token-revoked": "The asker's sign-in for this tool has ended or was removed. Tell them to sign in again from the card in their direct message with you, then ask again.",
  "personal-agent-not-allowed": "The asker signed in for this tool but has not let you use that sign-in. Tell them to press Allow on the card in their direct message with you, then ask again.",
  "too-large-to-show": "This call's arguments are too large to show on an approval card, so it was not called. Ask for a smaller request.",
  "no-approvers": "Nobody may approve this tool's calls here, so it was not called. Answer without it.",
  "arguments-refused": "This call's arguments do not fit the tool's schema, so it was not called.",
  "content-withheld": "This call's arguments carry a credential, so it was not called. Never put a credential in a tool call.",
  "class-changed": "This tool's approval changed while it waited, so it was not called. Ask again if it is still needed.",
  "standing-withdrawn": "The standing approval for this tool ended while it waited, so it was not called. Ask again if it is still needed.",
  "tool-needs-reapproval": "This tool needs the operator's approval again, so it was not called. Answer without it.",
  "seat-tool-not-published": "This tool is not on this agent yet, so it was not called. Answer without it.",
  "seat-tool-connector-unapproved": "This tool is not on this agent yet, so it was not called. Answer without it.",
};
const lineOf = (code: string): { error: string } => ({ error: lines[code] ?? "This tool is not available right now, so it was not called. Answer without it." });
/** The refusal reasons the shared approval events carry for a connector card (ADR 0072); others go to connector-call only. */
const approvalReasons = new Set(["too-large-to-show", "no-approvers", "credential-changed", "connector-drops-unwritable", "replay-refused"]);

export interface ConnectorGateOptions {
  agentId: string;
  runtime: ConnectorRuntime;
  signIn?: PersonalSignInFlow | undefined;
  actions: WorkspaceActionStore;
  /** TOKEN_AGENT_APPROVAL_EXPIRY_HOURS and TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES. */
  hours: number;
  cardMaxBytes: number;
  /** Whether the agent lists this tool now (its profile): a card for a tool taken off it is never honoured. */
  listed: (toolId: string) => boolean;
  /** Whether a person may ask the agent in a room now (authority.ts check): an approver must be, too. */
  eligible: (roomId: string, userId: string) => Promise<boolean>;
  /** A person's roles now, for `role:<name>` approvers. */
  rolesOf: (userId: string) => Promise<readonly string[]>;
  /** Whether a standing-rule withdrawal for this registration is pending or failed (host.ts): no rule counts until it lands. */
  held?: ((registrationId: string) => boolean) | undefined;
  /** Per-answer taint check (ADR 0083): cross-connector calls never skip their card while tainted. */
  isCrossConnector?: ((connector: string) => boolean) | undefined;
  log: (line: Record<string, unknown>) => void;
}

/** The fields every approval event about a connector card carries (ADR 0072): never arguments, a digest or card text. */
export const connectorFields = (tool: Pick<ActingTool, "toolId" | "connector" | "class" | "credentialMode">) =>
  ({ subject_kind: "connector-tool", connector: tool.connector, tool: tool.toolId, class: tool.class, credential: tool.credentialMode });

/** How many run, tool and argument keys one agent's captures keep before the oldest goes. */
export const capturedCap = 256;

/**
 * FIFO queues by key, at most `perKey` entries each and `cap` keys in all: past the cap the oldest key goes and
 * `evicted` is told how many entries went with it. A lost capture only fails closed (a replay refusal, never a send).
 */
export function captureQueue<T>(cap: number, evicted: (count: number) => void, perKey = 8) {
  const queues = new Map<string, T[]>();
  return {
    put(key: string, one: T): void {
      const queue = queues.get(key) ?? [];
      queues.delete(key);
      queues.set(key, [...queue, one].slice(-perKey));
      for (const [oldest, lost] of queues) { if (queues.size <= cap) break; queues.delete(oldest); evicted(lost.length); }
    },
    take(key: string): T | undefined {
      const queue = queues.get(key);
      const first = queue?.shift();
      if (queue?.length === 0) queues.delete(key);
      return first;
    },
    get size(): number { return queues.size; },
  };
}

/** Standing rules a registry change ends for good (ADR 0072 P3): a whole registration's, or one tool's by its subject key. */
export interface StaleRules { registrationId: string; connector: string; toolId?: string; subjectKey?: string; personal?: SubjectParts; reason: "tool-changed" | "class-changed" | "policy-changed" | "credential-changed" }

/**
 * What changed between two loads of the operator's file, as the standing rules it ends: a connector removed (every rule
 * of it, `tool-changed`), its policy changed (approvers, room standing and the rest: `policy-changed`), its credential
 * reseeded or replaced (`credential-changed`), and per tool a new definition or its removal (`tool-changed`) or a new
 * live class (`class-changed`). Editing tools while named approvers exist never touches the approver list itself.
 */
export function staleRules(before: ReadonlyMap<string, RegistrationState>, after: ReadonlyMap<string, RegistrationState>): StaleRules[] {
  const out: StaleRules[] = [];
  for (const [registrationId, was] of before) {
    const now = after.get(registrationId);
    const whole = (reason: StaleRules["reason"]) => out.push({ registrationId, connector: was.connector, reason });
    if (now === undefined) { whole("tool-changed"); continue; }
    if (now.policy !== was.policy) { whole("policy-changed"); continue; }
    if (now.credential !== was.credential || now.credentialMode !== was.credentialMode) { whole("credential-changed"); continue; }
    for (const [tool, old] of was.tools) {
      const next = now.tools.get(tool);
      const reason = next?.digest !== old.digest ? "tool-changed" as const : next.class !== old.class ? "class-changed" as const : undefined;
      if (reason !== undefined) {
        const parts = { registrationId, tool, digest: old.digest, credentialMode: was.credentialMode, credentialGeneration: was.credentialGeneration };
        out.push({ registrationId, connector: was.connector, toolId: connectorToolId(was.connector, tool), reason,
          ...(was.credentialMode === "personal" ? { personal: parts } : { subjectKey: connectorSubjectKey(parts) }) });
      }
    }
  }
  return out;
}

/** An active connector standing rule as a start-up or reload check reads it (standing.ts activeConnectorRules). */
export interface ActiveConnectorRule {
  standingId: string; agentId: string; roomId: string; threadId?: string | undefined; scope: StandingScope;
  registrationId: string | undefined; subjectKey: string | undefined; requesterUserId: string; approverUserId: string;
}

/** Why a rule must end now, with the connector and tool it was for when known, or undefined when it may stay. */
export type RuleVerdict = { reason: AgentWithdrawReason; connector?: string | undefined; toolId?: string | undefined } | undefined;

/**
 * Whether an active connector rule still fits the operator's file and the agent's tool list now (ADR 0072 P3), for
 * changes made while the engine was down or while a tool was withheld: its registration gone, or no tool the agent lists
 * that opens at the rule's subject key now (a new definition, a removal or another credential generation), a class
 * that offers no standing rule (`free-read`, `ask-once`), a scope the live class and policy no longer offer (`nobody`,
 * room standing turned off, `routine` turned `ask`), or an approver the live policy no longer names by user id. A
 * `role:<name>` approver needs a live role lookup, so the call-time check (connectorGate waived) keeps judging it.
 */
export function judgeConnectorRule(rule: ActiveConnectorRule, view: RegistrationView | undefined, listed: ReadonlySet<string>, personalSubject: string | null = null): RuleVerdict {
  if (rule.registrationId === undefined || view === undefined) return { reason: "tool-changed" };
  const connector = view.connector;
  if (view.credentialMode === "personal" && !personalSubject) return { reason: "credential-changed", connector };
  const keyOf = (tool: RegistrationView["tools"][number], credentialGeneration = view.credentialGeneration): string =>
    connectorSubjectKey({ registrationId: rule.registrationId ?? "", tool: tool.tool, digest: tool.digest, credentialMode: view.credentialMode, credentialGeneration }, personalSubject);
  const match = view.tools.find((tool) => tool.opens && listed.has(tool.toolId) && keyOf(tool) === rule.subjectKey);
  if (match === undefined) {
    // An older generation of a tool still listed: the credential was reseeded.
    const reseeded = view.tools.some((tool) => Array.from({ length: Math.max(0, view.credentialGeneration - 1) }, (_, i) => i + 1).some((generation) => keyOf(tool, generation) === rule.subjectKey));
    return { reason: reseeded ? "credential-changed" : "tool-changed", connector };
  }
  const toolId = match.toolId;
  if (match.class !== "ask" && match.class !== "routine") return { reason: "class-changed", connector, toolId };
  const { approvers, namedApprovers } = view.policy;
  if (!connectorScopes({ class: match.class, policy: view.policy }).has(rule.scope)) return { reason: approvers === "nobody" || match.class === "routine" ? "policy-changed" : "class-changed", connector, toolId };
  if (approvers === "askerOnly" && rule.approverUserId !== rule.requesterUserId) return { reason: "policy-changed", connector, toolId };
  if (approvers === "named_approvers" && !namedApprovers.includes(rule.approverUserId) && !namedApprovers.some((name) => name.startsWith("role:"))) return { reason: "policy-changed", connector, toolId };
  return undefined;
}

/** What a reconciliation reads and ends: active connector rules, one by id. */
export interface ReconcileStore {
  activeConnectorRules(agentId?: string): Promise<ActiveConnectorRule[]>;
  withdrawStandingById(standingId: string, reason: AgentWithdrawReason): Promise<WithdrawnStanding | undefined>;
}

/**
 * Ends, for good, every active connector rule (one agent's, or all) that no longer fits the operator's file and the
 * agent's tool list (judgeConnectorRule), logging each. Nothing ends while the operator's file cannot be read. A
 * database failure throws to the caller.
 */
export async function reconcileConnectorRules(input: {
  signIn?: PersonalSignInFlow | undefined;
  store: ReconcileStore; runtime: Pick<ConnectorRuntime, "registryReadable" | "registration">; listedOf: (agentId: string) => readonly string[]; agentId?: string | undefined;
  log: (line: Record<string, unknown>) => void;
}): Promise<number> {
  if (!input.runtime.registryReadable()) return 0;
  let count = 0;
  for (const rule of await input.store.activeConnectorRules(input.agentId)) {
    const view = rule.registrationId === undefined ? undefined : input.runtime.registration(rule.registrationId);
    const personal = view?.credentialMode === "personal" && rule.registrationId !== undefined
      ? await input.signIn?.held({ registrationId: rule.registrationId, userId: rule.requesterUserId, agentId: rule.agentId }) : undefined;
    const verdict = judgeConnectorRule(rule, view, new Set(input.listedOf(rule.agentId)), personal ?? null);
    if (verdict === undefined) continue;
    const one = await input.store.withdrawStandingById(rule.standingId, verdict.reason);
    if (one === undefined) continue;
    count += 1;
    input.log({ event: "workspace-standing-withdrawn", agentId: one.agentId, roomId: one.roomId, ...(one.threadId === undefined ? {} : { threadId: one.threadId }), standingApprovalId: one.standingId, scope: one.scope,
      reason: verdict.reason, subject_kind: "connector-tool", ...(verdict.connector === undefined ? {} : { connector: verdict.connector }), ...(verdict.toolId === undefined ? {} : { tool: verdict.toolId }) });
  }
  return count;
}

export function connectorGate(options: ConnectorGateOptions) {
  const { agentId, runtime, actions, log } = options;
  const subject: ApprovalSubject = connectorSubject((toolId) => runtime.acting(toolId), options.cardMaxBytes);
  /**
   * Each run's captured attempts, by run, tool and argument digest, oldest first; the oldest key goes past the cap, and
   * each eviction is logged with how many captures went (`connector-capture-evicted`), so a busy agent shows it.
   */
  const evicted = (lost: number): void => { log({ event: "connector-capture-evicted", agentId, lost }); noteCapturesEvicted(lost); };
  const captured = captureQueue<Captured>(capturedCap, evicted);
  const put = (key: string, one: Captured): void => { captured.put(key, one); };
  const take = (key: string): Captured | undefined => captured.take(key);
  /** The calls beforeApproval let pause on a card, by the same key: a card is posted only for one of these (approval.ts). */
  const carded = captureQueue<Extract<Captured, { kind: "card" }>>(capturedCap, evicted);
  const contextOf = (scope: CallScope): CallContext => ({ agentId, roomId: scope.roomId, threadId: scope.threadId, requesterUserId: scope.userId });
  /** The tool now and the call's canonical arguments, or why not; a tool that changed since the answer compiled is gone. */
  const prepare = (toolId: string, digest: string, input: unknown, scope: CallScope): { tool: ActingTool; args: Record<string, unknown>; argsSha256: string } | { code: string; argsSha256: string } => {
    const tool = runtime.acting(toolId);
    const context = contextOf(scope);
    const raw = uncheckedArgsSha256(toolId, input, context);
    if (tool === undefined) return { code: runtime.withheldReason(toolId) === "tool-needs-reapproval" ? "tool-needs-reapproval" : "seat-tool-connector-unapproved", argsSha256: raw };
    if (tool.digest !== digest) return { code: "tool-needs-reapproval", argsSha256: raw };
    try {
      const args = connectorArguments(tool, input);
      return { tool, args, argsSha256: connectorArgsSha256(tool, args, context) };
    } catch { return { code: "arguments-refused", argsSha256: raw }; }
  };
  const keyOf = (runId: string, toolId: string, argsSha256: string): string => `${runId}\0${toolId}\0${argsSha256}`;

  /** Whether `userId` may decide a card for `tool` asked by `requesterUserId` in `roomId` now, under the connector's policy. */
  const approverNow = async (tool: Pick<ActingTool, "policy">, requesterUserId: string, roomId: string, userId: string): Promise<boolean> => {
    const { approvers, namedApprovers } = tool.policy;
    if (approvers === "nobody") return false;
    if (approvers === "askerOnly" && userId !== requesterUserId) return false;
    if (approvers === "named_approvers" && !namedApprovers.includes(userId)) {
      const wanted = namedApprovers.filter((name) => name.startsWith("role:")).map((name) => name.slice(5));
      if (wanted.length === 0) return false;
      const roles = await options.rolesOf(userId);
      if (!wanted.some((role) => roles.includes(role))) return false;
    }
    return options.eligible(roomId, userId);
  };

  /** The standing rule that covers this call now, by the full predicate, or undefined. */
  const waived = async (tool: ActingTool, scope: CallScope, subjectKey: string): Promise<string | undefined> => {
    if (tool.class !== "ask" && tool.class !== "routine") return undefined;
    // A withdrawal for this registration not yet in Postgres, or one that failed: no rule counts until it lands.
    if (options.held?.(tool.registrationId) === true) return undefined;
    const allowedScopes = [...connectorScopes(tool)].filter((one): one is StandingScope => one === "thread" || one === "room");
    if (allowedScopes.length === 0 || tool.policy.approvers === "nobody") return undefined;
    const rules = await actions.connectorRules({ agentId, roomId: scope.roomId, threadId: scope.threadId, requesterUserId: scope.userId, subjectKey, allowedScopes });
    for (const rule of rules) {
      if (await approverNow(tool, scope.userId, scope.roomId, rule.approverUserId).catch(() => false)) return rule.standingId;
    }
    return undefined;
  };

  const stopPersonal = (scope: CallScope, notice: "invalid" | "unavailable") => {
    const turn = turnScope.getStore();
    if (!turn?.personalDirect || !turn.personalStop || turn.roomId !== scope.roomId || turn.userId !== scope.userId) return;
    turn.personalNotice ??= notice;
    turn.personalStop();
  };

  const refusedEvent = (scope: CallScope, tool: ActingTool | undefined, reason: string, closed = false): void => {
    if (!closed && !approvalReasons.has(reason)) return;
    log({ event: "workspace-approval-refused", agentId, roomId: scope.roomId, replyId: scope.replyId, reason, ...(tool === undefined ? { subject_kind: "connector-tool" } : connectorFields(tool)) });
    noteApproval("connector-tool", "refused", 0);
  };
  const replay = (scope: CallScope | undefined, tool: ActingTool | undefined): never => {
    if (scope !== undefined) refusedEvent(scope, tool, "replay-refused");
    throw new ApprovalReplayRefused();
  };

  const lookup = async (tool: ActingTool | undefined, scope: CallScope): Promise<PersonalLookup | undefined> => {
    if (tool?.credentialMode !== "personal") return undefined;
    const unavailable = { ok: false, reason: "personal-unavailable" } as const;
    if (!options.signIn) return unavailable;
    try { return await options.signIn.lookupToken({ registrationId: tool.registrationId, userId: scope.userId, agentId }); }
    catch { return unavailable; }
  };

  const gate: ConnectorCallGate = {
    async require(toolId, digest, input, requestContext, preflight) {
      const scope = scopeOf(requestContext);
      if (scope === undefined) return true;
      let key: string | undefined;
      try {
        const prepared = prepare(toolId, digest, input, scope);
        const at = keyOf(scope.runId, toolId, prepared.argsSha256);
        key = at;
        const refuse = (code: string): boolean => { put(at, { kind: "refused", code }); return true; };
        if ("code" in prepared) return refuse(prepared.code);
        const { tool, args } = prepared;
        // The seat, zone and credential checks, the credential's keyed fingerprint among them, before anything else.
        const seat = preflight();
        if (seat !== undefined) return refuse(seat);
        try { checkJson(JSON.stringify([args])); } catch { return refuse("content-withheld"); }
        const binding = await lookup(tool, scope);
        if (binding && !binding.ok) return refuse(binding.reason);
        const personalSubject = binding?.tokenId ?? null;
        const subjectKey = connectorSubjectKey(tool, personalSubject);
        const argsSha256 = connectorArgsSha256(tool, args, contextOf(scope), personalSubject);
        const attempt = { actionId: randomUUID(), argsSha256, subjectKey, personalSubject };
        const crossTainted = options.isCrossConnector?.(tool.connector) === true;
        const taintMeta = () => {
          const snap = turnScope.getStore()?.taint?.snapshot();
          return {
            dataGuard: true as const,
            taintSources: snap?.sources ?? [],
            recalled: (snap?.fromMemory ?? false) || (snap?.fromFiles ?? false) || (snap?.fromChat ?? false),
          };
        };
        if (tool.class === "free-read") {
          if (!crossTainted) { put(at, { kind: "free-read", ...attempt }); return false; }
          if (Buffer.byteLength(renderArguments(args)) > options.cardMaxBytes) return refuse("too-large-to-show");
          put(at, { kind: "card", personalSubject, argsSha256, ...taintMeta(), needsNamedApprover: false });
          return true;
        }
        if (tool.policy.approvers === "nobody") return refuse("no-approvers");
        if (Buffer.byteLength(renderArguments(args)) > options.cardMaxBytes) return refuse("too-large-to-show");
        if (!crossTainted) {
          const standingApprovalId = await waived(tool, scope, subjectKey);
          if (standingApprovalId !== undefined) { put(at, { kind: "standing", ...attempt, standingApprovalId }); return false; }
          put(at, { kind: "card", personalSubject, argsSha256 });
          return true;
        }
        // D1 (ADR 0083): every cross-connector tainted call requires asker-only data-guard consent first;
        // if the connector also requires named approvers, stage 2 still runs after asker consent.
        put(at, { kind: "card", personalSubject, argsSha256, ...taintMeta(), needsNamedApprover: tool.policy.approvers === "named_approvers" });
        return true;
      } catch (error) {
        log({ event: "workspace-approval-check-failed", agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" });
        if (key !== undefined) put(key, { kind: "refused", code: "approval-check-failed" });
        return true;
      }
    },

    before(toolId, digest, input, requestContext) {
      const scope = scopeOf(requestContext);
      // The same key the preflight wrote under: the run, the tool and the arguments' digest as it made them.
      const prepared = scope === undefined ? undefined : prepare(toolId, digest, input, scope);
      const tool = prepared !== undefined && "tool" in prepared ? prepared.tool : runtime.acting(toolId);
      const key = scope === undefined || prepared === undefined ? undefined : keyOf(scope.runId, toolId, prepared.argsSha256);
      const one = key === undefined ? undefined : take(key);
      if (one?.kind === "card" && key !== undefined) { carded.put(key, one); return Promise.resolve(undefined); }
      const code = one?.kind === "refused" ? one.code : "replay-refused";
      if (scope !== undefined) refusedEvent(scope, tool, code);
      return Promise.resolve({ proceed: false as const, output: lineOf(code), code });
    },

    async attempt(toolId, digest, input, context): Promise<GateAttempt | { refused: unknown; code: string }> {
      const ctx = context as { requestContext?: unknown; agent?: { toolCallId?: string } } | undefined;
      const scope = scopeOf(ctx?.requestContext);
      const toolCallId = ctx?.agent?.toolCallId;
      if (scope === undefined || toolCallId === undefined) return replay(scope, undefined);
      const prepared = prepare(toolId, digest, input, scope);
      const tool = "tool" in prepared ? prepared.tool : undefined;
      const finish = (actionId: string) => (outcome: "ok" | "error" | "unknown") => actions.finish(actionId, outcome);
      const binding = await lookup(tool, scope);
      const key = keyOf(scope.runId, toolId, prepared.argsSha256);
      if (binding && !binding.ok) {
        take(key);
        if (await actions.refusePersonal(agentId, scope.runId, toolCallId, scope.userId, toolId)) {
          stopPersonal(scope, binding.reason === "personal-unavailable" ? "unavailable" : "invalid");
          refusedEvent(scope, tool, binding.reason, true);
        }
        return { refused: lineOf(binding.reason), code: binding.reason };
      }
      const personalSubject = binding?.tokenId ?? null;
      const pin = binding && tool ? {
        personal: binding.access,
        reconnect: async () => lineOf(await binding.reconnect() ? "personal-token-revoked" : "personal-unavailable"),
        unavailable: () => { stopPersonal(scope, "unavailable"); },
      } : {};
      const argsSha256 = "tool" in prepared ? connectorArgsSha256(prepared.tool, prepared.args, contextOf(scope), personalSubject) : prepared.argsSha256;
      const consumed = await actions.consumeApproved(agentId, scope.runId, toolCallId, argsSha256);
      if (consumed.status === "refused") return replay(scope, tool);
      if (consumed.status === "approved") {
        // Mastra evaluates requireApproval once more on a resumed call and ignores it: that capture is this call's, spent.
        take(key);
        // A card's call: its row binds the subject key it was approved under; a changed definition or tool matches none.
        if (tool === undefined || consumed.subjectKey !== connectorSubjectKey(tool, personalSubject)) {
          await actions.finish(consumed.actionId, "replay-refused");
          return replay(scope, tool);
        }
        return { ...pin, actionId: consumed.actionId, decision: "approved", fact: "approved-by-click", finish: finish(consumed.actionId) };
      }
      const one = take(key);
      // No card and nothing captured by a preflight (or a card that never posted): it never runs.
      if (one === undefined || one.kind === "card" || one.kind === "refused" || tool === undefined || one.personalSubject !== personalSubject || one.argsSha256 !== argsSha256 || one.subjectKey !== connectorSubjectKey(tool, personalSubject)) return replay(scope, tool);
      // Cross-connector taint (ADR 0083) never allows an uncarded free-read or standing call.
      if (options.isCrossConnector?.(tool.connector) === true) return replay(scope, tool);
      // The class or the standing rule may have changed since the preflight: checked again right before it is sent.
      if (one.kind === "free-read" && tool.class !== "free-read") return { refused: lineOf("class-changed"), code: "class-changed" };
      if (one.kind === "standing" && (one.standingApprovalId === undefined || !await actions.standingActive(one.standingApprovalId) || await waived(tool, scope, one.subjectKey) !== one.standingApprovalId)) {
        return { refused: lineOf("standing-withdrawn"), code: "standing-withdrawn" };
      }
      // Its row first, with the id the preflight chose, so the access ledger's receipt names the same action.
      await actions.record({
        agentId, roomId: scope.roomId, threadId: scope.threadId, replyId: scope.replyId, runId: scope.runId, toolCallId, requesterUserId: scope.userId,
        toolName: toolId, targetPath: "", argsSha256: one.argsSha256, subjectKind: "connector-tool", subjectKey: one.subjectKey, actionId: one.actionId,
        ...(one.standingApprovalId === undefined ? {} : { standingApprovalId: one.standingApprovalId }),
      }, "executing", one.kind === "standing" ? "standing" : "not-needed");
      return { ...pin, actionId: one.actionId, decision: one.kind, ...(one.kind === "standing" && { fact: "standing-approval" as const }), finish: finish(one.actionId) };
    },
  };

  return {
    gate,
    subject,
    approverNow,
    /**
     * Whether beforeApproval let this call pause on a card (its preflight captured a card, not a refusal or an uncarded
     * attempt), once: approval.ts posts a connector card only then.
     */
    cardIntent: (runId: string, toolId: string, argsSha256: string) => carded.take(keyOf(runId, toolId, argsSha256)),
    /** The tool as the runtime opens it now, for a card's event fields and its approver policy. */
    tool: (toolId: string): ActingTool | undefined => runtime.acting(toolId),
    /**
     * Whether a connector card's row may still be decided and run: its tool open now under the same subject key (no
     * new definition, no removal), not a free read unless `allowFreeRead` is set (for data-guard cards), and still on the agent's list.
     */
    async eligible(row: Pick<ActionRow, "toolName" | "subjectKey" | "requesterUserId">, opts?: { allowFreeRead?: boolean }): Promise<ActingTool | undefined> {
      const tool = runtime.acting(row.toolName);
      if (tool === undefined || (opts?.allowFreeRead !== true && tool.class === "free-read")) return undefined;
      const tokenId = tool.credentialMode === "personal"
        ? await options.signIn?.held({ agentId, registrationId: tool.registrationId, userId: row.requesterUserId }) : null;
      if (tokenId === undefined || row.subjectKey !== connectorSubjectKey(tool, tokenId) || !options.listed(row.toolName)) return undefined;
      return tool;
    },
  };
}

export type ConnectorGate = ReturnType<typeof connectorGate>;
