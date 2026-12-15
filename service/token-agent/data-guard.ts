import { createHash } from "node:crypto";
import { canonical as canonicalJson } from "../connections/listing.ts";
import { classifyError } from "../failures.ts";
import { checkJson } from "../secrets/handoff.ts";
import { roomKey, threadKey } from "../workspace/paths.ts";
import type { ActionRow, WorkspaceActionStore } from "../workspace/store.ts";
import { ApprovalReplayRefused } from "../workspace/workspace.ts";
import { renderArguments } from "./approval-blocks.ts";
import { type TurnTaint, type TurnTaintSnapshot, turnScope } from "./authority.ts";
import { type CallScope, capturedCap, captureQueue, scopeOf } from "./connector-gate.ts";
import { noteApproval, noteCapturesEvicted } from "./metrics.ts";
import { tokenMemoryThread } from "./presence.ts";
import { identifier, type Queryable } from "./state.ts";

// Per-answer data guard and cross-turn taint tracking (ADR 0083).
//
// Reading from a credentialed connector (personal sign-in or shared credential)
// taints the active answer and, when conversation memory is enabled, its memory
// thread. Delivering a tainted answer records room/thread chat taint; writing a
// working file from a tainted answer persists folder taint before bytes land.
// Reading tainted memory, working files, Rocket.Chat messages/attachments,
// mounted command folders, persisted browser sessions, or lessons taints the
// reading answer before any result is released.
//
// `currentAnswerTaint`, `isAnswerTainted` and `taintCurrentAnswer` are the
// narrow cross-turn surface that ADR 0084 (`agent-lessons`) and other stores
// call to stamp or propagate taint.

export type TaintScopeKind = "run" | "thread" | "thread-files" | "room-files" | "chat-message";

export interface TaintRecord {
  readonly sources: readonly string[];
  readonly personal: boolean;
}

export interface TaintStore {
  init(): Promise<void>;
  get(scopeKind: TaintScopeKind, agentId: string, scopeId: string): Promise<TaintRecord | undefined>;
  getAny(scopeKind: TaintScopeKind, scopeIds: readonly string[]): Promise<readonly TaintRecord[]>;
  record(scopeKind: TaintScopeKind, agentId: string, scopeId: string, sources: readonly string[], personal: boolean): Promise<void>;
  deleteScope(scopeKind: TaintScopeKind, agentId: string, scopeId: string): Promise<void>;
}

const untaintedSnapshot: AnswerTaintSnapshot = Object.freeze({
  tainted: false,
  sources: Object.freeze([]),
  personal: false,
  fromMemory: false,
  fromFiles: false,
  fromChat: false,
});

export type AnswerTaintSnapshot = TurnTaintSnapshot;

const scopeKindsSql = "('run', 'thread', 'thread-files', 'room-files', 'chat-message')";

const parseTaintRow = (row: Record<string, unknown> | undefined): TaintRecord | undefined => {
  if (row === undefined) return undefined;
  const raw = Array.isArray(row["sources"]) ? row["sources"].filter((v): v is string => typeof v === "string" && v !== "") : [];
  return raw.length === 0 ? undefined : { sources: Object.freeze([...new Set(raw)].sort()), personal: row["personal"] === true };
};

