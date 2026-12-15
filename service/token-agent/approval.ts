import { classifyError } from "../failures.ts";
import { noteApproval } from "./metrics.ts";
import { isConnectorToolId } from "../connectors/tool-id.ts";
import type { Approvals } from "../run.ts";
import { commandsOn, tmidOf, type WorkspaceParts } from "../workspace/call.ts";
import { connectorThreadKey, threadOperation } from "../workspace/connector-thread.ts";
import { commandFilesMatch, commandTool } from "../workspace/command-subject.ts";
import { fileTools } from "../workspace/names.ts";
import { type ActionRow, type CardKey, isPendingOpen, lapsed, type WorkspaceActionStore } from "../workspace/store.ts";
import { type ApprovalSubject, type Scope, scopesOf, subjectOf } from "../workspace/subject.ts";
import { roomFolder } from "../workspace/paths.ts";
import { closedCard } from "./approval-blocks.ts";
import { connectorFields, type ConnectorGate } from "./connector-gate.ts";
import { type DataGuard, dataGuardSubjectKey } from "./data-guard.ts";
import { sessionOn } from "../workspace/browser-session.ts";
import { commandsOffLine, DATA_GUARD_STAGE1_SUFFIX, filesOffLine, internetChangedLine, type PauseContext, pausedBrowser, pausedCommand, pausedConnector, pausedDataGuard, pausedFile, roomRemovedLine, type Stage2Spec } from "./paused-cards.ts";
import type { TokenAgent } from "./model.ts";
import type { Outcome, Presence, Turn } from "./presence.ts";
import type { RelayUpdate } from "./relay-update.ts";
import type { TurnSink } from "./reply-sink.ts";
import type { RocketChatTransport } from "./transport.ts";

// A token agent's approval cards (ADR 0070). When a run pauses on a workspace
// call that needs approval (Mastra's requireApproval), its pending row is
// written and the answer message shows the card, left open (no final). A
// click comes back through the signed relay: the clicker must be the asker,
// or a named approver under the agent's approvalPolicy, and allowed in the
// room now; anyone else gets a private notice and the card stays. A good
// click queues the asker's resumed turn, which claims the decision once
// (decide), strips the buttons and continues the run Mastra stored, even
// after a restart. An expired card closes with a plain line. The choices a
// card offers come from its subject (subject.ts) and are kept on its row: a
// room-folder save's card also offers "for this conversation" and "always in
// this room", and once that click is claimed the asker's standing approval is
// written (standing.ts). A delete's card is approved once only. A click is
// honoured only within what its card offered and what its subject allows now;
// any other choice is refused and never makes a standing approval. While the
// agent's files do not reach a card's folder (its Files switch unticked, or
// its zone narrowed), a click on that card and its resumed turn are refused as
// `unknown-approval` before anything is claimed or run; unticking Files also
// cancels the card for good (host.ts), so ticking it again never revives it.
// A card its turn is still posting when Files is unticked, or switched off and
// on again, is cancelled by that turn the same way (paused below).
// A connector tool that may act (ADR 0072 P3) uses the same card, store and
// click path, with no workspace at all: its card names the connector, its
// host, the real tool and the exact canonical arguments, and offers what the
// tool's live class and its connector's policy allow. Its decider is the
// connector's approver policy (connector-gate.ts), checked at the click and
// again when the turn resumes, and a card whose tool changed, left the agent
// or turned free is refused as `unknown-approval`. Under the `nobody` policy a
// click closes the card for good. A command (ADR 0071) uses the same card,
// store and click path, decided under the agent's approvalPolicy; its card
// and its click are honoured only while commands are on for the agent and the
// card's room, and turning them off cancels it for good (host.ts filesOff).
// The cards themselves are drawn in paused-cards.ts.

export { previewOf } from "./paused-cards.ts";

export interface ApprovalEvent { nonce: string; agentId: string; actionId: string; decision: "approve" | "approve-thread" | "approve-room" | "deny"; roomId: string; replyId: string; userId: string; username: string }
export type ApprovalReason = "not-approver" | "approval-expired" | "approval-decided" | "unknown-approval" | "approval-once-only";
export type ApprovalOutcome = Outcome | { outcome: "refused"; reason: ApprovalReason };

