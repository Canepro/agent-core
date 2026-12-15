import { access } from "node:fs/promises";
import { canonical as canonicalJson } from "../connections/listing.ts";
import { dynamicAgentIdPattern } from "../agent-id.ts";
import type { EvaluatedSeatEnvelope } from "../seats/envelope.ts";
import { type AgentRecord110, agentRecord110Schema, decodeRecord110, type DecodeRecord110Options, SeatRecordError } from "../seats/record.ts";
import { type PageReadBudget, type PageReadLane, rateLimited } from "../seats/read-budget.ts";
import { type SeatRecordClient, SeatReportRefusedError, SeatTransportError } from "../seats/transport.ts";
import { nanoDown } from "../spend/decimal.ts";
import { computerOf, lowerComputer, workspaceBrowserTool } from "../tools/catalogue.ts";
import type { AgentIds } from "./agent-ids.ts";
import { type AdmittedEntries, type AdmittedEntryState, mintAdmission, pageAdmissionKey } from "./admitted-entries.ts";
import type { ReloadOutcome } from "./host.ts";
import type { Retirement } from "./retire.ts";
import { type HostEntry, parseRegistry, type Registry } from "./model.ts";
import { agentOffer, browserCeiling, browserRefusal, commandCeiling, commandsRefusal, type PageReportOptions, refusalAdvice, refusalFixedBy, reportCeiling, reportPoster, reportSender, reportSkips, type Seen } from "./page-report.ts";
import { negotiateReportVersion, reportsAtLeast, SEAT_REPORT_CONTRACT_VERSIONS, type SeatReportContractVersion } from "./page-report-contract.ts";
import type { PlaceStore } from "./place-store.ts";
import { applyPeerReply, type ClaimGate, effectiveLimits, legacyPeer, type PeerSnapshot, type PlaceAdmission, type RefusedClaim, reservedIds, samePeer, shouldResetPeerState } from "./places.ts";
import { pageSchedule, type ReadPlan } from "./page-schedule.ts";
import type { HostSnapshot, RegistryChange, RegistrySource } from "./registry-source.ts";
import { pageUpdate } from "./room-warnings.ts";
import { claimEntry, type TokenClaims } from "./token-claim.ts";

// The Agents page as a registry source (registry-source.ts), over the
// engine routes it already serves (seats/transport.ts): each agent's head
// record, its version when a head comes without a body, and the engine's
// report (page-report.ts). The operator's bindings file says who each agent
// is on this host (its bot user, token file, credential groups, rooms it may
// be given); the page says what it is and whether it runs. Every agent is
// read and judged alone: a malformed envelope, an over-long field or a tool
// the host cannot give stops only that agent, and the others are created,
// edited and answered as before. Published runs; draft and disabled stop.
//
// Each agent keeps the newest head it has seen. Once a newer head is known,
// the older record never runs again: a body that cannot be read, or a
// version read whose envelope says the head moved on again, closes that
// agent until a head and its own body read whole. Removing, or a retired
// seat, stops the agent for good; it is reported released only once the
// host has confirmed its drain and its token's end (retire.ts), and is
// tried again on every read until then, closed meanwhile. The host settles
// it in the background: the other agents' changes apply while it runs.
// With `claims` (token-claim.ts), a page agent whose bot token the page
// handed over is bound too, as the bindings file would bind it: read at
// startup, on every reload and as page-schedule.ts plans, stopped for one
// listing when its token is replaced, so it starts again on the new one, and
// released only once its token file is gone as well. Every head is read at
// startup and on a reload, then only as page-schedule.ts plans, each read in
// the runner's budget (seats/read-budget.ts). A 429 pauses every read; what
// ran before runs on, save an agent whose newer head's body it held back.
// A record version that ran keeps running when a connector tool it lists is
// withdrawn: the engine's admission of that version (admitted-entries.ts)
// lets the tool pass, withheld from answers, until a new version is saved,
// which is admitted again against the operator's connector file.

export interface PageStatus {
  entry: HostEntry | undefined;
  refused: boolean;
  lastRefusal: { at: string | undefined; reason: string; advice: string } | undefined;
}

export interface PageSourceOptions extends PageReportOptions {
  client: Pick<SeatRecordClient, "fetchHead" | "fetchVersion" | "postReport" | "postConnectorDefinitionsChunk">;
  /** The host's own check of a completed entry (spec.ts specRefusal), with what the engine admitted of this version. */
  refusal: (entry: HostEntry, admitted?: AdmittedEntryState) => string | undefined;
  /** The host's admitted entries, shared with its reloads (main.ts); each admitted version is recorded there. */
  admissions?: AdmittedEntries | undefined;
  log: (line: Record<string, unknown>) => void;
  /** The runner's page read budget, shared with `claims`; its pace sets the claim listing and the sweep. */
  reads: PageReadBudget;
  claims?: TokenClaims | undefined;
  /** Retirement tombstones, bind times and the saved page limits. Absent in tests that do not bind places. */
  places?: PlaceStore | undefined;
  /** The claim gate shared with `claims`. Prepared from this source's rows before each listing. */
  gate?: ClaimGate | undefined;
  /** Page limits restored before the first report, so a large engine does not start at the legacy byte cap. */
  peer?: PeerSnapshot | undefined;
  operatorMaxPlaces?: number | undefined;
  operatorMaxRoutes?: number | undefined;
  dynamicPlaces?: boolean | undefined;
  envRooms?: readonly string[] | undefined;
  roomCeiling?: () => readonly string[] | undefined;
  reconcileRooms?: (rooms: readonly string[] | undefined) => Promise<boolean>;
  /** Read the operator's bindings again on SIGHUP or signed POST /reload. */
  readBindings?: (() => unknown) | undefined;
  /** Where a claimed seat's token file is, so a restored tombstone can tell a missing file from one still to end. */
  tokenFile?: ((seatId: string) => string) | undefined;
  /** The page's origin, the peer-state row's second key. */
  pageOrigin?: string | undefined;
  /** The page's route cap, for a later routes-file reload. */
  onPeerRoutes?: ((cap: number) => void) | undefined;
  /**
   * The id ledger (agent-ids.ts): at the start each file entry is recorded or held, a held one is left out of the
   * file-bound set so a page seat with its id runs on, and seats' recorded bots join the claim gate's bot map.
   */
  ids?: (Pick<AgentIds, "retireFiles" | "pageBots"> & { admitFile(entries: readonly HostEntry[]): Promise<{ kept: HostEntry[]; held: ReadonlyMap<string, string> }> }) | undefined;
  /** Admin agents' bots (admin/owners.ts): a page claim naming one is `seat-collision`. */
  adminBots?: (() => ReadonlyMap<string, string>) | undefined;
  /** The names admin agents answer to (ingress.ts typedNames): a claim for a seat whose id is one is a collision. */
  adminNames?: (() => Iterable<string>) | undefined;
  /** The operator's ceiling across owners (places.ts): this source adds its unreleased entries and declared free seats. */
  admission?: PlaceAdmission | undefined;
}

type Envelope = Extract<EvaluatedSeatEnvelope, { ok: false }>;

/** What the entry check answers: ok, or the fixed code publish would refuse the record with and its advice, if any. */
export type EntryCheck = { outcome: "ok" } | { outcome: "refused"; reason: string; advice?: string };

