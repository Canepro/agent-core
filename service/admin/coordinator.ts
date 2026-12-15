import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { classifyError } from "../failures.ts";
import type { Queryable } from "../token-agent/state.ts";
import { type Ceilings, ceilingKinds, type ChangeClass, classify, type DocumentKind, meet, narrows, NOTHING, reading, retentionRefusal, withinCeiling } from "./narrowing.ts";
import { type AdminStore, type AuditEvent, type AuditTarget, commitEntry, type ConfigNamespace, type ConfigSource, deleteEntry, insertAudit, putEntry, readEntry, type UpdatedBy } from "./store.ts";

// The admin-change coordinator (ADR 0079, design section 3): one serialized queue per installation that owns every
// settings change, whoever makes it: an admin API write, a file reconcile (SIGHUP, /reload, a locked file), or a page
// or routes document update. ADR 0050's owner lock keeps it to one process. Each change runs four steps:
//
//   1. Prepare: build the next document from the published one (the last good one during a hold; a builder's
//      refusal commits nothing, audited when it says so), run the document's own parsers and refusals, classify it
//      with the single `narrows` definition (narrowing.ts) and refuse a mixed API step. Agent PATCH and model
//      selection can submit separate steps to changeSequence, narrowing first. Check Class 2 admission and
//      ceilings in the queue for each step, and refuse a widening write to a held document.
//   2. Commit: one fenced transaction replaces the row only where it still has the revision Prepare read, with its
//      audit row; a row another writer moved answers `409 revision-conflict` and nothing is lost.
//   3. Publish: an immutable snapshot with a generation number goes to the document's applier.
//   4. Mark good: a fenced write records `<key>@good` as `{revision, payload}`.
//
// A publish that is refused or throws holds that one document: `<key>@held` records `{revision, reason}` (audited), the
// last good snapshot is published again, and if that fails too the document is stopped (`onStop`, and `health()` says
// so, which /healthz answers with 503). A failed revision that only narrows the good one is never undone by the wider
// good one (decision 618): the document stops instead, until the operator resolves it or a later publish succeeds.
// A failed revision that both narrows and widens (a file change) keeps its narrowing part: the meet of the good and
// the failed revision (narrowing.ts) is published and becomes the good one, the rest stays held, and the document
// stops if even that cannot be published (decision 622). The compensation runs whatever happens to the hold record: a database that
// fails while recording it still leaves the good revision running or the document stopped, never partial settings.
// While held, widening API writes to it get `409 admin-change-held`; a narrowing write goes through, from the good
// one, supersedes the held revision (audited) and clears the hold. The operator resolves a hold with `resolve`.
// On restart each document loads `@good`; a newer row that only narrows it is published and kept (a committed
// "actions off" survives a crash), and any other newer row loads `@good` and holds as `publish-interrupted`. A row
// another writer moved past a hold is treated the same way, so the hold always names the row the operator resolves.
//
// Running answers keep the settings they started with. Each answer reads its settings through an AnswerView, which
// keeps one restriction per document: the meet (narrowing.ts) of the document at the answer's start and every snapshot
// published since, updated as each one is published. Something is allowed only when the restriction allows it, so a
// widening change waits for the next answer, and a narrowing one (or the narrowing part of a file change) applies at the
// next tool call or model step. The restriction never grows past what the answer started with, however many snapshots
// are published.

export type HoldReason = "publish-refused" | "publish-threw" | "publish-interrupted" | "good-republish-failed";

/** What a document's applier is handed: frozen, with the installation's generation number. */
export interface Published {
  readonly generation: number;
  readonly document: string;
  readonly revision: number;
  readonly payload: unknown;
  /** The change's audit action, or `recover` at start and `republish-good` or `republish-meet` for a hold's compensation. */
  readonly action: string;
  /** What the change's caller handed over for its applier (ChangeRequest.context); never stored. */
  readonly context?: unknown;
  /**
   * True only when the coordinator itself puts a good revision back (a hold's compensation, start, keep-good); set by
   * the coordinator alone, never from a caller's input, so an applier may skip an order check (the routes version) for it.
   */
  readonly restoresGood: boolean;
}

export type PublishOutcome = { readonly outcome: "applied" } | { readonly outcome: "refused"; readonly code: string };

export type Prepared = { readonly ok: true; readonly payload: unknown } | { readonly ok: false; readonly code: string; readonly fields?: readonly string[] };

/** One settings document: where it is stored, how it is checked, and the applier that puts it into the runtime. */
export interface DocumentSpec {
  /** The lock name (design section 4): `host.budgets`, `connectors`, `tools.web_search`, `agent_override:<id>`, ... */
  readonly name: string;
  readonly kind: DocumentKind;
  readonly namespace: ConfigNamespace;
  readonly key: string;
  /** The existing parsers and pure refusals for this document; never reads or writes anything. */
  readonly prepare: (payload: unknown) => Prepared;
  /** Puts a snapshot into the runtime; a refusal (a fixed code) leaves the runtime as it was, a throw may not. */
  readonly publish: (snapshot: Published) => Promise<PublishOutcome>;
  /**
   * The document's own admission of a prepared change, inside the queue and before anything commits: what the whole
   * resulting document may hold given the engine around it (the routes limit) and, for a relay app, the operator's
   * ceilings now. Answers a refusal, or undefined to go on. Never reads or writes the database.
   */
  readonly admit?: ((after: unknown, how: Admission) => Refusal | undefined) | undefined;
}