/** Durable per-run, per-thread, per-folder and per-message taint table in the token host's schema. */
export function postgresTaintStore(db: Queryable, schema: string): TaintStore {
  const s = identifier(schema);
  const table = `${s}.token_agent_taint`;
  return {
    async init(): Promise<void> {
      await db.query(`create table if not exists ${table} (
        scope_kind text not null constraint token_agent_taint_scope_kind_check check (scope_kind in ${scopeKindsSql}),
        agent_id text not null,
        scope_id text not null,
        sources text[] not null,
        personal boolean not null default false,
        updated_at timestamptz not null default now(),
        primary key (scope_kind, agent_id, scope_id))`);
      await db.query(`create index if not exists token_agent_taint_updated_idx on ${table} (updated_at)`);
      await db.query(`create index if not exists token_agent_taint_scope_idx on ${table} (scope_kind, scope_id)`);
    },
    async get(scopeKind, agentId, scopeId): Promise<TaintRecord | undefined> {
      const { rows } = await db.query(
        `select sources, personal from ${table} where scope_kind = $1 and agent_id = $2 and scope_id = $3`,
        [scopeKind, agentId, scopeId],
      );
      return parseTaintRow(rows[0]);
    },
    async getAny(scopeKind, scopeIds): Promise<readonly TaintRecord[]> {
      const ids = [...new Set(scopeIds.filter((v) => v !== ""))];
      if (ids.length === 0) return [];
      const { rows } = await db.query(
        `select sources, personal from ${table} where scope_kind = $1 and scope_id = any($2::text[])`,
        [scopeKind, ids],
      );
      return rows.map((row) => parseTaintRow(row)).filter((row): row is TaintRecord => row !== undefined);
    },
    async record(scopeKind, agentId, scopeId, sources, personal): Promise<void> {
      const clean = [...new Set(sources.filter((v) => v !== ""))].sort();
      if (clean.length === 0) return;
      await db.query(
        `insert into ${table} (scope_kind, agent_id, scope_id, sources, personal, updated_at)
         values ($1, $2, $3, $4::text[], $5, now())
         on conflict (scope_kind, agent_id, scope_id) do update
         set sources = (select array_agg(distinct s order by s) from unnest(${table}.sources || excluded.sources) as s),
             personal = ${table}.personal or excluded.personal,
             updated_at = now()`,
        [scopeKind, agentId, scopeId, clean, personal],
      );
    },
    async deleteScope(scopeKind, agentId, scopeId): Promise<void> {
      await db.query(
        `delete from ${table} where scope_kind = $1 and agent_id = $2 and scope_id = $3`,
        [scopeKind, agentId, scopeId],
      );
    },
  };
}

/** Stable `thread-files` scope id shared between file hooks and the workspace folder sweeper. */
export const threadFilesTaintId = (roomId: string, threadId: string): string => `${roomKey(roomId)}/${threadKey(roomId, threadId)}`;

function makeTurnTaint(input: {
  store: TaintStore;
  agentId: string;
  roomId: string;
  threadId: string;
  replyId?: string | undefined;
  runId: string;
  memoryEnabled: boolean;
  initial?: { sources: readonly string[]; personal: boolean; fromMemory: boolean; fromFiles: boolean; fromChat: boolean };
}): TurnTaint {
  const memoryThread = tokenMemoryThread(input.agentId, input.threadId);
  const sources = new Set<string>(input.initial?.sources ?? []);
  let personal = input.initial?.personal ?? false;
  let fromMemory = input.initial?.fromMemory ?? false;
  let fromFiles = input.initial?.fromFiles ?? false;
  let fromChat = input.initial?.fromChat ?? false;
  const snapshot = (): AnswerTaintSnapshot => sources.size === 0 ? untaintedSnapshot : Object.freeze({
    tainted: true,
    sources: Object.freeze([...sources].sort()),
    personal,
    fromMemory,
    fromFiles,
    fromChat,
  });
  return {
    runId: input.runId,
    agentId: input.agentId,
    roomId: input.roomId,
    threadId: input.threadId,
    memoryEnabled: input.memoryEnabled,
    snapshot,
    async mark(added, options) {
      const clean = added.filter((s) => s !== "");
      if (clean.length === 0) return;
      const nextPersonal = personal || options?.personal === true;
      const merged = [...new Set([...sources, ...clean])].sort();
      await input.store.record("run", input.agentId, input.runId, merged, nextPersonal);
      if (input.replyId !== undefined && input.replyId !== "") {
        await input.store.record("chat-message", input.agentId, `${input.roomId}:${input.replyId}`, merged, nextPersonal);
      }
      if (input.memoryEnabled && options?.persistThread !== false) {
        await input.store.record("thread", input.agentId, memoryThread, merged, nextPersonal);
      }
      for (const s of clean) sources.add(s);
      personal = nextPersonal;
      if (options?.fromMemory === true) fromMemory = true;
      if (options?.fromFiles === true) fromFiles = true;
      if (options?.fromChat === true) fromChat = true;
    },
    isCrossConnector(connector: string): boolean {
      for (const s of sources) if (s !== connector) return true;
      return false;
    },
  };
}

