// The operator's connector command (decision 446, C5; ADR 0072 P2): one step per verb, run inside the engine container,
// which reads the registry path and the secret folder from the engine's installation file (AGENT_CORE_SHARED_CONFIG,
// `seats.connectors`):
//
//   node /app/service/connectors/command.ts add --name <name> (--url <https URL> | --url-secret <file:NAME|env:NAME>)
//       (--secret <file:NAME|env:NAME> [--auth bearer|header:<Name>] | --auth none) [--private-ranges <cidr,...> [--plaintext-in-private-range]]
//   node /app/service/connectors/command.ts add --personal --name <name> (--url <https URL> | --url-secret <file:NAME|env:NAME>) --issuer <https URL> --client-id <id> --scopes <a,b>
//       [--client-secret <file:NAME|env:NAME>] [--email-match required|off]
//   node /app/service/connectors/command.ts add --personal --name <name> --preset github [--github-tools pull-requests-read] --issuer https://github.com/login/oauth --client-id <id> --client-secret <ref>
//   node /app/service/connectors/command.ts personal --name <name> [--client-id <id>] [--client-secret <ref>] [--scopes <a,b>] [--email-match <mode>]
//   node /app/service/connectors/command.ts refresh --name <name> [--discovery-token <ref>]
//   node /app/service/connectors/command.ts approve --name <name> --tool <tool> --scope "<one sentence>" [--confirm-read-only --attested-by <operator>]
//   node /app/service/connectors/command.ts unapprove --name <name> --tool <tool>
//   node /app/service/connectors/command.ts class --name <name> --tool <tool> --as free-read|routine|ask|ask-once --by <actor>
//   node /app/service/connectors/command.ts unclass --name <name> --tool <tool>
//   node /app/service/connectors/command.ts free-reads --name <name> --by <actor>
//   node /app/service/connectors/command.ts review --name <name> [--tool <tool> [--digest <sha256>]] --by <actor>
//   node /app/service/connectors/command.ts reseed --name <name> [--secret <ref>] [--url-secret <ref>]
//   node /app/service/connectors/command.ts policy --name <name> [--<option> on|off ...] [--approvers <mode>] [--approver <id,...>]
//   node /app/service/connectors/command.ts network --name <name> --private-ranges <cidr,...> [--plaintext-in-private-range]
//   node /app/service/connectors/command.ts satisfies --name <name> --kinds <kind,...>
//   node /app/service/connectors/command.ts remove --name <name>
//   node /app/service/connectors/command.ts revoke --name <name> [--user <Rocket.Chat user id>]
//   node /app/service/connectors/command.ts zone --zone <zone> --connectors <a,b> [--groups <jira,github>] [--public] [--sandbox] [--memory] [--rooms none|thread|listed] [--dry-run]
//   node /app/service/connectors/command.ts unzone --zone <zone>
//   node /app/service/connectors/command.ts list
//   node /app/service/connectors/command.ts migrate-registrations
//
// `add --personal` registers a connector each person signs in to with their own account (ADR 0072; personal sign-in
// design): it reads the issuer's metadata once, from its own origin's `/.well-known/` addresses and nowhere else
// (service/connections/auth-fetch.ts), refuses an issuer whose metadata names another issuer or does not offer S256,
// and pins the endpoints it names. It prints the redirect address to give the provider, or says it is not set. With
// --url-secret the server also wants the operator's key in its query: the address is read once and fingerprinted like
// a shared whole address, only its public origin and real path are stored and sent as the OAuth `resource`, and a key
// in its path is refused, so the person's sign-in stays bound to that one server.
// `personal` changes the client: a new client id, secret reference or auth method, a changed scope set, or turning the
// email rule on revokes every person's sign-in.
// `zone` declares which connectors and credential groups (and, with --public, the public read tools; with --sandbox,
// the browser and internet-enabled command sandbox) may share data in one agent, and with --memory that what the
// agent remembers from that conversation can be included in what it sends to those connectors, the same as with web
// search (decision 462). Unzoned connectors use the per-answer data guard.
// `add` checks the secret references can be read, connects with today's fence and the connector's credential on the
// setup and listing frames, stores each tool with its server's claims, definition and digest, and stores the keyed
// fingerprint of the credential it read: one read of each reference, which it also checks and, for a whole-address
// secret, shows only as its public origin and display path. `refresh` lists again with the same credential, refusing
// one whose fingerprint changed; an approval whose digest changed drops. `reseed` is the one way to accept a changed
// credential: it bumps the connector's credential generation, and never moves a whole-address connector's endpoint. Only a free-read tool its server (or the operator's attestation) calls read-only
// runs until ADR 0072 P3 lands. `revoke` revokes and erases the connector's personal tokens, or one person's
// (personal-tokens.ts), in the engine's own database and schema (AGENT_CORE_DATABASE_*, TOKEN_AGENT_SCHEMA), and
// then asks the issuer to revoke each one (RFC 7009) when the engine's keyring is mounted. Its answer counts what it
// erased here, which is certain, and what the provider revoked or was skipped and why, which is best effort. `remove`
// and a revoking `personal` change erase, commit, write the registry and erase again, so a sign-in finishing meanwhile
// is erased or refused. A failed erase leaves the registry as it was. A command stopped after its registry write leaves
// at most tokens of a connector or sign-in policy the registry no longer holds: no lookup opens them, and the engine's
// sweep erases them at its next start or within the hour (personal-tokens.ts). It prints one JSON line: {"ok":true,...}
// with exit 0, or {"ok":false,"reason":"<fixed code>"} (with the name it is about) and exit 2. It never prints a
// secret's value.
import { readFileSync } from "node:fs";
import { connectorChoice } from "../admin-client/connector-catalogue.ts";
import { parseArgs } from "node:util";
import { registerDerived, releaseDerived } from "../secrets/registered.ts";
import { resolveMaxFrameBytes } from "../connections/fetch.ts";
import { schemaPropertyNames, schemaStringLiterals } from "../connections/schema.ts";
import { discoverAuthorizationServerMetadata } from "@modelcontextprotocol/client";
import { authFetch } from "../connections/auth-fetch.ts";
import { adminKeys } from "../admin/secrets.ts";
import { rocketChatUrl } from "../token-agent/custody.ts";
import { discoverConnector, type DiscoveryOptions } from "./discovery.ts";
import { watchServiceAddresses } from "../service-addresses.ts";
import { issuerRevoker, type ProviderRevocation, type ProviderSkip } from "./personal-signin.ts";
import { githubIssuer, githubPullReads } from "./github-app.ts";
import {
  addConnector, addPersonalConnector, personalEndpoint, approverModes, emailMatchModes, setPersonal, approveTool, classifyTool, ConnectorRefusal, credentialed, dropKey, dropsFileFor, find, markFreeReads, migrateRegistrations,
  modelDescription, readDrops, readFingerprintKey, readStampedAnyRegistry, readStampedRegistry, recordListing, relaxed, removeConnector, removeZone,
  reviewTools, runsFree, seedCredential, setNetwork, setPolicy, setSatisfies, setZone, toolClass, toolClasses, unapproveTool, unclassTool, writeAnyRegistry, writeRegistry,
  type AnyRegistry, type Connector, type ConnectorPolicy, type ConnectorRegistry, type ConnectorTool, type LegacyRegistry, type PersonalSignIn, type ToolClass, type Zone, zone as zoneSchema,
  personalRule,
} from "./registry.ts";
import { credentialFingerprint, readSecret, sameFingerprint, wholeAddress, type SecretSource } from "../consumers/connector.ts";
import { readConnectorCredential, type ConnectorCredential } from "./secret.ts";
import pg from "pg";
import { zoneFromFlags, type ZoneImpact } from "../admin-client/zone-preview.ts";
import { blockedZoneTools, zoneImpactOf } from "./zones.ts";
import { databaseSettings, defaultMemoryRetentionDays, retentionDays } from "../config.ts";
import { catalogue, defaultGitHubMode, type GitHubMode, workspaceFilesTool } from "../tools/catalogue.ts";
import { defaultRegistryTools, effectiveMemoryRetentionDays, parseRegistry, type Registry } from "../token-agent/model.ts";
import { identifier } from "../token-agent/state.ts";
import { type ErasedToken, type RevokedReason, revokePersonalTokens, type Transactional } from "./personal-tokens.ts";
import { connectorToolId } from "./tool-id.ts";

