import type { Config } from "../config.ts";
import { maxSecretBytes, Matcher } from "./matcher.ts";
import { reveal } from "./reveal.ts";
import { managedKey, seal, type Secret } from "./types.ts";

/** The longest value the scanner registers, for a reader that must never accept more (consumers/model-key-file.ts). */
export { maxSecretBytes };

/**
 * The installation's registered values and the one place the matcher is built (design 2b section 1).
 *
 * Values are held by sources with stable ids: one per configured agent (`agent:<id>`), the values a reload
 * displaced while the old grant can still be used (`previous:<id>`), and one per derived credential owner
 * (`derived:<owner>`). A value stays registered while any source holds it. When the last source lets it go it
 * is retired: still matched until its protection ends, then dropped.
 *
 * Protection after retirement is the later of two ends, never shortened by either:
 * - the local window, 60 minutes on the process's monotonic clock from the moment the value left its last
 *   source (a wall-clock step neither shortens nor stretches it);
 * - the restored end from the authoritative restore or rotation state: its remaining time, or unknown, which
 *   holds the value until a later authoritative restore gives a finite end.
 *
 * Every exit asks for the current matcher at its handoff. A derived addition changes the matcher
 * generation without ending the epoch for work that rescans its content.
 *
 * The shared engine serves only after `publishServing` succeeds for its serving acquisition: the complete,
 * strictly validated grant set and the authoritative restore, published together. `servingReady` is the gate.
 */
export const retiredWindowMs = 60 * 60_000;

/**
 * Whether any of `texts` holds one of `credentials`: in any form the log scanner withholds (matcher.ts), or as plain text
 * for a credential too short for the scanner. A comparison with the values given alone; it registers nothing and reads
 * no other state (route admission, token-agent/model-routes.ts).
 */
export function holdsCredential(texts: readonly string[], credentials: readonly (string | Secret)[]): boolean {
  const values = credentials.map((credential) => reveal(credential)).filter((value) => value !== "");
  const scanned = values.filter(supported);
  const matcher = scanned.length === 0 ? undefined : new Matcher(scanned);
  const plain = values.filter((value) => !supported(value));
  return texts.some((text) => matcher?.has(Buffer.from(text)) === true || plain.some((value) => text.includes(value)));
}
interface Entry { sources: Set<string>; localEnd?: number; restoredEnd?: number }
const entries = new Map<string, Entry>();
const sources = new Map<string, Set<string>>();
let generation = 0;
let epoch = 0;
let built: { generation: number; matcher: Matcher } | undefined;
const clock = () => performance.now();
function advance() {
  generation++;
  epoch++;
}

/**
 * Strict holders bind scope and `generation` while rescanning holders bind scope and `epoch` (decision 110, rule b).
 * Both counters are process-local and never persisted.
 */
export interface Fence { readonly generation: number; readonly epoch: number; readonly scope: string }
export function fence(scope: string): Fence {
  const ready = contentReady();
  return Object.freeze({ generation: ready ? scanGeneration() : -1, epoch: ready ? epoch : -1, scope });
}
export function fenceHolds(stamped: Fence, scope: string): boolean {
  return contentReady() && stamped.scope === scope && stamped.generation === scanGeneration();
}
/**
 * A derived addition is safe only if every handoff then scans the exact bytes it releases with
 * `currentMatcher()` before any await. The content exception, anonymousReleaseChecks.writeRead, carries
 * no content, only fixed identifiers (destination, tool name and actor ids) and status. Any content
 * added to that row must be scanned there with `checkJson`.
 * After the check, the approved credential consumer (`prepareAttachment`, plus `endpoint` for a whole-address
 * connector) writes only the pinned registered credential, unscanned by design, and never carries content.
 */
export function fenceHoldsRescanning(stamped: Fence, scope: string): boolean {
  return contentReady() && stamped.scope === scope && stamped.epoch === epoch;
}

export interface Registration { readonly source: string; readonly values: readonly (string | Secret)[] }
/** A protected retired value from the authoritative state: its remaining protection, or none given when unknown. */
export interface RestoredValue { readonly value: string | Secret; readonly remainingMs?: number }
/**
 * The authoritative restore for one serving acquisition and grant revision, or the statement that it is
 * unavailable. A restore owned by another acquisition or revision is not authoritative here.
 */
