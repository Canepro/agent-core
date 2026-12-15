// The engine's live view of the connector registry (decisions 446, 448, 455). The engine only reads the file the
// operator command writes; each use looks at it again, so a removed connector or an unapproved tool is gone from the
// catalogue and from every agent's next run without a restart. A tool whose listed definition no longer has the
// approved digest is dropped here until the operator lists it again and approves the new definition. A timer lists
// every connector with an approved tool again, so a change on the server is caught within that interval (decision
// 462). The operator's data zones and each one's memory choice are logged whenever the registry is loaded. Each call
// attempt resolves its connector's credential once and checks its keyed fingerprint against the one the operator's
// last save stored (ADR 0072 P2): a value swapped behind an unchanged reference closes the connector, recorded in the
// engine's own drop file, until the operator reseeds it. With connector actions on (TOKEN_AGENT_CONNECTOR_ACTIONS,
// ADR 0072 P3) every listed tool with usable arguments opens at its live class, and the token host's approval gate
// decides each call; off, only `free-read` tools the server or the operator calls read-only open, as before.
import { statSync } from "node:fs";
import type { CatalogueToolEntry } from "../contract/builder.ts";
import type { GitHubMode } from "../tools/catalogue.ts";
import type { AttemptAuthority, ConnectionChecks } from "../connections/authority.ts";
import { vettedDestination, type Connection, type ConnectionFence, type DataZone, type SlotGeneration } from "../connections/profile.ts";
import { resolveMaxFrameBytes } from "../connections/fetch.ts";
import { catalogueNote } from "../connections/description.ts";
import { definitionDigest, toolLiteralsRefusal, type Definition } from "../connections/listing.ts";
import { discoverConnector } from "./discovery.ts";
import type { ConnectorRunPolicy } from "../connections/runtime-tools.ts";
import { noteConnectorCall } from "../token-agent/metrics.ts";
import {
  approvedTools, ConnectorRefusal, connectorConnection, connectorFence, credentialed, dropKey, dropsFileFor, emptyRegistry, invalidationKey, invalidationLive,
  isActingTool, literalsHidden, liveClass, modelDescriptionInfo, opensWith, readDrops, readFingerprintKey, readRuntimeRegistry, readStampedRegistry, runsFree, setZone, writeDrops, type Zone,
  type ConnectorPolicy, type CredentialInvalidation, type Drop, type PreMigrationConnector, type PreMigrationConnectorRegistry, type ToolClass,
} from "./registry.ts";
import {
  buildConnectorListingPayload, compareUtf16, DEFINITION_INCOMPATIBLE_FOR_SETUP_REASON,
  isReceiverCompatibleToolDefinition, normalizeToolDefinition, setupConnectorHost, setupZoneMeaning,
  type ConnectorListingPayload, type SeatSetupConnector, type SeatSetupConnectorTool, type SeatSetupZone,
} from "../seats/setup.ts";
import { credentialFingerprint, protectConnectorUrl, protectSecret, readSecret, sameFingerprint, type SecretSource } from "../consumers/connector.ts";
import { connectorChecks, readConnectorCredential, runOperations, type ConnectorCredential } from "./secret.ts";
import { zoneCheck, zoneImpactOf, type ZoneAgent } from "./zones.ts";
import { connectorToolId, connectorToolLabel } from "./tool-id.ts";
import type { ConnectorWithheldReason } from "../seats/tool-refusals.ts";

export type ConnectorZoneRefusal = "connector-zone-mixed" | "connector-memory-off";

/**
 * Why a connector tool an agent lists is withheld from answers now, as the fixed code the Agents page and /healthz
 * carry; the agent keeps running without it.
 */
export type WithheldReason = ConnectorWithheldReason;

export interface ConnectorRuntimeOptions {
  readonly registryFile: string;
  readonly secrets: SecretSource;
  /** The page agents the connectors are open to: the installation's seats. */
  readonly agents: readonly string[];
  readonly log: (line: Record<string, unknown>) => void;
  /** A private CA for the connector's TLS (rehearsals); none uses the system's. */
  readonly ca?: string;
  readonly timeoutMs?: number;
  /** Maximum inbound MCP response frame size in bytes (65,536 to 1,048,576; 262,144 when omitted). */
  readonly maxFrameBytes?: number | undefined;
  /** The engine's own drop file (`seats.connectors.dropsFile`); beside the registry by default. */
  readonly dropsFile?: string | undefined;
  /** Operator GitHub tool mode (`tools.github.mode`); `token` by default. */
  readonly githubMode?: GitHubMode | undefined;
  /** TOKEN_AGENT_CONNECTOR_ACTIONS (ADR 0072 P3): every listed tool opens at its live class, behind the approval gate. */
  readonly actions?: boolean | undefined;
  /** Read-only inspection mode (self-check.ts): disables all writes to the drops file on disk. */
  readonly readOnly?: boolean | undefined;
}

/**
 * What the approval gate reads of one open connector tool now (ADR 0072 P3): the registration it belongs to, the public
 * host the card names, its listed name and digest, its live class and the connector's policy. Never a secret.
 */
export interface ActingTool {
  /** The tool's record id, as `connector-call` and the agent's tool list name it. */
  readonly toolId: string;
  readonly registrationId: string;
  readonly connector: string;
  readonly host: string;
  readonly tool: string;
  readonly digest: string;
  readonly class: ToolClass;
  readonly policy: ConnectorPolicy;
  /** `none` for an `--auth none` connector, `shared` for every shared-credential mode, or the asker's own account. */
  readonly credentialMode: CredentialMode;
  /** The registration's credential generation, bumped by each operator save that reseeds it (ADR 0072). */
  readonly credentialGeneration: number;
  /** The public endpoint, origin and public path, never a whole-address secret's path or query (ADR 0072). */
  readonly endpoint: string;
  /** Whether the tool opens only because connector actions are on, so it may change something (not a `runsFree` read). */
  readonly mayAct: boolean;
  /** The stored approved definition and its narrowed arguments: a call's arguments are made canonical against them. */
  readonly definition: Definition;
  readonly arguments: Connection["tools"][number]["arguments"];
}