/** What a document's own admission is told about the change (DocumentSpec.admit). */
export interface Admission { readonly caller: ChangeCaller; readonly narrowing: boolean; readonly ceilings: readonly Ceilings[] }
/** A document's own refusal of a change, with whole numbers it may name (a limit and a count), never a value. */
export interface Refusal { readonly status: 400 | 403 | 409; readonly code: string; readonly fields?: readonly string[] | undefined; readonly detail?: Readonly<Record<string, number>> | undefined }

/** Who asks for a change. Class 1 is the operator bearer, Class 2 the relay app, `file` a reconcile from files. */
export interface ChangeCaller {
  readonly class: 1 | 2 | "file";
  readonly by: UpdatedBy;
  readonly surface: AuditEvent["surface"];
  /** What the log line carries for the actor: a keyed hash or a token id, never a user id. */
  readonly log?: Readonly<Record<string, string>> | undefined;
}

/** The relay app allowlist's condition for a route (http.ts class2Rule), or `allowlisted` for a rule with none. */
export type Class2Condition = "ceiling" | "narrows" | "allowlisted";

export interface ChangeRequest {
  readonly document: string;
  /**
   * Builds the next document from the current one (the published one, or during a hold the last good one). It may
   * answer a promise, awaited in its turn, so what it reads is read fresh in the queue.
   */
  readonly next: (current: unknown, context: { readonly auditId: string; readonly ceilings: readonly Ceilings[] }) => unknown;
  /** A removed skill withdraws its pins in the same transaction. Only strict agent narrowings qualify. */
  readonly unpin?: (agentId: string, payload: unknown) => unknown;
  /** Register a first upload in its queue turn. A preview or refusal must not retain a new name. */
  readonly skillSpec?: DocumentSpec;
  /** Stage immutable files only after admission, before committing their reference. */
  readonly stage?: () => Promise<void>;
  /** The revision the caller read (If-Match), when it sent one. */
  readonly ifRevision?: number | undefined;
  readonly caller: ChangeCaller;
  /** The audit action, for example `host-budgets-put`. */
  readonly action: string;
  /**
   * The relay app allowlist's condition for this route (http.ts class2Rule), or `allowlisted` for a rule with none. A
   * Class 2 widening that names none is refused, so a caller that skipped the allowlist cannot widen (decision 618).
   */
  readonly condition?: Class2Condition | undefined;
  readonly source?: ConfigSource | undefined;
  readonly dryRun?: boolean | undefined;
  /** Handed to the applier with the snapshot, so a caller can read what its own publish answered. */
  readonly context?: unknown;
  /**
   * Another write that commits with the document in the same fenced transaction (an agent's token slot, or a
   * provider's key slot erased or sealed with the entry); a throw rolls the whole commit back. Runs only on commit.
   */
  readonly alongside?: ((tx: Queryable) => Promise<void>) | undefined;
  /** Commit even when the document is the same, for a change whose `alongside` hook is itself the change (a key sealed). */
  readonly commitSame?: boolean | undefined;
}

export type ChangeResult =
  | { readonly ok: true; readonly applied: boolean; readonly revision: number; readonly change: ChangeClass; readonly auditId?: string | undefined; readonly dryRun?: true }
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409 | 503; readonly code: string; readonly fields?: readonly string[] | undefined; readonly revision?: number | undefined; readonly detail?: Readonly<Record<string, number>> | undefined };

/**
 * What a change sequence did (Coordinator.changeSequence): each part's result in order. A part that never ran, because
 * one before it was refused at commit or failed to publish, is `not-run`. A refusal before anything committed answers
 * that refusal alone as the first part, with every other part `not-run`.
 */
export type SequenceResult = readonly (ChangeResult | { readonly ok: false; readonly status: 409; readonly code: "not-run" })[];

/**
 * A write to a record that is no settings document (a vote's triage row): nothing to publish, hold or narrow, but it
 * waits in the same queue as every change, passes the same relay app admission, and shares one fenced transaction
 * with its audit row.
 */
export interface RecordRequest<T> {
  readonly caller: ChangeCaller;
  readonly condition?: Class2Condition | undefined;
  readonly target: AuditTarget;
  readonly key: string;
  readonly action: string;
  /** Inside the fence: the write and its revisions, or a fixed refusal that writes nothing. */
  readonly write: (tx: Queryable) => Promise<
    | { readonly ok: true; readonly revision: number; readonly fromRevision?: number | undefined; readonly value: T }
    | { readonly ok: false; readonly status: 404 | 409; readonly code: string; readonly revision?: number | undefined }>;
}

export type RecordResult<T> =
  | { readonly ok: true; readonly revision: number; readonly auditId: string; readonly value: T }
  | { readonly ok: false; readonly status: 403 | 404 | 409; readonly code: string; readonly revision?: number | undefined };

/**
 * A builder's refusal of a change, with a fixed code (for example `already-exists`). `audited` records it as a refused
 * audit row with that code: a reconcile from the operator's files refused before its commit leaves no revision to hold,
 * so the audit row is what records it.
 */
export class ChangeRefused extends Error {
  override name = "ChangeRefused";
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 503;
  readonly audited: boolean;
  constructor(code: string, status: 400 | 403 | 404 | 409 | 503 = 409, options: { readonly audited?: boolean } = {}) {
    super(code); this.code = code; this.status = status; this.audited = options.audited === true;
  }
}

/** A running answer's settings: what it started with, narrowed by everything published since. */
export interface AnswerView {
  /** The document as the answer started with it (undefined before the document was ever published). */
  started(document: string): unknown;
  /**
   * Whether `test` holds for the answer's restriction of `document`: the meet of its start and every snapshot published
   * since, read as narrowing.ts reads it (absent is the kind's empty document, dollars are nano-USD). `test` asks
   * whether something is allowed, so what a narrower document allows a wider one allows too; it runs once per call.
   */
  allows(document: string, test: (payload: unknown) => boolean): boolean;
  end(): void;
}