export type RestoreState =
  | { readonly authoritative: true; readonly acquisition: string; readonly revision: number; readonly retired: readonly RestoredValue[] }
  | { readonly authoritative: false };

const supported = (value: string) => {
  const bytes = Buffer.from(value);
  return bytes.toString() === value && bytes.length >= 12 && bytes.length <= maxSecretBytes;
};

/**
 * The plain values of a registration. Strict: a value the matcher cannot hold, including a resolved credential
 * that equals the managed placeholder's spelling, refuses everything before any change. Not strict (the legacy
 * engine, outside the promise): such a value is left out.
 */
function plainValues(values: readonly (string | Secret)[], strict: boolean) {
  const plain = values.map(value => reveal(value));
  if (strict && plain.some(value => !supported(value) || value === managedKey)) throw new Error("token-unsupported");
  return new Set(plain.filter(value => supported(value) && value !== managedKey));
}

function retire(value: string, source: string, now: number) {
  const entry = entries.get(value);
  if (!entry) return false;
  entry.sources.delete(source);
  if (entry.sources.size > 0) return false;
  entry.localEnd = Math.max(entry.localEnd ?? 0, now + retiredWindowMs);
  return true;
}

/** `source` holds exactly `next`. A value held again keeps its protection floors; they only ever grow. */
function hold(source: string, next: ReadonlySet<string>, now: number) {
  let changed = false;
  for (const value of sources.get(source) ?? []) if (!next.has(value)) changed = retire(value, source, now) || changed;
  for (const value of next) {
    const entry = entries.get(value) ?? { sources: new Set<string>() };
    if (!entries.has(value) || entry.sources.size === 0) changed = true;
    entry.sources.add(source);
    entries.set(value, entry);
  }
  if (next.size) sources.set(source, new Set(next));
  else sources.delete(source);
  return changed;
}

function validated(registrations: readonly Registration[], strict: boolean) {
  const next = new Map<string, Set<string>>();
  for (const { source, values } of registrations) {
    if (!/^agent:[\w.-]{1,128}$/.test(source) || next.has(source)) throw new Error("registration-source-invalid");
    next.set(source, plainValues(values, strict));
  }
  return next;
}

/** The grant revision each agent's current values came from, so a reload holds them as that revision's previous values. */
const agentRevisions = new Map<string, number>();

/**
 * Each agent source holds exactly its new values; an `agent:` source missing from `next` has ended. With a
 * `revision`, a value an agent no longer holds moves to `previous:<id>:<old revision>`, held until that revision's
 * `releasePrevious`; without one (the legacy engine), it retires now. Returns whether the set changed.
 */
function publish(next: ReadonlyMap<string, ReadonlySet<string>>, revision?: number) {
  const now = clock();
  let changed = false;
  const agents = new Set([...sources.keys()].filter(source => source.startsWith("agent:")));
  for (const source of new Set([...agents, ...next.keys()])) {
    const values = next.get(source) ?? new Set<string>();
    const agent = source.slice("agent:".length);
    if (revision !== undefined) {
      const displaced = [...sources.get(source) ?? []].filter(value => !values.has(value));
      const previous = `previous:${agent}:${String(agentRevisions.get(agent) ?? 0)}`;
      if (displaced.length) changed = hold(previous, new Set([...sources.get(previous) ?? [], ...displaced]), now) || changed;
      if (values.size) agentRevisions.set(agent, revision);
      else agentRevisions.delete(agent);
    }
    changed = hold(source, values, now) || changed;
  }
  return changed;
}

/** The legacy engine's publication (not strict, no reload): its one agent's values. Tests use it too. */
export function publishInstallation(registrations: readonly Registration[], strict: boolean) {
  if (publish(validated(registrations, strict))) advance();
}

/**
 * The serving state (decision 110, rule a): one owning acquisition, the grant revision it is serving, and whether
 * that revision's publication has fully succeeded. Ready is earned on each publication and never left over.
 */
let serving: { readonly acquisition: string; revision: number; ready: boolean } | undefined;
let publicationRequired = false;
/** The shared engine starts closed. Diagnostics read the matcher directly. */
export function requireServingPublication() { publicationRequired = true; }
export function contentReady() { return !publicationRequired || serving?.ready === true; }