/** How a connector's calls are signed in (ADR 0072): no credential, a shared credential or the asker's token. */
export type CredentialMode = "none" | "shared" | "personal";
const credentialModeOf = (connector: Pick<PreMigrationConnector, "auth" | "personal">): CredentialMode => connector.personal ? "personal" : connector.auth === "none" ? "none" : "shared";

/** One registration's state as the standing rules depend on it: its policy, credential and each tool's digest and class. */
export interface RegistrationState {
  readonly connector: string;
  readonly policy: string;
  readonly credential: string;
  readonly credentialMode: CredentialMode;
  readonly credentialGeneration: number;
  readonly tools: ReadonlyMap<string, { readonly digest: string; readonly class: ToolClass }>;
}

/**
 * One registration as the operator's file holds it now, every tool listed whether or not it opens (ADR 0072 P3): what
 * a start-up or reload check of the standing rules compares each rule with. `opens` says whether a tool opens at all.
 */
export interface RegistrationView {
  readonly connector: string;
  readonly policy: ConnectorPolicy;
  readonly credentialMode: CredentialMode;
  readonly credentialGeneration: number;
  readonly tools: readonly { readonly toolId: string; readonly tool: string; readonly digest: string; readonly class: ToolClass; readonly opens: boolean }[];
}

/** How often the engine lists approved connectors again by default: 15 minutes (decision 462). */
export const DEFAULT_RELIST_MINUTES = 15;
/** Listings that fail in a row before a connector's approvals close until one succeeds (decision 471). */
export const RELIST_FAILURE_LIMIT = 2;

type Approved = ReturnType<typeof approvedTools>;
function admissionTools(registry: PreMigrationConnectorRegistry, actions: boolean) {
  const approved = approvedTools(registry, actions);
  const disabledActions: Approved = actions ? new Map()
    : new Map([...approvedTools(registry, true)].filter(([id, { tool }]) => !approved.has(id) && isActingTool(tool)));
  return { approved, disabledActions };
}

const slotGeneration = 1;

export interface ConnectorRuntimeSetup {
  /** False when the configured registry file could not be read or parsed; the reporter then withholds `setup`. */
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly connectors: readonly SeatSetupConnector[];
  readonly zones: readonly SeatSetupZone[];
  readonly listings: readonly ConnectorListingPayload[];
  readonly unmigrated: readonly { readonly name: string; readonly reason: "registration-migration-required" }[];
}