export interface ZonePreview extends Omit<ZoneImpact, "checkedAgents"> {
  readonly blockedConnectors: readonly string[];
  readonly blockedTools: readonly string[];
  readonly memoryBlocked: boolean;
  readonly sandboxBlocked: boolean;
  readonly checkedLocalAgents: number;
  readonly coverage: "partial";
  readonly limits: readonly string[];
  readonly liveCommand: string;
}

export interface CommandContext {
  readonly registryFile: string;
  /** The engine's drop file, read only here (`dropsFileFor`). */
  readonly dropsFile?: string;
  readonly secrets: SecretSource;
  readonly discovery?: DiscoveryOptions;
  /** Where the audit line of a personal-token revoke goes; the command line writes it to stderr. */
  readonly log?: (line: Record<string, unknown>) => void;
  /** The engine's database and schema, opened only by `revoke`, `remove` and `personal`. */
  readonly personal?: () => Promise<{ readonly db: Transactional; readonly schema: string; close(): Promise<void> }>;
  /** Revokes erased tokens at their issuers; absent without the engine's keyring (file-only mode), when nothing can open them. */
  readonly issuerRevoke?: ((personalOf: (registrationId: string) => PersonalSignIn | undefined) => (tokens: readonly ErasedToken[]) => Promise<ProviderRevocation>) | undefined;
  /** The relay app's `oauth-callback` address (TOKEN_AGENT_OAUTH_REDIRECT_URL), shown for the provider's console. */
  readonly redirectUrl?: string | undefined;
  /** Optional local agent registry file (TOKEN_AGENT_REGISTRY), read only for `zone` impact previews. */
  readonly agentRegistryFile?: string | undefined;
  /** Operator GitHub tool mode (AGENT_CORE_GITHUB_MODE, default `token`), used for `zone` impact previews. */
  readonly githubMode?: GitHubMode | undefined;
  /** Host memory retention ceiling in days (AGENT_CORE_MEMORY_RETENTION_DAYS, default 30), used for `zone` impact previews. */
  readonly memoryRetentionDays?: number | undefined;
}

type Answer = { ok: true } & Record<string, unknown> | { ok: false; reason: string; subject?: string; rule?: string; capBytes?: number; receivedBytes?: number; retryAfterSeconds?: number };

/** The longest the operator's setup waits for a rate limit to reset before its one retry (decision 600). */
const setupRateLimitWaitMs = 60_000;

/**
 * Discovery for an operator's add or refresh: a rate-limited listing whose reset is within `setupRateLimitWaitMs`
 * waits for it once and lists once more; a longer or unstated reset, or a second limit, refuses with when to retry.
 */
async function discoverForSetup(...args: Parameters<typeof discoverConnector>): ReturnType<typeof discoverConnector> {
  try { return await discoverConnector(...args); }
  catch (error) {
    const wait = error instanceof ConnectorRefusal && error.code === "connector-rate-limited" ? error.retryAfterSeconds : undefined;
    if (wait === undefined || wait * 1000 > setupRateLimitWaitMs) throw error;
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    return discoverConnector(...args);
  }
}

/** Each listed tool, its class and whether the operator set it, whether it runs now, and whether the engine dropped
 * that approval for a changed definition (decision 468): refresh, then approve or class the new definition to clear it. */
const shown = (registry: AnyRegistry, name: string, dropped: ReadonlySet<string>, full = false) => {
  const connector = connectorsOf(registry).find((c) => c.name === name);
  const zone = registry.zones.find((each) => each.connectors.includes(name));
  const tools: readonly ConnectorTool[] = connector?.tools ?? [];
  const v2 = registry.version === 2;
  return [
    ...tools.map((t) => {
      // A version 2 tool is approved only while it would run (a relaxed free read on a writing tool waits for cards).
      const approved = v2 ? runsFree(t) : t.note !== undefined;
      return { name: t.name, readOnly: t.readOnly, approved,
        ...(v2 && { class: toolClass(t), ...(t.class !== undefined && { classifiedBy: t.classifiedBy, classifiedAt: t.classifiedAt }),
          ...(relaxed(t, zone) && { relaxed: true }), reviewed: t.descriptionReviewedDigest === t.digest, ...(t.note !== undefined && t.noteDigest !== t.digest && { noteStale: true }) }),
        ...(t.attestedBy !== undefined && { attestedBy: t.attestedBy }),
        ...(approved && dropped.has(dropKey(name, t.name, t.digest)) && { dropped: true }),
        // Every schema string literal, whole, and every property name: what an administrator reviews beside the
        // description, and the same text the model may read once this digest is reviewed (ADR 0072 P3).
        schemaLiterals: [...schemaStringLiterals(t.definition.inputSchema), ...schemaStringLiterals(t.definition.outputSchema)],
        propertyNames: [...new Set([...schemaPropertyNames(t.definition.inputSchema), ...schemaPropertyNames(t.definition.outputSchema)])],
        // The server's claims are the server's; the operator decides on what they read here (decision 471).
        ...(full ? { digest: t.digest, definition: t.definition, ...(t.note !== undefined && { note: t.note }), ...(v2 && { modelDescription: modelDescription(t) }) }
          : { description: t.definition.description ?? null }) };
    }),
    ...(connector?.refused ?? []).map((t) => ({ name: t.name, usable: false, reason: t.reason })),
  ];
};