export interface DeskOptions {
  agentId: string;
  /** The approval cards' table and TOKEN_AGENT_APPROVAL_EXPIRY_HOURS: with files or connector actions alike. */
  actions: WorkspaceActionStore;
  hours: number;
  /** The agent's files (ADR 0070), only with the workspace volume; absent, no file card is posted or honoured. */
  files?: WorkspaceParts | undefined;
  /** The connector approval gate (ADR 0072 P3), only with connector actions on; absent, no connector card is. */
  connectors?: ConnectorGate | undefined;
  /** The per-answer data guard (ADR 0083) for tainted outbound tool calls. */
  dataGuard?: DataGuard | undefined;
  appId: string;
  relay: RelayUpdate;
  agent(): TokenAgent;
  /** The agent's name as its room sees it, read when a card is shown: a room-folder card names who will read the file. */
  agentName(): string;
  presence(): Presence;
  /** Counts the agent's approval policy changes (host.ts): a change while a turn waited ends the rule it writes. */
  policyEpoch(): number;
  /**
   * Counts its Files switch's changes (host.ts): one during a turn closes the card it is posting, and one while a
   * turn waited ends the rule it writes as `tool-changed`.
   */
  filesEpoch(): number;
  transport: RocketChatTransport;
  log: (line: Record<string, unknown>) => void;
}

const expiredLine = "This approval request has expired. Ask again if it is still needed.";
const interruptedLine = "This approval was interrupted when the service restarted. Ask again if you still need it.";
const nobodyLine = "Nobody may approve this tool's calls any more, so this approval can no longer be used.";
/** Whether a card's row points into the room's folder (paths.ts relativePath), rather than its thread's own files. */
const roomCard = (row: Pick<ActionRow, "targetPath">): boolean => row.targetPath === roomFolder || row.targetPath.startsWith(`${roomFolder}/`);
/** The subject a row names: a file's, the connector gate's, or one never approved beyond once. */
const subjectFor = (row: Pick<ActionRow, "subjectKind">, connectors: ConnectorGate | undefined): ApprovalSubject =>
  row.subjectKind === "connector-tool" && connectors !== undefined ? connectors.subject : subjectOf(row.subjectKind);
// Only connector workspace cards offer exactly once and thread for these subjects.
// Never reinterpret a pre-attach card, or turn a narrow grant into an ordinary one on detach.
const threadCard = (row: ActionRow) => (row.subjectKind === "file" || row.subjectKind === "browser") && row.offeredScopes === "once-thread";
const standingAllowed = (files: WorkspaceParts | undefined, connectors: ConnectorGate | undefined, row: ActionRow, scope: Scope): boolean => {
  if (row.subjectKind === "data-guard" || !scopesOf(row.offeredScopes).has(scope) || !subjectFor(row, connectors).scopes(row).has(scope)) return false;
  if (row.subjectKind === "connector-tool") return true;
  if (!files) return false;
  return threadCard(row) ? scope === "thread" && threadOperation(files, row) !== undefined : !files.hasConnectors();
};