export function connectorRuntime(options: ConnectorRuntimeOptions) {
  const maxFrameBytes = options.maxFrameBytes === undefined ? undefined : resolveMaxFrameBytes(options.maxFrameBytes);
  let key = "";
  let registry: PreMigrationConnectorRegistry = emptyRegistry;
  let unmigrated: readonly string[] = Object.freeze([]);
  let legacy = false;
  let approved: Approved = new Map();
  /**
   * With connector actions off, the tools that would act behind a card were they on (registry.ts isActingTool): still
   * admissible, so an agent that lists one keeps running, and always withheld as `connector-actions-disabled`. Never
   * compiled, listed in the catalogue or relisted; empty with actions on or the file unreadable.
   */
  let disabledActions: Approved = new Map();
  const actions = options.actions === true;
  const readOnly = options.readOnly === true;
  const opens = opensWith(actions);
  /** Listeners told each time the operator's file loads, with the registrations before and after (host.ts withdrawals). */
  const sandboxListeners: (() => void)[] = [];
  const listeners: ((before: ReadonlyMap<string, RegistrationState>, after: ReadonlyMap<string, RegistrationState>) => void)[] = [];
  /** Listeners told when a call finds a registration's credential changed behind its reference (host.ts withdrawals). */
  const credentialListeners: ((registrationId: string, connector: string) => void)[] = [];
  let states: ReadonlyMap<string, RegistrationState> = new Map();
  const stateOf = (live: PreMigrationConnectorRegistry): ReadonlyMap<string, RegistrationState> => new Map(live.connectors.flatMap((c) => c.registrationId === undefined ? [] : [[c.registrationId, {
    connector: c.name, policy: JSON.stringify(c.policy), credential: `${String(c.credentialGeneration)}:${c.fingerprint ?? ""}`,
    credentialMode: credentialModeOf(c), credentialGeneration: c.credentialGeneration,
    tools: new Map(c.tools.filter(opens).map((t) => [t.name, { digest: t.digest, class: liveClass(t, c.policy) }])),
  }] as const]));
  /** Approved tools whose stored definition does not hash to its own stored digest: withheld, never approved. */
  let unverified: ReadonlySet<string> = new Set();
  let dropsUnreadable = false;
  let registryUnreadable = false;
  /** The operator's file was missing at the last read: it lists nothing knowable, so no drop goes. */
  let registryAbsent = false;
  let registryError: string | undefined;
  /** Once the start-up listing is on (`startRelist`), a connector's tools open only after a listing since start has
   * matched their approved digests (decision 476). Until then every connector is unverified. */
  let verifyAtStart = false;
  const verified = new Set<string>();
  /**
   * The engine's own drops (decision 468: one writer per file): approvals whose listed definition no longer has the
   * approved digest, by connector, tool and that digest, kept in the engine's drop file across restarts. The
   * operator's file is never written here; re-approving a new digest there clears the drop by not matching it.
   */
  const dropsFile = dropsFileFor(options.registryFile, options.dropsFile);
  let drops: Drop[];
  /** Credentials the engine saw change behind an unchanged reference (ADR 0072 P2), kept in the same file. */
  let invalidations: CredentialInvalidation[];
  try { ({ drops, credentialInvalidations: invalidations } = readDrops(dropsFile)); }
  catch (error) {
    // An unreadable drop file must not reopen what was dropped: until it is fixed, no connector tool is approved.
    drops = [];
    invalidations = [];
    dropsUnreadable = true;
    options.log({ event: "connector-drops-refused", reason: error instanceof ConnectorRefusal ? error.code : "connector-drops-unreadable" });
  }
  const dropped = new Set(drops.map((d) => dropKey(d.connector, d.tool, d.digest)));
  const invalidated = new Set(invalidations.map(invalidationKey));
  /** Drops not yet saved; their connectors' tools all stay closed until a save succeeds (decision 471). */
  const pending = new Map<string, Drop>();
  /** Invalidations not yet saved: their connectors stay closed in memory, and each relist tick tries the save again. */
  const pendingInvalid = new Map<string, CredentialInvalidation & { connector: string }>();
  /** Registrations and generations whose never-seeded credential was logged: once each, in memory, never on disk. */
  const unseededLogged = new Set<string>();
  /** Connectors whose listing failed `RELIST_FAILURE_LIMIT` times running: closed until a listing succeeds. */
  const failures = new Map<string, number>();
  const unreachable = new Set<string>();
  // A drop stays while the operator's file still lists that tool with that digest, approved or not, so unapproving
  // and approving the same digest never reopens it. Only a digest the file no longer lists at all goes; and nothing
  // goes while the file cannot be read (decision 476).
  const listedIn = (live: PreMigrationConnectorRegistry, d: Drop) =>
    live.connectors.some((c) => c.name === d.connector && c.tools.some((t) => t.name === d.tool && t.digest === d.digest));
  /**
   * Writes both lists as the drop file and, only once it is on disk, makes them the state held in memory; false when
   * the write fails or the file could not be read at start (it is never overwritten then: what it held is not lost).
   */
  function saveDrops(next: Drop[], nextInvalid: CredentialInvalidation[]): boolean {
    if (readOnly || dropsUnreadable) return false;
    try { writeDrops(dropsFile, { drops: next, credentialInvalidations: nextInvalid }); }
    catch {
      options.log({ event: "connector-drops-save-failed", reason: "connector-drops-unwritable" });
      return false;
    }
    drops = next;
    invalidations = nextInvalid;
    dropped.clear();
    for (const d of next) dropped.add(dropKey(d.connector, d.tool, d.digest));
    invalidated.clear();
    for (const i of nextInvalid) invalidated.add(invalidationKey(i));
    return true;
  }
  /**
   * Saves the drop file with every pending drop and invalidation, then, only once that is on disk, counts them. Each
   * list keeps its own rule: a drop while the operator's file lists its digest, an invalidation while the file holds
   * its generation and fingerprint; neither rule ever filters the other's list.
   */
  function savePending(): void {
    if (pending.size === 0 && pendingInvalid.size === 0) return;
    const { registry: live } = current();
    const keep = registryUnreadable || registryAbsent;
    const nextInvalid = [...invalidations, ...[...pendingInvalid.values()].map(({ registrationId, credentialGeneration, fingerprint }) => ({ registrationId, credentialGeneration, fingerprint }))]
      .filter((i) => keep || invalidationLive(live, i));
    if (!saveDrops([...drops, ...pending.values()].filter((d) => keep || listedIn(live, d)), nextInvalid)) return;
    for (const [key, saved] of pending) {
      // A pending drop whose digest the operator's file stopped listing before the save was not kept.
      if (!dropped.has(key)) continue;
      options.log({ event: "connector-tool-dropped", connector: saved.connector, tool: connectorToolId(saved.connector, saved.tool), reason: "tool-changed" });
    }
    pending.clear();
    pendingInvalid.clear();
  }
  /**
   * When the operator's file changed, forgets each drop whose digest it no longer lists and each invalidation whose
   * generation and fingerprint it no longer holds (a reseed, or the connector removed), on disk first. Nothing goes
   * while either file cannot be read or the registry file is absent, and pending entries leave pruning to their save.
   * A failed write keeps the entries on disk and in memory; `relist()` retries it once per tick.
   */
  function pruneUnlisted(): void {
    if (readOnly || registryUnreadable || dropsUnreadable || registryAbsent || pending.size > 0 || pendingInvalid.size > 0) return;
    const kept = drops.filter((d) => listedIn(registry, d));
    const keptInvalid = invalidations.filter((i) => invalidationLive(registry, i));
    if (kept.length < drops.length || keptInvalid.length < invalidations.length) saveDrops(kept, keptInvalid);
  }
  /**
   * Records that `connector`'s credential no longer matches the seeded fingerprint the operator's file holds: once per
   * generation and fingerprint, saved before it counts, and held closed in memory while the save fails. A credential
   * never seeded is only logged, once per registration and generation in memory, and writes nothing to the drop file:
   * its missing fingerprint in the operator's file keeps it closed across restarts (`credentialRefusal`), so an
   * unmigrated install's drop file stays version 1. A connector with no registration id has nothing to bind it to and
   * stays closed by its missing fingerprint.
   */
  function invalidate(connector: PreMigrationConnector): void {
    if (connector.registrationId === undefined) return;
    if (connector.fingerprint === undefined) {
      const unseededKey = `${connector.registrationId}#${String(connector.credentialGeneration)}`;
      if (!unseededLogged.has(unseededKey)) {
        unseededLogged.add(unseededKey);
        options.log({ event: "connector-credential-invalidated", connector: connector.name, reason: "credential-unseeded" });
      }
      return;
    }
    const entry = { registrationId: connector.registrationId, credentialGeneration: connector.credentialGeneration, fingerprint: connector.fingerprint };
    const key = invalidationKey(entry);
    if (invalidated.has(key) || pendingInvalid.has(key)) return;
    pendingInvalid.set(key, { ...entry, connector: connector.name });
    options.log({ event: "connector-credential-invalidated", connector: connector.name, reason: "credential-changed" });
    // Its shared standing rules end in Postgres now (ADR 0072): the host holds them unusable until that succeeds.
    for (const listener of credentialListeners) listener(connector.registrationId, connector.name);
    savePending();
  }
  /**
   * Why `connector`'s credential may not be used now, or undefined when it may: an invalidation not yet saved, one
   * saved for the generation and fingerprint the operator's file still holds, or a credential never seeded.
   */
  function credentialRefusal(connector: PreMigrationConnector): "credential-changed" | "connector-drops-unwritable" | undefined {
    if (!credentialed(connector)) return undefined;
    if ([...pendingInvalid.values()].some((i) => i.connector === connector.name)) return "connector-drops-unwritable";
    if (connector.fingerprint === undefined || connector.registrationId === undefined) return "credential-changed";
    return invalidated.has(invalidationKey({ registrationId: connector.registrationId, credentialGeneration: connector.credentialGeneration, fingerprint: connector.fingerprint }))
      ? "credential-changed" : undefined;
  }
  function drop(connector: string, tool: string, digest: string) {
    const key = dropKey(connector, tool, digest);
    if (dropped.has(key)) return;
    pending.set(key, { connector, tool, digest });
    savePending();
  }
  const closed = (connector: PreMigrationConnector) => unreachable.has(connector.name) || [...pending.values()].some((d) => d.connector === connector.name) ||
    credentialRefusal(connector) !== undefined;

  /** The registry as the file holds it now; an unreadable file is no connectors, retried on later reads and logged once per change. */
  function current(retryPrune = false): { registry: PreMigrationConnectorRegistry; approved: Approved; unmigrated: readonly string[] } {
    let next: string;
    try {
      const stat = statSync(options.registryFile, { bigint: true });
      next = `${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeNs)}:${String(stat.ctimeNs)}:${String(stat.mode)}`;
    } catch { next = "absent"; }
    if (next !== key || registryUnreadable) {
      const changed = next !== key;
      const wasUnreadable = registryUnreadable;
      const previousError = registryError;
      key = next;
      registryUnreadable = false;
      registryAbsent = false;
      registryError = undefined;
      try {
        const loaded = readRuntimeRegistry(options.registryFile);
        // The shared empty registry comes back only for a missing file; a parsed file is always a new object. A file
        // removed between the stat and the read is absent too, and its return then changes the stamp and reloads.
        registryAbsent = loaded.registry === emptyRegistry;
        if (registryAbsent) key = "absent";
        registry = loaded.registry;
        unmigrated = loaded.unmigrated;
        legacy = loaded.legacy;
      } catch (error) {
        registry = emptyRegistry;
        unmigrated = Object.freeze([]);
        legacy = false;
        registryUnreadable = true;
        registryError = error instanceof ConnectorRefusal ? error.code : "connector-registry-unreadable";
        if (changed || !wasUnreadable || registryError !== previousError) {
          options.log({ event: "connector-registry-refused", reason: registryError });
        }
      }
      pruneUnlisted();
      if (!registryUnreadable || changed || !wasUnreadable) {
        if (legacy) {
          options.log({ event: "connector-registration-migration-required", reason: "registration-migration-required", connectors: unmigrated.length > 0 ? unmigrated : registry.connectors.map((c) => c.name) });
        }
        ({ approved, disabledActions } = admissionTools(registry, actions));
        // Only a file that reads is compared: an unreadable one ends nothing (a rule matches only a live tool anyway).
        if (!registryUnreadable) {
          const before = states;
          states = stateOf(registry);
          for (const listener of listeners) listener(before, states);
        }
        // A stored definition that no longer hashes to its digest, or one stored before the schema literal cap (ADR 0072
        // P3) that passes it, waits for the operator: a refresh refuses it by name.
        unverified = new Set([...approved].filter(([, { tool }]) => definitionDigest(tool.definition) !== tool.digest || toolLiteralsRefusal(tool.definition) !== undefined).map(([id]) => id));
        // An unzoned connector can also have an open session. Let each agent compare its previous
        // access with the new registry, even when the file becomes unreadable.
        for (const listener of sandboxListeners) listener();
        // The start-up line, and again on each change: every mix the operator allows, by name; never a credential.
        options.log({ event: "connector-zones", connectors: registry.connectors.map((c) => c.name),
          zones: registry.zones.map((each) => ({ name: each.name, connectors: each.connectors, groups: each.groups, publicTools: each.publicTools, memory: each.memory,
            ...(each.rooms !== undefined && { rooms: each.rooms }), ...(each.sandbox === true && { sandbox: true }) })) });
        // Register every readable credential before a run can carry it, so the matcher already holds it then.
        for (const connector of registry.connectors) {
          for (const [reference, protect] of [[connector.secret, protectSecret], [connector.urlSecret, protectConnectorUrl]] as const) {
            if (reference === undefined) continue;
            try { protect(connector.name, reference, readSecret(reference, options.secrets)); }
            catch (error) {
              if (error instanceof ConnectorRefusal) options.log({ event: "connector-secret-refused", connector: connector.name, reason: error.code, reference });
            }
          }
        }
      }
    } else if (retryPrune) { pruneUnlisted(); }
    return { registry, approved, unmigrated };
  }

  /**
   * Why `toolId` is withheld from answers now, or undefined when it is approved and open: the operator's file approves
   * it, its stored definition hashes to its stored digest, no drop names that digest, the drop file is readable, and
   * its connector is open and listed since start (decisions 471, 476).
   */
  const withheldReason = (toolId: string): WithheldReason | undefined => withheldIn(current().approved, toolId, true);
  /** `withheldReason` against one read of the file; `list` false never starts a listing for a connector not yet verified. */
  function withheldIn(now: Approved, toolId: string, list: boolean): WithheldReason | undefined {
    if (registryUnreadable) return "connector-registry-unreadable";
    const entry = now.get(toolId);
    if (entry === undefined) return disabledActions.has(toolId) ? "connector-actions-disabled" : "tool-unapproved";
    const credential = credentialRefusal(entry.connector);
    if (dropsUnreadable || [...pending.values()].some((d) => d.connector === entry.connector.name) || credential === "connector-drops-unwritable") return "connector-drops-unavailable";
    if (unreachable.has(entry.connector.name)) return "connector-unreachable";
    // A credential that changed or was never seeded needs the operator again (`reseed`), as a changed definition does.
    if (credential !== undefined) return "tool-needs-reapproval";
    if (!entry.connector.personal && verifyAtStart && !verified.has(entry.connector.name)) {
      // A connector added while the engine runs is listed at once rather than at the next tick.
      if (list && !relisting) relist().catch(() => { options.log({ event: "connector-relist-failed", reason: "relist-error" }); });
      return "connector-unverified";
    }
    if (unverified.has(toolId) || dropped.has(dropKey(entry.connector.name, entry.tool.name, entry.tool.digest))) return "tool-needs-reapproval";
    return undefined;
  }
  const isApproved = (toolId: string) => withheldReason(toolId) === undefined;
  const fence = (): ConnectionFence => connectorFence(current().registry, options.agents);
  const currentSlot: SlotGeneration = (scope, identity) =>
    current().registry.connectors.some((c) => c.name === scope.connection.destination && c.auth !== "none" && (scope.connection.signIn === "person") === (c.personal !== undefined) && identity === `agent-slot/${c.name}`) ? slotGeneration : undefined;
  /**
   * Reads `name`'s credential now, once, sealed and registered with the matcher, and checks its keyed fingerprint
   * against the operator's last save before anything uses it. A mismatch records an invalidation in the drop file and
   * refuses `credential-changed`. A credential never seeded refuses `credential-changed` before its value is read,
   * and is logged once per registration and generation in memory with nothing written: its missing fingerprint in the
   * operator's file keeps it refused. A fingerprint key that cannot be read refuses `credential-key-unreadable` and
   * records nothing: no call passes without the key, and the value is checked again once it reads. The caller pins
   * what this returns for one attempt (secret.ts).
   */
  const credentialOf = (name: string): ConnectorCredential => {
    const connector = current().registry.connectors.find((c) => c.name === name);
    if (connector === undefined || !credentialed(connector)) throw new Error("grant-revoked");
    if (credentialRefusal(connector) === "connector-drops-unwritable") savePending();
    const refused = credentialRefusal(connector);
    if (refused !== undefined && connector.fingerprint !== undefined) throw new ConnectorRefusal(refused);
    if (connector.fingerprint === undefined || connector.registrationId === undefined) {
      invalidate(connector);
      throw new ConnectorRefusal("credential-changed");
    }
    const held = readConnectorCredential(connector, options.secrets);
    let key: string;
    try { key = readFingerprintKey(options.registryFile); }
    catch { throw new ConnectorRefusal("credential-key-unreadable"); }
    if (!sameFingerprint(credentialFingerprint(key, connector.registrationId, held), connector.fingerprint)) {
      invalidate(connector);
      throw new ConnectorRefusal(credentialRefusal(connector) ?? "credential-changed");
    }
    return held;
  };
  const checksFor = (agentId: string, authority: AttemptAuthority, connector: PreMigrationConnector | undefined, destination: string) =>
    connectorChecks(agentId, authority, destination, connector !== undefined && credentialed(connector) ? () => credentialOf(destination) : undefined,
      runOperations, connector?.auth ?? "bearer", connector?.urlSecret !== undefined);

  /** Refusals that keep a connector closed for its credential, not for its server: a relist skips it, uncounted. */
  const credentialHeld = new Set(["credential-changed", "credential-key-unreadable", "connector-drops-unwritable"]);
  let relisting = false;
  /**
   * Lists each connector that has an approved tool again, with its credential on setup and listing as at operator
   * time. An approved tool that is gone or whose definition has a new digest is dropped in the engine's own file;
   * the operator's file is left as it is. A connector whose listing fails twice running is closed until a listing
   * succeeds: a server that answers calls but not listings cannot keep a stale approval (decision 471). Nothing here
   * throws: every failure is a fixed log code and the engine stays up.
   */
  async function relist(): Promise<void> {
    if (relisting) return;
    relisting = true;
    try {
      savePending();
      for (const connector of current(true).registry.connectors.filter((c) => !c.personal && c.tools.some(opens))) {
        let listing: Awaited<ReturnType<typeof discoverConnector>>;
        try {
          // One checked read for the whole listing; a connector whose credential changed waits for the operator's reseed.
          const held = credentialed(connector) ? credentialOf(connector.name) : undefined;
          listing = await discoverConnector(connector, held === undefined ? undefined : () => held,
            { ...(options.ca !== undefined && { ca: options.ca }), ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
              ...(maxFrameBytes !== undefined && { maxFrameBytes }) });
        } catch (error) {
          if (error instanceof ConnectorRefusal && credentialHeld.has(error.code)) continue;
          // A rate-limited listing counts like any other: drift is caught only here, so a server that limits every
          // listing must not keep a stale approval open (decision 471). Its log line says when to retry.
          const count = (failures.get(connector.name) ?? 0) + 1;
          failures.set(connector.name, count);
          options.log({
            event: "connector-relist-refused", connector: connector.name,
            reason: error instanceof ConnectorRefusal ? error.code : "connector-listing-refused",
            ...(error instanceof ConnectorRefusal && error.capBytes !== undefined && { capBytes: error.capBytes }),
            ...(error instanceof ConnectorRefusal && error.receivedBytes !== undefined && { receivedBytes: error.receivedBytes }),
            ...(error instanceof ConnectorRefusal && error.retryAfterSeconds !== undefined && { retryAfterSeconds: error.retryAfterSeconds }),
          });
          if (count >= RELIST_FAILURE_LIMIT && !unreachable.has(connector.name)) {
            unreachable.add(connector.name);
            options.log({ event: "connector-closed", connector: connector.name, reason: "relist-failed" });
          }
          continue;
        }
        failures.delete(connector.name);
        verified.add(connector.name);
        if (unreachable.delete(connector.name)) options.log({ event: "connector-reopened", connector: connector.name, reason: "relist-succeeded" });
        const listed = new Map(listing.definitions.map((definition) => [definition.name, definitionDigest(definition)]));
        for (const [id, { connector: owner, tool }] of current().approved) {
          // A stored approval that does not verify against its own digest is withheld already: the server did not
          // change it, so no drop is written for it and only the operator's file can fix it.
          if (owner.name === connector.name && !unverified.has(id) && listed.get(tool.name) !== tool.digest) drop(owner.name, tool.name, tool.digest);
        }
      }
    } catch {
      options.log({ event: "connector-relist-failed", reason: "relist-error" });
    } finally { relisting = false; }
  }

  current();
  return Object.freeze({
    relist,
    /** Lists approved connectors again every `minutes`; the returned function stops it. The timer holds no process open. */
    startRelist(minutes: number = DEFAULT_RELIST_MINUTES): () => void {
      // Every approved connector is listed once at start-up, before its tools open (decision 476).
      verifyAtStart = true;
      const run = () => { relist().catch(() => { options.log({ event: "connector-relist-failed", reason: "relist-error" }); }); };
      run();
      const timer = setInterval(run, minutes * 60_000);
      timer.unref();
      return () => { clearInterval(timer); };
    },
    /** The operator's declared zones; a connector in none is alone in its own. */
    zones(): readonly DataZone[] { return current().registry.zones; },
    /**
     * Why a record's tools and memory setting break the data-zone rule, as the code the seat is refused with when the
     * record is published or edited (decision 471): `connector-zone-mixed` or `connector-memory-off`. `provenance` names
     * the connectors an admitted record already drew data from: they count whether or not the operator still approves
     * their tools, so an unapproval or a removal never takes a connector out of the check while memory may hold its
     * data. A removed connector sits alone in its default zone. While the file cannot be read there is no zone to check
     * against: undefined here, and the caller withholds every data tool instead (`registryReadable`).
     */
    zoneRefusal(tools: readonly string[], retentionDays: number, provenance: Iterable<string> = []): ConnectorZoneRefusal | undefined {
      const { approved: now, registry: live } = current();
      if (registryUnreadable) return undefined;
      return zoneCheck(tools, (id) => (now.get(id) ?? disabledActions.get(id))?.connector.name, provenance, options.githubMode).refusal(live.zones, retentionDays);
    },
    /** One read for both policies. Avoid current(): a reload there can prune drops and notify change listeners. */
    previewZone(candidate: Zone, agents: readonly ZoneAgent[], githubMode: GitHubMode) {
      const { registry: live, stamp } = readStampedRegistry(options.registryFile);
      if (stamp === "absent") return undefined;
      const next = setZone(live, candidate);
      const tools = admissionTools(live, actions);
      return zoneImpactOf(agents, (id) => (tools.approved.get(id) ?? tools.disabledActions.get(id))?.connector.name,
        githubMode, candidate, live.zones, next.zones);
    },
    /** Whether the operator's file reads now; while it does not, no connector tool is admissible or approved. */
    registryReadable(): boolean { current(); return !registryUnreadable; },
    /**
     * Admission's view: the operator's file approves the tool id now. Drops, closed or unverified connectors and the
     * drop file's health do not count here; they withhold the tool from answers (`approved`) and never refuse a record.
     */
    admissible(toolId: string): boolean { return current().approved.has(toolId) || disabledActions.has(toolId); },
    /** The skill-need kinds a connector equips besides its name (skill-state.ts connectorEquips). */
    satisfiesOf(name: string): readonly string[] { return current().registry.connectors.find((c) => c.name === name)?.satisfies ?? []; },
    /**
     * What `GET /v1/admin/connectors/catalogue` counts, from one read of the operator's file: for each registered
     * connector that declares kinds (`satisfies`, never a guess from its name), those kinds and whether at least one of
     * its approved tools is open now. A withheld tool, one that needs re-approval included, does not count. Undefined
     * while the file cannot be read. It starts no listing and calls no server: a connector not yet verified is not ready.
     */
    kinds(): readonly ConnectorKinds[] | undefined {
      const { registry: live, approved: now } = current();
      if (registryUnreadable) return undefined;
      return Object.freeze(live.connectors.filter((c) => c.registrationId !== undefined && (c.satisfies?.length ?? 0) > 0).map((c) => Object.freeze({
        kinds: Object.freeze([...new Set(c.satisfies)]),
        ready: [...now].some(([id, entry]) => entry.connector.name === c.name && withheldIn(now, id, false) === undefined),
      })));
    },
    /** The connector that owns an admissible tool id, for the provenance an admission records. */
    connectorOf(toolId: string): string | undefined { return (current().approved.get(toolId) ?? disabledActions.get(toolId))?.connector.name; },
    /** How `connector` signs in (`personal`, `shared`, or `none`), or undefined when not registered. */
    credentialModeOf(name: string): CredentialMode | undefined {
      const c = current().registry.connectors.find((one) => one.name === name);
      return c === undefined ? undefined : credentialModeOf(c);
    },
    /** An admissible tool's display label from its connector and listed name (`listedToolName`'s safe alphabet). */
    labelOf(toolId: string): string | undefined {
      const entry = current().approved.get(toolId) ?? disabledActions.get(toolId);
      return entry === undefined ? undefined : connectorToolLabel(entry.connector.name, entry.tool.name);
    },
    /** An answer's view: admissible, and open now (`withheldReason` says why not). */
    approved: isApproved,
    /** Whether connector actions are on for this engine (TOKEN_AGENT_CONNECTOR_ACTIONS). */
    actions,
    /**
     * The approval gate's view of one admissible tool now (ADR 0072 P3), or undefined when the operator's file does not
     * open it (or names no registration): read again at every preflight, card, click and run.
     */
    acting(toolId: string): ActingTool | undefined {
      const entry = current().approved.get(toolId);
      if (entry?.connector.registrationId === undefined) return undefined;
      const policy = entry.connector.policy;
      return Object.freeze({ toolId, registrationId: entry.connector.registrationId, connector: entry.connector.name, host: setupConnectorHost(entry.connector.origin), tool: entry.tool.name,
        digest: entry.tool.digest, class: liveClass(entry.tool, policy), policy, credentialMode: credentialModeOf(entry.connector), credentialGeneration: entry.connector.credentialGeneration,
        endpoint: entry.connector.origin + entry.connector.path,
        mayAct: actions && !runsFree(entry.tool), definition: entry.tool.definition, arguments: entry.tool.arguments ?? {} });
    },
    /**
     * One registration as the operator's file holds it now, every tool listed (opening or not), or undefined when the
     * file lists no such registration. Undefined for every id while the file cannot be read: check registryReadable.
     */
    registration(registrationId: string): RegistrationView | undefined {
      const { registry: live } = current();
      const c = live.connectors.find((one) => one.registrationId === registrationId);
      if (c === undefined) return undefined;
      return Object.freeze({ connector: c.name, policy: c.policy, credentialMode: credentialModeOf(c), credentialGeneration: c.credentialGeneration,
        tools: Object.freeze(c.tools.map((t) => Object.freeze({ toolId: connectorToolId(c.name, t.name), tool: t.name, digest: t.digest, class: liveClass(t, c.policy), opens: opens(t) }))) });
    },
    /**
     * What a subject key binds of one listed tool, by its record id, from the operator's file whether or not the tool
     * opens now (withheld, closed, unverified or not opened at all), or undefined when the file lists no such tool under
     * a registration or cannot be read.
     */
    toolSubject(toolId: string): { toolId: string; registrationId: string; connector: string; tool: string; digest: string; class: ToolClass; credentialMode: CredentialMode; credentialGeneration: number } | undefined {
      const { registry: live } = current();
      for (const c of live.connectors) {
        const t = c.tools.find((one) => connectorToolId(c.name, one.name) === toolId);
        if (t === undefined || c.registrationId === undefined) continue;
        return Object.freeze({ toolId, registrationId: c.registrationId, connector: c.name, tool: t.name, digest: t.digest, class: liveClass(t, c.policy), credentialMode: credentialModeOf(c), credentialGeneration: c.credentialGeneration });
      }
      return undefined;
    },
    /** Tells `listener` each time a call finds a seeded credential changed behind its reference, once per change. */
    onCredentialChanged(listener: (registrationId: string, connector: string) => void): void { credentialListeners.push(listener); },
    onSandboxChange(listener: () => void): void {
      current();
      sandboxListeners.push(listener);
    },
    /** Tells `listener` of every load of the operator's file from now on, with each registration's state before and after. */
    onRegistry(listener: (before: ReadonlyMap<string, RegistrationState>, after: ReadonlyMap<string, RegistrationState>) => void): void {
      current();
      listeners.push(listener);
    },
    withheldReason,
    /**
     * The approved tools as the seat catalogue reports them, with the operator's scope note. With `withheld`, report
     * 1.6.0's view: every tool the operator's file still approves, a withheld one marked with its `state`, so the page
     * keeps an admin's choice of it across unrelated edits.
     */
    entries(withheld = false): readonly CatalogueEntry[] {
      return [...current().approved].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).flatMap(([id, { connector, tool, description }]) => {
        const reason = withheldReason(id);
        if (reason !== undefined && !withheld) return [];
        const state = reason === undefined ? undefined : reason === "tool-needs-reapproval" ? "needs-reapproval" as const : "unavailable" as const;
        // A tool that may act behind a card is a change; only a live `free-read` is a read (ADR 0072 P3).
        const effect = actions && liveClass(tool, connector.policy) !== "free-read" ? "change" as const : "read" as const;
        return [Object.freeze({ id, name: `${connector.name}: ${tool.name}`, effect, note: catalogueNote(description), ...(state !== undefined && { state }) })];
      });
    },
    /**
     * Real setup observation for report 1.4.0+: migrated connectors with their canonical listings, declared zones,
     * and any pre-migration connectors omitted with `registration-migration-required`. Never fabricates ids.
     */
    setup(): ConnectorRuntimeSetup {
      const { registry: live, unmigrated: missingIds } = current();
      if (registryUnreadable) {
        return Object.freeze({
          available: false,
          unavailableReason: registryError ?? "connector-registry-unreadable",
          connectors: Object.freeze([]),
          zones: Object.freeze([]),
          listings: Object.freeze([]),
          unmigrated: Object.freeze([]),
        });
      }
      const setupConnectors: SeatSetupConnector[] = [];
      const listings: ConnectorListingPayload[] = [];
      for (const c of [...live.connectors].sort((a, b) => compareUtf16(a.name, b.name))) {
        if (c.registrationId === undefined) continue;
        const listing = buildConnectorListingPayload({
          connectorName: c.name,
          registrationId: c.registrationId,
          tools: c.tools.map((t) => t.definition),
          refused: c.refused,
        });
        const relistHealth = dropsUnreadable
          ? "drops-unreadable"
          : unreachable.has(c.name)
            ? "relist-failed"
            : [...pending.values(), ...pendingInvalid.values()].some((d) => d.connector === c.name)
              ? "drops-save-pending"
              : (failures.get(c.name) ?? 0) > 0
                ? "relist-degraded"
                : c.personal ? "checked-on-use" : verifyAtStart && c.tools.some(opens) && !verified.has(c.name)
                  ? "pending-verification"
                  : "ok";
        const isVerified = c.personal !== undefined || !verifyAtStart || verified.has(c.name);
        const tools = Object.freeze(
          [...c.tools]
            .sort((a, b) => compareUtf16(a.name, b.name))
            .map((t): SeatSetupConnectorTool => {
              const toolDropKey = dropKey(c.name, t.name, t.digest);
              const isDropped = dropped.has(toolDropKey) || pending.has(toolDropKey);
              // An approval whose stored definition does not hash to its stored digest is never approved here either.
              const selfInvalid = opens(t) && unverified.has(connectorToolId(c.name, t.name));
              const approvedNow = opens(t) && !isDropped && !dropsUnreadable && !closed(c) && isVerified && !selfInvalid;
              const receiverCompatible = isReceiverCompatibleToolDefinition(normalizeToolDefinition(t.definition));
              const refusedReason = t.arguments === null
                ? "connector-tool-arguments-unsupported"
                : !receiverCompatible
                  ? DEFINITION_INCOMPATIBLE_FOR_SETUP_REASON
                  : selfInvalid
                    ? "tool-needs-reapproval"
                    : undefined;
              return Object.freeze({
                name: t.name,
                readOnly: t.readOnly,
                digest: t.digest,
                approved: approvedNow,
                dropped: isDropped,
                ...(t.note !== undefined && { note: t.note }),
                ...(refusedReason !== undefined && { refusedReason }),
              });
            }),
        );
        setupConnectors.push(Object.freeze({
          name: c.name,
          registrationId: c.registrationId,
          listingDigest: listing.listingDigest,
          host: setupConnectorHost(c.origin),
          path: c.path,
          authMode: c.auth,
          pageApproval: "none" as const,
          relistHealth,
          tools,
        }));
        listings.push(listing);
      }
      const setupZones = Object.freeze(
        [...live.zones]
          .sort((a, b) => compareUtf16(a.name, b.name))
          .map((z): SeatSetupZone => {
            const uniqueConnectors = [...new Set(z.connectors)];
            const uniqueGroups = [...new Set(z.groups)];
            const normalizedZone = { ...z, connectors: uniqueConnectors, groups: uniqueGroups };
            return Object.freeze({
              name: z.name,
              connectors: Object.freeze(uniqueConnectors),
              groups: Object.freeze(uniqueGroups),
              publicTools: z.publicTools,
              memory: z.memory,
              meaning: setupZoneMeaning(normalizedZone),
            });
          }),
      );
      return Object.freeze({
        available: true,
        connectors: Object.freeze(setupConnectors),
        zones: setupZones,
        listings: Object.freeze(listings),
        unmigrated: Object.freeze(missingIds.map((name) => Object.freeze({ name, reason: "registration-migration-required" as const }))),
      });
    },
    /** The connections a run compiles for the connector tools its record lists, each bound to today's fence. */
    connections(toolIds: readonly string[], installationId: string, agentId: string): Connection[] {
      const { approved: now } = current();
      const live = fence();
      const byConnector = new Map<string, { connector: NonNullable<ReturnType<Approved["get"]>>["connector"]; tools: NonNullable<ReturnType<Approved["get"]>>["tool"][] }>();
      for (const id of toolIds) {
        const entry = now.get(id);
        if (entry === undefined || !isApproved(id)) throw new ConnectorRefusal("seat-tool-connector-unapproved");
        const group = byConnector.get(entry.connector.name) ?? { connector: entry.connector, tools: [] };
        group.tools.push(entry.tool);
        byConnector.set(entry.connector.name, group);
      }
      return [...byConnector.values()].map(({ connector, tools }) => {
        const probe = connectorConnection(connector, [], "");
        const { incarnation } = vettedDestination(live, { installationId, agentId, connection: probe }, currentSlot);
        return connectorConnection(connector, tools, incarnation);
      });
    },
    policy: Object.freeze({ fence, ...(options.ca !== undefined && { ca: options.ca }), ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
      ...(maxFrameBytes !== undefined && { maxFrameBytes }) }),
    /**
     * What one seat's run adds to the connection path: the seat rule and the credential reference checked at each call,
     * the credential read for the one checked call, and one audit line per call.
     */
    runPolicy(input: { agentId: string; revision: number; zone: string; authority: AttemptAuthority; refusal: (toolId: string) => string | undefined; log: (line: Record<string, unknown>) => void }): ConnectorRunPolicy {
      return {
        checks(connection, personal): ConnectionChecks {
          const c = current().registry.connectors.find(item => item.name === connection.destination);
          if ((c?.personal !== undefined) !== (personal !== undefined) || (connection.signIn === "person") !== (personal !== undefined))
            throw new Error("slot-unavailable");
          // A personal connector behind an operator-protected address dials it through the same fingerprinted read as a
          // shared one (ADR 0072 P2); the person's token stays the only header.
          if (personal) return connectorChecks(input.agentId, input.authority, connection.destination, c?.urlSecret === undefined ? undefined : () => credentialOf(connection.destination),
            undefined, "bearer", c?.urlSecret !== undefined, personal);
          return checksFor(input.agentId, input.authority, c, connection.destination);
        },
        currentSlot,
        refusal(toolId, connection) {
          const seat = input.refusal(toolId);
          if (seat !== undefined) return { code: seat };
          const connector = current().registry.connectors.find((c) => c.name === connection.destination);
          if (connector === undefined) return { code: "seat-tool-connector-unapproved" };
          if (!credentialed(connector)) return undefined;
          // The credential this call would carry, read and fingerprinted before anything leaves (ADR 0072 P2).
          try { credentialOf(connector.name); return undefined; }
          catch (error) {
            const code = error instanceof ConnectorRefusal ? error.code : "connector-secret-missing";
            return { code, ...(error instanceof ConnectorRefusal && error.subject !== undefined && { reference: error.subject }) };
          }
        },
        audit(toolId, connection, outcome, details) {
          if (outcome === "personal-tool-changed") input.log({ event: "connector-personal-drift", connector: connection.destination, tool: toolId });
          input.log({
            event: "connector-call", agentId: input.agentId, revision: input.revision, zone: input.zone, connector: connection.destination, tool: toolId, outcome,
            ...(details?.reference !== undefined && { reference: details.reference }),
            ...(details?.attestedBy !== undefined && { attestedBy: details.attestedBy }),
            ...(details?.capBytes !== undefined && { capBytes: details.capBytes }),
            ...(details?.receivedBytes !== undefined && { receivedBytes: details.receivedBytes }),
            ...(details?.retryAfterSeconds !== undefined && { retryAfterSeconds: details.retryAfterSeconds }),
            ...(details?.decision !== undefined && { decision: details.decision }),
            ...(details?.actionId !== undefined && { actionId: details.actionId }),
          });
          noteConnectorCall(details?.decision, outcome);
        },
        definition(connection, approval) {
          const entry = current().approved.get(connectorToolId(connection.destination, approval.name));
          return entry?.tool.digest === approval.digest ? entry.tool.definition : undefined;
        },
        presentation(connection, approval) {
          const entry = current().approved.get(connectorToolId(connection.destination, approval.name));
          if (entry?.tool.digest !== approval.digest) return undefined;
          // A tool that opens only because connector actions are on may act: the read-only check gives way to the gate.
          return { descriptionKind: modelDescriptionInfo(entry.tool).kind, hideLiterals: literalsHidden(entry.tool), ...(actions && !runsFree(entry.tool) && { mayAct: true }) };
        },
        drifted(toolId) {
          const entry = current().approved.get(toolId);
          if (entry !== undefined) drop(entry.connector.name, entry.tool.name, entry.tool.digest);
        },
      };
    },
  });
}

export type ConnectorRuntime = ReturnType<typeof connectorRuntime>;

/** One registered connector as the admin catalogue counts it: the kinds it declares and whether a tool of it is open now. */
export interface ConnectorKinds { readonly kinds: readonly string[]; readonly ready: boolean }

/** A catalogue entry as report 1.6.0 carries it: a withheld connector tool says why it is not open now. */
export type CatalogueEntry = CatalogueToolEntry & { readonly state?: "needs-reapproval" | "unavailable" };