/** Either version's connectors, as one list. */
const connectorsOf = (registry: AnyRegistry): readonly (LegacyRegistry["connectors"][number] | Connector)[] => registry.connectors;

/** What a zone allows, in words, for the operator who just declared it (decision 471). */
function zoneMeaning(zone: Zone): string {
  const members = [...zone.connectors.map((c) => `connector ${c}`), ...zone.groups.map((g) => `the ${g} tools`)];
  return [
    `An agent may combine ${members.join(", ")}; data one of them returns may be passed to any other as a search or lookup argument.`,
    zone.publicTools ? "With --public, every public read tool on the agent (such as docs search, docs pages, public GitHub files, weather, and in tools.github.mode public also GitHub issue, pull request and release lookups) may receive that data too." : "Public read tools (such as docs search, and in tools.github.mode public also GitHub issue, pull request and release lookups) may not be combined with these connectors.",
    zone.sandbox === true ? "With --sandbox, an agent in this zone may use the browser and internet-enabled command sandbox within its own host limits and site policy; data these connectors return may reach those sites." : "The browser and internet-enabled command sandbox stay unavailable with these connectors.",
    zone.memory ? "With --memory, what the agent remembers from that conversation can be included in what it sends to those connectors, the same as with web search." : "An agent using these connectors keeps no conversation memory.",
    zone.rooms === "listed" ? "With --rooms listed, the agent may read its current thread, the files posted there and the public rooms its record lists, and pass what people wrote there to these connectors; a message can carry instructions meant for the agent."
      : zone.rooms === "thread" ? "With --rooms thread, the agent may read its current thread and the files posted there, and pass what people wrote there to these connectors; a message can carry instructions meant for the agent."
        : "Rocket.Chat room tools (thread, file and listed-room reads) may not be combined with these connectors.",
  ].join(" ");
}

/** File configuration is only an estimate. The running host owns admission history and offline holds. */
function zonePreview(declared: Zone, before: ConnectorRegistry, next: ConnectorRegistry, context: CommandContext): ZonePreview {
  const githubMode = context.githubMode ?? defaultGitHubMode;
  const limits = ["File estimate only. Agents page and Admin API entries, offline tool holds and retained connector history were not checked. Run liveCommand with the remote target for this engine and an operator:admin bearer to check running agents."];
  let agents: Registry["agents"] = [];
  if (context.agentRegistryFile === undefined) {
    limits.push("No local agent registry (TOKEN_AGENT_REGISTRY) was available.");
  } else {
    try { agents = parseRegistry(JSON.parse(readFileSync(context.agentRegistryFile, "utf8")) as unknown).agents; }
    catch { limits.push("Local agent registry (TOKEN_AGENT_REGISTRY) could not be read."); }
  }
  const owners = new Map<string, string>();
  for (const c of before.connectors) for (const t of c.tools) owners.set(connectorToolId(c.name, t.name), c.name);
  const { checkedAgents, ...impact } = zoneImpactOf(agents.map((entry) => ({
    agentId: entry.agent.agentId, tools: entry.profile?.tools ?? defaultRegistryTools,
    retentionDays: effectiveMemoryRetentionDays(entry, context.memoryRetentionDays ?? defaultMemoryRetentionDays),
  })), (id) => owners.get(id), githubMode, declared, before.zones, next.zones);
  const liveCommand = [
    "agent-core connector preview --target <name>", "--zone", declared.name, "--connectors", declared.connectors.join(","),
    ...(declared.groups.length ? ["--groups", declared.groups.join(",")] : []),
    ...(declared.publicTools ? ["--public"] : []), ...(declared.memory ? ["--memory"] : []),
    ...(declared.sandbox ? ["--sandbox"] : []), ...(declared.rooms ? ["--rooms", declared.rooms] : []),
  ].join(" ");
  return {
    ...impact, checkedLocalAgents: checkedAgents, coverage: "partial", limits, liveCommand,
    blockedConnectors: before.connectors.map((c) => c.name).filter((name) => !declared.connectors.includes(name)).sort(),
    blockedTools: blockedZoneTools(declared, [...Object.keys(catalogue), workspaceFilesTool], githubMode),
    memoryBlocked: !declared.memory, sandboxBlocked: declared.sandbox !== true,
  };
}

/** The keyed fingerprint of `credential` for `registrationId`, under the installation's key (created on first use). */
const fingerprintOf = (context: CommandContext, registrationId: string, credential: ConnectorCredential) =>
  credentialFingerprint(readFingerprintKey(context.registryFile, true), registrationId, credential);

/** The rule a credential that changed since the last operator save breaks. */
const credentialRule = "The value behind this connector's secret reference changed since the last operator save (or was never seeded). Check it is the account you mean, then run reseed --name <name>.";

/** The rule a tool whose digest the engine dropped breaks: approve, class or mark it only once its new definition is read. */
const droppedRule = "The engine found this tool's definition changed on the server. Run refresh, read the new definition, then approve or class it again.";

const onOff = (value: string | undefined): boolean | undefined => {
  if (value === undefined) return undefined;
  if (value !== "on" && value !== "off") throw new ConnectorRefusal("connector-input-invalid");
  return value === "on";
};

/** What a personal-token revoke did: tokens erased here, which is certain, and at the provider, which is best effort. */
interface RevokeCounts { erased: number; revokedAtProvider: number; skipped: number; skippedBecause: Partial<Record<ProviderSkip, number>> }