export function pageRegistrySource(options: PageSourceOptions) {
  const { client, log, reads } = options;
  let bindings = options.bindings;
  let bindingsVersion = bindings.version;
  const rooms = () => options.roomCeiling === undefined ? bindings.roomCeiling ?? options.envRooms : options.roomCeiling();
  const seen = new Map<string, Seen>();
  // The newest head version each agent has shown: no older record runs once it is known.
  const floors = new Map<string, number>();
  let version = bindings.version;
  // A file agent may need to stop or resume even when the page records are unchanged.
  const registryKey = (agents: HostEntry[]) => JSON.stringify([agents, bindings.roomCeiling, bindings.agents.map((entry) => entry.agent.roomScope.roomIds)]);
  let applied = "";
  const pending = new Set<string>();
  let change: RegistryChange | undefined;
  let wake: () => void = () => undefined;
  let signal: AbortSignal | undefined;
  const schedule = pageSchedule(reads.pace, options.claims !== undefined);
  let syncing: Promise<unknown> = Promise.resolve();
  let snapshot: (() => HostSnapshot) | undefined;
  let halted = false;
  // The file's bindings, then the claimed ones (token-claim.ts); the report names every one of them. A file entry the
  // id ledger holds (agent-ids.ts) is neither: it never runs, and a page seat with its id may.
  const heldFile = new Set<string>();
  const fileAgents = (registry: Registry): HostEntry[] => registry.agents.filter((entry) => !heldFile.has(entry.agent.agentId));
  // Page seats' recorded bots, read before each claim listing; the gate's bot map holds them from the next cycle on.
  let recordedBots: ReadonlyMap<string, string> = new Map();
  const fileBound = new Set(bindings.agents.map((binding) => binding.agent.agentId));
  let declaredById = new Map((bindings.freeSeats ?? []).map((seat) => [seat.seatId, seat]));
  let current = bindings.agents;
  let renewed: ReadonlySet<string> = new Set();
  let peer: PeerSnapshot = options.peer ?? legacyPeer();
  let negotiatedContract: SeatReportContractVersion | undefined = options.peer === undefined ? undefined : negotiateReportVersion(options.peer.versions, reportCeiling(), reportSkips(options));
  // A stored peer sets report limits, but only a fresh offer can start page agents.
  let pageReady = false;
  let updateRequired = false;
  const offered = (versions: readonly string[] | undefined) => {
    negotiatedContract = negotiateReportVersion(versions, reportCeiling(), reportSkips(options));
    const ready = reportsAtLeast(negotiatedContract, "1.10.0");
    if (!ready && !updateRequired) {
      // The transport accepts at most 16 dotted numeric triples. The page may offer versions we do not build.
      const highestOffered = versions?.toSorted((a, b) => b.localeCompare(a, "en", { numeric: true }))[0] ?? "none";
      log({ event: pageUpdate.code, highestOffered });
    }
    updateRequired = !ready;
    if (pageReady === ready) return;
    pageReady = ready;
    if (change !== undefined) void sync("rejudge").catch(() => { log({ event: "page-source-sync-failed", reason: "unknown" }); });
  };
  // A legacy page never sends a peer reply the engine treats as new, so the route cap is seeded here. 32 when none is stored.
  options.onPeerRoutes?.(peer.maxModelRoutes);
  let rotation = 0;
  let routesNoted = false;
  let overNoted = "";
  const invalidNoted = new Set<string>();
  const paused = new Set<string>();
  // Pauses the host has already been told about. A new one still calls change when the registry itself did not.
  const pausedSent = new Set<string>();
  const held = new Set<string>();
  // Seats whose store-unavailable refusal was already logged for this episode.
  const storeGap = new Set<string>();
  // Release-complete seat ids in the report now being posted.
  let postedRelease: string[] = [];
  // Generation of the heads reply that first carried each seat's release-complete row. A later reply may acknowledge it.
  const releaseReported = new Map<string, number>();
  const ackFailed = new Set<string>();
  let headIds: ReadonlySet<string> | undefined;
  let headGen = 0;
  let peerWrite: Promise<void> = Promise.resolve();
  let acking: Promise<void> = Promise.resolve();
  let sentRefusals: readonly RefusedClaim[] = [];
  // A tombstone write that failed. The seat stays paused until a later read records the row.
  const pendingRetire = new Map<string, { version: number; operationId: string | undefined; botUserId: string }>();
  const limitsNow = () => effectiveLimits(peer, options.operatorMaxPlaces, options.operatorMaxRoutes);
  const reporting: PageReportOptions = {
    ...options,
    hostRooms: () => ({ rooms: rooms(), locked: (bindings.roomCeiling ?? options.envRooms) !== undefined }),
    warnings: () => [
      ...(snapshot === undefined ? [] : options.warnings?.() ?? []),
      ...(updateRequired ? [pageUpdate] : []),
    ],
    reportCaps: () => {
      const caps = limitsNow();
      return { maxBytes: caps.effectiveReportBytes, maxSeats: caps.effectiveReportSeats, rotation };
    },
    peerRouteCap: () => limitsNow().reportRouteCap,
    capacity: () => {
      const caps = limitsNow();
      const activePlaces = current.filter((entry) => seen.get(entry.agent.agentId)?.kind !== "retired").length;
      return {
        activePlaces, maxPlaces: caps.effectiveMaxPlaces, dynamicPlaces: options.dynamicPlaces === true,
        activeModelRoutes: 0, maxModelRoutes: peer.adminMaxModelRoutes,
        reportBytesLimit: caps.effectiveReportBytes, reportSeatsLimit: caps.effectiveReportSeats,
        ...(options.operatorMaxPlaces === undefined ? {} : { operatorMaxPlaces: options.operatorMaxPlaces }),
        ...(options.operatorMaxRoutes === undefined ? {} : { operatorMaxModelRoutes: options.operatorMaxRoutes }),
      };
    },
    refusedClaims: () => {
      sentRefusals = options.gate?.peekRefusals() ?? [];
      return sentRefusals;
    },
    onBuilt: (report) => {
      postedRelease = report.seats.flatMap((seat) => seat.removal?.state === "release-complete" && seat.seatId !== undefined ? [seat.seatId] : []);
    },
    onDegraded: (detail) => { rotation += 1; log({ event: "page-report-degraded", tier: detail.tier, bytes: detail.bytes, rows: detail.rows }); },
    onRoutesCapped: (configured, cap) => { if (!routesNoted) log({ event: "page-report-routes-exceed-peer-limit", configured, cap }); routesNoted = true; },
  };
  const rememberPeer = (next: PeerSnapshot): void => {
    if (samePeer(peer, next)) return;
    peer = next;
    options.onPeerRoutes?.(next.maxModelRoutes);
    log({ event: "token-agent-limits-updated", source: "page", maxPlaces: next.adminMaxPlaces, maxModelRoutes: next.adminMaxModelRoutes, maxReportBodyBytes: next.maxReportBodyBytes, maxReportSeats: next.maxReportSeats });
    if (options.places !== undefined && options.pageOrigin !== undefined) {
      const snapshot = next;
      const places = options.places;
      const origin = options.pageOrigin;
      // One chain, so an older snapshot cannot commit after a newer one.
      peerWrite = peerWrite.then(async () => {
        const ok = await places.writePeer(options.engineId, origin, snapshot);
        if (!ok) log({ event: "page-report-peer-state-failed" });
      }).catch(() => { log({ event: "page-report-peer-state-failed" }); });
    }
  };
  const poster = reportPoster(reporting, client, log, () => halted);
  const sender = reportSender({
    ceiling: reportCeiling,
    initialOffered: peer.versions,
    skip: () => reportSkips(options),
    post: (contract) => poster(seen, snapshot?.() ?? { listening: false, agents: [] }, contract),
    hinted: (seatIds, states) => {
      headGen += 1;
      headIds = new Set(seatIds);
      if (schedule.hinted(seatIds, states, new Set(current.map((one) => one.agent.agentId)))) wake();
      void acknowledgeReleases();
    },
    answered: (answer) => {
      options.gate?.acknowledgeRefusals(sentRefusals);
      sentRefusals = [];
      offered(answer.acceptedReportVersions);
      const generation = headGen;
      for (const id of postedRelease) if (!releaseReported.has(id)) releaseReported.set(id, generation);
      postedRelease = [];
      const appliedPeer = applyPeerReply(answer.body, peer, SEAT_REPORT_CONTRACT_VERSIONS);
      for (const field of appliedPeer.invalid) if (!invalidNoted.has(field)) { invalidNoted.add(field); log({ event: "page-report-limits-invalid", field }); }
      rememberPeer(appliedPeer.next);
    },
    refused: (error) => {
      postedRelease = [];
      sentRefusals = [];
      const status = error instanceof SeatReportRefusedError ? error.status : error instanceof SeatTransportError && error.code === "report-http-413" ? 413 : error instanceof SeatTransportError && error.code === "report-http-400" ? 400 : undefined;
      const sent = error instanceof SeatReportRefusedError ? error.sent : undefined;
      const accepted = error instanceof SeatReportRefusedError ? error.offered : undefined;
      // A refusal from middleware can say nothing about page compatibility.
      if (accepted !== undefined) offered(accepted);
      if (status === undefined || (status !== 413 && (sent === undefined || !shouldResetPeerState(status, sent, accepted)))) return;
      rememberPeer(legacyPeer(accepted ?? ["1.2.0"]));
    },
    log,
  });
  const report = (): Promise<void> => (snapshot === undefined ? Promise.resolve() : sender.send());

  // A record's connector tool ids are checked for their shape only: spec.ts admits them and checks their zone with the
  // agent's effective memory retention (capped at the host's), knowing whether this version already runs.
  const recordOptions = (binding: HostEntry): DecodeRecord110Options => ({
    isSeat: true, allowedRooms: rooms() ?? "unlimited", templateCeiling: options.team.tools,
    seatCredentialGroups: binding.credentialGroups, githubMode: options.githubMode,
  });

  /** The engine's admission of this version: kept from `prior` for the same version and tools, else minted now. */
  const admit = (entry: HostEntry, version: number, prior: AdmittedEntryState | undefined): AdmittedEntryState | undefined => {
    if (options.connectors === undefined) return undefined;
    const state = prior ?? mintAdmission(entry, pageAdmissionKey(version, entry), options.connectors.runtime);
    options.admissions?.set(state);
    return state;
  };

  /** The binding completed by a published, draft or disabled record, or the fixed code it is refused with before the host's check. */
  const complete = (binding: HostEntry, record: AgentRecord110): HostEntry | string => {
    const budget = nanoDown(String(record.limits.dailySpendUsd));
    if (budget === undefined || budget > BigInt(Number.MAX_SAFE_INTEGER)) return "budget-invalid";
    let entry: HostEntry = {
      ...binding,
      // The page's ticks set the computer and the browser (ADR 0082); who approves, and any command rooms, stay the
      // operator's binding.
      agent: { ...binding.agent, status: record.status === "published" ? "active" : record.status === "draft" ? "draft" : "disabled", roomScope: { mode: binding.agent.roomScope.mode, roomIds: [...record.chat?.rooms ?? []] },
        approvalPolicy: { ...binding.agent.approvalPolicy, computer: computerOf(record.tools), browser: record.tools.includes(workspaceBrowserTool) ? "allow" : "off" } },
      profile: { name: record.name, instructions: record.instructions, model: record.model, tools: [...record.tools], skills: { commit: record.skills.commit, ids: [...record.skills.ids] } },
      limits: { running: binding.limits?.running ?? bindings.host.maxInFlightPerAgent, perHour: record.limits.perPersonHour, perDay: record.limits.perPersonDay },
      dailyBudgetNanoUsd: Number(budget),
      memoryRetentionDays: record.memory.retentionDays,
      ...(record.lessons === undefined ? {} : { lessonsEnabled: record.lessons.enabled }),
    };
    // The registry's own bounds and the host's ceiling on its day budget, for this entry alone: one out of bounds never refuses the rest.
    try { [entry] = parseRegistry({ agents: [entry], host: bindings.host }).agents as [HostEntry]; } catch { return "entry-invalid"; }
    return entry;
  };

  /**
   * A completed entry judged by the host's check now, with what the engine admitted of this same version before: live
   * with its admission, or refused with the entry and that admission kept, so a change of model routes can judge it
   * again (reevaluate) and it runs as it was admitted once its route is back.
   */
  const judged = (entry: HostEntry, version: number, prior: AdmittedEntryState | undefined, record?: AgentRecord110): Seen => {
    // Only this same version's admission carries over; a new version is admitted against the connector file now.
    const held = prior?.admissionKey === pageAdmissionKey(version, entry) ? prior : undefined;
    const reason = verdict(entry, held);
    // A published record whose token still works and only its setup stops: it listens to tell each asker it is off
    // (compose). A draft or a record its administrator disabled stays off and silent, its setup refused or not.
    if (reason !== undefined) return { kind: "refused", reason, version, entry, ...(entry.agent.status === "active" ? { offLine: true as const } : {}), ...(held === undefined ? {} : { admitted: held }) };
    return { kind: "live", entry, version, ...(record === undefined ? {} : { record }), admitted: admit(entry, version, held) };
  };

  const modeRank = (mode: "off" | "ask" | "allow"): number => mode === "allow" ? 2 : mode === "ask" ? 1 : 0;

  /**
   * Positive allow-list for keeping the last good revision on a refused published save (ADR 0083 D2):
   * every record field must be identical except `version` advancing, `updatedAt`, additions to `tools`
   * (without lowering command mode), additions to `chat.rooms`, and `memory.retentionDays` going up.
   * Any other change (limits, skills, model, instructions, name, etc.) counts as narrowing and fails closed.
   */
  const isAdditiveSave = (prior: AgentRecord110, next: AgentRecord110): boolean => {
    if (
      next.id !== prior.id
      || next.version <= prior.version
      || prior.status !== "published"
      || next.status !== "published"
      || next.name !== prior.name
      || next.instructions !== prior.instructions
      || canonicalJson(next.model) !== canonicalJson(prior.model)
      || canonicalJson(next.skills) !== canonicalJson(prior.skills)
      || canonicalJson(next.limits) !== canonicalJson(prior.limits)
      || prior.removal !== undefined
      || next.removal !== undefined
      || (prior.chat === undefined) !== (next.chat === undefined)
      || prior.chat?.claim !== next.chat?.claim
      || next.memory.retentionDays < prior.memory.retentionDays
      || (prior.lessons?.enabled !== false && next.lessons?.enabled === false)
    ) return false;
    const nextTools = new Set(next.tools);
    if (prior.tools.some((t) => !nextTools.has(t))) return false;
    if (modeRank(computerOf(next.tools)) < modeRank(computerOf(prior.tools))) return false;
    const nextRooms = new Set(next.chat?.rooms ?? []);
    if ((prior.chat?.rooms ?? []).some((r) => !nextRooms.has(r))) return false;
    return true;
  };

  /**
   * Keeps a working published agent running on its last good revision when a newer authenticated published save fails
   * validation (ADR 0083 D2), provided the save passes the positive allow-list above and the prior revision still passes
   * every current host check. Returns undefined otherwise so the caller fails closed as before.
   */
  const keepLastGood = (
    binding: HostEntry,
    prior: Seen | undefined,
    rejectedVersion: number,
    rejectedReason: string,
    candidateRecord: AgentRecord110 | "already-additive",
    rejectedEntry?: HostEntry,
  ): Seen | undefined => {
    if (prior?.kind !== "live" || prior.entry.agent.status !== "active" || rejectedVersion <= prior.version) return undefined;
    if (candidateRecord !== "already-additive") {
      if (prior.record === undefined || !isAdditiveSave(prior.record, candidateRecord)) return undefined;
    }
    const candidate: HostEntry = { ...prior.entry, credentialGroups: binding.credentialGroups };
    if (outsideRoomCeiling(candidate)) return undefined;
    if (verdict(candidate, prior.admitted) !== undefined) return undefined;
    const savedRecord = candidateRecord === "already-additive" ? prior.rejectedSave?.record : candidateRecord;
    return {
      kind: "live", entry: candidate, version: prior.version,
      ...(prior.record === undefined ? {} : { record: prior.record }),
      ...(prior.admitted === undefined ? {} : { admitted: prior.admitted }),
      ...(prior.held === undefined ? {} : { held: prior.held }),
      rejectedSave: {
        version: rejectedVersion, reason: rejectedReason,
        ...(rejectedEntry === undefined ? {} : { entry: rejectedEntry }),
        ...(savedRecord === undefined ? {} : { record: savedRecord }),
      },
    };
  };

  /**
   * Parses a digest-verified published head body that failed policy decode via the strict 1.1.0 schema so the
   * positive allow-list can compare every field against the running revision; returns undefined on any schema mismatch.
   */
  const badPublishedRecord = (
    evaluated: Envelope,
    agentId: string,
    head: number,
    decodeError: string,
  ): AgentRecord110 | undefined => {
    if (refusalAdvice(decodeError, undefined, options) === undefined) return undefined;
    const { rawBytes, rawSha256 } = evaluated.conflictInput;
    if (rawBytes === undefined || evaluated.envelope.digest !== rawSha256) return undefined;
    try {
      const parsed = agentRecord110Schema.safeParse(JSON.parse(rawBytes.toString("utf8")));
      if (!parsed.success || parsed.data.id !== agentId || parsed.data.status !== "published" || parsed.data.version !== head) return undefined;
      return parsed.data;
    } catch { return undefined; }
  };

  /**
   * The host's check of a completed entry, as publish runs it and as the entry check answers it: the command and
   * browser ticks against the host's ceilings as they are now, read again on every judgement (ADR 0082), then the
   * host's own (spec.ts specRefusal), with this version's admission when it ran before.
   */
  const verdict = (entry: HostEntry, held: AdmittedEntryState | undefined): string | undefined => {
    const tools = entry.profile?.tools ?? [];
    return commandsRefusal(tools, commandCeiling(reporting)) ?? browserRefusal(tools, browserCeiling(reporting)) ?? options.refusal(entry, held);
  };

  /** The removal a retired head's own body names, when it is a whole, digest-checked removing record of this seat. */
  const tombstone = (evaluated: Envelope, binding: HostEntry): string | undefined => {
    const { rawBytes, rawSha256 } = evaluated.conflictInput;
    if (rawBytes === undefined || evaluated.envelope.digest !== rawSha256) return undefined;
    try {
      const { record } = decodeRecord110(rawBytes, recordOptions(binding));
      return record.id === evaluated.envelope.seatId && record.status === "removing" ? record.removal?.operationId : undefined;
    } catch { return undefined; }
  };

  const outsideRoomCeiling = (entry: HostEntry): boolean => {
    const allowed = rooms();
    return allowed !== undefined && entry.agent.roomScope.roomIds.some((room) => !allowed.includes(room));
  };

  /** A matching declaration owns credentials, internet and connector workspace approvals. Only the host sets the room limit. */
  const applyClaimedCeiling = (entry: HostEntry): HostEntry => {
    const seat = declaredById.get(entry.agent.agentId);
    const decl = seat?.botUserId === entry.agent.userId ? seat : undefined;
    const approvalPolicy = { ...entry.agent.approvalPolicy, internet: decl?.internet, allowList: decl?.allowList, connectorWorkspaceApproval: decl?.connectorWorkspaceApproval };
    return {
      ...entry, credentialGroups: [...decl?.credentialGroups ?? bindings.pageCredentialGroups ?? []],
      agent: { ...entry.agent, approvalPolicy, roomScope: { ...entry.agent.roomScope, roomIds: [...rooms() ?? []] } },
    };
  };

  /** One agent's record now, or undefined when the workspace could not be asked, or a sweep had no room, and no newer head is known. */
  const read = async (binding: HostEntry, lane: PageReadLane): Promise<Seen | undefined> => {
    const agentId = binding.agent.agentId;
    const prior = seen.get(agentId);
    // A removal is final, as the seat journal keeps it (seats/grant-join.ts): nothing read later reopens the agent.
    if (prior?.kind === "retired") return prior;
    const priorVersion = prior?.kind === "live" || prior?.kind === "refused" ? prior.version : 0;
    const closed = (reason: string, at: number): Seen => ({ kind: "refused", reason, version: at });
    // A Postgres tombstone is final even when this process has not seen the seat retire yet. An unreadable table
    // refuses the head rather than admitting a published record.
    if (options.places !== undefined) {
      const retired = await options.places.isRetired(agentId);
      if (retired === "unavailable") {
        // A seat already admitted keeps its profile and approvals. Only a first read closes.
        if (!storeGap.has(agentId)) {
          storeGap.add(agentId);
          log({ event: "page-source-entry-refused", agentId, reason: "retired-store-unavailable" });
        }
        if (prior !== undefined) { schedule.nudge(agentId); return undefined; }
        return closed("retired-store-unavailable", priorVersion);
      }
      storeGap.delete(agentId);
      if (retired) return { kind: "retired", version: priorVersion };
    }
    const floor = floors.get(agentId) ?? 0;
    let head: number | undefined;
    try {
      if (lane === "sweep" && reads.waitMs("sweep") > 0) { schedule.nudge(agentId); return undefined; }
      if (!await reads.acquire(lane, signal)) return undefined;
      let evaluated: EvaluatedSeatEnvelope | { ok: false; reason: "version-unavailable" } = await client.fetchHead(agentId, recordOptions(binding));
      reads.answered();
      head = evaluated.envelope.headVersion;
      schedule.observed(agentId, head, evaluated.envelope.seatState);
      if (head < floor) return closed("head-regressed", head);
      floors.set(agentId, head);
      if (!evaluated.ok && evaluated.reason === "head-body-unavailable") {
        if (head === 0) return { kind: "absent" };
        // This head was read whole before: it runs as it was admitted then, against the connector policy and the model
        // routes as they are now, so a withdrawn tool is withheld from its answers, and a zone it no longer fits or a
        // route that cannot serve it closes this agent alone and never the host's next registry.
        if (prior?.kind === "live" && prior.rejectedSave?.version === head) {
          if (prior.rejectedSave.entry !== undefined) {
            const candidate: HostEntry = { ...prior.rejectedSave.entry, credentialGroups: binding.credentialGroups };
            if (!outsideRoomCeiling(candidate) && verdict(candidate, undefined) === undefined) {
              return judged(candidate, head, undefined, prior.rejectedSave.record);
            }
          }
          const kept = keepLastGood(binding, prior, head, prior.rejectedSave.reason, "already-additive", prior.rejectedSave.entry);
          if (kept !== undefined) return kept;
        }
        const held = prior?.kind === "live" || prior?.kind === "refused" ? prior : undefined;
        if (held?.entry !== undefined && held.version === head) {
          if (outsideRoomCeiling(held.entry)) {
            return { kind: "refused", reason: "room-not-allowed", version: head, entry: held.entry, ...(held.admitted === undefined ? {} : { admitted: held.admitted }) };
          }
          return judged(held.entry, head, held.admitted, held.kind === "live" ? held.record : undefined);
        }
        // A newer head's body reads on priority room, so no sweep waits holding urgent reads; with none, it closes and goes first.
        if (lane === "sweep" && reads.waitMs("priority") > 0) { schedule.urgent(agentId); return closed("head-body-unavailable", head); }
        if (!await reads.acquire("priority", signal)) return closed("head-body-unavailable", head);
        evaluated = await client.fetchVersion(agentId, head, recordOptions(binding)); reads.answered();
        // The head moved on while its body was read: that body is history, and never runs; the next read starts over.
        if ("envelope" in evaluated && evaluated.envelope.headVersion > head) {
          floors.set(agentId, evaluated.envelope.headVersion);
          schedule.urgent(agentId);
          return closed("head-advanced", head);
        }
      }
      if (!evaluated.ok) {
        if (evaluated.reason === "seat-retired") return { kind: "retired", version: head, operationId: tombstone(evaluated, binding) };
        // A body that does not decode is refused with the record's own fixed code, not a generic one.
        const reason = evaluated.reason === "record-malformed-at-head" && "decodeError" in evaluated && evaluated.decodeError !== undefined ? evaluated.decodeError : evaluated.reason;
        const badRecord = evaluated.reason === "record-malformed-at-head" ? badPublishedRecord(evaluated, agentId, head, reason) : undefined;
        if (badRecord !== undefined) {
          const kept = keepLastGood(binding, prior, head, reason, badRecord);
          if (kept !== undefined) return kept;
        }
        return closed(reason, head);
      }
      const record = evaluated.record;
      if (record.status === "removing") return { kind: "retired", version: record.version, operationId: record.removal?.operationId };
      const completed = complete(binding, record);
      if (typeof completed === "string") {
        if (record.status === "published") {
          const kept = keepLastGood(binding, prior, record.version, completed, record);
          if (kept !== undefined) return kept;
        }
        return closed(completed, record.version);
      }
      const next = judged(completed, record.version, prior?.kind === "live" || prior?.kind === "refused" ? prior.admitted : undefined, record);
      if (next.kind === "refused" && record.status === "published") {
        const kept = keepLastGood(binding, prior, record.version, next.reason, record, completed);
        if (kept !== undefined) return kept;
      }
      return next;
    } catch (error) {
      if (error instanceof SeatRecordError) return closed(error.code, head ?? 0);
      // A 429 pauses every read, logged once (read-budget.ts), and this agent is read first after it; another failure heals in the sweep.
      if (rateLimited(error)) { reads.paused(head === undefined ? "head" : "record", error.retryAfterSeconds); schedule.urgent(agentId); }
      else { log({ event: "page-source-sync-failed", agentId, reason: error instanceof SeatTransportError ? error.code : "unknown" }); schedule.nudge(agentId); }
      // A head was read but not its body: what ran before is no longer the head, so the agent closes until both read.
      return head === undefined ? undefined : closed("head-body-unavailable", head);
    }
  };

  // Every entry the host gets has commands and the browser no higher than the ceilings now, a held one included, so a
  // lower ceiling ends its command cards and standing rules while its retirement waits (host.ts). One that is not active
  // (draft, disabled, renewed, refused) has both off, so the host's off sweep ends its cards and rules; its record keeps
  // the ticks (ADR 0082). The browser holds no card or rule: each call reads the policy now (workspace/browser.ts).
  type Policy = HostEntry["agent"]["approvalPolicy"];
  const withSwitches = (entry: HostEntry, computer: Policy["computer"], browser: Policy["browser"] = "off"): HostEntry =>
    entry.agent.approvalPolicy.computer === computer && entry.agent.approvalPolicy.browser === browser ? entry
      : { ...entry, agent: { ...entry.agent, approvalPolicy: { ...entry.agent.approvalPolicy, computer, browser } } };
  const compose = (): HostEntry[] => current.filter((binding) => seen.get(binding.agent.agentId)?.kind !== "retired").map((binding) => {
    const now = seen.get(binding.agent.agentId);
    if (!pageReady) return withSwitches({ ...binding, profile: undefined, agent: { ...binding.agent, status: "disabled" } }, "off");
    if (now?.kind === "live") {
      const entry = renewed.has(binding.agent.agentId) ? { ...now.entry, agent: { ...now.entry.agent, status: "disabled" as const } } : now.entry;
      if (entry.agent.status !== "active") return withSwitches(entry, "off");
      const browser = browserCeiling(reporting) === "allow" ? entry.agent.approvalPolicy.browser : "off";
      return withSwitches(entry, lowerComputer(entry.agent.approvalPolicy.computer, commandCeiling(reporting)), browser);
    }
    // Refused by the host's check alone, on a token that still works: it listens only to say it is off (presence.ts),
    // where its record puts it, known by its page name, with no tool, model or instructions of the record.
    if (now?.kind === "refused" && now.offLine === true && now.entry !== undefined && !renewed.has(binding.agent.agentId)) {
      const name = now.entry.profile?.name;
      return withSwitches({ ...binding, profile: name === undefined ? undefined : { name }, agent: { ...binding.agent, status: "refused", offFixedBy: refusalFixedBy(now.reason), roomScope: now.entry.agent.roomScope } }, "off");
    }
    return withSwitches({ ...binding, profile: undefined, agent: { ...binding.agent, status: now === undefined || now.kind === "absent" ? "draft" : "disabled" } }, "off");
  });

  /** The claimed bindings now, and the agents bound since the last listing; a retired one stays until the host restarts, so its release is reported. */
  const bind = async (): Promise<ReadonlySet<string>> => {
    // The claims' holds end once `current` names what they bound, or at once when the listing failed.
    try { return await bindClaims(); } finally { options.gate?.settle(); }
  };
  const bindClaims = async (): Promise<ReadonlySet<string>> => {
    // A seat with an unacknowledged tombstone keeps its token file until its retirement settles (unfile).
    const retiring = new Set([...pending, ...[...seen].flatMap(([agentId, one]) => one.kind === "retired" && one.releasedAt === undefined ? [agentId] : [])]);
    const claimed = await options.claims?.bindings(fileBound, signal, retiring);
    schedule.claimed(options.claims?.pending() === true);
    if (claimed === undefined) return new Set();
    const bound = claimed.entries.map((entry) => applyClaimedCeiling(entry));
    const ids = new Set(bound.map((entry) => entry.agent.agentId));
    const kept = current.filter((entry) => !fileBound.has(entry.agent.agentId) && !ids.has(entry.agent.agentId) && seen.get(entry.agent.agentId)?.kind === "retired");
    const before = new Set(current.map((entry) => entry.agent.agentId));
    current = [...fileAgents(bindings), ...bound, ...kept];
    renewed = claimed.renewed;
    reporting.bindings = { ...bindings, roomCeiling: rooms(), agents: current };
    return new Set([...ids].filter((id) => !before.has(id)));
  };

  options.admission?.count(() => reservedIds({ freeSeats: bindings.freeSeats ?? [], admin: [],
    entries: current.filter((entry) => { const now = seen.get(entry.agent.agentId); return now?.kind !== "retired" || now.releasedAt === undefined; }) }));

  /** Rows the next claim listing is judged against: running, retiring and unclaimed free seats. */
  const prepareGate = (): void => {
    if (options.gate === undefined) return;
    const bots = new Map<string, string>();
    for (const entry of current) bots.set(entry.agent.agentId, entry.agent.userId);
    for (const seat of bindings.freeSeats ?? []) if (!bots.has(seat.seatId)) bots.set(seat.seatId, seat.botUserId);
    for (const [seatId, bot] of recordedBots) if (!bots.has(seatId)) bots.set(seatId, bot);
    for (const [agentId, bot] of options.adminBots?.() ?? []) if (!bots.has(agentId)) bots.set(agentId, bot);
    const retiringKept = current.filter((entry) => { const now = seen.get(entry.agent.agentId); return now?.kind === "retired" && now.releasedAt === undefined; }).length;
    const activeBound = current.filter((entry) => seen.get(entry.agent.agentId)?.kind !== "retired").length;
    const unclaimedFree = (bindings.freeSeats ?? []).filter((seat) => !current.some((entry) => entry.agent.agentId === seat.seatId)).length;
    const maxPlaces = limitsNow().effectiveMaxPlaces;
    const bound = new Set(current.map((entry) => entry.agent.agentId));
    const declaredFree = new Set((bindings.freeSeats ?? []).map((seat) => seat.seatId));
    const queueRefusals = negotiatedContract === undefined || reportsAtLeast(negotiatedContract, "1.8.0");
    options.gate.prepare({ activeBound, retiringKept, unclaimedFree, maxPlaces, bots, bound, declaredFree, queueRefusals, names: new Set(options.adminNames?.() ?? []) });
    // The page's rows only, against the page's limit: the operator's ceiling across owners is the PlaceAdmission's.
    const used = activeBound + retiringKept + unclaimedFree;
    if (used > maxPlaces) {
      const line = { event: "token-agent-over-capacity", activePlaces: used, maxPlaces, source: options.operatorMaxPlaces !== undefined && options.operatorMaxPlaces <= peer.adminMaxPlaces ? "operator" as const : "page" as const };
      const key = JSON.stringify(line);
      if (key !== overNoted) log(line);
      overNoted = key;
    }
  };

  /** Tries each tombstone that did not land. A failure leaves the seat paused; a success retires it. */
  const retryRetire = async (): Promise<void> => {
    if (options.places === undefined) return;
    for (const [agentId, row] of [...pendingRetire]) {
      const wrote = await options.places.retire(agentId, row.botUserId, row.operationId);
      if (!wrote) continue;
      pendingRetire.delete(agentId);
      paused.delete(agentId);
      held.delete(agentId);
      pending.add(agentId);
      seen.set(agentId, { kind: "retired", version: row.version, ...(row.operationId === undefined ? {} : { operationId: row.operationId }) });
    }
  };

  /**
   * After a 2xx report carried a seat's release-complete row, and a later reply's heads and the claims listing both
   * omit it, stamp the tombstone acknowledged and drop it from this process. A failed stamp is logged and tried again.
   */
  function acknowledgeReleases(): Promise<void> {
    const run = acking.then(async () => {
      const places = options.places;
      const heads = headIds;
      if (places === undefined || heads === undefined) return;
      const listed = options.claims?.listing();
      if (options.claims !== undefined && listed === undefined) return;
      const names = listed ?? new Set<string>();
      let pruned = false;
      for (const [agentId, at] of [...releaseReported]) {
        if (at >= headGen || heads.has(agentId) || names.has(agentId)) continue;
        const now = seen.get(agentId);
        if (now?.kind !== "retired" || now.releasedAt === undefined) continue;
        let ackedOk: boolean;
        try { ackedOk = await places.markAcked(agentId); } catch { ackedOk = false; }
        if (!ackedOk) {
          if (!ackFailed.has(agentId)) log({ event: "page-source-entry-refused", agentId, reason: "release-ack-failed" });
          ackFailed.add(agentId);
          continue;
        }
        ackFailed.delete(agentId);
        releaseReported.delete(agentId);
        current = current.filter((entry) => entry.agent.agentId !== agentId);
        seen.delete(agentId);
        floors.delete(agentId);
        pending.delete(agentId);
        releasing.delete(agentId);
        paused.delete(agentId);
        pausedSent.delete(agentId);
        held.delete(agentId);
        pruned = true;
      }
      if (pruned) reporting.bindings = { ...bindings, roomCeiling: rooms(), agents: current };
    });
    acking = run.catch(() => undefined);
    return run;
  }

  /** The plan's reads: the claim listing first, so an agent it binds is read at once with the plan's urgent ones. */
  const readPlan = async (plan: ReadPlan): Promise<void> => {
    await retryRetire();
    if (plan.claims && options.ids !== undefined) recordedBots = await options.ids.pageBots().catch(() => recordedBots);
    if (plan.claims) prepareGate();
    const fresh = plan.claims ? await bind() : new Set<string>();
    const urgent = plan.urgent === "all" ? undefined : new Set([...plan.urgent, ...fresh]);
    const lane = (agentId: string): PageReadLane | undefined => urgent === undefined || urgent.has(agentId) ? "priority" : agentId === plan.sweep ? "sweep" : undefined;
    await Promise.all(current.map(async (binding) => {
      const agentId = binding.agent.agentId;
      const chosen = lane(agentId);
      // A retirement is final, and only `settled` completes it: no read writes over it, before or after its await.
      // A tombstone that has not landed stays paused: a later head must not clear `held`.
      if (chosen === undefined || seen.get(agentId)?.kind === "retired" || pendingRetire.has(agentId)) return;
      const next = await read(binding, chosen);
      if (next === undefined) return;
      const was = seen.get(agentId);
      if (was?.kind === "retired" || pendingRetire.has(agentId)) return;
      if (next.kind === "refused" && next.reason !== "retired-store-unavailable" && (was?.kind !== "refused" || was.reason !== next.reason)) log({ event: "page-source-entry-refused", agentId, reason: next.reason });
      if (next.kind === "live" && next.rejectedSave !== undefined && (was?.kind !== "live" || was.rejectedSave?.version !== next.rejectedSave.version || was.rejectedSave.reason !== next.rejectedSave.reason)) {
        log({ event: "page-source-entry-refused", agentId, reason: next.rejectedSave.reason });
        rejectedReportDirty = true;
      }
      if (next.kind === "retired" && options.places !== undefined) {
        const wrote = await options.places.retire(agentId, binding.agent.userId, next.operationId);
        if (!wrote) {
          const entry = was?.kind === "live" ? was.entry : binding;
          seen.set(agentId, { kind: "live", entry, version: next.version, ...(was?.kind === "live" && was.admitted !== undefined ? { admitted: was.admitted } : {}), held: "retired-store-unavailable" });
          paused.add(agentId);
          held.add(agentId);
          pendingRetire.set(agentId, { version: next.version, operationId: next.operationId, botUserId: binding.agent.userId });
          log({ event: "page-source-entry-refused", agentId, reason: "retired-store-unavailable" });
          return;
        }
        paused.delete(agentId);
        held.delete(agentId);
        pendingRetire.delete(agentId);
      }
      if (next.kind === "retired") pending.add(agentId);
      seen.set(agentId, next);
    }));
    await acknowledgeReleases();
  };

  /** Released once the host confirmed the drain and the token's end, and a claimed agent's token file is gone; the page hears it at once. */
  const release = (agentId: string): void => {
    const now = seen.get(agentId);
    if (now?.kind !== "retired" || now.releasedAt !== undefined) return;
    pending.delete(agentId);
    seen.set(agentId, { ...now, releasedAt: new Date().toISOString() });
    void options.places?.markReleased(agentId);
    void report();
  };
  // Claimed agents the host released (and forgot) whose token file remains, true while it is removed: only that retries, each cycle.
  const releasing = new Map<string, boolean>();
  const unfile = (agentId: string): void => {
    if (options.claims === undefined || releasing.get(agentId) === true) return;
    releasing.set(agentId, true);
    void options.claims.release(agentId).catch(() => false).then((gone) => { if (gone) { releasing.delete(agentId); release(agentId); } else { releasing.set(agentId, false); wake(); } });
  };
  const settled = (one: Retirement): void => { if (one.outcome === "released") (options.claims === undefined || fileBound.has(one.agentId) ? release : unfile)(one.agentId); };

  /**
   * Every entry read whole judged again by the host's check, with no page read: the host's model routes changed
   * (main.ts), so an agent on a route that went away is refused, and one whose route is back runs again.
   */
  const rejudge = (): void => {
    const bindingById = new Map(current.map((entry) => [entry.agent.agentId, entry]));
    for (const [agentId, now] of seen) {
      if (held.has(agentId)) continue;
      const cached = now.kind === "live" || now.kind === "refused" ? now.entry : undefined;
      if (cached === undefined || now.kind === "absent" || now.kind === "retired") continue;
      const binding = bindingById.get(agentId);
      // Its credential groups as the binding gives them now, so a reloaded pageCredentialGroups is judged at once.
      const entry = binding === undefined ? cached : { ...cached, credentialGroups: binding.credentialGroups };
      if (now.kind === "live" && now.rejectedSave?.entry !== undefined) {
        const rejectedEntry = binding === undefined ? now.rejectedSave.entry : { ...now.rejectedSave.entry, credentialGroups: binding.credentialGroups };
        if ((binding === undefined || !outsideRoomCeiling(rejectedEntry)) && verdict(rejectedEntry, undefined) === undefined) {
          seen.set(agentId, judged(rejectedEntry, now.rejectedSave.version, undefined, now.rejectedSave.record));
          continue;
        }
      }
      const judgedNext: Seen = binding !== undefined && outsideRoomCeiling(entry)
        ? { kind: "refused", reason: "room-not-allowed", version: now.version, entry, ...(now.admitted === undefined ? {} : { admitted: now.admitted }) }
        : judged(entry, now.version, now.admitted, now.kind === "live" ? now.record : undefined);
      const next: Seen = judgedNext.kind === "live" && now.kind === "live" && now.rejectedSave !== undefined
        ? { ...judgedNext, rejectedSave: now.rejectedSave }
        : judgedNext;
      if (next.kind === "refused" && (now.kind !== "refused" || now.reason !== next.reason)) log({ event: "page-source-entry-refused", agentId, reason: next.reason });
      seen.set(agentId, next);
    }
  };

  const staticShape = (entry: HostEntry): string => JSON.stringify({
    ...entry,
    agent: { ...entry.agent, roomScope: { ...entry.agent.roomScope, roomIds: [] } },
  });
  // Room policy, page switches and static memberships may change. Identities stay fixed.
  const reloadBindings = async (via: "signal" | "request"): Promise<ReloadOutcome | undefined> => {
    if (options.readBindings === undefined) {
      if (await options.reconcileRooms?.(bindings.roomCeiling) === false) return { outcome: "refused", reason: "invalid" };
      return undefined;
    }
    let next: Registry;
    try { next = parseRegistry(options.readBindings(), options.envRooms); } catch {
      const refused: ReloadOutcome = { outcome: "refused", reason: "invalid" };
      log({ event: "token-agent-reload", via, ...refused });
      return refused;
    }
    const reject = (reason: Extract<ReloadOutcome, { outcome: "refused" }>["reason"]): ReloadOutcome => {
      const refused: ReloadOutcome = { outcome: "refused", version: next.version, reason };
      log({ event: "token-agent-reload", via, ...refused });
      return refused;
    };
    if (next.version < bindingsVersion) return reject("version-regressed");
    if (JSON.stringify(next.host) !== JSON.stringify(bindings.host)) return reject("host-settings-changed");
    if (next.agents.some((entry) => entry.agent.behaviour.team !== options.team.name)) return reject("team-mismatch");
    const oldAgentsById = new Map(bindings.agents.map((entry) => [entry.agent.agentId, entry]));
    if (next.agents.length !== oldAgentsById.size) return reject("identity-changed");
    for (const entry of next.agents) {
      const old = oldAgentsById.get(entry.agent.agentId);
      if (old === undefined || staticShape(old) !== staticShape(entry)) return reject("identity-changed");
    }
    const oldFreeById = new Map((bindings.freeSeats ?? []).map((seat) => [seat.seatId, seat]));
    const nextFreeSeats = next.freeSeats ?? [];
    if (nextFreeSeats.length !== oldFreeById.size) return reject("identity-changed");
    for (const seat of nextFreeSeats) {
      const old = oldFreeById.get(seat.seatId);
      if (old === undefined || JSON.stringify(old) !== JSON.stringify(seat)) return reject("identity-changed");
    }
    if (await options.reconcileRooms?.(next.roomCeiling) === false) return reject("invalid");
    bindings = next;
    bindingsVersion = next.version;
    options.claims?.setRooms(rooms() ?? []);
    declaredById = new Map(nextFreeSeats.map((seat) => [seat.seatId, seat]));
    const claimedNow = current
      .filter((entry) => !fileBound.has(entry.agent.agentId))
      .map((entry) => applyClaimedCeiling(entry));
    current = [...fileAgents(next), ...claimedNow];
    reporting.bindings = { ...bindings, roomCeiling: rooms(), agents: current };
    rejudge();
    return { outcome: "applied", version: next.version, started: 0, stopped: 0, updated: 0 };
  };

  let rejectedReportDirty = false;
  /** The plan's reads (or a judgement again, with `rejudge`), the registry they give the host when it changed, and each retirement tried again. */
  const cycle = async (plan: ReadPlan | "rejudge"): Promise<ReloadOutcome> => {
    if (plan === "rejudge") rejudge();
    else await readPlan(plan);
    for (const [agentId, running] of releasing) if (!running) unfile(agentId);
    const agents = compose();
    const key = registryKey(agents);
    const retire = new Set([...pending].filter((agentId) => !releasing.has(agentId)));
    const pauseDue = paused.size !== pausedSent.size || [...paused].some((id) => !pausedSent.has(id));
    if (change === undefined || (key === applied && retire.size === 0 && !pauseDue)) {
      if (rejectedReportDirty) { rejectedReportDirty = false; void report(); }
      return { outcome: "applied", version, started: 0, stopped: 0, updated: 0 };
    }
    rejectedReportDirty = false;
    // Only retirements to try again: the same registry, so the host restarts and updates nothing.
    const outcome = await change({ version: key === applied ? version : version + 1, agents, host: bindings.host }, { via: "source", retire, settled, pause: paused });
    if (outcome.outcome !== "applied") return outcome;
    pausedSent.clear();
    for (const id of paused) pausedSent.add(id);
    version = outcome.version;
    applied = key;
    // An agent stopped here for a replaced token starts again on the new one at the next plan.
    for (const id of renewed) schedule.urgent(id);
    renewed = new Set();
    // The page hears what changed now, not at the next steady report.
    void report();
    return outcome;
  };
  const sync = (plan: ReadPlan | "rejudge"): Promise<ReloadOutcome> => { const run = syncing.then(() => cycle(plan)); syncing = run.catch(() => undefined); return run; };
  const reloadAndSync = (via: "signal" | "request"): Promise<ReloadOutcome> => {
    const run = syncing.then(async () => {
      if (halted || signal?.aborted === true) return { outcome: "refused", reason: "stopping" } as const;
      const bound = await reloadBindings(via);
      if (bound?.outcome === "refused") return bound;
      if (via === "signal" && options.readBindings === undefined) return cycle("rejudge");
      const outcome = await cycle({ claims: true, urgent: "all" });
      if (bound !== undefined && outcome.outcome === "applied") {
        log({ event: "token-agent-reload", via, outcome: "applied", version: bound.version, started: outcome.started, stopped: outcome.stopped, updated: outcome.updated });
        void report();
      }
      return outcome;
    });
    syncing = run.catch(() => undefined);
    return run;
  };

  /** Unacknowledged tombstones from before this start: a missing token file replays release-complete, a present one settles. */
  const restoreRetired = async (): Promise<void> => {
    if (options.places === undefined) return;
    let rows: Awaited<ReturnType<PlaceStore["unacked"]>>;
    try { rows = await options.places.unacked(); } catch { throw new Error("token-agent-retired-store-unavailable"); }
    for (const row of rows) {
      let entry = current.find((one) => one.agent.agentId === row.agentId);
      if (entry === undefined && options.tokenFile !== undefined) {
        try {
          const restoredRooms = rooms() ?? [];
          entry = parseRegistry({ host: bindings.host, agents: [{
            agent: { agentId: row.agentId, userId: row.botUserId, username: "restored-bot", ownerUserId: row.botUserId, status: "disabled", tokenState: "present",
              roomScope: { mode: "channels_and_dm", roomIds: restoredRooms }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: options.team.name } },
            tokenFile: options.tokenFile(row.agentId),
          }] }).agents[0];
          if (entry !== undefined) current = [...current, entry];
        } catch { continue; }
      }
      if (entry === undefined) continue;
      const path = options.tokenFile?.(row.agentId);
      const gone = path === undefined ? row.releasedAt !== undefined : await access(path).then(() => false, () => true);
      const releasedAt = row.releasedAt ?? (gone ? new Date().toISOString() : undefined);
      if (gone && row.releasedAt === undefined) void options.places.markReleased(row.agentId);
      seen.set(row.agentId, { kind: "retired", version: 0, ...(row.operationId === undefined ? {} : { operationId: row.operationId }), ...(releasedAt === undefined ? {} : { releasedAt }) });
      if (releasedAt === undefined) pending.add(row.agentId);
    }
    reporting.bindings = { ...bindings, roomCeiling: rooms(), agents: current };
  };

  return {
    fileRooms: (id: string) => bindings.agents.find((entry) => entry.agent.agentId === id)?.agent.roomScope.roomIds,
    pageUpdateRequired: () => updateRequired,
    pageStatus: (id: string) => {
      const seat = seen.get(id);
      if (seat?.kind !== "live" && seat?.kind !== "refused") return;
      const rejected = seat.kind === "live" ? seat.rejectedSave : undefined;
      return {
        entry: seat.entry,
        refused: seat.kind === "refused" && (seat.entry === undefined || seat.entry.agent.status === "active"),
        lastRefusal: rejected && {
          at: rejected.record?.updatedAt, reason: rejected.reason,
          advice: refusalAdvice(rejected.reason, rejected.entry, options) ?? "Check the settings on the Agents page.",
        },
      };
    },
    /** What this host offers an agent now, from the same bindings the next report is built from (page-report.ts agentOffer). */
    offer: () => agentOffer({ ...reporting, internet: options.internet }),
    browserEnabled: () => browserCeiling(reporting) === "allow",
    commandsAllowed: () => commandCeiling(reporting) !== "off",
    async initial(): Promise<Registry> {
      if (options.ids !== undefined) {
        const { held: holding } = await options.ids.admitFile(bindings.agents);
        for (const [agentId, reason] of holding) {
          heldFile.add(agentId);
          fileBound.delete(agentId);
          log({ event: "token-agent-file-entry-held", agentId, reason });
        }
        current = fileAgents(bindings);
        reporting.bindings = { ...bindings, roomCeiling: rooms(), agents: current };
        if (!await options.ids.retireFiles(new Set(bindings.agents.map((entry) => entry.agent.agentId)))) log({ event: "token-agent-file-retire-failed" });
      }
      await restoreRetired();
      await readPlan({ claims: true, urgent: "all" });
      await sender.negotiate();
      // Nothing runs yet: a token replaced before the start is simply the one the host reads.
      renewed = new Set();
      const agents = compose();
      applied = registryKey(agents);
      const retiring = current.filter((b) => { const now = seen.get(b.agent.agentId); return now?.kind === "retired" && now.releasedAt === undefined; }).map((b) => withSwitches({ ...b, profile: undefined, agent: { ...b.agent, status: "disabled" as const } }, "off"));
      return { version, agents, host: bindings.host, ...(retiring.length === 0 ? {} : { retiring }), ...(held.size === 0 ? {} : { held: [...held] }) };
    },
    async watch(onChange: RegistryChange, stop: AbortSignal): Promise<void> {
      change = onChange;
      signal = stop;
      // Read through a call: the signal aborts while the loop waits.
      const stopped = (): boolean => stop.aborted;
      while (!stopped()) {
        const ids = current.map((one) => one.agent.agentId).filter((id) => seen.get(id)?.kind !== "retired");
        const plan = schedule.next(ids, reads.waitMs("sweep"), pending.size > 0);
        if (typeof plan !== "number") { await sync(plan).catch(() => undefined); continue; }
        // Until the next read is due, or a hint, a reload or the stop wakes the loop.
        await new Promise<void>((resolve) => {
          const done = (): void => { clearTimeout(timer); stop.removeEventListener("abort", done); wake = () => undefined; resolve(); };
          const timer = setTimeout(done, plan);
          wake = done; stop.addEventListener("abort", done);
        });
      }
      change = undefined;
      halted = true;
      sender.stop();
    },
    /** The host's state from now on: a report now, and after every change this source applies. */
    report(next: () => HostSnapshot): Promise<void> {
      snapshot = next;
      return report();
    },
    /** The claim listing and every head now, as a signed POST /reload asks (main.ts); reloads bindings first when configured. */
    request: (): Promise<ReloadOutcome> => reloadAndSync("request"),
    /** SIGHUP hook (main.ts): reloads TOKEN_AGENT_REGISTRY bindings and syncs heads when readBindings is configured. */
    reloadFromSignal: (): Promise<ReloadOutcome> | undefined => options.readBindings === undefined && options.reconcileRooms === undefined ? undefined : reloadAndSync("signal"),
    /** The host's model routes changed (main.ts): every entry judged again by the host's check, with no page read. */
    reevaluate: (): Promise<ReloadOutcome> => sync("rejudge"),
    /**
     * The entry check (ingress.ts entryCheckIngress): what saving `record` as this seat's next version would meet, as
     * publish judges a head's body: decoded with the seat's binding, completed, then the host's check (verdict) as a new
     * version is. A create has no bot or token yet. Its temporary identity never reaches the registry or admission.
     */
    async checkEntry(agentId: string, record: unknown, engineId: string): Promise<EntryCheck> {
      if (engineId !== options.engineId) return { outcome: "refused", reason: "engine-mismatch" };
      const unknown: EntryCheck = { outcome: "refused", reason: "unknown-agent" };
      const bound = () => current.find((one) => one.agent.agentId === agentId);
      const existing = bound();
      let binding = existing;
      if (binding === undefined) {
        const declared = declaredById.get(agentId);
        const recorded = recordedBots.get(agentId);
        if (!declared && !recorded && !(options.dynamicPlaces === true && dynamicAgentIdPattern.test(agentId))) return unknown;
        const retired = await options.places?.isRetired(agentId);
        if (retired === "unavailable") throw new Error("token-agent-retired-store-unavailable");
        // A retry can arrive between the claim and the first head. No published or retired id is a create.
        if (retired || (floors.get(agentId) ?? 0) > 0 || bound() !== undefined) return unknown;
        const seat = { seatId: agentId, botUserId: recorded ?? declared?.botUserId ?? "unbound", botUsername: "unbound" };
        const draft = claimEntry(seat, bindings.host, options.team.name, rooms() ?? [], "unbound");
        if (draft === undefined) return unknown;
        binding = applyClaimedCeiling(draft);
      }
      if (seen.get(agentId)?.kind === "retired" || pendingRetire.has(agentId)) return unknown;
      let decoded: AgentRecord110;
      try { decoded = decodeRecord110(JSON.stringify(record), recordOptions(binding)).record; }
      catch (error) {
        const reason = error instanceof SeatRecordError ? error.code : "record-malformed";
        const advice = refusalAdvice(reason, undefined, options);
        return { outcome: "refused", reason, ...(advice === undefined ? {} : { advice }) };
      }
      // Publish reads only this seat's own record, and a removal is no record that runs.
      if ((existing === undefined || seen.get(agentId)?.kind === "absent") && decoded.version !== 1) return unknown;
      if (decoded.id !== agentId) return { outcome: "refused", reason: "record-envelope-binding-mismatch" };
      if (decoded.status === "removing") return { outcome: "refused", reason: "record-invalid" };
      const completed = complete(binding, decoded);
      if (typeof completed === "string") {
        const advice = refusalAdvice(completed, undefined, options);
        return { outcome: "refused", reason: completed, ...(advice === undefined ? {} : { advice }) };
      }
      const reason = verdict(completed, undefined);
      if (reason === undefined) return { outcome: "ok" };
      const advice = refusalAdvice(reason, completed, options);
      return { outcome: "refused", reason, ...(advice === undefined ? {} : { advice }) };
    },
  } satisfies RegistrySource & { pageUpdateRequired(): boolean; pageStatus(id: string): PageStatus | undefined; offer(): ReturnType<typeof agentOffer>; browserEnabled(): boolean; commandsAllowed(): boolean; request(): Promise<ReloadOutcome>; reloadFromSignal(): Promise<ReloadOutcome> | undefined; reevaluate(): Promise<ReloadOutcome>; checkEntry(agentId: string, record: unknown, engineId: string): Promise<EntryCheck> };
}