export interface CoordinatorHealth {
  readonly held: readonly { readonly document: string; readonly revision: number; readonly reason: HoldReason; readonly stopped: boolean }[];
}

export interface Coordinator {
  /** Loads every document's last good revision and publishes it (restart recovery); call once, before any change. */
  start(): Promise<void>;
  /** Adds a document made while the engine runs (an `agent:<id>` the admin API creates); a known name is left as it is. */
  register(spec: DocumentSpec): void;
  change(request: ChangeRequest): Promise<ChangeResult>;
  /**
   * Several changes to one document in one queue reservation: every part prepared and admitted in order, each built on
   * the payload the part before it prepared, before anything commits, so a refusal of any part refuses them all; then
   * each part committed and published in turn, a later part only after the one before it published. A mixed write
   * becomes a narrowing part and a widening part this way. `dryRun` on the first part prepares and admits them all.
   */
  changeSequence(requests: readonly ChangeRequest[]): Promise<SequenceResult>;
  /** A record write (RecordRequest), in the change queue. */
  record<T>(request: RecordRequest<T>): Promise<RecordResult<T>>;
  /** The operator's resolution of a hold: `keep-good` swaps back from exactly the held revision, `retry` prepares and publishes it again. */
  resolve(document: string, action: "keep-good" | "retry", heldRevision: number, caller: ChangeCaller): Promise<ChangeResult>;
  /** The published payload of one document. */
  current(document: string): unknown;
  /** Read after queued changes finish. A held revision still guards writes against the last published payload. */
  snapshot(document: string): Promise<{ readonly revision: number; readonly payload: unknown }>;
  answer(): AnswerView;
  health(): CoordinatorHealth;
}

export interface CoordinatorDeps {
  readonly store: AdminStore;
  /** Plain reads at start; every write goes through the store's fence. */
  readonly db: Queryable;
  readonly documents: readonly DocumentSpec[];
  readonly log: (line: Record<string, unknown>) => void;
  /** Called when a held document's good revision could not be published again: its agents stop. */
  readonly onStop?: ((document: string, reason: HoldReason) => void) | undefined;
  /**
   * Called when a stopped document publishes a revision again: the operator's `resolve`, or a reconcile from the
   * operator's files that published (in S2 nothing else may change a held routes document). Its agents answer again.
   */
  readonly onResume?: ((document: string) => void) | undefined;
  /** The document holding the operator's ceilings; `host.ceilings` when unset. */
  readonly ceilingsDocument?: string | undefined;
}

interface Revisioned { readonly revision: number; readonly payload: unknown }
interface DocState {
  readonly spec: DocumentSpec;
  row: Revisioned | undefined;
  good: Revisioned | undefined;
  held: { readonly revision: number; reason: HoldReason } | undefined;
  stopped: boolean;
}

const goodKey = (key: string): string => `${key}@good`;
/** The committed revision as the coordinator knows it now (read after a recovery may have changed it). */
const rowRevision = (state: DocState): number | undefined => state.row?.revision;
const heldKey = (key: string): string => `${key}@held`;
const holdReasons: readonly HoldReason[] = ["publish-refused", "publish-threw", "publish-interrupted", "good-republish-failed"];

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
};
/** A private copy, so neither a builder nor an applier can change what the coordinator holds. */
const copy = <T>(value: T): T => value === undefined ? value : structuredClone(value);

const revisioned = (value: unknown): Revisioned | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const revision = (value as Record<string, unknown>)["revision"];
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 1 ? { revision, payload: (value as Record<string, unknown>)["payload"] } : undefined;
};
/** The last published revision, also used to scope file agents before the coordinator starts. */
export async function readGood(db: Queryable, schema: string, namespace: ConfigNamespace, key: string): Promise<Revisioned | undefined> {
  return revisioned((await readEntry(db, schema, namespace, goodKey(key)))?.payload);
}

const holdOf = (value: unknown): DocState["held"] => {
  if (typeof value !== "object" || value === null) return undefined;
  const { revision, reason } = value as Record<string, unknown>;
  if (typeof revision !== "number" || !holdReasons.includes(reason as HoldReason)) return undefined;
  return { revision, reason: reason as HoldReason };
};