/**
 * Revokes and erases the personal tokens of one connector (or one person's), in the engine's database, then asks
 * their issuer to revoke each one. Removing a connector, or a client change that revokes, commits the erase, then
 * writes the registry in `write`, then erases again under the connector's exclusive lock: a sign-in that bound between
 * the two goes, and one after the write is refused by its bind's registry check. A failed first erase leaves the
 * registry as it was. A connector from before migration has no registration id, so no personal token can name it, and
 * its registry change is written at once.
 */
async function revokePersonal(context: CommandContext, connector: string, registrationId: string | undefined, userId: string | undefined, reason: RevokedReason,
  personal: PersonalSignIn | undefined, write?: () => void): Promise<RevokeCounts> {
  const counts: RevokeCounts = { erased: 0, revokedAtProvider: 0, skipped: 0, skippedBecause: {} };
  if (registrationId === undefined) { write?.(); return counts; }
  if (context.personal === undefined) throw new ConnectorRefusal("connector-installation-unset");
  const at = await context.personal();
  const revoker = context.issuerRevoke?.((id) => id === registrationId ? personal : undefined);
  const erased = async (tokens: readonly ErasedToken[]): Promise<void> => {
    const done = revoker === undefined ? { revoked: 0, skipped: { "no-keyring": tokens.length } } : await revoker(tokens);
    counts.revokedAtProvider += done.revoked;
    for (const [why, n] of Object.entries(done.skipped) as [ProviderSkip, number][]) { counts.skipped += n; counts.skippedBecause[why] = (counts.skippedBecause[why] ?? 0) + n; }
  };
  const erase = async () => { counts.erased += await revokePersonalTokens(at.db, at.schema, { registrationId, userId }, reason, undefined, { erased }); };
  try {
    await erase();
    if (write !== undefined) { write(); await erase(); }
  } finally { await at.close(); }
  // The audit line: which connector, why and how many rows, never a token or a person.
  context.log?.({ event: "personal-token-revoked", connector, registrationId, reason, onePerson: userId !== undefined, ...counts });
  return counts;
}

/** Why a personal connector's protected address must keep its key in the query. */
const personalAddressRule = "A personal connector's --url-secret address keeps its key in the query: every path segment is a short plain word or version, so the stored endpoint is the server's real path and people's sign-ins stay bound to it.";
/** What `add --personal` says when the engine has no redirect address, so no card is offered yet. */
const redirectUnset = "TOKEN_AGENT_OAUTH_REDIRECT_URL is not set. Set it to the relay app's oauth-callback address, register that address with the provider, and restart the engine; until then nobody is offered a sign-in.";

/** Runs one verb against the registry. Every refusal is a fixed code, with a fixed sentence where it helps. `list` and
 * `approve` show each tool's whole listed definition, so the operator approves what the server said it does. */