/** What a serving publication must hold: the acquisition, its grant revision, and each expected agent's slot count. */
export interface ServingPublication {
  readonly acquisition: string;
  readonly revision: number;
  readonly expected: ReadonlyMap<string, number>;
  readonly grants: readonly Registration[];
  readonly restore: RestoreState;
}

/**
 * The shared engine's serve gate. Every attempt, a reload included, first marks the acquisition not ready; it is
 * ready again only when this publication has fully succeeded:
 * 1. another acquisition still owns serving: refused, its state untouched;
 * 2. a revision older than one already published: refused;
 * 3. the restore is not authoritative for this acquisition and this revision;
 * 4. the grants are not exactly the expected agents, each with exactly its expected number of slots;
 * 5. a value is unsupported (strict), or the restore holds conflicting records for one value.
 * Then the restore and the grants are applied together and the acquisition is marked ready.
 * A change to either advances both counters once.
 */
export function publishServing(publication: ServingPublication) {
  requireServingPublication();
  const wasReady = serving?.ready;
  try { applyServing(publication); }
  catch (error) {
    if (wasReady && !serving?.ready) advance();
    throw error;
  }
}

function applyServing(publication: ServingPublication) {
  const { acquisition, revision, expected, grants, restore } = publication;
  if (serving && serving.acquisition !== acquisition) throw new Error("serving-owned-elsewhere");
  const published = serving?.revision;
  serving = { acquisition, revision: published ?? revision, ready: false };
  if (published !== undefined && revision < published) throw new Error("revision-stale");
  if (!restore.authoritative || restore.acquisition !== acquisition || restore.revision !== revision) throw new Error("restore-unavailable");
  const next = validated(grants, true);
  const agents = [...next.keys()].map(source => source.slice("agent:".length));
  if (agents.length !== expected.size || agents.some(agent => !expected.has(agent))) throw new Error("registration-incomplete");
  for (const [source, values] of next) if (values.size !== expected.get(source.slice("agent:".length))) throw new Error("registration-incomplete");
  const retired = validatedRestore(restore.retired);
  const restored = applyRestore(retired);
  const changed = publish(next, revision);
  serving = { acquisition, revision, ready: true };
  if (restored || changed) advance();
}
/** Whether this acquisition is serving this grant revision, fully published. Nothing protected serves without it. */
export const servingReady = (acquisition: string, revision: number) =>
  serving?.acquisition === acquisition && serving.revision === revision && serving.ready;
/** The owning acquisition is lost or closing: nothing serves under it, and open streams stop. Another owner cannot end it. */
export function endServing(acquisition: string) {
  if (serving?.acquisition !== acquisition) return false;
  serving = undefined;
  advance();
  return true;
}
/** A grant revision an agent served before a reload can no longer be used: its displaced values retire now. */
export function releasePrevious(acquisition: string, agentId: string, revision: number) {
  if (serving?.acquisition !== acquisition) throw new Error("serving-owned-elsewhere");
  if (hold(`previous:${agentId}:${String(revision)}`, new Set(), clock())) advance();
}

/**
 * A credential a consumer derives at run time, such as a Zoho access token, registered strictly before its
 * first use. It stays registered until `releaseDerived` with the same owner and value, called once the
 * provider's expiry or revocation is confirmed; the window then starts.
 */
export function registerDerived(owner: string, value: string | Secret) {
  const source = "derived:" + owner;
  const added = plainValues([value], true);
  if (hold(source, new Set([...sources.get(source) ?? [], ...added]), clock())) generation++;
}

export function validateDerived(value: unknown): Secret {
  if (typeof value !== "string" || !supported(value) || value === managedKey) throw new Error("token-unsupported");
  return seal(value);
}
export function releaseDerived(owner: string, value: string | Secret) {
  const source = "derived:" + owner;
  const gone = plainValues([value], false);
  // Retiring a value keeps it in the matcher for its protection window.
  hold(source, new Set([...sources.get(source) ?? []].filter(held => !gone.has(held))), clock());
}

/** Custody has proved this lifecycle's protection window elapsed. Other sources
 * and independent local or restored retention floors still protect a shared value. */
export function dropProvedDerivedSource(slot: string, lifecycle: string) {
  const source = slot + ":" + lifecycle;
  for (const value of sources.get(source) ?? []) entries.get(value)?.sources.delete(source);
  sources.delete(source);
  prune(clock());
}