/**
 * Loads durable run taint (on resume) and thread taint (when conversation memory is enabled)
 * for one answer leg and attaches the handle to `turnScope`. Fails closed on store errors.
 */
export async function initTurnTaint(input: {
  store: TaintStore;
  agentId: string;
  roomId: string;
  threadId: string;
  replyId?: string | undefined;
  runId: string;
  memoryEnabled: boolean;
  resuming: boolean;
}): Promise<TurnTaint> {
  const memoryThread = tokenMemoryThread(input.agentId, input.threadId);
  const sources = new Set<string>();
  let personal = false;
  let fromMemory = false;
  if (input.resuming) {
    const runRow = await input.store.get("run", input.agentId, input.runId);
    if (runRow !== undefined) {
      for (const s of runRow.sources) sources.add(s);
      personal = runRow.personal;
    }
  }
  if (input.memoryEnabled) {
    const threadRow = await input.store.get("thread", input.agentId, memoryThread);
    if (threadRow !== undefined) {
      for (const s of threadRow.sources) sources.add(s);
      personal = personal || threadRow.personal;
      fromMemory = true;
    }
  }
  if (sources.size > 0) {
    if (!input.resuming) await input.store.record("run", input.agentId, input.runId, [...sources], personal);
    if (input.replyId !== undefined && input.replyId !== "") {
      await input.store.record("chat-message", input.agentId, `${input.roomId}:${input.replyId}`, [...sources], personal);
    }
  }
  const handle = makeTurnTaint({
    ...input,
    initial: { sources: [...sources], personal, fromMemory, fromFiles: false, fromChat: false },
  });
  const scope = turnScope.getStore();
  if (scope === undefined) throw new Error("taint-state-missing");
  scope.taint = handle;
  return handle;
}

function requireTurnTaint(): TurnTaint {
  const taint = turnScope.getStore()?.taint;
  if (taint === undefined) throw new Error("taint-state-missing");
  return taint;
}

/** Reads the active answer's taint snapshot from `turnScope`; untainted when outside an answer. */
export function currentAnswerTaint(): AnswerTaintSnapshot {
  return turnScope.getStore()?.taint?.snapshot() ?? untaintedSnapshot;
}

/** Whether the active answer has read credentialed connector data (directly or via memory, files, chat, or lessons). */
export function isAnswerTainted(): boolean {
  return currentAnswerTaint().tainted;
}

/**
 * Marks the active answer tainted with `source` (persisting to `token_agent_taint` before returning).
 * Throws when no active answer taint handle exists (fail-closed, no production fallback).
 * Used by cross-turn stores such as agent lessons (ADR 0084) when recalling tainted knowledge.
 */
export async function taintCurrentAnswer(
  source: string,
  options?: { readonly personal?: boolean; readonly fromMemory?: boolean; readonly fromFiles?: boolean; readonly fromChat?: boolean },
): Promise<void> {
  if (source === "") return;
  await requireTurnTaint().mark([source], options);
}

export interface DataGuardContext {
  readonly agentId: string;
  readonly roomId: string;
  readonly threadId: string;
  readonly requesterUserId: string;
}

/** Canonical arguments SHA-256 bound to tool, agent, room, thread, and asker, using the shared canonical JSON encoder. */
export function dataGuardArgsSha256(toolName: string, args: unknown, context: DataGuardContext): string {
  return createHash("sha256")
    .update(canonicalJson(["data-guard", toolName, context.agentId, context.roomId, context.threadId, context.requesterUserId, args ?? {}]))
    .digest("hex");
}