export function adminCoordinator(deps: CoordinatorDeps): Coordinator {
  const schema = deps.store.schema;
  const docs = new Map<string, DocState>(deps.documents.map((spec) => [spec.name, { spec, row: undefined, good: undefined, held: undefined, stopped: false }]));
  const ceilingsName = deps.ceilingsDocument ?? "host.ceilings";
  let generation = 0;
  let started = false;
  /** Each live answer's one restriction per document (NOTHING once two snapshots could not be reconciled). */
  const answers = new Set<Map<string, unknown>>();
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  };
  const engine: UpdatedBy = { kind: "bootstrap", id: "engine" };

  const audit = (tx: Queryable, spec: DocumentSpec, caller: ChangeCaller | undefined, event: Omit<AuditEvent, "auditId" | "actor" | "surface" | "target" | "key">, auditId = randomUUID()): Promise<string> => {
    return insertAudit(tx, schema, { ...event, auditId, actor: caller?.by ?? engine, surface: caller?.surface ?? "bootstrap", target: spec.namespace, key: spec.key }).then(() => auditId);
  };
  const logChange = (spec: DocumentSpec, caller: ChangeCaller | undefined, fields: Record<string, unknown>): void => {
    deps.log({ event: "admin-mutation", document: spec.name, ...fields, ...(caller?.log ?? { actorKind: caller === undefined ? "engine" : caller.class === "file" ? "file" : `class-${String(caller.class)}` }) });
  };

  /** Hands one snapshot to the applier; never throws. */
  const publishTo = async (state: DocState, next: Revisioned, action: string, how: { context?: unknown; restoresGood?: boolean } = {}): Promise<PublishOutcome | { outcome: "threw" }> => {
    generation += 1;
    const { context } = how;
    const snapshot: Published = Object.freeze({ generation, document: state.spec.name, revision: next.revision, payload: deepFreeze(copy(next.payload)), action, restoresGood: how.restoresGood === true, ...(context === undefined ? {} : { context }) });
    try { return await state.spec.publish(snapshot); } catch (error) {
      deps.log({ event: "admin-publish-failed", document: state.spec.name, reason: "publish-threw", ...classifyError(error).log });
      return { outcome: "threw" };
    }
  };
  /** Every live answer's restriction of this document narrows to this snapshot from its next check on. */
  const published = (state: DocState, payload: unknown): void => {
    if (state.spec.kind === "skill") return; // Each answer keeps its own pinned workspace generation.
    const frozen = deepFreeze(copy(payload));
    for (const one of answers) one.set(state.spec.name, deepFreeze(meet(state.spec.kind, one.get(state.spec.name), frozen)));
  };

  /** A database write that compensation must not wait on: a failure is logged with a fixed reason and nothing more. */
  const bestEffort = async (spec: DocumentSpec, reason: string, work: (tx: Queryable) => Promise<unknown>): Promise<void> => {
    try { await deps.store.withFence(work); } catch (error) {
      deps.log({ event: "admin-publish-failed", document: spec.name, reason, ...classifyError(error).log });
    }
  };

  /**
   * The document cannot run a known revision, or must not fall back to the good one: its agents stop first, then the
   * hold is recorded with `reason` if it changed and the database lets it.
   */
  const stop = async (state: DocState, revision: number, reason: HoldReason): Promise<void> => {
    const { spec } = state;
    const recorded = state.held?.revision === revision && state.held.reason === reason;
    state.held = { revision, reason };
    state.stopped = true;
    deps.log({ event: "admin-publish-failed", document: spec.name, reason });
    try { deps.onStop?.(spec.name, reason); } catch (error) {
      deps.log({ event: "admin-publish-failed", document: spec.name, reason: "stop-failed", ...classifyError(error).log });
    }
    if (!recorded) await bestEffort(spec, "hold-record-failed", (tx) => putEntry(tx, schema, spec.namespace, heldKey(spec.key), { revision, reason }, "admin-api", engine));
  };

  /** A stopped document runs a known revision again: its agents answer again. */
  const resume = (state: DocState): void => {
    if (!state.stopped) return;
    state.stopped = false;
    try { deps.onResume?.(state.spec.name); } catch (error) {
      deps.log({ event: "admin-publish-failed", document: state.spec.name, reason: "resume-failed", ...classifyError(error).log });
    }
  };

  /**
   * Holds the document: records the hold if the database lets it, then puts the good revision back, and stops the
   * document when that fails, when a publish that threw left no good revision to put back, or when the failed revision
   * only narrows the good one, which is then never put back over it (decision 618). Never throws, so the queue only
   * goes on with this document running its good revision or stopped.
   */
  const hold = async (state: DocState, revision: number, payload: unknown, reason: HoldReason, caller: ChangeCaller | undefined): Promise<void> => {
    const { spec } = state;
    state.held = { revision, reason };
    await bestEffort(spec, "hold-record-failed", async (tx) => {
      await putEntry(tx, schema, spec.namespace, heldKey(spec.key), { revision, reason }, "admin-api", engine);
      await audit(tx, spec, caller, { action: "hold", toRevision: revision, outcome: "refused", reason });
    });
    deps.log({ event: "admin-change-held", document: spec.name, revision, reason });
    if (state.good === undefined) {
      if (reason === "publish-threw") await stop(state, revision, "good-republish-failed");
      return;
    }
    await compensate(state, revision, payload, reason);
  };

  /**
   * Puts back what may run after `payload` (held at `revision`) failed: the good revision when the failed one widens it,
   * the meet of the two when it both narrows and widens (that meet becomes the good one), and nothing when it only
   * narrows, which stops the document instead (decisions 618 and 622). When that cannot be published, the document stops.
   */
  const compensate = async (state: DocState, revision: number, payload: unknown, reason: HoldReason): Promise<void> => {
    const { spec } = state;
    const good = state.good;
    if (good === undefined) return;
    const change = classify(spec.kind, good.payload, payload);
    if (change === "narrows") { await stop(state, revision, reason); return; }
    let target = good;
    if (change === "mixed") {
      const met = meet(spec.kind, good.payload, payload);
      const prepared = met === NOTHING ? undefined : spec.prepare(copy(met));
      if (prepared?.ok !== true) { await stop(state, revision, reason); return; }
      target = { revision: good.revision, payload: copy(prepared.payload) };
    }
    const again = await publishTo(state, target, change === "mixed" ? "republish-meet" : "republish-good", { restoresGood: true });
    if (again.outcome !== "applied") { await stop(state, revision, "good-republish-failed"); return; }
    if (target !== good) {
      state.good = target;
      await bestEffort(spec, "good-mark-failed", (tx) => putEntry(tx, schema, spec.namespace, goodKey(spec.key), { revision: target.revision, payload: target.payload }, "admin-api", engine));
    }
    published(state, target.payload);
    resume(state);
  };

  /** Publishes a committed revision and marks it good, or holds the document. True when it was published. */
  const publishCommitted = async (state: DocState, next: Revisioned, caller: ChangeCaller | undefined, action: string, how: { context?: unknown; restoresGood?: boolean } = {}): Promise<boolean> => {
    const outcome = await publishTo(state, next, action, how);
    if (outcome.outcome !== "applied") {
      if (outcome.outcome === "refused") deps.log({ event: "admin-publish-failed", document: state.spec.name, reason: "publish-refused", code: outcome.code });
      await hold(state, next.revision, next.payload, outcome.outcome === "refused" ? "publish-refused" : "publish-threw", caller);
      return false;
    }
    state.good = next;
    published(state, next.payload);
    resume(state);
    try {
      await deps.store.withFence((tx) => putEntry(tx, schema, state.spec.namespace, goodKey(state.spec.key), { revision: next.revision, payload: next.payload }, "admin-api", engine));
    } catch (error) {
      // The runtime has it; a restart finds the row newer than @good and recovers it as section 3 says.
      deps.log({ event: "admin-publish-failed", document: state.spec.name, reason: "good-mark-failed", ...classifyError(error).log });
    }
    return true;
  };

  const ceilingsNow = (): Ceilings[] => {
    const state = docs.get(ceilingsName);
    // Both the published and the committed ceilings bound a chat write, so a lowered ceiling counts at once.
    return [state?.good?.payload, state?.row?.payload].filter((one): one is Ceilings => typeof one === "object" && one !== null);
  };

  const refuse = (spec: DocumentSpec, caller: ChangeCaller, status: 400 | 403 | 404 | 409 | 503, code: string, extra: { fields?: readonly string[]; revision?: number; detail?: Readonly<Record<string, number>> } = {}): ChangeResult => {
    logChange(spec, caller, { outcome: "refused", code });
    return { ok: false, status, code, ...extra };
  };

  /** A change prepared and admitted (step 1), ready to commit over `committed`. */
  interface Ready { readonly changeId: ReturnType<typeof randomUUID>; readonly request: ChangeRequest; readonly state: DocState; readonly after: unknown; readonly changeClass: ChangeClass }

  /**
   * Step 1 for one request, built on `base` (the published document, or during a hold the last good one; in a
   * sequence, the payload the part before it prepared). Answers a refusal, a no-op, or a change ready to commit.
   */
  const prepareStep = async (state: DocState, request: ChangeRequest, base: unknown): Promise<Ready | ChangeResult> => {
    const { spec } = state;
    const { caller } = request;
    const committed = state.row?.revision;
    let built: unknown;
    const changeId = randomUUID();
    try { built = await request.next(copy(base), { auditId: changeId, ceilings: copy(ceilingsNow()) }); } catch (error) {
      if (!(error instanceof ChangeRefused)) throw error;
      if (error.audited) await bestEffort(spec, "refusal-record-failed", (tx) => audit(tx, spec, caller, { action: request.action, fromRevision: committed, outcome: "refused", reason: error.code }));
      return refuse(spec, caller, error.status, error.code);
    }
    const prepared = spec.prepare(copy(built));
    if (!prepared.ok) return refuse(spec, caller, 400, prepared.code, prepared.fields === undefined ? {} : { fields: prepared.fields });
    const after = prepared.payload;
    const kind = spec.kind;
    // A first agent has no previous grant to narrow. A budget limits what the new agent gains.
    const firstAgent = kind === "agent" && base === undefined && state.row === undefined && state.held === undefined;
    const changeClass = firstAgent ? "widens" : classify(kind, base, after);
    const narrowing = changeClass === "narrows" || changeClass === "same";
    // A relay app that moves a retention bound hears that first, even when the same write also shortens the retention.
    if (caller.class === 2 && kind === "host.votes_retention") {
      const refused = retentionRefusal(base, after, narrowing);
      if (refused !== undefined) return refuse(spec, caller, 403, refused);
    }
    if (changeClass === "mixed" && caller.class !== "file") return refuse(spec, caller, 409, "mixed-change");
    // The document's own admission, inside this reservation: the whole resulting document against the engine and ceilings now.
    const admitted = spec.admit?.(after, { caller, narrowing, ceilings: ceilingsNow() });
    if (admitted !== undefined) {
      await bestEffort(spec, "refusal-record-failed", (tx) => audit(tx, spec, caller, { action: request.action, fromRevision: committed, outcome: "refused", reason: admitted.code }));
      return refuse(spec, caller, admitted.status, admitted.code, { ...admitted.fields === undefined ? {} : { fields: admitted.fields }, ...admitted.detail === undefined ? {} : { detail: admitted.detail } });
    }
    if (caller.class === 2 && kind !== "host.votes_retention") {
      if (kind === "host.ceilings") return refuse(spec, caller, 403, "operator-token-required");
      if (ceilingKinds.has(kind) || request.condition === "ceiling") {
        const ceilings = ceilingsNow();
        if (!narrowing && (ceilings.length === 0 || !ceilings.every((one) => withinCeiling(kind, after, one)))) return refuse(spec, caller, 403, "ceiling-exceeded");
      } else if (!narrowing && request.condition !== "allowlisted") return refuse(spec, caller, 403, "operator-token-required");
    }
    // The operator's own files are that operator's word: a reconcile from them may replace a held revision (audited as
    // superseding it), so fixing the file and sending SIGHUP mends a hold. The same file again changes nothing.
    if (state.held !== undefined && (caller.class === "file" ? isDeepStrictEqual(after, state.row?.payload) : !narrowing)) return refuse(spec, caller, 409, "admin-change-held", { revision: state.held.revision });
    if (changeClass === "same" && state.held === undefined && state.row !== undefined && request.commitSame !== true) return { ok: true, applied: false, revision: state.row.revision, change: changeClass };
    return { request, state, after, changeClass, changeId };
  };

  /** Steps 2 to 4 for a prepared change: commit over the revision Prepare read, publish, mark good. */
  const commitStep = async ({ request, state, after, changeClass, changeId }: Ready): Promise<ChangeResult> => {
    const { spec } = state;
    const { caller } = request;
    const committed = state.row?.revision;
    const kind = spec.kind;
    const withdrawals = (): { agent: DocState; payload: unknown }[] => {
      if (!request.unpin || kind !== "skill" || changeClass !== "narrows") return [];
      const changes = [];
      for (const agent of docs.values()) {
        if (agent.spec.kind !== "agent") continue;
        const prior = agent.good?.payload;
        if ((agent.held !== undefined || agent.good?.revision !== agent.row?.revision) && request.unpin(agent.spec.key, copy(agent.row?.payload)) !== undefined) throw new ChangeRefused("admin-change-held");
        const payload = request.unpin(agent.spec.key, copy(prior));
        if (payload === undefined) continue;
        if (agent.held !== undefined || agent.stopped || !agent.good || agent.good.revision !== agent.row?.revision ||
            classify("agent", prior, payload) !== "narrows") throw new ChangeRefused("admin-change-held");
        changes.push({ agent, payload });
      }
      return changes;
    };
    const superseded = state.held;
    let outcome: { revision: number; auditId: string; withdrawn: { agent: DocState; row: Revisioned; id: string }[] } | undefined;
    try {
      const pendingWithdrawals = withdrawals();
      if (request.dryRun === true) return { ok: true, applied: false, dryRun: true, revision: committed ?? 0, change: changeClass };

      // 2. Commit, only over the revision Prepare read.
      await request.stage?.();
      const source: ConfigSource = request.source ?? (caller.class === "file" ? "bootstrap-mutable" : "admin-api");
      outcome = await deps.store.withFence(async (tx) => {
        const revision = await commitEntry(tx, schema, spec.namespace, spec.key, committed, after, source, caller.by);
        if (revision === undefined) return undefined;
        await request.alongside?.(tx);
        const withdrawn = [];
        for (const { agent, payload } of pendingWithdrawals) {
          const fromRevision = agent.row?.revision;
          const updated = await commitEntry(tx, schema, "agent", agent.spec.key, fromRevision, payload, source, caller.by);
          if (updated === undefined) throw new ChangeRefused("revision-conflict");
          const id = await audit(tx, agent.spec, caller, { action: "agent-set", fromRevision, toRevision: updated, outcome: "applied" });
          withdrawn.push({ agent, row: { revision: updated, payload }, id });
        }
        const reason = request.unpin ? `agents-${withdrawn.length}` : undefined;
        const auditId = await audit(tx, spec, caller, { action: request.action, fromRevision: committed, toRevision: revision, outcome: "applied", reason }, changeId);
        if (superseded !== undefined) {
          await deleteEntry(tx, schema, spec.namespace, heldKey(spec.key));
          await audit(tx, spec, caller, { action: "superseded", fromRevision: superseded.revision, toRevision: revision, outcome: "applied", reason: superseded.reason });
        }
        return { revision, auditId, withdrawn };
      });
    } catch (error) {
      if ((request.stage !== undefined || request.unpin !== undefined) && error instanceof ChangeRefused) {
        return refuse(spec, caller, error.status, error.code);
      }
      throw error;
    }
    if (outcome === undefined) {
      // Something outside this queue moved the row. What it wrote stays: the document is recovered as at a restart, so
      // it is published only if it narrows the good revision and held as `publish-interrupted` otherwise, and no later
      // change is built over a row it never read.
      await recoverOne(state);
      return refuse(spec, caller, 409, "revision-conflict", state.row === undefined ? {} : { revision: state.row.revision });
    }
    state.row = { revision: outcome.revision, payload: after };
    state.held = undefined;
    logChange(spec, caller, { outcome: "applied", revision: outcome.revision, auditId: outcome.auditId, change: changeClass, ...(superseded === undefined ? {} : { superseded: superseded.revision }) });

    // 3 and 4. Publish, then mark good; a failure holds this document only.
    let ok = await publishCommitted(state, state.row, caller, request.action, { context: request.context });
    for (const { agent, row, id } of outcome.withdrawn) {
      agent.row = row;
      logChange(agent.spec, caller, { outcome: "applied", revision: row.revision, auditId: id, change: "narrows" });
      if (!await publishCommitted(agent, row, caller, "agent-set")) ok = false;
    }
    if (!ok) return { ok: false, status: 503, code: "admin-publish-failed", revision: outcome.revision };
    return { ok: true, applied: true, revision: outcome.revision, change: changeClass, auditId: outcome.auditId };
  };

  const baseOf = (state: DocState): unknown => state.good?.payload ?? (state.held === undefined ? state.row?.payload : undefined);

  const change = async (request: ChangeRequest): Promise<ChangeResult> => {
    const state = docs.get(request.document);
    if (state === undefined) return { ok: false, status: 404, code: "unknown-document" };
    const committed = state.row?.revision;
    if (request.ifRevision !== undefined && request.ifRevision !== (committed ?? 0)) return refuse(state.spec, request.caller, 409, "revision-conflict", committed === undefined ? {} : { revision: committed });
    const ready = await prepareStep(state, request, baseOf(state));
    if (!("request" in ready)) return ready;
    return commitStep(ready);
  };

  const notRun = { ok: false, status: 409, code: "not-run" } as const;
  const changeSequence = async (requests: readonly ChangeRequest[]): Promise<SequenceResult> => {
    const first = requests[0];
    const state = first === undefined ? undefined : docs.get(first.document);
    if (first === undefined || state === undefined || requests.some((one) => one.document !== first.document)) return [{ ok: false, status: 404, code: "unknown-document" }];
    const committed = state.row?.revision;
    const rest = requests.slice(1).map(() => notRun);
    if (first.ifRevision !== undefined && first.ifRevision !== (committed ?? 0)) return [refuse(state.spec, first.caller, 409, "revision-conflict", committed === undefined ? {} : { revision: committed }), ...rest];
    // Every part prepared and admitted before anything commits, each on the payload the one before it prepared.
    const parts: (Ready | ChangeResult)[] = [];
    let base = baseOf(state);
    for (const request of requests) {
      const ready = await prepareStep(state, request, base);
      if (!("request" in ready) && !ready.ok) return [ready, ...rest];
      parts.push(ready);
      if ("request" in ready) base = ready.after;
    }
    if (first.dryRun === true) return parts.map((part) => "request" in part ? { ok: true, applied: false, dryRun: true, revision: committed ?? 0, change: part.changeClass } as const : part);
    // Then each part committed and published in turn; a part refused at commit, or whose publish failed, ends the sequence.
    const results: SequenceResult[number][] = [];
    for (const part of parts) {
      if (results.some((one) => !one.ok)) { results.push(notRun); continue; }
      results.push("request" in part ? await commitStep(part) : part);
    }
    return results;
  };

  const record = async <T>(request: RecordRequest<T>): Promise<RecordResult<T>> => {
    const { caller } = request;
    const logRecord = (fields: Record<string, unknown>): void => {
      deps.log({ event: "admin-mutation", action: request.action, ...fields, ...(caller.log ?? { actorKind: caller.class === "file" ? "file" : `class-${String(caller.class)}` }) });
    };
    // A record write neither narrows nor widens: the relay app may make it only where its allowlist says so.
    if (caller.class === 2 && request.condition !== "allowlisted") {
      logRecord({ outcome: "refused", code: "operator-token-required" });
      return { ok: false, status: 403, code: "operator-token-required" };
    }
    const outcome = await deps.store.withFence(async (tx) => {
      const done = await request.write(tx);
      if (!done.ok) return done;
      const auditId = randomUUID();
      await insertAudit(tx, schema, { auditId, actor: caller.by, surface: caller.surface, action: request.action, target: request.target, key: request.key, fromRevision: done.fromRevision, toRevision: done.revision, outcome: "applied" });
      return { ...done, auditId };
    });
    if (!outcome.ok) {
      logRecord({ outcome: "refused", code: outcome.code });
      return outcome;
    }
    logRecord({ outcome: "applied", revision: outcome.revision, auditId: outcome.auditId });
    return { ok: true, revision: outcome.revision, auditId: outcome.auditId, value: outcome.value };
  };

  const recoverOne = async (state: DocState): Promise<void> => {
    const { spec } = state;
    const [stored, good, held] = await Promise.all([
      readEntry(deps.db, schema, spec.namespace, spec.key),
      readGood(deps.db, schema, spec.namespace, spec.key),
      readEntry(deps.db, schema, spec.namespace, heldKey(spec.key)),
    ]);
    state.row = stored === undefined ? undefined : { revision: stored.revision, payload: stored.payload };
    state.good = good;
    state.held = holdOf(held?.payload);
    if (state.row === undefined) return;
    const row = state.row;
    const republishGood = async (): Promise<void> => {
      if (state.good === undefined) return;
      const outcome = await publishTo(state, state.good, "recover", { restoresGood: true });
      if (outcome.outcome === "applied") { published(state, state.good.payload); return; }
      await stop(state, state.held?.revision ?? row.revision, "good-republish-failed");
    };
    if (state.held === undefined && state.good?.revision === row.revision) { await republishGood(); return; }
    // A row newer than @good (the process stopped between commit and mark-good, or a held one) or than the hold
    // (another writer moved it): kept only if it narrows, so a held narrowing is tried again and never undone by the
    // wider good revision (decision 618). A held widening keeps its hold and the good revision; any other newer row
    // is held, so the hold names the row as it is now.
    const stale = state.held;
    const prepared = spec.prepare(copy(row.payload));
    if (prepared.ok && narrows(spec.kind, state.good?.payload, row.payload)) {
      if (stale !== undefined) {
        state.held = undefined;
        await bestEffort(spec, "hold-record-failed", async (tx) => {
          await deleteEntry(tx, schema, spec.namespace, heldKey(spec.key));
          await audit(tx, spec, undefined, { action: stale.revision === row.revision ? "hold-recovered" : "superseded", fromRevision: stale.revision, toRevision: row.revision, outcome: "applied", reason: stale.reason });
        });
      }
      await publishCommitted(state, row, undefined, "recover");
      return;
    }
    // A held revision that widens, or both narrows and widens, compensates as when it first failed.
    if (stale?.revision === row.revision) { await compensate(state, row.revision, row.payload, stale.reason); return; }
    await hold(state, row.revision, row.payload, prepared.ok ? "publish-interrupted" : "publish-refused", undefined);
  };

  const resolve = async (document: string, action: "keep-good" | "retry", heldRevision: number, caller: ChangeCaller): Promise<ChangeResult> => {
    const state = docs.get(document);
    if (state === undefined) return { ok: false, status: 404, code: "unknown-document" };
    const { spec } = state;
    if (caller.class !== 1) return refuse(spec, caller, 403, "operator-token-required");
    if (state.held === undefined) return refuse(spec, caller, 409, "not-held");
    if (state.held.revision !== heldRevision || state.row?.revision !== heldRevision) return refuse(spec, caller, 409, "revision-conflict", { revision: state.held.revision });
    const held = state.held;
    if (action === "keep-good") {
      const good = state.good;
      if (good === undefined) return refuse(spec, caller, 409, "no-good-revision");
      const outcome = await deps.store.withFence(async (tx) => {
        const revision = await commitEntry(tx, schema, spec.namespace, spec.key, heldRevision, good.payload, "admin-api", caller.by);
        if (revision === undefined) return undefined;
        await deleteEntry(tx, schema, spec.namespace, heldKey(spec.key));
        return { revision, auditId: await audit(tx, spec, caller, { action: "resolve-keep-good", fromRevision: heldRevision, toRevision: revision, outcome: "applied", reason: held.reason }) };
      });
      if (outcome === undefined) return refuse(spec, caller, 409, "revision-conflict");
      state.row = { revision: outcome.revision, payload: good.payload };
      state.held = undefined;
      logChange(spec, caller, { outcome: "applied", action: "resolve-keep-good", revision: outcome.revision, auditId: outcome.auditId });
      const ok = await publishCommitted(state, state.row, caller, "resolve-keep-good", { restoresGood: true });
      return ok ? { ok: true, applied: true, revision: outcome.revision, change: "same", auditId: outcome.auditId } : { ok: false, status: 503, code: "admin-publish-failed", revision: outcome.revision };
    }
    // retry: Prepare again, since what the document's parsers read (page records, files) may have changed.
    const row = state.row;
    const prepared = spec.prepare(copy(row.payload));
    if (!prepared.ok) return refuse(spec, caller, 400, prepared.code, prepared.fields === undefined ? {} : { fields: prepared.fields });
    // Inside the fence, as keep-good's compare-and-swap does: the document must still be at the held revision and still
    // held at it, or another writer moved it and the document is recovered as it is now.
    const auditId = await deps.store.withFence(async (tx) => {
      const live = await readEntry(tx, schema, spec.namespace, spec.key);
      const liveHold = await readEntry(tx, schema, spec.namespace, heldKey(spec.key));
      if (live?.revision !== heldRevision || holdOf(liveHold?.payload)?.revision !== heldRevision) return undefined;
      await deleteEntry(tx, schema, spec.namespace, heldKey(spec.key));
      return audit(tx, spec, caller, { action: "resolve-retry", toRevision: row.revision, outcome: "applied", reason: held.reason });
    });
    if (auditId === undefined) {
      await recoverOne(state);
      const moved = rowRevision(state);
      return refuse(spec, caller, 409, "revision-conflict", moved === undefined ? {} : { revision: moved });
    }
    state.held = undefined;
    logChange(spec, caller, { outcome: "applied", action: "resolve-retry", revision: row.revision, auditId });
    const retried = classify(spec.kind, state.good?.payload, row.payload);
    const ok = await publishCommitted(state, row, caller, "resolve-retry");
    return ok ? { ok: true, applied: true, revision: row.revision, change: retried, auditId } : { ok: false, status: 503, code: "admin-publish-failed", revision: row.revision };
  };

  return {
    start: () => serial(async () => {
      if (started) throw new Error("admin-coordinator-started");
      started = true;
      for (const state of docs.values()) await recoverOne(state);
    }),
    register(spec) {
      if (!docs.has(spec.name)) docs.set(spec.name, { spec, row: undefined, good: undefined, held: undefined, stopped: false });
    },
    change: (request) => serial(() => {
      if (!started) throw new Error("admin-coordinator-not-started");
      const spec = request.skillSpec;
      if (spec?.kind === "skill" && request.document === spec.name && !docs.has(spec.name)) {
        docs.set(spec.name, { spec, row: undefined, good: undefined, held: undefined, stopped: false });
      }
      return change(request).finally(() => {
        if (spec && docs.get(spec.name)?.spec === spec && !docs.get(spec.name)?.row) docs.delete(spec.name);
      });
    }),
    changeSequence: (requests) => serial(() => {
      if (!started) throw new Error("admin-coordinator-not-started");
      return changeSequence(requests);
    }),
    record: (request) => serial(() => record(request)),
    resolve: (document, action, heldRevision, caller) => serial(() => resolve(document, action, heldRevision, caller)),
    current: (document) => docs.get(document)?.good?.payload,
    snapshot: (document) => serial(() => {
      const state = docs.get(document);
      return Promise.resolve({ revision: state?.row?.revision ?? 0, payload: state?.good?.payload });
    }),
    answer() {
      const start = new Map<string, unknown>();
      const restriction = new Map<string, unknown>();
      for (const [name, state] of docs) {
        if (state.spec.kind === "skill") continue;
        const payload = state.good?.payload === undefined ? undefined : deepFreeze(copy(state.good.payload));
        start.set(name, payload);
        restriction.set(name, deepFreeze(copy(reading(state.spec.kind, payload))));
      }
      answers.add(restriction);
      return {
        started: (document) => start.get(document),
        allows: (document, test) => {
          if (!restriction.has(document)) return false;
          const now = restriction.get(document);
          return now !== NOTHING && test(now);
        },
        end: () => { answers.delete(restriction); },
      };
    },
    health: () => ({
      held: [...docs.values()].flatMap((state) => state.held === undefined ? [] : [{ document: state.spec.name, revision: state.held.revision, reason: state.held.reason, stopped: state.stopped }]),
    }),
  };
}