export function approvalDesk(options: DeskOptions) {
  const { files, connectors, dataGuard, actions, log, agentId, hours } = options;
  /** Prepared Stage 2 named-approver handoffs keyed by Stage 1 `data-guard` actionId (ADR 0083 D1). */
  const stage2 = new Map<string, Stage2Spec>();
  const stage2Ids = new Set<string>();
  const registerStage2 = (stage1ActionId: string, spec: Stage2Spec): void => { stage2.set(stage1ActionId, spec); };
  /** Strips the Stage 1 suffix so Mastra receives the real `toolCallId` when Stage 1 is denied. */
  const realToolCallId = (toolCallId: string): string =>
    toolCallId.endsWith(DATA_GUARD_STAGE1_SUFFIX) ? toolCallId.slice(0, -DATA_GUARD_STAGE1_SUFFIX.length) : toolCallId;
  /** A connector or data-guard card's event fields: never arguments, a digest or card text. */
  const subjectFields = (row: Pick<ActionRow, "subjectKind" | "toolName"> | undefined): Record<string, unknown> => {
    if (row?.subjectKind === "data-guard") return { subject_kind: "data-guard", tool: row.toolName };
    if (row?.subjectKind !== "connector-tool") return {};
    const tool = connectors?.tool(row.toolName);
    return tool === undefined ? { subject_kind: "connector-tool" } : connectorFields(tool);
  };
  const refused = (event: { roomId: string; replyId: string }, reason: ApprovalReason, row?: Pick<ActionRow, "subjectKind" | "toolName">): ApprovalOutcome => {
    log({ event: "workspace-approval-refused", agentId, roomId: event.roomId, replyId: event.replyId, reason, ...subjectFields(row) });
    if (row !== undefined) noteApproval(row.subjectKind, "refused", 0);
    return { outcome: "refused", reason };
  };
  /** Closes a card for good: no buttons, one plain line, final. */
  const close = async (row: { roomId: string; threadId: string; replyId: string }, text: string, linkHosts: ReadonlySet<string>): Promise<void> => {
    await options.relay({ messageId: row.replyId, roomId: row.roomId, threadId: tmidOf(row), seq: Date.now(), final: true, msg: text, blocks: closedCard(text, linkHosts) }, AbortSignal.timeout(15_000)).catch(() => undefined);
  };

  /**
   * Whether someone may decide this card now: for a file card, the agent's approval policy; for a connector card, its
   * connector's approver policy (connector-gate.ts); either way, and the room's members as they are now.
   */
  const approverNow = async (row: Pick<ActionRow, "subjectKind" | "toolName">, requesterUserId: string, roomId: string, userId: string): Promise<boolean> => {
    if (row.subjectKind === "data-guard") {
      return userId === requesterUserId && await options.presence().check(roomId, userId) === undefined;
    }
    if (row.subjectKind === "connector-tool") {
      const tool = connectors?.tool(row.toolName);
      return tool !== undefined && connectors !== undefined && await connectors.approverNow(tool, requesterUserId, roomId, userId);
    }
    const policy = options.agent().approvalPolicy;
    const named = policy.mode === "asker" ? userId === requesterUserId : policy.approverUserIds.includes(userId);
    return named && await options.presence().check(roomId, userId) === undefined;
  };

  /** Whether the agent's files reach this card's folder now: none for any card while Files is off, the room's only with the room in reach. */
  const reachable = (row: Pick<ActionRow, "targetPath">): boolean => {
    const reach = files?.reach() ?? "none";
    return reach !== "none" && (reach === "room" || !roomCard(row));
  };
  const staleFiles = (row: Pick<ActionRow, "subjectKind" | "subjectKey" | "toolName">): boolean =>
    (row.subjectKind === "command" || (row.subjectKind === "data-guard" && row.toolName === commandTool)) && files !== undefined && !commandFilesMatch(row.subjectKey, files.reach());
  const closeChanged = async (row: ActionRow, linkHosts: ReadonlySet<string>) => {
    const kind = row.subjectKind === "data-guard" ? "data-guard" : "command";
    if (staleFiles(row) && await actions.cancelPendingCommandById(row.actionId, "files-changed", kind)) {
      log({ event: "workspace-approval-cancelled", agentId, roomId: row.roomId, threadId: row.threadId, replyId: row.replyId, actionId: row.actionId, reason: "files-changed" });
      await close(row, "File access changed. Nothing ran. Ask again in a new message.", linkHosts);
    }
  };
  /**
   * Whether this card may still be decided and run: a file card while the agent's files reach its folder, a command card
   * while commands are on for the agent and its room, a connector card while its tool is open under the same
   * definition, carded and on the agent (connector-gate.ts eligible).
   */
  const live = async (row: Pick<ActionRow, "subjectKind" | "toolName" | "subjectKey" | "targetPath" | "roomId" | "requesterUserId">): Promise<boolean> => {
    if (row.subjectKind === "data-guard") {
      if (row.toolName === commandTool) return files !== undefined && commandsOn(files, row.roomId) && !staleFiles(row);
      if (row.toolName.startsWith("browser_")) return files !== undefined && sessionOn(files, row.roomId);
      if (fileTools.includes(row.toolName) || row.toolName === "workspace_post_file") return reachable(row);
      if (isConnectorToolId(row.toolName) && row.subjectKey !== dataGuardSubjectKey(row.toolName)) {
        return await connectors?.eligible(row, { allowFreeRead: true }) !== undefined;
      }
      return dataGuard?.live(row) === true;
    }
    return row.subjectKind === "connector-tool" ? await connectors?.eligible(row) !== undefined
      : row.subjectKind === "browser" ? files !== undefined && sessionOn(files, row.roomId)
      : row.subjectKind === "command" ? files !== undefined && commandsOn(files, row.roomId) && !staleFiles(row) : reachable(row);
  };

  return {
    /** A card the host cancelled because Files or commands were turned off (store.ts cancelPendingFiles, cancelPendingCommands): one plain line, no buttons, final. */
    closeFilesOff: (row: ActionRow, linkHosts: ReadonlySet<string>, reason?: "internet-changed"): Promise<void> => close(row, reason ? internetChangedLine : row.subjectKind === "browser" ? "The browser policy changed, so this request was cancelled." : row.subjectKind === "command" ? commandsOffLine : filesOffLine, linkHosts),

    /** A card expired because the bot left or was removed from its room: one plain line, no buttons, final. */
    closeRoomLeft: (row: ActionRow, linkHosts: ReadonlySet<string>): Promise<void> => close(row, roomRemovedLine(options.agentName()), linkHosts),

    /** A card the start-up sweep closed as interrupted (store.ts sweepInterrupted): one plain line, no buttons, final; a relay failure is dropped. */
    closeInterrupted: (row: ActionRow, linkHosts: ReadonlySet<string>): Promise<void> => close(row, interruptedLine, linkHosts),

    /** A signed click: checked against the row and the policy now, then the asker's resumed turn is queued. */
    async decide(event: ApprovalEvent, linkHosts: ReadonlySet<string>): Promise<ApprovalOutcome> {
      const key: CardKey = { actionId: event.actionId, agentId, roomId: event.roomId, replyId: event.replyId };
      const row = await actions.find(key, hours);
      if (row === undefined) return refused(event, "unknown-approval");
      // Under the `nobody` policy no click can approve, and the card closes for good (ADR 0072 P3).
      if (row.subjectKind === "connector-tool" && connectors?.tool(row.toolName)?.policy.approvers === "nobody" && isPendingOpen(row)) {
        await actions.expire(row.actionId);
        await close(row, nobodyLine, linkHosts);
        return refused(event, "not-approver", row);
      }
      // Files off, the card's folder out of reach, or its connector tool changed or gone: nothing is claimed or queued.
      if (!await live(row)) {
        await closeChanged(row, linkHosts);
        return refused(event, "unknown-approval", row);
      }
      if (!await approverNow(row, row.requesterUserId, event.roomId, event.userId)) return refused(event, "not-approver", row);
      // Expired, whether the hourly sweep marked it already or this click is the first to see it: the card closes.
      if (lapsed(row)) {
        await actions.expire(row.actionId);
        await close(row, expiredLine, linkHosts);
        return refused(event, "approval-expired", row);
      }
      // A card a replay already refused (consumeApproved) stays refused: no click reopens it.
      if (!isPendingOpen(row)) return refused(event, "approval-decided", row);
      const standing = event.decision === "approve-thread" ? "thread" as const : event.decision === "approve-room" ? "room" as const : undefined;
      if (standing !== undefined && !standingAllowed(files, connectors, row, standing)) return refused(event, "approval-once-only", row);
      // Two-stage D1 approval (ADR 0083): Stage 1 captures asker consent on the data-guard card, then hands off
      // to Stage 2 so a named approver still approves under the action's own policy (or advances at once if the asker
      // is also a valid named approver right now).
      if (row.subjectKind === "data-guard" && row.toolCallId.endsWith(DATA_GUARD_STAGE1_SUFFIX) && event.decision !== "deny") {
        const spec = stage2.get(row.actionId);
        if (spec === undefined) {
          await actions.expire(row.actionId);
          await close(row, interruptedLine, linkHosts);
          return refused(event, "unknown-approval", row);
        }
        const consent = await actions.recordDataGuardConsent(key, event.userId, hours);
        if (consent.status === "expired") {
          stage2.delete(row.actionId);
          await close(consent.row, expiredLine, linkHosts);
          return refused(event, "approval-expired", row);
        }
        if (consent.status !== "decided") return refused(event, consent.status === "not-found" ? "unknown-approval" : "approval-decided", row);
        stage2.delete(row.actionId);
        log({ event: "workspace-approval-decided", agentId, roomId: row.roomId, threadId: row.threadId, replyId: row.replyId, actionId: row.actionId, decision: "approved", ...subjectFields(row) });
        const stage2ActionId = await actions.createPending({
          agentId, roomId: row.roomId, threadId: row.threadId, replyId: row.replyId, runId: row.runId,
          toolCallId: spec.realToolCallId, requesterUserId: row.requesterUserId, toolName: row.toolName,
          targetPath: spec.targetPath, argsSha256: spec.argsSha256, subjectKind: spec.subjectKind,
          ...(spec.subjectKey === undefined ? {} : { subjectKey: spec.subjectKey }),
          ...(spec.bytes === undefined ? {} : { bytes: spec.bytes }),
          ...(spec.contentSha256 === undefined ? {} : { contentSha256: spec.contentSha256 }),
          ...(spec.commandLine === undefined ? {} : { command: { commandLine: spec.commandLine } }),
        }, "once");
        stage2Ids.add(stage2ActionId);
        if (await spec.policyApproverNow(event.userId)) {
          const resume = { actionId: stage2ActionId, replyId: row.replyId, approverUserId: event.userId, approved: true };
          return options.presence().resume({ nonce: event.nonce, resume, roomId: row.roomId, threadId: row.threadId, tmid: tmidOf(row), userId: row.requesterUserId, username: event.username });
        }
        const rendered = spec.renderCard(stage2ActionId, []);
        await options.relay({ messageId: row.replyId, roomId: row.roomId, threadId: tmidOf(row), seq: Date.now(), final: false, msg: rendered.msg, blocks: rendered.blocks }, AbortSignal.timeout(15_000));
        log({ event: "workspace-approval-requested", agentId, roomId: row.roomId, threadId: row.threadId, replyId: row.replyId, actionId: stage2ActionId, ...spec.logFields });
        return { outcome: "accepted" };
      }
      if (stage2Ids.has(row.actionId) && event.decision !== "deny" && !await actions.hasDataGuardConsent(agentId, row.runId, row.toolCallId, row.argsSha256, row.requesterUserId)) {
        return refused(event, "unknown-approval", row);
      }
      const policy = options.agent().approvalPolicy;
      const asker = row.subjectKind === "data-guard" || (row.subjectKind !== "connector-tool" && policy.mode === "asker") ? event.username : (await options.transport.userInfo(row.requesterUserId).catch(() => undefined))?.username ?? event.username;
      const resume = { actionId: row.actionId, replyId: row.replyId, approverUserId: event.userId, approved: event.decision !== "deny", standing };
      return options.presence().resume({ nonce: event.nonce, resume, roomId: row.roomId, threadId: row.threadId, tmid: tmidOf(row), userId: row.requesterUserId, username: asker });
    },

    /**
     * One turn's approvals for run.ts: the card when its run pauses, and, for a resumed turn, the decision claimed
     * once now, or undefined when the card was decided or expired meanwhile (the turn then ends without a run).
     */
    async forTurn(turn: Turn, sink: () => TurnSink, linkHosts: ReadonlySet<string>): Promise<{ approvals: Approvals; runId?: string } | undefined> {
      const { question } = turn;
      // The Files switch as this turn found it: a change since, even off and on again, voids its card and its rule.
      const startFilesEpoch = options.filesEpoch(), startPolicyEpoch = options.policyEpoch();
      const closeNow = async (text: string): Promise<void> => {
        const wrote = await sink().paused(() => ({ msg: text, blocks: closedCard(text, linkHosts), final: true }));
        if (wrote !== "ok") await close({ roomId: question.roomId, threadId: question.threadId, replyId: question.replyId }, text, linkHosts);
      };
      // The card a paused run posts (paused-cards.ts): the Files switch and the policy as this turn found them, read again after every await.
      const paused: Approvals["paused"] = async (requests, memory) => {
        const request = requests[0];
        if (request === undefined) return;
        const ctx: PauseContext = {
          agentId, hours, appId: options.appId, actions, files, connectors, dataGuard, question, agent: () => options.agent(), agentName: () => options.agentName(), sink, linkHosts, log, closeNow,
          filesInvalid: (targetPath) => files === undefined || options.filesEpoch() !== startFilesEpoch || files.reach() === "none" || (targetPath !== undefined && !reachable({ targetPath })),
          policyChanged: () => options.policyEpoch() !== startPolicyEpoch || options.filesEpoch() !== startFilesEpoch,
          workspaceApproverNow: (userId) => approverNow({ subjectKind: "file", toolName: "" }, question.user.id, question.roomId, userId),
          registerStage2,
        };
        if (isConnectorToolId(request.toolName)) {
          if (dataGuard !== undefined) {
            if (!await pausedConnector(ctx, request, memory, true)) await pausedDataGuard(ctx, request, memory);
          } else {
            await pausedConnector(ctx, request, memory);
          }
        } else if (request.toolName.startsWith("browser_")) await pausedBrowser(ctx, request, memory);
        else if (request.toolName === commandTool) await pausedCommand(ctx, request, memory);
        else if (fileTools.includes(request.toolName) || request.toolName === "workspace_post_file") await pausedFile(ctx, request, memory);
        else await pausedDataGuard(ctx, request, memory);
      };
      const resume = turn.resume;
      if (resume === undefined) return { approvals: { paused } };
      const key: CardKey = { actionId: resume.actionId, agentId, roomId: question.roomId, replyId: resume.replyId };
      // The policy or the room may have changed while the turn waited: the click is checked again before it is claimed.
      const epoch = options.policyEpoch();
      const stale = (): boolean => options.presence().state.stopped || options.policyEpoch() !== epoch;
      // Files unticked, or switched off and on again, while the turn waited: the rule it would write ends as tool-changed.
      const filesChanged = (row: ActionRow): boolean => row.subjectKind === "file"
        ? !reachable(row) || options.filesEpoch() !== startFilesEpoch
        : row.subjectKind === "command" && (staleFiles(row) || options.filesEpoch() !== startFilesEpoch);
      // Files may have been turned off, the room's folder taken out of reach, or a connector tool changed, while the
      // click waited: checked before the card is claimed, so nothing runs.
      const waiting = await actions.find(key, hours);
      if (waiting === undefined || !await live(waiting)) {
        if (waiting) await closeChanged(waiting, linkHosts);
        refused(key, "unknown-approval", waiting);
        return undefined;
      }
      if (!await approverNow(waiting, question.user.id, question.roomId, resume.approverUserId)) { refused(key, "not-approver", waiting); return undefined; }
      if (waiting.subjectKind === "data-guard" && waiting.toolCallId.endsWith(DATA_GUARD_STAGE1_SUFFIX) && resume.approved) {
        refused(key, "unknown-approval", waiting);
        return undefined;
      }
      if (stage2Ids.has(waiting.actionId) && resume.approved && !await actions.hasDataGuardConsent(agentId, waiting.runId, waiting.toolCallId, waiting.argsSha256, waiting.requesterUserId)) {
        refused(key, "unknown-approval", waiting);
        return undefined;
      }
      const decided = await actions.decide(key, resume.approved ? "approved" : "denied", resume.approverUserId, hours);
      if (decided.status === "expired") await close(decided.row, expiredLine, linkHosts);
      if (decided.status !== "decided") { refused(key, decided.status === "expired" ? "approval-expired" : decided.status === "not-found" ? "unknown-approval" : "approval-decided", waiting); return undefined; }
      if (waiting.subjectKind === "data-guard" && waiting.toolCallId.endsWith(DATA_GUARD_STAGE1_SUFFIX)) stage2.delete(waiting.actionId);
      stage2Ids.delete(waiting.actionId);
      log({ event: "workspace-approval-decided", agentId, roomId: question.roomId, threadId: question.threadId, replyId: resume.replyId, actionId: resume.actionId, decision: resume.approved ? "approved" : "denied", ...subjectFields(waiting) });
      // Claimed once above, by an approver checked twice: only then, and only within what the card offered and its
      // subject allows now, the standing approval of the subject's own kind.
      const row = decided.row;
      const rule = subjectFor(row, connectors).standing(row);
      const standing = resume.standing;
      if (resume.approved && standing !== undefined && rule !== undefined && !filesChanged(row) && standingAllowed(files, connectors, row, standing)) {
        const subjectKey = threadCard(row) ? connectorThreadKey(row.toolName) : rule.subjectKey ?? row.subjectKey;
        const standingApprovalId = await actions.createStanding({ agentId, roomId: row.roomId, threadId: row.threadId, requesterUserId: row.requesterUserId, approverUserId: resume.approverUserId, scope: standing, kind: rule.kind, subjectKey, registrationId: rule.registrationId }, hours);
        log({ event: "workspace-standing-approved", agentId, roomId: row.roomId, threadId: row.threadId, actionId: row.actionId, standingApprovalId, scope: resume.standing, ...subjectFields(row) });
        // A reload that dropped the approver after the check above may have pruned before this rule existed, and named
        // them again since. A stopped presence skips reloads and keeps its old policy, so its epoch proves nothing. The
        // rule ends as 'approver-dropped' (the card's call still runs once) if the presence stopped or the policy changed
        // at all, before or during the check below, or if that approver or room-access check fails or throws. A reload
        // after this check prunes the committed rule (host.ts).
        // Files unticked meanwhile ends it the same way, as 'tool-changed': the host's own withdrawal may have run before
        // this rule existed. A connector or command card's rule ends as 'tool-changed' when its tool or commands changed
        // meanwhile, and a file or command rule ends as 'policy-changed' when a connector attached meanwhile.
        const toolGone = async (): Promise<boolean> => filesChanged(row) || (row.subjectKind !== "file" && !await live(row));
        const policyChanged = (): boolean => row.subjectKind !== "connector-tool" && !standingAllowed(files, connectors, row, standing);
        const reason = await toolGone() ? "tool-changed" as const
          : policyChanged() ? "policy-changed" as const
          : stale() || !await approverNow(row, row.requesterUserId, row.roomId, resume.approverUserId).catch(() => false) || stale() ? "approver-dropped" as const
          : await toolGone() ? "tool-changed" as const
          : policyChanged() ? "policy-changed" as const : undefined;
        if (reason !== undefined) {
          try {
            const one = await actions.withdrawStandingById(standingApprovalId, reason);
            if (one !== undefined) log({ event: "workspace-standing-withdrawn", agentId, roomId: one.roomId, ...(one.threadId === undefined ? {} : { threadId: one.threadId }), standingApprovalId, scope: one.scope, ...(one.kind === "room-save" ? {} : { kind: one.kind }), reason, ...subjectFields(row) });
          } catch (error) {
            log({ event: "workspace-standing-withdraw-failed", agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" });
          }
        }
      }
      return { approvals: { paused, resume: { toolCallId: realToolCallId(decided.row.toolCallId), approved: resume.approved } }, runId: decided.row.runId };
    },
  };
}

export type ApprovalDesk = ReturnType<typeof approvalDesk>;