export const dataGuardSubjectKey = (toolName: string): string => `data-guard:${toolName}`;

export interface DataGuardCardIntent {
  readonly args: unknown;
  readonly argsSha256: string;
  readonly sources: readonly string[];
  readonly recalled: boolean;
  readonly connector?: string | undefined;
}

type CapturedGuard =
  | { readonly kind: "card"; readonly intent: DataGuardCardIntent }
  | { readonly kind: "refused"; readonly code: string };

const guardRefusalLines: Readonly<Record<string, string>> = {
  "too-large-to-show": "This call's arguments are too large to show on an approval card, so it was not called. Ask for a smaller request.",
  "content-withheld": "This call's arguments carry a credential, so it was not called. Never put a credential in a tool call.",
  "approval-unavailable": "This answer read data from a connected account, and approval cards are not available here to confirm sending data outside. Answer without calling this tool.",
  "approval-check-failed": "This call could not be checked for approval, so it was not called. Answer without it.",
};
const guardLine = (code: string): { error: string } => ({
  error: guardRefusalLines[code] ?? "This call requires your approval before sending data outside, so it was not called.",
});

export interface RocketChatReadInfo {
  readonly roomId: string;
  readonly messageIds: readonly string[];
}

/** Narrow outbound tool gate interface passed into `service/tools/index.ts` and `service/connections/runtime-tools.ts`. */
export interface OutboundDataGuard {
  registerNormalizer?(toolName: string, normalize: (input: unknown) => unknown): void;
  require(toolName: string, input: unknown, requestContext: unknown, connector?: string): Promise<boolean>;
  before(toolName: string, input: unknown, requestContext: unknown, connector?: string): Promise<{ proceed: false; output: { error: string }; code: string } | undefined>;
  attempt(toolName: string, input: unknown, context: unknown, connector?: string): Promise<
    | { readonly actionId?: string | undefined; readonly fact?: "approved-by-click" | undefined; finish(outcome: "ok" | "error"): Promise<void> }
    | { readonly refused: { error: string }; readonly code: string }
  >;
  isCrossConnector(connector: string): boolean;
  recordConnectorRead(connector: string, mode: "personal" | "shared"): Promise<void>;
  onRocketChatRead(info: RocketChatReadInfo): Promise<void>;
}

export interface DataGuardOptions {
  readonly agentId: string;
  readonly store: TaintStore;
  readonly actions?: WorkspaceActionStore | undefined;
  readonly cardMaxBytes: number;
  readonly cardsAvailable: () => boolean;
  readonly listed: (toolName: string) => boolean;
  readonly labelOf: (toolName: string) => string;
  readonly log: (line: Record<string, unknown>) => void;
}