/** The whole restored set, validated before any of it applies: valid times, supported values, no conflicting duplicates. */
function validatedRestore(retired: readonly RestoredValue[]) {
  const seen = new Map<string, number | undefined>();
  for (const { value, remainingMs } of retired) {
    if (remainingMs !== undefined && (!Number.isFinite(remainingMs) || remainingMs < 0)) throw new Error("restore-invalid");
    const [plain] = plainValues([value], true);
    if (plain === undefined) throw new Error("token-unsupported");
    if (seen.has(plain) && seen.get(plain) !== remainingMs) throw new Error("restore-conflict");
    seen.set(plain, remainingMs);
  }
  return [...seen].map(([plain, remainingMs]) => ({ plain, remainingMs }));
}
/**
 * Restored protection floors only grow. A finite floor is never shortened by a later, shorter restore; an unknown
 * floor (held until known) becomes finite only when an authoritative restore supplies the end. The floor is kept
 * whether or not a source holds the value now, so a value held again and released keeps it.
 */
function applyRestore(retired: readonly { plain: string; remainingMs: number | undefined }[]) {
  const now = clock();
  let changed = false;
  for (const { plain, remainingMs } of retired) {
    const entry = entries.get(plain) ?? { sources: new Set<string>() };
    const end = remainingMs === undefined ? Number.POSITIVE_INFINITY : now + remainingMs;
    const floor = entry.restoredEnd === undefined || entry.restoredEnd === Number.POSITIVE_INFINITY ? end : Math.max(entry.restoredEnd, end);
    if (!entries.has(plain) || floor !== entry.restoredEnd) changed = true;
    entry.restoredEnd = floor;
    entries.set(plain, entry);
  }
  return changed;
}

/**
 * Protected retired values from the authoritative restore or rotation state, outside a serving publication.
 * The whole set is validated before any change.
 */
export function restoreRetired(retired: readonly RestoredValue[]) {
  if (applyRestore(validatedRestore(retired))) advance();
}

/** A credential's value, or its setting's own value unless that is the managed placeholder, which is inert. */
const configured = (credential: Secret | undefined, slot: string | undefined) => credential ?? (slot === managedKey ? undefined : slot);
const present = (value: string | Secret | undefined): value is string | Secret => value !== undefined && value !== "";

/**
 * The host's integration credentials beside its model key: the GitHub token, the Jira token and the web search key.
 * A configured agent registers them with the scanner (agentRegistration), and route admission refuses a route name that
 * holds one (token-agent/model-routes.ts), since a route name goes out raw on /healthz, the Agents page report, /metrics
 * and to the provider, which the scanner does not cover.
 */
export function hostCredentials(config: Config): (string | Secret)[] {
  return [
    configured(config.github.credential, config.github.token),
    config.jira?.apiToken,
    config.web?.provider === "brave" || config.web?.provider === "tavily" ? config.web.credential : undefined,
  ].filter(present);
}

/** A configured agent's registration: its model key and the host's integration credentials. */
export function agentRegistration(agentId: string, config: Config): Registration {
  return { source: "agent:" + agentId, values: [configured(config.model.credential, config.model.apiKey), ...hostCredentials(config)].filter(present) };
}

/** Expected distinct credential counts for each agent registration, computed inside the secret boundary. */
export function expectedRegistrationCounts(registrations: readonly Registration[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [source, values] of validated(registrations, true)) {
    counts.set(source.slice("agent:".length), values.size);
  }
  return counts;
}

function prune(now: number) {
  for (const [value, entry] of entries) {
    if (entry.sources.size) continue;
    if (now >= Math.max(entry.localEnd ?? Number.NEGATIVE_INFINITY, entry.restoredEnd ?? Number.NEGATIVE_INFINITY)) {
      entries.delete(value);
      built = undefined; // A smaller matcher still accepts everything already checked.
    }
  }
}

/** The matcher generation. A strict fence rejects every change, including a derived addition. */
export function scanGeneration() {
  prune(clock());
  return generation;
}

/** The matcher for every registered value, active or still protected, as of now. */
export function currentMatcher(): Matcher {
  const now = scanGeneration();
  if (built?.generation !== now) built = { generation: now, matcher: new Matcher([...entries.keys()]) };
  return built.matcher;
}