export async function connectorCommand(argv: readonly string[], context: CommandContext): Promise<Answer> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true,
      options: { preset: { type: "string" }, "discovery-token": { type: "string" }, name: { type: "string" }, url: { type: "string" }, "url-secret": { type: "string" }, secret: { type: "string" }, auth: { type: "string" }, tool: { type: "string" }, scope: { type: "string" },
        "confirm-read-only": { type: "boolean" }, "attested-by": { type: "string" }, as: { type: "string" }, by: { type: "string" }, digest: { type: "string" },
        "private-ranges": { type: "string" }, "plaintext-in-private-range": { type: "boolean" }, "github-tools": { type: "string" },
        "routine-on-destructive": { type: "string" }, "free-read-on-non-read-only": { type: "string" }, "room-standing-on-shared": { type: "string" },
        approvers: { type: "string" }, approver: { type: "string" },
        personal: { type: "boolean" }, issuer: { type: "string" }, "client-id": { type: "string" }, "client-secret": { type: "string" }, scopes: { type: "string" }, "email-match": { type: "string" },
        zone: { type: "string" }, connectors: { type: "string" }, groups: { type: "string" }, public: { type: "boolean" }, sandbox: { type: "boolean" }, memory: { type: "boolean" }, "dry-run": { type: "boolean" },
        rooms: { type: "string" }, user: { type: "string" }, kinds: { type: "string" } } });
  } catch { return { ok: false, reason: "connector-input-invalid" }; }
  const { positionals: [verb, ...extra], values } = parsed;
  const { name, preset, url: supplied, secret, auth, tool, scope, zone, connectors, by, "confirm-read-only": confirmReadOnly, "attested-by": attestedBy, "url-secret": urlSecret } = values;
  const choice = preset === undefined ? undefined : connectorChoice(preset);
  if (preset !== undefined) {
    if (verb !== "add" || choice === undefined || values["private-ranges"] !== undefined ||
      values["plaintext-in-private-range"] !== undefined) return { ok: false, reason: "connector-input-invalid" };
    if (choice.endpoint === undefined) {
      if (values.personal === true) {
        if ((supplied === undefined) === (urlSecret === undefined)) return { ok: false, reason: "connector-input-invalid" };
      } else if (supplied !== undefined || urlSecret === undefined || secret === undefined || (auth !== undefined && auth !== "bearer")) return { ok: false, reason: "connector-input-invalid",
        rule: "Set --url-secret to the server address file and --secret to a separate OAuth access token file." };
    } else if (urlSecret !== undefined || supplied !== undefined) return { ok: false, reason: "connector-input-invalid" };
  }
  const githubTools = values["github-tools"];
  if (githubTools !== undefined && (choice?.id !== "github" || values.personal !== true || githubTools !== "pull-requests-read"))
    return { ok: false, reason: "connector-input-invalid" };
  const url = githubTools === undefined ? choice?.endpoint ?? supplied : githubPullReads;
  const list = (value: string | undefined) => value === undefined || value === "" ? [] : value.split(",");
  const discovery = values["discovery-token"];
  if (discovery !== undefined && verb !== "refresh") return { ok: false, reason: "connector-input-invalid" };
  if (extra.length > 0) return { ok: false, reason: "connector-input-invalid" };
  if (verb !== "approve" && (confirmReadOnly !== undefined || attestedBy !== undefined)) return { ok: false, reason: "connector-input-invalid" };
  if (verb !== "review" && values.digest !== undefined) return { ok: false, reason: "connector-input-invalid" };
  if (verb !== "revoke" && values.user !== undefined) return { ok: false, reason: "connector-input-invalid" };
  if (verb !== "satisfies" && values.kinds !== undefined) return { ok: false, reason: "connector-input-invalid" };
  if (verb !== "zone" && (values.sandbox !== undefined || values["dry-run"] !== undefined)) return { ok: false, reason: "connector-input-invalid" };
  const personalFlags = [values.issuer, values["client-id"], values["client-secret"], values.scopes, values["email-match"]];
  const personalVerb = (verb === "add" && values.personal === true) || verb === "personal";
  if ((!personalVerb && personalFlags.some((flag) => flag !== undefined)) || (verb !== "add" && values.personal !== undefined)) return { ok: false, reason: "connector-input-invalid" };
  const emailMatch = values["email-match"];
  if (emailMatch !== undefined && !(emailMatchModes as readonly string[]).includes(emailMatch)) return { ok: false, reason: "connector-input-invalid" };
  const droppedNow = () => new Set(readDrops(dropsFileFor(context.registryFile, context.dropsFile)).drops.map((d) => dropKey(d.connector, d.tool, d.digest)));
  /** Refuses widening `tools` of `connector` while the engine has dropped their listed digest (decision 476): refresh first. */
  const refuseDropped = (registry: ConnectorRegistry, connector: string, tools: readonly string[], subject: string, dropped = droppedNow()) => {
    if (registry.connectors.find((c) => c.name === connector)?.tools.some((t) => tools.includes(t.name) && dropped.has(dropKey(connector, t.name, t.digest))))
      throw new ConnectorRefusal("connector-tool-dropped", subject, droppedRule);
  };
  try {
    if (verb === "migrate-registrations") {
      if (Object.keys(values).length > 0) return { ok: false, reason: "connector-input-invalid" };
      // A credential that cannot be read now is left unseeded: its connector stays closed until `reseed`.
      const result = migrateRegistrations(context.registryFile, (c) => {
        try { return fingerprintOf(context, c.registrationId, readConnectorCredential(c, context.secrets)); } catch { return undefined; }
      });
      return { ok: true, migrated: [...result.migrated], total: result.total, unseeded: [...result.unseeded], ...(result.backupFile !== undefined && { backupFile: result.backupFile }) };
    }
    if (verb === "list") {
      const { registry } = readStampedAnyRegistry(context.registryFile);
      const dropped = droppedNow();
      return { ok: true, connectors: connectorsOf(registry).map((c) => ({ name: c.name, ...(c.registrationId !== undefined && { registrationId: c.registrationId }), url: c.origin + c.path,
        ...(c.secret !== undefined && { secret: c.secret }), auth: c.auth,
        ...("credentialGeneration" in c && { ...(c.urlSecret !== undefined && { urlSecret: c.urlSecret }), credentialGeneration: c.credentialGeneration,
          ...(credentialed(c) && { credentialSeeded: c.fingerprint !== undefined }), privateRanges: c.privateRanges, plaintextInPrivateRange: c.plaintextInPrivateRange, policy: c.policy }),
        tools: shown(registry, c.name, dropped, true) })), zones: registry.zones };
    }
    if (verb === "unzone" && zone !== undefined) {
      const { registry, stamp } = readStampedAnyRegistry(context.registryFile);
      writeAnyRegistry(context.registryFile, removeZone(registry, zone), stamp);
      return { ok: true, zone, removed: true };
    }
    if (verb === "unapprove" && name !== undefined && tool !== undefined) {
      const { registry, stamp } = readStampedAnyRegistry(context.registryFile);
      writeAnyRegistry(context.registryFile, unapproveTool(registry, name, tool), stamp);
      return { ok: true, connector: name, tool, approved: false };
    }
    if (verb === "remove" && name !== undefined) {
      const { registry, stamp } = readStampedAnyRegistry(context.registryFile);
      const next = removeConnector(registry, name);
      const removed = find(registry, name);
      const counts = await revokePersonal(context, name, removed.registrationId, undefined, "connector-removed", "personal" in removed ? removed.personal : undefined,
        () => { writeAnyRegistry(context.registryFile, next, stamp); });
      return { ok: true, connector: name, removed: true, ...counts };
    }
    if (verb === "revoke" && name !== undefined && (values.user === undefined || /^[A-Za-z0-9._-]{1,128}$/.test(values.user))) {
      const connector = find(readStampedAnyRegistry(context.registryFile).registry, name);
      const counts = await revokePersonal(context, name, connector.registrationId, values.user, "operator", "personal" in connector ? connector.personal : undefined);
      return { ok: true, connector: name, ...(values.user !== undefined && { user: values.user }), ...counts };
    }
    if (verb === "personal" && name !== undefined) {
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const before = find(registry, name);
      const secretRef = values["client-secret"];
      if (secretRef !== undefined) readSecret(secretRef, context.secrets);
      const change = { ...(values["client-id"] !== undefined && { clientId: values["client-id"] }), ...(values.scopes !== undefined && { scopes: list(values.scopes) }),
        ...(emailMatch !== undefined && { emailMatch: emailMatch as PersonalSignIn["emailMatch"] }),
        ...(secretRef !== undefined && { clientSecretRef: secretRef, ...(before.personal?.tokenAuth === "none" && { tokenAuth: "client_secret_basic" as const }) }) };
      const { registry: next, revokes } = setPersonal(registry, name, change);
      const write = () => { writeRegistry(context.registryFile, next, stamp); };
      // A new client makes every person's tokens another client's: they go, at the issuer too, with the old client's credentials.
      let counts: RevokeCounts = { erased: 0, revokedAtProvider: 0, skipped: 0, skippedBecause: {} };
      if (revokes) counts = await revokePersonal(context, name, before.registrationId, undefined, "operator", before.personal, write);
      else write();
      return { ok: true, connector: name, personal: find(next, name).personal, ...counts };
    }
    if (verb === "add" && values.personal === true) {
      const github = choice?.id === "github";
      if (name === undefined || (url === undefined) === (urlSecret === undefined) || values.issuer === undefined || values["client-id"] === undefined || (!github && values.scopes === undefined) ||
        [secret, auth, values["private-ranges"], values["plaintext-in-private-range"]].some((flag) => flag !== undefined)) return { ok: false, reason: "connector-input-invalid" };
      if (url !== undefined) personalEndpoint(url);
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const issuer = values.issuer, secretRef = values["client-secret"];
      if (github && (issuer !== githubIssuer || secretRef === undefined || values.scopes !== undefined || emailMatch === "off"))
        throw new ConnectorRefusal("connector-personal-invalid", name, personalRule);
      if (secretRef !== undefined) readSecret(secretRef, context.secrets);
      // The operator's protected address, read once before any network: the fingerprint covers this read.
      const whole = urlSecret === undefined ? undefined : readSecret(urlSecret, context.secrets);
      const address = whole === undefined || urlSecret === undefined ? undefined : wholeAddress(whole, urlSecret);
      let endpoint = url ?? "";
      if (address !== undefined) {
        if (address.personalPath === undefined) throw new ConnectorRefusal("connector-personal-invalid", name, personalAddressRule);
        endpoint = address.origin + address.personalPath;
        personalEndpoint(endpoint);
      }
      // The issuer's own metadata, read once from its origin's well-known addresses; its issuer must echo ours.
      let metadata: Awaited<ReturnType<typeof discoverAuthorizationServerMetadata>>;
      try {
        metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn: authFetch([], { wellKnown: [issuer] }) });
      } catch { throw new ConnectorRefusal("connector-personal-discovery-failed", name, personalRule); }
      if (metadata?.issuer !== issuer || metadata.code_challenge_methods_supported?.includes("S256") !== true || !metadata.response_types_supported.includes("code"))
        throw new ConnectorRefusal("connector-personal-invalid", name, personalRule);
      // GitHub documents a form secret but omits the methods list. The registry checks the entire endpoint tuple.
      const advertised = metadata.token_endpoint_auth_methods_supported;
      const methods = github && !advertised?.length ? ["client_secret_post"] : advertised ?? ["client_secret_basic"];
      const tokenAuth = secretRef === undefined ? "none" : !github && methods.includes("client_secret_basic") ? "client_secret_basic" : "client_secret_post";
      if (!methods.includes(tokenAuth)) throw new ConnectorRefusal("connector-personal-invalid", name, personalRule);
      // RFC 7009's endpoint, which the SDK's metadata type leaves out; pinned only when it is https.
      const named = (metadata as { revocation_endpoint?: unknown }).revocation_endpoint;
      const revocation = typeof named === "string" && named.startsWith("https:") ? named : undefined;
      const added = addPersonalConnector(registry, { name, url: endpoint, urlSecret, personal: { issuer, authorizationEndpoint: metadata.authorization_endpoint, tokenEndpoint: metadata.token_endpoint,
        ...(github && { provider: "github-app" as const }), ...(revocation !== undefined && { revocationEndpoint: revocation }),
        clientId: values["client-id"], ...(secretRef !== undefined && { clientSecretRef: secretRef }), tokenAuth,
        issParameter: metadata.authorization_response_iss_parameter_supported === true, scopes: list(values.scopes), emailMatch: (emailMatch ?? "required") as PersonalSignIn["emailMatch"] } });
      let stored = added;
      const fresh = find(added, name);
      if (whole !== undefined) stored = seedCredential(added, name, fingerprintOf(context, fresh.registrationId, readConnectorCredential(fresh, context.secrets, whole)), { bump: false });
      if (choice !== undefined) stored = setSatisfies(stored, name, [choice.id]);
      writeRegistry(context.registryFile, stored, stamp);
      const saved = find(stored, name);
      return { ok: true, connector: name, registrationId: saved.registrationId, ...(address !== undefined && { url: saved.origin + saved.path }), personal: saved.personal,
        ...(context.redirectUrl === undefined ? { redirectUrlUnset: redirectUnset } : { redirectUrl: context.redirectUrl }) };
    }
    if (verb === "zone" && zone !== undefined && connectors !== undefined) {
      const rooms = values.rooms;
      if (rooms !== undefined && rooms !== "none" && rooms !== "thread" && rooms !== "listed") return { ok: false, reason: "connector-input-invalid" };
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const parsedZone = zoneSchema.safeParse(zoneFromFlags(values));
      if (!parsedZone.success) return { ok: false, reason: "connector-zone-invalid", subject: zone };
      const declared = parsedZone.data;
      const next = setZone(registry, declared);
      const dryRun = values["dry-run"] === true;
      if (!dryRun) writeRegistry(context.registryFile, next, stamp);
      return { ok: true, ...(dryRun && { dryRun: true, applied: false }), zone: declared, meaning: zoneMeaning(declared), preview: zonePreview(declared, registry, next, context) };
    }
    if (verb === "add" && name !== undefined && (url === undefined) !== (urlSecret === undefined) && (secret !== undefined || auth === "none")) {
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const dropped = droppedNow();
      const plaintext = values["plaintext-in-private-range"] === true;
      // A whole-address secret: only its public origin and display path are stored or shown (ADR 0072 P2), from the
      // same one read the listing dials and the fingerprint covers.
      const whole = urlSecret === undefined ? undefined : readSecret(urlSecret, context.secrets);
      const address = whole === undefined || urlSecret === undefined ? undefined : wholeAddress(whole, urlSecret, plaintext);
      const added = addConnector(registry, { name, url: address === undefined ? url ?? "" : address.origin + address.path, secret, urlSecret, auth,
        privateRanges: list(values["private-ranges"]), plaintextInPrivateRange: plaintext });
      const connector = find(added, name);
      const held = credentialed(connector) ? readConnectorCredential(connector, context.secrets, whole) : undefined;
      const found = await discoverForSetup(connector, held === undefined ? undefined : () => held, context.discovery);
      let listed = recordListing(added, name, found.definitions, found.refused).registry;
      if (held !== undefined) listed = seedCredential(listed, name, fingerprintOf(context, connector.registrationId, held), { bump: false });
      if (choice !== undefined) listed = setSatisfies(listed, name, [choice.id]);
      writeRegistry(context.registryFile, listed, stamp);
      return { ok: true, connector: name, registrationId: connector.registrationId, ...(address !== undefined && { url: address.origin + address.path }), tools: shown(listed, name, dropped) };
    }
    if (verb === "refresh" && name !== undefined) {
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const dropped = droppedNow();
      const connector = find(registry, name);
      if (connector.personal && !discovery) throw new ConnectorRefusal("personal-discovery-token-required", name);
      if (!connector.personal && discovery !== undefined) throw new ConnectorRefusal("connector-input-invalid");
      const held = credentialed(connector) ? readConnectorCredential(connector, context.secrets) : undefined;
      // A refresh never accepts a changed credential: only `reseed` does, and it says so (ADR 0072 P2).
      if (held !== undefined && !sameFingerprint(fingerprintOf(context, connector.registrationId, held), connector.fingerprint)) throw new ConnectorRefusal("credential-changed", name, credentialRule);
      const once = discovery === undefined ? undefined : readSecret(discovery, context.secrets);
      const owner = "discovery:" + connector.registrationId;
      let found: Awaited<ReturnType<typeof discoverForSetup>>;
      try {
        if (once) registerDerived(owner, once);
        // A personal refresh: the operator's checked address to dial, the person's discovery token as the only header.
        const credential = once ? { token: once, ...(held?.url !== undefined && { url: held.url }) } : held;
        found = await discoverForSetup(connector, credential && (() => credential), context.discovery);
      } finally {
        if (once) releaseDerived(owner, once);
      }
      const listed = recordListing(registry, name, found.definitions, found.refused);
      writeRegistry(context.registryFile, listed.registry, stamp);
      return { ok: true, connector: name, tools: shown(listed.registry, name, dropped), dropped: listed.dropped };
    }
    if (verb === "reseed" && name !== undefined) {
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const before = find(registry, name);
      if ((urlSecret !== undefined && before.urlSecret === undefined) || (secret !== undefined && (before.auth === "none" || before.personal !== undefined)))
        throw new ConnectorRefusal("connector-input-invalid", name, "A reseed changes only the references the connector was added with. Remove and add it to change how it signs in.");
      const next = { ...before, ...(secret !== undefined && { secret }), ...(urlSecret !== undefined && { urlSecret }) };
      // A connector with no credential has nothing to reseed: refused before the fingerprint key is ever created.
      if (!credentialed(next)) throw new ConnectorRefusal("connector-secret-reference-invalid", name);
      const held = readConnectorCredential(next, context.secrets);
      // A whole-address value may change its key, never the endpoint the operator registered: the one read that is
      // fingerprinted is checked, whether the reference is new or the value behind the old one changed.
      if (next.urlSecret !== undefined) {
        const address = held.url === undefined ? undefined : wholeAddress(held.url, next.urlSecret, before.plaintextInPrivateRange);
        if (address?.origin !== before.origin || (before.personal ? address.personalPath : address.path) !== before.path)
          throw new ConnectorRefusal("connector-input-invalid", name, "A reseed keeps the connector's endpoint. Remove and add the connector to change it.");
      }
      const saved = seedCredential(registry, name, fingerprintOf(context, before.registrationId, held), { bump: true, secret, urlSecret });
      writeRegistry(context.registryFile, saved, stamp);
      return { ok: true, connector: name, credentialGeneration: find(saved, name).credentialGeneration };
    }
    if (verb === "approve" && name !== undefined && tool !== undefined && scope !== undefined) {
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const dropped = droppedNow();
      refuseDropped(registry, name, [tool], tool, dropped);
      const next = approveTool(registry, name, tool, scope,
        confirmReadOnly !== undefined || attestedBy !== undefined ? { ...(confirmReadOnly === true && { confirmReadOnly: true }), ...(attestedBy !== undefined && { attestedBy }) } : undefined);
      writeRegistry(context.registryFile, next, stamp);
      return {
        ok: true, connector: name, tool, approved: true,
        ...(attestedBy !== undefined && { attestedBy }),
        approvedAs: shown(next, name, dropped, true).find((t) => t.name === tool),
      };
    }
    if (verb === "class" && name !== undefined && tool !== undefined && by !== undefined && values.as !== undefined) {
      const cls = values.as;
      if (!toolClasses.includes(cls as ToolClass)) return { ok: false, reason: "connector-input-invalid" };
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      // Neither class that runs without a card goes back on a digest the engine dropped (decision 476).
      if (cls === "free-read" || cls === "routine") refuseDropped(registry, name, [tool], tool);
      const next = classifyTool(registry, name, tool, cls as ToolClass, by);
      writeRegistry(context.registryFile, next, stamp);
      return { ok: true, connector: name, tool, classifiedAs: shown(next, name, new Set(), true).find((t) => t.name === tool) };
    }
    if (verb === "unclass" && name !== undefined && tool !== undefined) {
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const next = unclassTool(registry, name, tool);
      writeRegistry(context.registryFile, next, stamp);
      const listed = find(next, name).tools.find((t) => t.name === tool);
      return { ok: true, connector: name, tool, class: listed === undefined ? undefined : toolClass(listed) };
    }
    if (verb === "free-reads" && name !== undefined && by !== undefined) {
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const { registry: next, marked } = markFreeReads(registry, name, by);
      refuseDropped(next, name, marked, name);
      writeRegistry(context.registryFile, next, stamp);
      return { ok: true, connector: name, marked, tools: shown(next, name, droppedNow(), true).filter((t) => marked.includes(t.name)) };
    }
    if (verb === "review" && name !== undefined && by !== undefined) {
      // `--digest` pins the review to the one tool definition the administrator read.
      if (values.digest !== undefined && tool === undefined) return { ok: false, reason: "connector-input-invalid" };
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const next = reviewTools(registry, name, tool, by, values.digest);
      writeRegistry(context.registryFile, next, stamp);
      const reviewed = find(next, name).tools.filter((t) => tool === undefined || t.name === tool).map((t) => t.name);
      return { ok: true, connector: name, reviewed, tools: shown(next, name, droppedNow(), true).filter((t) => reviewed.includes(t.name)) };
    }
    if (verb === "policy" && name !== undefined) {
      const approvers = values.approvers;
      if (approvers !== undefined && !approverModes.includes(approvers as ConnectorPolicy["approvers"])) return { ok: false, reason: "connector-input-invalid" };
      const flags = { routineOnDestructive: onOff(values["routine-on-destructive"]), freeReadOnNonReadOnly: onOff(values["free-read-on-non-read-only"]),
        roomStandingOnShared: onOff(values["room-standing-on-shared"]) };
      const change: Partial<ConnectorPolicy> = {
        ...Object.fromEntries(Object.entries(flags).filter(([, value]) => value !== undefined)),
        ...(approvers !== undefined && { approvers: approvers as ConnectorPolicy["approvers"] }),
        ...(values.approver !== undefined && { namedApprovers: list(values.approver) }),
      };
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const next = setPolicy(registry, name, change);
      writeRegistry(context.registryFile, next, stamp);
      return { ok: true, connector: name, policy: find(next, name).policy };
    }
    if (verb === "network" && name !== undefined && values["private-ranges"] !== undefined) {
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const next = setNetwork(registry, name, { privateRanges: list(values["private-ranges"]), plaintextInPrivateRange: values["plaintext-in-private-range"] === true });
      writeRegistry(context.registryFile, next, stamp);
      const saved = find(next, name);
      return { ok: true, connector: name, privateRanges: saved.privateRanges, plaintextInPrivateRange: saved.plaintextInPrivateRange };
    }
    // `connector:<kind>` skill needs this connector equips besides its name (skill-state.ts); an empty list clears them.
    if (verb === "satisfies" && name !== undefined && values.kinds !== undefined) {
      const { registry, stamp } = readStampedRegistry(context.registryFile);
      const next = setSatisfies(registry, name, list(values.kinds));
      writeRegistry(context.registryFile, next, stamp);
      return { ok: true, connector: name, satisfies: find(next, name).satisfies ?? [] };
    }
    return { ok: false, reason: "connector-input-invalid" };
  } catch (error) {
    if (error instanceof ConnectorRefusal) {
      return {
        ok: false, reason: error.code,
        ...(error.subject !== undefined && { subject: error.subject }),
        ...(error.rule !== undefined && { rule: error.rule }),
        ...(error.capBytes !== undefined && { capBytes: error.capBytes }),
        ...(error.receivedBytes !== undefined && { receivedBytes: error.receivedBytes }),
        ...(error.retryAfterSeconds !== undefined && { retryAfterSeconds: error.retryAfterSeconds }),
      };
    }
    return { ok: false, reason: "connector-command-failed" };
  }
}