export function createDataGuard(options: DataGuardOptions) {
  const { agentId, store, actions, cardMaxBytes, log } = options;
  const normalizers = new Map<string, (input: unknown) => unknown>();
  const normalize = (toolName: string, input: unknown): unknown => {
    const fn = normalizers.get(toolName);
    return (fn ? fn(input) : input) ?? {};
  };
  const evicted = (lost: number): void => { log({ event: "connector-capture-evicted", agentId, lost }); noteCapturesEvicted(lost); };
  const captured = captureQueue<CapturedGuard>(capturedCap, evicted);
  const carded = captureQueue<DataGuardCardIntent>(capturedCap, evicted);
  const keyOf = (runId: string, toolName: string, digest: string): string => `${runId}\0${toolName}\0${digest}`;
  const contextOf = (scope: CallScope): DataGuardContext => ({
    agentId, roomId: scope.roomId, threadId: scope.threadId, requesterUserId: scope.userId,
  });
  const prepare = (toolName: string, input: unknown, scope: CallScope) => {
    const args = normalize(toolName, input);
    const digest = dataGuardArgsSha256(toolName, args, contextOf(scope));
    return { args, digest, key: keyOf(scope.runId, toolName, digest) };
  };

  const needsGuard = (connector?: string): AnswerTaintSnapshot | undefined => {
    const taint = turnScope.getStore()?.taint;
    if (taint === undefined) return undefined;
    const snap = taint.snapshot();
    if (!snap.tainted) return undefined;
    if (connector !== undefined && !taint.isCrossConnector(connector)) return undefined;
    return snap;
  };

  const refusedEvent = (scope: CallScope, toolName: string, reason: string): void => {
    log({ event: "workspace-approval-refused", agentId, roomId: scope.roomId, replyId: scope.replyId, reason, subject_kind: "data-guard", tool: toolName });
    noteApproval("data-guard", "refused", 0);
  };

  const isCrossConnector = (connector: string): boolean => turnScope.getStore()?.taint?.isCrossConnector(connector) === true;

  const recordConnectorRead = async (connector: string, mode: "personal" | "shared"): Promise<void> => {
    await requireTurnTaint().mark([connector], { personal: mode === "personal" });
  };

  const recordDelivery = async (where: { roomId: string; messageId: string }): Promise<void> => {
    if (where.messageId === "") return;
    const snap = requireTurnTaint().snapshot();
    if (!snap.tainted) return;
    await store.record("chat-message", agentId, `${where.roomId}:${where.messageId}`, snap.sources, snap.personal);
  };

  const onRocketChatRead = async (info: RocketChatReadInfo): Promise<void> => {
    const taint = requireTurnTaint();
    const keys = info.messageIds.filter((id) => id !== "").map((id) => `${info.roomId}:${id}`);
    if (keys.length === 0) return;
    const rows = await store.getAny("chat-message", keys);
    if (rows.length === 0) return;
    const sources = [...new Set(rows.flatMap((row) => row.sources))];
    const personal = rows.some((row) => row.personal);
    if (sources.length > 0) await taint.mark(sources, { personal, fromChat: true });
  };

  const outbound: OutboundDataGuard = {
    registerNormalizer(toolName, fn) { normalizers.set(toolName, fn); },
    isCrossConnector,
    recordConnectorRead,
    onRocketChatRead,

    require(toolName, input, requestContext, connector) {
      const snap = needsGuard(connector);
      if (snap === undefined) return Promise.resolve(false);
      const scope = scopeOf(requestContext);
      if (scope === undefined) return Promise.resolve(true);
      let key: string | undefined;
      try {
        const prepared = prepare(toolName, input, scope);
        key = prepared.key;
        const refuse = (code: string): boolean => { captured.put(prepared.key, { kind: "refused", code }); return true; };
        try { checkJson(JSON.stringify([prepared.args])); } catch { return Promise.resolve(refuse("content-withheld")); }
        if (Buffer.byteLength(renderArguments(prepared.args)) > cardMaxBytes) return Promise.resolve(refuse("too-large-to-show"));
        if (actions === undefined || !options.cardsAvailable()) return Promise.resolve(refuse("approval-unavailable"));
        captured.put(prepared.key, {
          kind: "card",
          intent: {
            args: prepared.args,
            argsSha256: prepared.digest,
            sources: snap.sources,
            recalled: snap.fromMemory || snap.fromFiles || snap.fromChat === true,
            ...(connector !== undefined && { connector }),
          },
        });
        return Promise.resolve(true);
      } catch (error) {
        log({ event: "workspace-approval-check-failed", agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" });
        if (key !== undefined) captured.put(key, { kind: "refused", code: "approval-check-failed" });
        return Promise.resolve(true);
      }
    },

    before(toolName, input, requestContext) {
      const scope = scopeOf(requestContext);
      const prepared = scope === undefined ? undefined : prepare(toolName, input, scope);
      const one = prepared === undefined ? undefined : captured.take(prepared.key);
      if (one?.kind === "card" && prepared !== undefined) {
        carded.put(prepared.key, one.intent);
        return Promise.resolve(undefined);
      }
      const code = one?.kind === "refused" ? one.code : "replay-refused";
      if (scope !== undefined) refusedEvent(scope, toolName, code);
      return Promise.resolve({ proceed: false as const, output: guardLine(code), code });
    },

    async attempt(toolName, input, context, connector) {
      const snap = needsGuard(connector);
      if (snap === undefined) return { finish: () => Promise.resolve() };
      const ctx = context as { requestContext?: unknown; agent?: { toolCallId?: string } } | undefined;
      const scope = scopeOf(ctx?.requestContext);
      const toolCallId = ctx?.agent?.toolCallId;
      if (actions === undefined || !options.cardsAvailable()) {
        if (scope !== undefined) refusedEvent(scope, toolName, "approval-unavailable");
        return { refused: guardLine("approval-unavailable"), code: "approval-unavailable" };
      }
      if (scope === undefined || toolCallId === undefined) {
        if (scope !== undefined) refusedEvent(scope, toolName, "replay-refused");
        throw new ApprovalReplayRefused();
      }
      const prepared = prepare(toolName, input, scope);
      // Clear any duplicate capture Mastra's resume preflight put in the queue.
      captured.take(prepared.key);
      const consumed = await actions.consumeApproved(agentId, scope.runId, toolCallId, prepared.digest);
      if (consumed.status !== "approved") {
        refusedEvent(scope, toolName, "replay-refused");
        throw new ApprovalReplayRefused();
      }
      return {
        actionId: consumed.actionId,
        fact: "approved-by-click" as const,
        finish: (outcome: "ok" | "error") => actions.finish(consumed.actionId, outcome),
      };
    },
  };

  const fileScope = (where: { roomId: string; threadId: string }, isRoom: boolean): { kind: TaintScopeKind; id: string } =>
    isRoom ? { kind: "room-files", id: where.roomId } : { kind: "thread-files", id: threadFilesTaintId(where.roomId, where.threadId) };

  const recordFileWrite = async (where: { roomId: string; threadId: string }, isRoom: boolean): Promise<void> => {
    const snap = requireTurnTaint().snapshot();
    if (!snap.tainted) return;
    const target = fileScope(where, isRoom);
    await store.record(target.kind, agentId, target.id, snap.sources, snap.personal);
  };

  const onFileRead = async (where: { roomId: string; threadId: string }, isRoom: boolean): Promise<TaintRecord | undefined> => {
    const taint = requireTurnTaint();
    const target = fileScope(where, isRoom);
    const row = await store.get(target.kind, agentId, target.id);
    if (row === undefined) return undefined;
    await taint.mark(row.sources, { personal: row.personal, fromFiles: true });
    return row;
  };

  const markFromRecord = async (record: TaintRecord, from: { fromFiles?: boolean; fromChat?: boolean } = {}): Promise<void> => {
    if (record.sources.length === 0) return;
    await requireTurnTaint().mark(record.sources, { personal: record.personal, ...from });
  };

  return {
    outbound,
    cardMaxBytes,
    isCrossConnector,
    recordConnectorRead,
    recordDelivery,
    onRocketChatRead,
    recordFileWrite,
    onFileRead,
    markFromRecord,
    /** Consumes the preflight card intent once when posting a `data-guard` card in `paused-cards.ts`. */
    cardIntent(runId: string, toolName: string, args: unknown, context: DataGuardContext): DataGuardCardIntent | undefined {
      const digest = dataGuardArgsSha256(toolName, normalize(toolName, args), context);
      return carded.take(keyOf(runId, toolName, digest));
    },
    labelOf: options.labelOf,
    /** Whether a `data-guard` card's built-in tool is still listed on this agent now. */
    live(row: Pick<ActionRow, "toolName" | "subjectKey">): boolean {
      return row.subjectKey === dataGuardSubjectKey(row.toolName) && options.listed(row.toolName);
    },
  };
}

export type DataGuard = ReturnType<typeof createDataGuard>;