/** The engine's installation file's `seats.connectors`, or a refusal when the installation sets none. */
function contextFromInstallation(): CommandContext {
  const file = process.env["AGENT_CORE_SHARED_CONFIG"];
  if (file === undefined) throw new ConnectorRefusal("connector-installation-unset");
  let connectors: unknown;
  try { connectors = (JSON.parse(readFileSync(file, "utf8")) as { seats?: { connectors?: unknown } }).seats?.connectors; }
  catch { throw new ConnectorRefusal("connector-installation-unreadable"); }
  const { registryFile, secretDir, dropsFile, maxFrameBytes } = (connectors ?? {}) as { registryFile?: unknown; secretDir?: unknown; dropsFile?: unknown; maxFrameBytes?: unknown };
  if (typeof registryFile !== "string") throw new ConnectorRefusal("connector-installation-unset");
  let resolvedMaxFrameBytes: number | undefined;
  if (maxFrameBytes !== undefined) {
    if (typeof maxFrameBytes !== "number") throw new ConnectorRefusal("connector-installation-invalid");
    try { resolvedMaxFrameBytes = resolveMaxFrameBytes(maxFrameBytes); }
    catch { throw new ConnectorRefusal("connector-installation-invalid"); }
  }
  const schema = process.env["TOKEN_AGENT_SCHEMA"] ?? "agent_memory";
  const personal = () => {
    identifier(schema);
    const pool = new pg.Pool({ ...databaseSettings(process.env), max: 1 });
    return Promise.resolve({ db: pool, schema, close: () => pool.end() });
  };
  const log = (line: Record<string, unknown>) => { process.stderr.write(JSON.stringify(line) + "\n"); };
  const secrets = { dir: typeof secretDir === "string" ? secretDir : undefined };
  // The engine's keyring opens the erased tokens for their issuer revocation; without it (file-only mode) they are erased here only.
  let keyring;
  try { keyring = adminKeys(process.env, registryFile)?.keyring; } catch { keyring = undefined; }
  const custody = keyring === undefined || (process.env["TOKEN_AGENT_RC_URL"] ?? "") === "" ? undefined : { schema, keyring, workspace: rocketChatUrl(process.env) };
  const redirectUrl = process.env["TOKEN_AGENT_OAUTH_REDIRECT_URL"];
  const rawAgentRegistry = process.env["TOKEN_AGENT_REGISTRY"]?.trim();
  const agentRegistryFile = rawAgentRegistry !== undefined && rawAgentRegistry !== "" ? rawAgentRegistry : undefined;
  const rawGitHubMode = process.env["AGENT_CORE_GITHUB_MODE"]?.trim();
  const githubMode: GitHubMode = rawGitHubMode === "public" ? "public" : defaultGitHubMode;
  let memoryRetentionDays = defaultMemoryRetentionDays;
  try { memoryRetentionDays = retentionDays(process.env); } catch { /* A bad estimate input cannot block other connector commands. */ }
  return {
    registryFile, personal, log, secrets,
    ...(custody !== undefined && { issuerRevoke: (personalOf: (registrationId: string) => PersonalSignIn | undefined) => issuerRevoker({ custody, secrets, log, personalOf }) }),
    ...(redirectUrl !== undefined && redirectUrl !== "" && { redirectUrl }),
    ...(typeof dropsFile === "string" && { dropsFile }),
    ...(resolvedMaxFrameBytes !== undefined && { discovery: { maxFrameBytes: resolvedMaxFrameBytes } }),
    ...(agentRegistryFile !== undefined && { agentRegistryFile }),
    githubMode,
    memoryRetentionDays,
  };
}

/**
 * One answer as the command prints it: JSON with every format, line or paragraph separator character escaped as
 * `\uXXXX`. Review views keep the server's raw `description` for the administrator, and a terminal that applied a bidi
 * override inside it could show a different sentence from the cleaned `modelDescription` beside it.
 */
export const printable = (answer: Answer): string =>
  JSON.stringify(answer).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => Array.from({ length: char.length }, (_, unit) => `\\u${char.charCodeAt(unit).toString(16).padStart(4, "0")}`).join(""));

if (process.argv[1] === import.meta.filename) {
  let answer: Answer;
  try {
    const context = contextFromInstallation();
    // The engine's services stay refused in the operator's own discovery too; their log lines go to stderr.
    await watchServiceAddresses(process.env, context.log ?? (() => undefined));
    answer = await connectorCommand(process.argv.slice(2), context);
  }
  catch (error) { answer = { ok: false, reason: error instanceof ConnectorRefusal ? error.code : "connector-command-failed" }; }
  process.stdout.write(printable(answer) + "\n");
  process.exitCode = answer.ok ? 0 : 2;
}
