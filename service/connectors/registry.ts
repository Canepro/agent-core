// The connector registry (decisions 446, 448, 455; ADR 0072 P2): the operator's list of connectors for page agents, in
// one JSON file the operator command writes and the engine reads. A connector is a name, a canonical MCP endpoint and
// the names of its secret references (a header value, or a whole-address URL whose path or query carries a key); the
// values behind them are never stored here, only a keyed fingerprint of them and the credential generation an operator
// save bumps. Each tool the connector listed keeps its server's claims, its definition digest, the class the operator
// gave it (pinned to that digest), the operator's optional note with the digest it was written for, and who reviewed
// which digest's description. Version 1 files (before ADR 0072 P2) still read, and `migrate-registrations` upgrades
// them. Unless the engine's TOKEN_AGENT_CONNECTOR_ACTIONS is on, connector tools run read-only: only a `free-read` tool
// the server or the operator calls read-only runs. With it on (ADR 0072 P3), every listed tool with usable arguments
// opens at its live class (`liveClass`), and every class but `free-read` waits for an approval card.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { connectionId, operatorId, type Connection } from "../contract/connections.ts";
import { canAttestReadOnly, definitionDigest, isDeclaredReadOnly, isEffectiveReadOnly, listedToolName, toolDefinition, type Definition } from "../connections/listing.ts";
import { argumentName } from "../connections/schema.ts";
import { changedDescription, reviewedDescription, unreviewedDescription, type DescriptionKind } from "../connections/description.ts";
import { isPrivateRange } from "../connections/address.ts";
import { connectionFence, type ConnectionFence, zoneRoomModes } from "../connections/profile.ts";
import { credentialGroups } from "../tools/catalogue.ts";
import { authMode } from "../consumers/connector.ts";
import { ConnectorRefusal } from "./refusal.ts";
import { githubApp } from "./github-app.ts";
import { connectorToolId } from "./tool-id.ts";

export { ConnectorRefusal };

/** A secret reference: a file in the operator's mounted secret folder, or an environment entry, by name. */
export const secretReference = z.string().regex(/^(?:file:[A-Za-z0-9][A-Za-z0-9._-]{0,127}|env:AGENT_CORE_CONNECTOR_SECRET_[A-Z0-9_]{1,99})$/);
/** The scope note: one or two sentences in the operator's words, shown to admins and given to the model as the description. */
const scopeNote = z.string().min(20).max(500).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u).refine((note) => (note.trim().match(/[.!?]\s+\S/gu) ?? []).length <= 1);
/** The rule a refused scope note breaks, as the command prints it (decision 471). */
export const scopeNoteRule = "A scope note is one or two sentences, 20 to 500 characters, in your own words: whose account, what it can read, and that anyone who can talk to the agent can trigger the read and see the answer. It must not repeat the server's title or description.";
/** The rule a refused per-tool read-only attestation breaks. */
export const attestationRule = "Pass --confirm-read-only together with --attested-by <operator> (1 to 64 safe identifier characters: letters, digits, ., _, @, :, -; starting with a letter or digit). Only tools whose server omitted readOnlyHint (and did not set destructiveHint: true) can be attested.";
const narrowed = z.union([
  z.strictObject({ type: z.literal("string"), maxLength: z.int().positive().max(2000), enum: z.array(z.string().min(1).max(200).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u)).min(1).max(50).optional() }),
  z.strictObject({ type: z.enum(["boolean", "integer", "number"]) }),
  /** An object, array or union argument, checked against the listed schema at each call (decision 471). */
  z.strictObject({ type: z.literal("json") }),
]);
/** How the credential goes on the wire (approved consumer: service/consumers/connector.ts). */
export { authMode };
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Stable host registration identity (UUID), minted once per connector on `addConnector` or `migrate-registrations`. */
export const registrationId = z.uuid().regex(uuidPattern);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const utcStamp = z.iso.datetime();
/**
 * A tool's execution class (ADR 0072): `free-read` runs without a card, `routine` and `ask` may offer a standing
 * choice, `ask-once` asks every time. Until ADR 0072 P3 lands, only `free-read` tools the server or the operator calls
 * read-only run, and every other class is withheld.
 */
export const toolClasses = ["free-read", "routine", "ask", "ask-once"] as const;
export type ToolClass = typeof toolClasses[number];
const legacyToolFields = {
  name: listedToolName,
  /** The server's own claim: `readOnlyHint` true and `destructiveHint` not true. A hint, not proof (council, 30 Nov). */
  readOnly: z.boolean(),
  digest: sha256Hex,
  /** The arguments a call may carry, narrowed from the listed schema (null only in a registry from before decision 471). */
  arguments: z.record(argumentName, narrowed).nullable(),
  /** The listed definition this digest is of. A run calls with it and never lists (decision 461). */
  definition: toolDefinition,
  note: scopeNote.optional(),
  /** Per-tool operator attestation when the server omitted `readOnlyHint` (never permitted when `readOnlyHint === false` or `destructiveHint === true`). */
  attestedBy: operatorId.optional(),
};
const legacyTool = z.strictObject(legacyToolFields).refine((t) => t.attestedBy === undefined || (t.note !== undefined && canAttestReadOnly(t.definition)));
/** Whether two optional fields are set together. */
const together = (...values: readonly unknown[]) => values.every((v) => v === undefined) || values.every((v) => v !== undefined);
const tool = z.strictObject({
  ...legacyToolFields,
  /** The digest the operator's note was written for: a note for an older digest stays saved but never reaches the model. */
  noteDigest: sha256Hex.optional(),
  /** The operator's class, pinned to `digest`; absent, the class follows the server's claims (`defaultClass`). */
  class: z.enum(toolClasses).optional(),
  classifiedBy: operatorId.optional(),
  classifiedAt: utcStamp.optional(),
  /** The digest whose server description an administrator reviewed, by whom and when. */
  descriptionReviewedDigest: sha256Hex.optional(),
  reviewedBy: operatorId.optional(),
  reviewedAt: utcStamp.optional(),
}).refine((t) => together(t.note, t.noteDigest) && together(t.class, t.classifiedBy, t.classifiedAt) &&
  together(t.descriptionReviewedDigest, t.reviewedBy, t.reviewedAt) && (t.attestedBy === undefined || (t.class === "free-read" && canAttestReadOnly(t.definition))));
const legacyConnectorFields = {
  name: connectionId,
  registrationId,
  origin: z.string().max(512),
  path: z.string().max(512),
  secret: secretReference.optional(),
  auth: authMode.default("bearer"),
  tools: z.array(legacyTool).max(50),
  /** Listed tools the client cannot use, each with a fixed reason, so the operator sees why (decision 471). */
  refused: z.array(z.strictObject({ name: listedToolName, reason: z.string().regex(/^[a-z][a-z-]{1,63}$/) })).max(50).default([]),
};
/** A CIDR inside RFC 1918 or the IPv6 unique-local range (service/connections/address.ts). */
const privateRange = z.string().max(64).refine(isPrivateRange);
/** Who may decide a shared-account card (ADR 0072): the asker alone by default, named people or roles, nobody, or any eligible asker. */
export const approverModes = ["askerOnly", "named_approvers", "nobody", "all-askers"] as const;
/** A named approver: a Rocket.Chat user id, or `role:<name>`. */
export const approverName = z.string().regex(/^(?:[A-Za-z0-9]{1,64}|role:[A-Za-z0-9._-]{1,64})$/);
/**
 * The administrator's policy options for one connector (ADR 0072), each strict by default: `routine` (or `ask`) on a
 * tool the server calls destructive, `free-read` on a tool not declared read-only, `always in this room` on the shared
 * credential, and who may approve a shared-account card. The retired `personalOutsideDm` still reads and is dropped:
 * a personal connector's answers go to the asker's DM first (personal sign-in design, section 4).
 */
const policy = z.preprocess((value) => typeof value === "object" && value !== null && "personalOutsideDm" in value
  ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "personalOutsideDm")) : value, z.strictObject({
  routineOnDestructive: z.boolean(),
  freeReadOnNonReadOnly: z.boolean(),
  roomStandingOnShared: z.boolean(),
  approvers: z.enum(approverModes),
  namedApprovers: z.array(approverName).max(50),
}).refine((p) => (p.approvers === "named_approvers") === (p.namedApprovers.length > 0) && new Set(p.namedApprovers).size === p.namedApprovers.length));
export type ConnectorPolicy = z.infer<typeof policy>;
export const strictPolicy: ConnectorPolicy = Object.freeze({ routineOnDestructive: false, freeReadOnNonReadOnly: false, roomStandingOnShared: false,
  approvers: "askerOnly", namedApprovers: Object.freeze([]) as unknown as string[] });
/** An https address with no credentials or fragment, as an OAuth endpoint is pinned. */
const oauthUrl = z.string().max(512).refine((value) => {
  const url = URL.parse(value);
  return url !== null && url.protocol === "https:" && url.username === "" && url.password === "" && url.hash === "";
});
/**
 * Whether a provider account's verified email must be one of the person's verified Rocket.Chat addresses before a
 * sign-in is saved: `required` (the default) or `off`, an operator's explicit choice for a provider that sends no email.
 */
export const emailMatchModes = ["required", "off"] as const;
/**
 * Personal sign-in (ADR 0072; personal sign-in design, sections 1 and 5): each person signs in to the provider with
 * their own account, and the connector's calls carry that person's token. The operator pins the issuer, the endpoints
 * its metadata named at setup, the OAuth client and the scopes; a change of any of them revokes every person's token.
 */
const personalSignIn = z.strictObject({
  /** Only the GitHub preset opts in to its extra account read. Existing registrations stay on the generic flow. */
  provider: z.literal("github-app").optional(),
  issuer: oauthUrl,
  authorizationEndpoint: oauthUrl,
  tokenEndpoint: oauthUrl,
  revocationEndpoint: oauthUrl.optional(),
  clientId: z.string().regex(/^[\x21-\x7e]{1,256}$/),
  /** A confidential client's secret, by reference; a public client has none. */
  clientSecretRef: secretReference.optional(),
  /** How the client authenticates at the token and revocation endpoints. */
  tokenAuth: z.enum(["client_secret_basic", "client_secret_post", "none"]),
  /** The issuer's metadata said it returns `iss` on the authorization response (RFC 9207). */
  issParameter: z.boolean(),
  scopes: z.array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/)).max(20),
  emailMatch: z.enum(emailMatchModes).default("required"),
}).refine((p) => (p.tokenAuth === "none") === (p.clientSecretRef === undefined));
export type PersonalSignIn = z.infer<typeof personalSignIn>;

/**
 * The digest of a sign-in policy: every field a sign-in depends on (the ones the callback's registry check compares),
 * with the scopes as a sorted set. Each personal token row stores the digest it was bound under.
 */
export function signInPolicyDigest(personal: PersonalSignIn, { origin, path }: Pick<Connector, "origin" | "path">): string {
  const { issuer, authorizationEndpoint, tokenEndpoint, revocationEndpoint, clientId, clientSecretRef, tokenAuth, issParameter, scopes, emailMatch } = personal;
  const canonical = [origin, path, issuer, authorizationEndpoint, tokenEndpoint, revocationEndpoint ?? null, clientId, clientSecretRef ?? null, tokenAuth, issParameter, [...new Set(scopes)].sort(), emailMatch];
  if (personal.provider !== undefined) canonical.push(personal.provider);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * The policy digests a sign-in may carry under `personal`: its own, and with the email rule `off` also the one with it
 * `required`, which checked more. A sign-in bound under any other policy is used by nobody and erased by the sweep.
 */
export function acceptedSignInPolicies(personal: PersonalSignIn, endpoint: Pick<Connector, "origin" | "path">): readonly string[] {
  const own = signInPolicyDigest(personal, endpoint);
  return personal.emailMatch === "off" ? [own, signInPolicyDigest({ ...personal, emailMatch: "required" }, endpoint)] : [own];
}
const connectorFields = {
  ...legacyConnectorFields,
  tools: z.array(tool).max(50),
  /** A whole-address secret: the complete endpoint URL behind this reference; `origin` and `path` are its public parts. */
  urlSecret: secretReference.optional(),
  /** Bumped by each operator save that changes the credential or its value (`reseed`); never by the engine. */
  credentialGeneration: z.int().positive(),
  /** The keyed fingerprint of the credential an operator save or migration read; absent, the credential is not seeded. */
  fingerprint: sha256Hex.optional(),
  /** Private (RFC 1918 or ULA) ranges the endpoint may resolve into; loopback, link-local and metadata stay refused. */
  privateRanges: z.array(privateRange).max(16).default([]),
  /** Plain `http:` to the endpoint, only while every resolved address is inside `privateRanges`. */
  plaintextInPrivateRange: z.boolean().default(false),
  policy: policy.default(strictPolicy),
  /** Present on a personal connector: each person signs in, and no shared credential is stored. */
  personal: personalSignIn.optional(),
  /** The skill needs `connector:<kind>` this connector equips besides its own name (skill-state.ts); none when absent. */
  satisfies: z.array(connectionId).max(16).optional(),
};
/** Whether the connector carries a credential the engine fingerprints: a header value, a whole-address URL, or both. */
export const credentialed = (c: { readonly secret?: string | undefined; readonly urlSecret?: string | undefined }) => c.secret !== undefined || c.urlSecret !== undefined;
/** A connector's own rules: the fingerprint only on a credential, plain `http:` only into its private ranges. */
const connectorRules = (c: z.infer<z.ZodObject<typeof connectorFields>>) => (c.fingerprint === undefined || credentialed(c)) &&
  (!c.plaintextInPrivateRange || c.privateRanges.length > 0) && (c.origin.startsWith("https:") || c.plaintextInPrivateRange);
/** `--auth none` names no secret; every other auth mode names one, except a personal connector's, whose token is each person's. */
const secretMatchesAuth = (c: { readonly auth: string; readonly secret?: string | undefined; readonly personal?: unknown }) =>
  c.auth === "none" || c.personal !== undefined ? c.secret === undefined : c.secret !== undefined;
/**
 * A personal connector sends the person's token as a bearer over https, stores no shared credential and lets only the
 * asker approve. It may still dial an operator-protected whole address (`urlSecret`, a key in its query): that is the
 * operator's, fingerprinted on every attempt, and never stands in for the person's token.
 */
function personalRules(c: z.infer<z.ZodObject<typeof connectorFields>>) {
  if (c.personal === undefined) return true;
  if (c.auth !== "bearer" || c.secret !== undefined || !c.origin.startsWith("https:") || c.policy.approvers !== "askerOnly") return false;
  return c.personal.provider === "github-app" ? c.urlSecret === undefined && githubApp(c.personal, c.origin + c.path) : c.personal.scopes.length > 0;
}
/** A path segment shaped like a key: 20 or more letters, digits, `-` or `_`, with at least one letter and one digit. */
const keyShaped = (segment: string): boolean => /^[A-Za-z0-9_-]{20,}$/.test(segment) && /[0-9]/.test(segment) && /[A-Za-z]/.test(segment);
/**
 * Whether an `--auth none` connector's path carries what looks like a key, as hosted MCP servers that take the key in
 * the URL do. Such a path would reach the Agents page in every report, unregistered with the secret scanner, so it is
 * refused: the key goes in `--secret` with `--auth bearer` or `header:<Name>` instead.
 */
export const publicPathCarriesKey = (c: { readonly auth: string; readonly path: string }): boolean => c.auth === "none" && c.path.split("/").some(keyShaped);
const connector = z.strictObject(connectorFields).refine(secretMatchesAuth).refine((c) => !publicPathCarriesKey(c)).refine(connectorRules).refine(personalRules);
const legacyConnector = z.strictObject({ ...legacyConnectorFields, registrationId: registrationId.optional() }).refine(secretMatchesAuth).refine((c) => !publicPathCarriesKey(c));
const uniqueRegistrationIds = (connectors: readonly { readonly registrationId?: string | undefined }[]) => {
  const ids = connectors.flatMap((entry) => entry.registrationId === undefined ? [] : [entry.registrationId.toLowerCase()]);
  return new Set(ids).size === ids.length;
};
/**
 * A data zone the operator declares (decision 462): connectors and credential groups whose data may meet in one
 * agent, whether the public read tools may join them, and whether that agent may keep memory. A connector is in at
 * most one zone. With no declared zone, the per-answer data guard applies (ADR 0083).
 */
export const zone = z.strictObject({
  name: connectionId,
  connectors: z.array(connectionId).min(1).max(20),
  groups: z.array(z.enum(credentialGroups)).max(credentialGroups.length),
  publicTools: z.boolean(),
  memory: z.boolean(),
  /** Which Rocket.Chat room tools may join the zone (decision 535); none when omitted. */
  rooms: z.enum(zoneRoomModes).optional(),
  /** Whether agents in this zone may use the browser and internet-enabled command sandbox; off when omitted. */
  sandbox: z.boolean().optional(),
});
/** A zone holding a personal connector keeps no memory and takes no room tools: the person's data stays in their DM. */
const personalZones = (r: { readonly connectors: readonly { readonly name: string; readonly personal?: unknown }[]; readonly zones: readonly Zone[] }) =>
  r.zones.every((each) => (!each.memory && (each.rooms ?? "none") === "none") || !each.connectors.some((name) => r.connectors.some((c) => c.name === name && c.personal !== undefined)));
export const connectorRegistry = z.strictObject({
  version: z.literal(2),
  connectors: z.array(connector).max(20).refine(uniqueRegistrationIds),
  zones: z.array(zone).max(20).default([]),
}).refine(personalZones);
/** A registry from before ADR 0072 P2, possibly from before registration ids: read, revoked from and migrated, never widened. */
const legacyRegistry = z.strictObject({
  version: z.literal(1),
  connectors: z.array(legacyConnector).max(20).refine(uniqueRegistrationIds),
  zones: z.array(zone).max(20).default([]),
});
export type ConnectorRegistry = z.infer<typeof connectorRegistry>;
export type Connector = z.infer<typeof connector>;
export type LegacyRegistry = z.infer<typeof legacyRegistry>;
/** Either version, as the tightening verbs (`list`, `unapprove`, `remove`, `unzone`) take it. */
export type AnyRegistry = ConnectorRegistry | LegacyRegistry;
/** A connector as the engine holds it: version 2, with no registration id while a version 1 file lacked one. */
export type PreMigrationConnector = Omit<Connector, "registrationId"> & { registrationId?: string | undefined };
export interface PreMigrationConnectorRegistry { readonly version: 2; readonly connectors: readonly PreMigrationConnector[]; readonly zones: readonly Zone[] }
export type ConnectorTool = z.infer<typeof tool>;
export type Zone = z.infer<typeof zone>;

export const emptyRegistry: ConnectorRegistry = Object.freeze({ version: 2 as const, connectors: Object.freeze([]) as unknown as Connector[],
  zones: Object.freeze([]) as unknown as Zone[] });

type FenceInput = Pick<PreMigrationConnector, "name" | "origin" | "path"> & Partial<Pick<PreMigrationConnector, "auth" | "privateRanges" | "plaintextInPrivateRange">>;
/** A connector's one destination in today's fence: anonymous for `--auth none`, otherwise credentialed (its slot is the connector), read-only attested. */
export function connectorDestination(c: FenceInput, agents: readonly string[]) {
  const mcp = { origin: c.origin, path: c.path };
  const network = { privateRanges: [...c.privateRanges ?? []], ...(c.plaintextInPrivateRange === true && { plaintextInPrivateRange: true as const }) };
  if (c.auth === "none") {
    const identity = "anonymous" as const;
    return { id: c.name, generation: 1, agents: [...agents], mcp, ...network, identity,
      readOnlyByContract: { mcp, signIn: "none" as const, identity } };
  }
  const identity = `agent-slot/${c.name}`;
  return { id: c.name, generation: 1, agents: [...agents], mcp, ...network, identity,
    readOnlyByContract: { mcp, signIn: "none" as const, identity, slotGeneration: 1 } };
}

/** The fence for `agents`: every connector open to them, or the closed fence when there is none. */
export function connectorFence(registry: { readonly connectors: readonly FenceInput[] }, agents: readonly string[]): ConnectionFence {
  return connectionFence.parse({
    enabled: registry.connectors.length > 0 && agents.length > 0,
    destinations: agents.length === 0 ? [] : registry.connectors.map((c) => connectorDestination(c, agents)),
  });
}

/** The network door a connector is registered with (ADR 0072 P2): private ranges, and plain `http:` only into them. */
export interface NetworkDoor { readonly privateRanges?: readonly string[] | undefined; readonly plaintextInPrivateRange?: boolean | undefined }

/** Splits `url` into the fence's canonical origin and path, refusing anything the fence would not take as written. */
export function canonicalEndpoint(url: string, door: NetworkDoor = {}): { origin: string; path: string } {
  const parsed = URL.parse(url);
  if (parsed?.search !== "" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") throw new ConnectorRefusal("connector-url-invalid");
  const endpoint = { origin: parsed.origin, path: parsed.pathname };
  if (endpoint.origin + endpoint.path !== url) throw new ConnectorRefusal("connector-url-invalid");
  const checked = connectionFence.safeParse({ enabled: true, destinations: [connectorDestination({ name: "check", ...endpoint, privateRanges: [...door.privateRanges ?? []],
    ...(door.plaintextInPrivateRange === true && { plaintextInPrivateRange: true }) }, ["check"])] });
  if (!checked.success) throw new ConnectorRefusal("connector-url-invalid");
  return endpoint;
}

interface Named { readonly name: string }
interface AnyShape { readonly connectors: readonly (Named & { readonly tools: readonly Named[] })[]; readonly zones: readonly Zone[] }
export function find<T extends AnyShape>(registry: T, name: string): T["connectors"][number] {
  const found = registry.connectors.find((c) => c.name === name);
  if (found === undefined) throw new ConnectorRefusal("connector-unknown", name);
  return found;
}

function replace<T extends AnyShape>(registry: T, next: T["connectors"][number]): T {
  return { ...registry, connectors: registry.connectors.map((c) => c.name === next.name ? next : c) };
}

/** `value` without `keys`. */
const without = <T extends object>(value: T, keys: readonly string[]): T => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key))) as T;
/** The fields that let a tool run or say what it does, which unapproving removes. */
const approvalFields = ["note", "noteDigest", "attestedBy", "class", "classifiedBy", "classifiedAt"] as const;

export interface AddInput {
  readonly name: string;
  /** The canonical endpoint, or a whole-address secret's public origin and display path (`urlSecret`). */
  readonly url: string;
  readonly secret?: string | undefined;
  readonly urlSecret?: string | undefined;
  readonly auth?: string | undefined;
  readonly privateRanges?: readonly string[] | undefined;
  readonly plaintextInPrivateRange?: boolean | undefined;
}

export function addConnector(registry: ConnectorRegistry, input: AddInput): ConnectorRegistry {
  if (!connectionId.safeParse(input.name).success) throw new ConnectorRefusal("connector-name-invalid");
  const auth = input.auth ?? "bearer";
  if (!authMode.safeParse(auth).success) throw new ConnectorRefusal("connector-auth-invalid");
  if (auth === "none") {
    if (input.secret !== undefined) throw new ConnectorRefusal("connector-input-invalid", undefined, "An --auth none connector takes no --secret reference.");
  } else if (input.secret === undefined || !secretReference.safeParse(input.secret).success) {
    throw new ConnectorRefusal("connector-secret-reference-invalid");
  }
  if (input.urlSecret !== undefined && !secretReference.safeParse(input.urlSecret).success) throw new ConnectorRefusal("connector-secret-reference-invalid");
  const door = { privateRanges: [...input.privateRanges ?? []], plaintextInPrivateRange: input.plaintextInPrivateRange === true };
  if (!door.privateRanges.every(isPrivateRange) || (door.plaintextInPrivateRange && door.privateRanges.length === 0))
    throw new ConnectorRefusal("connector-network-invalid", undefined, networkRule);
  if (registry.connectors.some((c) => c.name === input.name)) throw new ConnectorRefusal("connector-exists", input.name);
  const endpoint = canonicalEndpoint(input.url, door);
  if (input.urlSecret === undefined && publicPathCarriesKey({ auth, path: endpoint.path }))
    throw new ConnectorRefusal("connector-url-carries-key", undefined, "An --auth none URL must not carry a key in its path. Give the key with --secret and --auth bearer or --auth header:<Name>, or give the whole address with --url-secret.");
  const entry = { name: input.name, registrationId: randomUUID(), ...endpoint, auth, ...(auth !== "none" && { secret: input.secret }),
    ...(input.urlSecret !== undefined && { urlSecret: input.urlSecret }), credentialGeneration: 1, ...door, policy: strictPolicy, tools: [], refused: [] };
  return connectorRegistry.parse({ ...registry, connectors: [...registry.connectors, entry] });
}

export interface PersonalInput {
  readonly name: string;
  /** The MCP server's canonical endpoint, sent as the OAuth `resource`: for a whole address, its public origin and real path. */
  readonly url: string;
  /** The operator's whole-address reference, when the server also wants a key in its query (ADR 0072 P2). */
  readonly urlSecret?: string | undefined;
  readonly personal: PersonalSignIn;
}

/** The rule a refused personal connector breaks. */
export const personalRule = "A personal connector needs https endpoints, S256, a client id, scopes and a --client-secret reference for confidential clients. For --preset github use a GitHub App, --issuer https://github.com/login/oauth, --client-secret, required email matching and no --scopes.";

export function personalEndpoint(url: string) {
  const endpoint = canonicalEndpoint(url);
  if (endpoint.path.split("/").some(keyShaped)) throw new ConnectorRefusal("connector-url-carries-key");
  return endpoint;
}

/** Adds a personal connector (no shared credential, no tools until authenticated discovery, the strict policy). */
export function addPersonalConnector(registry: ConnectorRegistry, input: PersonalInput): ConnectorRegistry {
  if (!connectionId.safeParse(input.name).success) throw new ConnectorRefusal("connector-name-invalid");
  if (registry.connectors.some((c) => c.name === input.name)) throw new ConnectorRefusal("connector-exists", input.name);
  const endpoint = personalEndpoint(input.url);
  if (input.urlSecret !== undefined && !secretReference.safeParse(input.urlSecret).success) throw new ConnectorRefusal("connector-secret-reference-invalid");
  const entry = { name: input.name, registrationId: randomUUID(), ...endpoint, auth: "bearer", ...(input.urlSecret !== undefined && { urlSecret: input.urlSecret }),
    credentialGeneration: 1, privateRanges: [], plaintextInPrivateRange: false, policy: strictPolicy, tools: [], refused: [], personal: input.personal };
  const parsed = connectorRegistry.safeParse({ ...registry, connectors: [...registry.connectors, entry] });
  if (!parsed.success) throw new ConnectorRefusal("connector-personal-invalid", input.name, personalRule);
  return parsed.data;
}

/**
 * Changes a personal connector's client: its id, secret reference, scopes or email match. `revokes` says whether every
 * person's sign-in must go with it, which is when the new policy does not accept the old one's digest: a new client id
 * or secret makes the provider's tokens another client's, a changed scope set is not what people agreed to, and an
 * email rule turned on would not have saved some of them. The issuer and endpoints never change here; a provider move
 * is a remove and an add.
 */
export function setPersonal(registry: ConnectorRegistry, name: string, change: Partial<Pick<PersonalSignIn, "clientId" | "clientSecretRef" | "tokenAuth" | "scopes" | "emailMatch">>): { registry: ConnectorRegistry; revokes: boolean } {
  const c = find(registry, name);
  if (c.personal === undefined) throw new ConnectorRefusal("connector-not-personal", name);
  const next = { ...c.personal, ...change };
  const parsed = connectorRegistry.safeParse(replace(registry, { ...c, personal: next }));
  if (!parsed.success) throw new ConnectorRefusal("connector-personal-invalid", name, personalRule);
  const after = find(parsed.data, name).personal;
  return { registry: parsed.data, revokes: after === undefined || !acceptedSignInPolicies(after, c).includes(signInPolicyDigest(c.personal, c)) };
}

/** The rule a refused network door breaks. */
export const networkRule = "Private ranges are CIDRs inside 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 or fc00::/7 (loopback, link-local and metadata addresses stay refused). --plaintext-in-private-range needs at least one, and an http:// address needs it.";

/**
 * An operator credential save (ADR 0072 P2): stores the keyed fingerprint of the value just read and, on a reseed or a
 * changed reference, bumps the credential generation. `reference` replaces the header secret, `urlReference` the
 * whole-address secret; the endpoint itself never changes here.
 */
export function seedCredential(registry: ConnectorRegistry, name: string, fingerprint: string, change: { bump: boolean; secret?: string | undefined; urlSecret?: string | undefined }): ConnectorRegistry {
  const c = find(registry, name);
  if (!credentialed({ secret: change.secret ?? c.secret, urlSecret: change.urlSecret ?? c.urlSecret })) throw new ConnectorRefusal("connector-secret-reference-invalid", name);
  if ((change.secret !== undefined && c.auth === "none") || [change.secret, change.urlSecret].some((ref) => ref !== undefined && !secretReference.safeParse(ref).success))
    throw new ConnectorRefusal("connector-secret-reference-invalid", name);
  if (change.urlSecret !== undefined && c.urlSecret === undefined) throw new ConnectorRefusal("connector-input-invalid", name, "Only a connector added with --url-secret takes a new --url-secret; remove and add it again to change its endpoint.");
  return connectorRegistry.parse(replace(registry, { ...c, ...(change.secret !== undefined && { secret: change.secret }), ...(change.urlSecret !== undefined && { urlSecret: change.urlSecret }),
    fingerprint, credentialGeneration: c.credentialGeneration + (change.bump ? 1 : 0) }));
}

/** Changes a connector's network door: its private ranges and whether plain `http:` may go into them. */
export function setNetwork(registry: ConnectorRegistry, name: string, door: { privateRanges: readonly string[]; plaintextInPrivateRange: boolean }): ConnectorRegistry {
  const c = find(registry, name);
  const parsed = connector.safeParse({ ...c, privateRanges: [...door.privateRanges], plaintextInPrivateRange: door.plaintextInPrivateRange });
  if (!parsed.success) throw new ConnectorRefusal("connector-network-invalid", name, networkRule);
  return replace(registry, parsed.data);
}

/** Sets the skill-need kinds a connector equips besides its name (skill-state.ts); an empty list clears them. */
export function setSatisfies(registry: ConnectorRegistry, name: string, kinds: readonly string[]): ConnectorRegistry {
  const c = find(registry, name);
  const parsed = connector.safeParse({ ...c, satisfies: [...new Set(kinds)] });
  if (!parsed.success) throw new ConnectorRefusal("connector-input-invalid", name, "--kinds takes up to 16 connector kinds, each a lower-case name such as zoho-desk.");
  const { satisfies, ...rest } = parsed.data;
  return replace(registry, satisfies === undefined || satisfies.length === 0 ? rest : parsed.data);
}

/** Changes a connector's policy options; each option left out keeps its value. */
export function setPolicy(registry: ConnectorRegistry, name: string, change: Partial<ConnectorPolicy>): ConnectorRegistry {
  const c = find(registry, name);
  const next = { ...c.policy, ...change, ...(change.approvers !== undefined && change.approvers !== "named_approvers" && change.namedApprovers === undefined && { namedApprovers: [] }) };
  const parsed = policy.safeParse(next);
  if (!parsed.success) throw new ConnectorRefusal("connector-policy-invalid", name, "--approvers named_approvers needs --approver with one or more Rocket.Chat user ids or role:<name>; any other mode takes none.");
  if (c.personal !== undefined && parsed.data.approvers !== "askerOnly") throw new ConnectorRefusal("connector-policy-invalid", name, "Only the asker approves a personal connector's actions.");
  return replace(registry, { ...c, policy: parsed.data });
}

/** Removes the connector, and it from its zone; a zone left with no connector goes too. */
export function removeConnector<T extends AnyRegistry>(registry: T, name: string): T {
  find(registry, name);
  const zones = registry.zones.map((each) => ({ ...each, connectors: each.connectors.filter((c) => c !== name) })).filter((each) => each.connectors.length > 0);
  return { ...registry, connectors: registry.connectors.filter((c) => c.name !== name), zones };
}

/** Declares or replaces the zone `input.name`. Each connector must exist and be in no other zone. */
export function setZone(registry: ConnectorRegistry, input: Zone): ConnectorRegistry {
  const parsed = zone.safeParse(input);
  if (!parsed.success || new Set(input.connectors).size !== input.connectors.length) throw new ConnectorRefusal("connector-zone-invalid", input.name);
  for (const name of parsed.data.connectors) {
    find(registry, name);
    if (registry.zones.some((each) => each.name !== parsed.data.name && each.connectors.includes(name))) throw new ConnectorRefusal("connector-zone-taken", name);
  }
  const { sandbox, ...rest } = parsed.data;
  const normalized: Zone = { ...rest, groups: [...new Set(rest.groups)], ...(sandbox === true && { sandbox: true }) };
  const next = { ...registry, zones: [...registry.zones.filter((each) => each.name !== normalized.name), normalized] };
  if (!personalZones(next)) throw new ConnectorRefusal("connector-zone-invalid", input.name, "A zone with a personal connector keeps no memory and takes no room tools (--rooms none).");
  return next;
}

export function removeZone<T extends AnyRegistry>(registry: T, name: string): T {
  if (!registry.zones.some((each) => each.name === name)) throw new ConnectorRefusal("connector-zone-unknown", name);
  return { ...registry, zones: registry.zones.filter((each) => each.name !== name) };
}

/** The arguments a call may carry: a plain field narrowed to its type (a string capped at its own limit, 200 when it
 * sets none), anything else (objects, arrays, unions) checked against the listed schema itself (decision 471). */
function narrowArguments(definition: Definition): ConnectorTool["arguments"] {
  const out: NonNullable<ConnectorTool["arguments"]> = {};
  for (const [field, leaf] of Object.entries(definition.inputSchema.properties ?? {})) {
    const plain = typeof leaf.type === "string" && ["string", "boolean", "number", "integer"].includes(leaf.type) &&
      leaf.anyOf === undefined && leaf.oneOf === undefined && leaf.const === undefined;
    const strings = leaf.enum?.filter((value): value is string => typeof value === "string" && /^[^\p{C}\p{Zl}\p{Zp}]{1,200}$/u.test(value));
    if (!plain || (leaf.enum !== undefined && (leaf.type !== "string" || strings?.length !== leaf.enum.length))) { out[field] = { type: "json" }; continue; }
    if (leaf.type !== "string") { out[field] = { type: leaf.type as "boolean" | "integer" | "number" }; continue; }
    out[field] = { type: "string", maxLength: Math.max(1, Math.min(leaf.maxLength ?? 200, 2000)), ...(strings && { enum: strings }) };
  }
  return out;
}

/** The class a tool has when the operator gave it none: `ask` for a tool the server calls read-only, else `ask-once`. */
export const defaultClass = (definition: Definition): ToolClass => isDeclaredReadOnly(definition) ? "ask" : "ask-once";
/** The tool's class now: the operator's, or the default its server's claims give it. */
export const toolClass = (t: Pick<ConnectorTool, "class" | "definition">): ToolClass => t.class ?? defaultClass(t.definition);
/** Classes that run without a card once approval cards exist: an approval of either drops on a new definition digest. */
const widening: readonly ToolClass[] = ["free-read", "routine"];
/** How much each class lets run without asking, least first. */
const reach: Readonly<Record<ToolClass, number>> = { "ask-once": 0, ask: 1, routine: 2, "free-read": 3 };
/**
 * Whether a class is a visible relaxation of the strict defaults (ADR 0072): `free-read` on a tool the server does not
 * declare read-only, `routine` or `ask` on one it calls destructive, or `free-read` in a zone that remembers, shares,
 * or opts into the browser and internet-enabled command sandbox.
 */
export function relaxed(t: Pick<ConnectorTool, "class" | "definition">, zone?: Zone): boolean {
  const cls = t.class;
  if (cls === "free-read") return !isDeclaredReadOnly(t.definition) || (zone !== undefined && (zone.memory || zone.publicTools || zone.sandbox === true || zone.connectors.length > 1 || zone.groups.length > 0));
  return (cls === "routine" || cls === "ask") && t.definition.annotations?.destructiveHint === true;
}

export { changedDescription, noServerDescription, sanitizeServerDescription, unreviewedDescription, untrustedDescriptionPrefix } from "../connections/description.ts";
type Described = Pick<ConnectorTool, "note" | "noteDigest" | "digest" | "descriptionReviewedDigest" | "definition">;
/**
 * The description a run gives the model for `t` (ADR 0072 P3) and who wrote it: the operator's note while it was written
 * for this digest, the fixed changed placeholder while it was written for an older one (the note stays saved); with no
 * note, the fixed unreviewed placeholder until an administrator reviews a digest, the changed one after drift, and for
 * the reviewed digest the server's description cleaned and wrapped as untrusted (or a fixed line when it has none).
 * Neither `title` nor `annotations.title` is ever used.
 */
export function modelDescriptionInfo(t: Described): { text: string; kind: DescriptionKind } {
  if (t.note !== undefined) return t.noteDigest === t.digest ? { text: t.note, kind: "operator" } : { text: changedDescription, kind: "placeholder" };
  if (t.descriptionReviewedDigest === undefined) return { text: unreviewedDescription, kind: "placeholder" };
  if (t.descriptionReviewedDigest !== t.digest) return { text: changedDescription, kind: "placeholder" };
  return reviewedDescription(t.definition.description);
}
export const modelDescription = (t: Described): string => modelDescriptionInfo(t).text;
/** Whether the model is kept from `t`'s schema string literals: until an administrator reviews this digest, note or not. */
export const literalsHidden = (t: Pick<ConnectorTool, "digest" | "descriptionReviewedDigest">): boolean => t.descriptionReviewedDigest !== t.digest;

/**
 * Stores a fresh complete listing for `name`: each tool's server claims and digest. A note and a review survive any
 * change, compared by digest when used (reversing the old drop of a note on a new digest). An operator class survives
 * on the same digest; on a new one only a mark-down no wider than the new definition's own default (ADR 0072: `ask`
 * on a tool still declared read-only, `ask-once` always), so a tool that turned destructive or stopped declaring
 * read-only falls back to its new default. An attestation survives only on the same digest. `dropped` names the tools
 * that ran without a card (`free-read`, `routine`) before this listing and do not now.
 */
export function recordListing(registry: ConnectorRegistry, name: string, listing: readonly Definition[], refused: readonly (readonly [string, string])[] = []) {
  const before = find(registry, name);
  const tools = listing.map((definition): ConnectorTool => {
    const digest = definitionDigest(definition);
    const prior = before.tools.find((t) => t.name === definition.name);
    const same = prior?.digest === digest;
    const keepsClass = prior?.class !== undefined && (same || reach[prior.class] <= reach[defaultClass(definition)]);
    const keepsAttestation = same && prior.attestedBy !== undefined && prior.class === "free-read" && canAttestReadOnly(definition);
    return {
      name: definition.name, readOnly: isDeclaredReadOnly(definition), digest, arguments: narrowArguments(definition), definition,
      ...(prior?.note !== undefined && { note: prior.note, noteDigest: prior.noteDigest }),
      ...(keepsAttestation && { attestedBy: prior.attestedBy }),
      ...(keepsClass && { class: prior.class, classifiedBy: prior.classifiedBy, classifiedAt: prior.classifiedAt }),
      ...(prior?.descriptionReviewedDigest !== undefined && { descriptionReviewedDigest: prior.descriptionReviewedDigest, reviewedBy: prior.reviewedBy, reviewedAt: prior.reviewedAt }),
    };
  });
  const dropped = before.tools.filter((prior) => prior.class !== undefined && widening.includes(prior.class) &&
    tools.find((t) => t.name === prior.name)?.class !== prior.class).map((prior) => prior.name);
  return { registry: connectorRegistry.parse(replace(registry, { ...before, tools, refused: refused.map(([tool, reason]) => ({ name: tool, reason })) })), dropped };
}

/** The listed tool `listedName`, refusing one the server lists as unusable or does not list. */
function listedTool(c: Connector, listedName: string): ConnectorTool {
  const unusable = c.refused.find((t) => t.name === listedName);
  if (unusable !== undefined) throw new ConnectorRefusal("connector-tool-unsupported", listedName, `The server's definition of this tool cannot be used here: ${unusable.reason}.`);
  const listed = c.tools.find((t) => t.name === listedName);
  if (listed === undefined) throw new ConnectorRefusal("connector-tool-unknown", listedName);
  return listed;
}

/** Refuses a tool whose record id is too long or taken by another connector's tool. */
function checkToolId(registry: ConnectorRegistry, name: string, listedName: string): void {
  const id = connectorToolId(name, listedName);
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(id)) throw new ConnectorRefusal("connector-tool-id-too-long", listedName);
  const taken = approvedTools(registry).get(id);
  if (taken !== undefined && (taken.connector.name !== name || taken.tool.name !== listedName)) throw new ConnectorRefusal("connector-tool-id-taken", listedName);
}

/** Approves one listed tool as `free-read` with the operator's scope note, the note pinned to the tool's digest. Writes
 * stay closed: a tool not declaring read-only refuses unless the server omitted `readOnlyHint` (with
 * `destructiveHint !== true`) and the operator passes a valid per-tool attestation (`confirmReadOnly` + `attestedBy`). */
export function approveTool(registry: ConnectorRegistry, name: string, listedName: string, note: string,
  attestation?: { confirmReadOnly?: boolean; attestedBy?: string }, at = new Date().toISOString()): ConnectorRegistry {
  const confirmReadOnly = attestation?.confirmReadOnly === true;
  const attestedBy = attestation?.attestedBy;
  if (confirmReadOnly !== (attestedBy !== undefined)) throw new ConnectorRefusal("connector-attestation-invalid", listedName, attestationRule);
  if (attestedBy !== undefined && !operatorId.safeParse(attestedBy).success) throw new ConnectorRefusal("connector-attestation-invalid", listedName, attestationRule);
  const c = find(registry, name);
  const listed = listedTool(c, listedName);
  if (confirmReadOnly) {
    if (isDeclaredReadOnly(listed.definition)) throw new ConnectorRefusal("connector-attestation-invalid", listedName, attestationRule);
    if (!canAttestReadOnly(listed.definition)) throw new ConnectorRefusal("connector-tool-not-read-only", listedName);
  } else if (!isDeclaredReadOnly(listed.definition)) {
    throw new ConnectorRefusal("connector-tool-not-read-only", listedName);
  }
  if (listed.arguments === null) throw new ConnectorRefusal("connector-tool-arguments-unsupported", listedName);
  if (!scopeNote.safeParse(note).success) throw new ConnectorRefusal("connector-scope-note-invalid", listedName, scopeNoteRule);
  // The model reads the note as the tool's description: the server's own words must not stand in for it.
  const fold = (text: string) => text.trim().toLowerCase().replace(/\s+/gu, " ");
  const { definition } = listed;
  if ([definition.title, definition.description, definition.annotations?.title].some((text) => text !== undefined && fold(text) === fold(note)))
    throw new ConnectorRefusal("connector-scope-note-copied", listedName, scopeNoteRule);
  checkToolId(registry, name, listedName);
  return replace(registry, { ...c, tools: c.tools.map((t) => t.name === listedName
    ? { ...without(t, approvalFields), note: note.trim(), noteDigest: t.digest, class: "free-read" as const, classifiedBy: attestedBy ?? "operator", classifiedAt: at,
      ...(attestedBy !== undefined && { attestedBy }) }
    : t) });
}

/** Revokes a tool: its note, attestation and class go, so it falls back to its default carded class. */
export function unapproveTool<T extends AnyRegistry>(registry: T, name: string, listedName: string): T {
  const c = find(registry, name);
  if (!c.tools.some((t) => t.name === listedName)) throw new ConnectorRefusal("connector-tool-unknown", listedName);
  return replace(registry, { ...c, tools: c.tools.map((t) => t.name !== listedName ? t : without(t, approvalFields)) });
}

/** The rule a refused class change breaks. */
export const classRule = "Under the strict defaults, free-read needs a tool the server declares read-only (readOnlyHint true, destructiveHint not true), and routine or ask a tool it does not call destructive. Set the connector's policy option (policy --free-read-on-non-read-only or --routine-on-destructive) to relax either; ask-once is always allowed.";

/**
 * Gives one listed tool an operator class, pinned to its digest (ADR 0072). Strict by default: `free-read` only on a
 * tool the server declares read-only and `routine` or `ask` only on one it does not call destructive, unless the
 * connector's policy relaxes it; `ask-once` always. The class records who set it and when.
 */
export function classifyTool(registry: ConnectorRegistry, name: string, listedName: string, cls: ToolClass, by: string, at = new Date().toISOString()): ConnectorRegistry {
  if (!operatorId.safeParse(by).success) throw new ConnectorRefusal("connector-actor-invalid", listedName);
  const c = find(registry, name);
  const listed = listedTool(c, listedName);
  const destructive = listed.definition.annotations?.destructiveHint === true;
  if ((cls === "free-read" && !isDeclaredReadOnly(listed.definition) && !c.policy.freeReadOnNonReadOnly) ||
      ((cls === "routine" || cls === "ask") && destructive && !c.policy.routineOnDestructive))
    throw new ConnectorRefusal("connector-class-refused", listedName, classRule);
  if (cls !== "ask-once" && listed.arguments === null) throw new ConnectorRefusal("connector-tool-arguments-unsupported", listedName);
  if (cls === "free-read") checkToolId(registry, name, listedName);
  // An attestation vouches for a free read: any other class drops it.
  return replace(registry, { ...c, tools: c.tools.map((t) => t.name === listedName ? { ...(cls === "free-read" ? t : without(t, ["attestedBy"])), class: cls, classifiedBy: by, classifiedAt: at } : t) });
}

/** Removes a tool's operator class: it falls back to the default its server's claims give it. */
export function unclassTool(registry: ConnectorRegistry, name: string, listedName: string): ConnectorRegistry {
  const c = find(registry, name);
  listedTool(c, listedName);
  return replace(registry, { ...c, tools: c.tools.map((t) => t.name === listedName ? without(t, ["class", "classifiedBy", "classifiedAt", "attestedBy"]) : t) });
}

/**
 * "Reads run without a card" (ADR 0072): marks `free-read` every listed tool the server declares read-only and not
 * destructive that has usable arguments and no operator class yet, each pinned to its digest. Returns the tools marked.
 */
export function markFreeReads(registry: ConnectorRegistry, name: string, by: string, at = new Date().toISOString()): { registry: ConnectorRegistry; marked: string[] } {
  if (!operatorId.safeParse(by).success) throw new ConnectorRefusal("connector-actor-invalid", name);
  const c = find(registry, name);
  const marked = c.tools.filter((t) => t.class === undefined && isDeclaredReadOnly(t.definition) && t.arguments !== null).map((t) => t.name);
  let next = registry;
  for (const listedName of marked) next = classifyTool(next, name, listedName, "free-read", by, at);
  return { registry: next, marked };
}

/**
 * Records that `by` reviewed the server description of one listed tool, or of every listed tool, at its digest now.
 * With `expectedDigest`, the one listed tool's stored digest must still be the one the administrator read, or nothing
 * is recorded: a refresh between reading and reviewing never marks a definition nobody read.
 */
export function reviewTools(registry: ConnectorRegistry, name: string, listedName: string | undefined, by: string, expectedDigest?: string, at = new Date().toISOString()): ConnectorRegistry {
  if (!operatorId.safeParse(by).success) throw new ConnectorRefusal("connector-actor-invalid", listedName ?? name);
  const c = find(registry, name);
  const listed = listedName === undefined ? undefined : listedTool(c, listedName);
  if (listed !== undefined && expectedDigest !== undefined && listed.digest !== expectedDigest)
    throw new ConnectorRefusal("connector-digest-mismatch", listed.name, "The tool's definition changed since that digest. Run list, read it again, and review the digest it shows now.");
  return replace(registry, { ...c, tools: c.tools.map((t) => listedName === undefined || t.name === listedName
    ? { ...t, descriptionReviewedDigest: t.digest, reviewedBy: by, reviewedAt: at } : t) });
}

/** Whether a tool runs without connector actions (ADR 0072 P2): `free-read`, with usable arguments, and read-only by its
 * server's claim or the operator's attestation. */
export const runsFree = (t: ConnectorTool): boolean => t.class === "free-read" && t.arguments !== null && isEffectiveReadOnly(t.definition, t.attestedBy);

/**
 * The class a tool runs at now (ADR 0072 P3): its operator class while the connector's policy still allows it, else
 * the default its server's claims give it. A `free-read` the server does not call read-only (and no attestation
 * vouches for) needs `freeReadOnNonReadOnly`, and a `routine` or `ask` on a tool the server calls destructive needs
 * `routineOnDestructive`; turning either option off puts such a tool back on its carded default at once.
 */
export function liveClass(t: Pick<ConnectorTool, "class" | "definition" | "attestedBy">, policy: Pick<ConnectorPolicy, "freeReadOnNonReadOnly" | "routineOnDestructive">): ToolClass {
  const cls = toolClass(t);
  if (cls === "free-read" && !isEffectiveReadOnly(t.definition, t.attestedBy) && !policy.freeReadOnNonReadOnly) return defaultClass(t.definition);
  if ((cls === "routine" || cls === "ask") && t.definition.annotations?.destructiveHint === true && !policy.routineOnDestructive) return defaultClass(t.definition);
  return cls;
}

/**
 * Whether a tool would act behind an approval card once connector actions are on: usable arguments, not a free read,
 * and either not read-only or given a class by the operator. While TOKEN_AGENT_CONNECTOR_ACTIONS is off, such a tool
 * stays on the agents that list it and is withheld as `connector-actions-disabled`, so they keep answering without it.
 * A read-only tool nobody classed is not one: off, it stays unapproved, as before connector actions existed.
 */
export const isActingTool = (t: ConnectorTool): boolean => t.arguments !== null && !runsFree(t) && (!isEffectiveReadOnly(t.definition, t.attestedBy) || t.class !== undefined);

/** Whether a tool opens now: with connector actions on, any listed tool with usable arguments; else only `runsFree`. */
export const opensWith = (actions: boolean) => (t: ConnectorTool): boolean => runsFree(t) || (actions && t.arguments !== null);

/**
 * Every tool that opens now by its record id, with the description the model reads for it. Two tools whose record ids
 * collide open neither: the operator's approve refuses a taken id, and a default-class tool has no approve step.
 */
export function approvedTools(registry: { readonly connectors: readonly PreMigrationConnector[] }, actions = false): ReadonlyMap<string, { connector: PreMigrationConnector; tool: ConnectorTool; description: string }> {
  const out = new Map<string, { connector: PreMigrationConnector; tool: ConnectorTool; description: string }>();
  const clashed = new Set<string>();
  const opens = opensWith(actions);
  for (const c of registry.connectors) {
    for (const t of c.tools) {
      if (!opens(t)) continue;
      const id = connectorToolId(c.name, t.name);
      if (out.has(id)) clashed.add(id);
      out.set(id, { connector: c, tool: t, description: modelDescription(t) });
    }
  }
  for (const id of clashed) out.delete(id);
  return out;
}

/** The connection a run compiles for `connector`'s running tools in `tools`, bound to the fence's incarnation. */
export function connectorConnection(c: PreMigrationConnector, tools: readonly ConnectorTool[], incarnation: string): Connection {
  return {
    id: c.name, name: c.name, destination: c.name, signIn: c.personal ? "person" : "none", enabled: true,
    tools: tools.map((t) => ({
      name: t.name, incarnation, digest: t.digest, modelDescription: modelDescription(t), arguments: t.arguments ?? {}, result: { mode: "text" as const },
      ...(t.attestedBy !== undefined && { attestedBy: t.attestedBy }),
    })),
  };
}

/**
 * Upgrades a version 1 registry: a registration id for each connector lacking one, each approved tool (one with a
 * note) `free-read` with its note pinned to its digest and its description unreviewed, credential generation 1, the
 * strict network door and policy. `classifiedBy` is the operator who attested the tool read-only, which makes it a
 * visible relaxation, or `registry-migration`. `seed` gives each credentialed connector's fingerprint, or none.
 */
function upgrade(legacy: LegacyRegistry, at: string, ids: (c: LegacyRegistry["connectors"][number]) => string | undefined,
  seed: (c: PreMigrationConnector) => string | undefined): PreMigrationConnectorRegistry {
  const connectors = legacy.connectors.map((c): PreMigrationConnector => {
    const registrationId = c.registrationId ?? ids(c);
    const upgraded: PreMigrationConnector = { ...c, ...(registrationId !== undefined && { registrationId }), credentialGeneration: 1, privateRanges: [], plaintextInPrivateRange: false,
      policy: strictPolicy, tools: c.tools.map((t): ConnectorTool => t.note === undefined ? t
        : { ...t, noteDigest: t.digest, class: "free-read", classifiedBy: t.attestedBy ?? "registry-migration", classifiedAt: at }) };
    const fingerprint = credentialed(c) && upgraded.registrationId !== undefined ? seed(upgraded) : undefined;
    return fingerprint === undefined ? upgraded : { ...upgraded, fingerprint };
  });
  return { version: 2, connectors, zones: legacy.zones };
}

/** The registry as read, and a stamp of the bytes it was read from ("absent" for no file) for a checked save. */
export interface StampedRegistry { readonly registry: ConnectorRegistry; readonly stamp: string }
/** A stamped registry of either version (for read-only and tightening verbs). */
export interface StampedAnyRegistry { readonly registry: AnyRegistry; readonly stamp: string }

/** The live engine's registry view, with the names of any pre-migration connectors lacking `registrationId`. */
export interface RuntimeRegistry {
  readonly registry: PreMigrationConnectorRegistry;
  readonly unmigrated: readonly string[];
  /** Read from a version 1 file: its credentialed connectors stay closed until `migrate-registrations` seeds them. */
  readonly legacy: boolean;
}

export interface MigrationResult {
  readonly migrated: readonly string[];
  readonly total: number;
  /** Credentialed connectors whose credential could not be read to seed a fingerprint: closed until `reseed`. */
  readonly unseeded: readonly string[];
  /** The owner-only copy of the version 1 file this run replaced, for rolling back to an earlier engine; absent when nothing was replaced. */
  readonly backupFile?: string | undefined;
}

function stampOf(file: string): { text: string | undefined; stamp: string } {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: undefined, stamp: "absent" };
    throw new ConnectorRefusal("connector-registry-unreadable");
  }
  return { text, stamp: createHash("sha256").update(text).digest("hex") };
}

/**
 * The sign-in policies each connector in the operator's file accepts now, by registration id (none for a connector
 * without personal sign-in), for erasing personal tokens whose connector is gone or whose policy changed; undefined
 * when the file is absent or unreadable, which proves nothing about what is registered.
 */
export function registeredPolicies(file: string): ReadonlyMap<string, readonly string[]> | undefined {
  try {
    // One read: a file that vanished between two reads would look like an empty registry.
    const { text } = stampOf(file);
    if (text === undefined) return undefined;
    return new Map(parseAny(text).connectors.flatMap((c) => c.registrationId === undefined ? []
      : [[c.registrationId.toLowerCase(), "personal" in c && c.personal !== undefined ? acceptedSignInPolicies(c.personal, c) : []] as const]));
  } catch { return undefined; }
}

/** Either version of the registry in `text`; anything else refuses `connector-registry-invalid`. */
function parseAny(text: string): AnyRegistry {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new ConnectorRefusal("connector-registry-invalid"); }
  const current = connectorRegistry.safeParse(raw);
  if (current.success) return current.data;
  const legacy = legacyRegistry.safeParse(raw);
  if (legacy.success) return legacy.data;
  throw new ConnectorRefusal("connector-registry-invalid");
}

/** Reads the registry file with its stamp. A missing file is an empty registry; a version 1 file asks for migration. */
export function readStampedRegistry(file: string): StampedRegistry {
  const { registry, stamp } = readStampedAnyRegistry(file);
  if (registry.version === 2) return { registry, stamp };
  throw new ConnectorRefusal("registration-migration-required", undefined,
    "Run migrate-registrations to upgrade the registry: it assigns registration ids and seeds credential fingerprints.");
}

/**
 * Reads the registry of either version with its stamp. Used by read-only (`list`) and tightening/revocation
 * (`unapprove`, `remove`, `unzone`) commands so operators can always inspect or revoke before `migrate-registrations`.
 */
export function readStampedAnyRegistry(file: string): StampedAnyRegistry {
  const { text, stamp } = stampOf(file);
  return text === undefined ? { registry: emptyRegistry, stamp } : { registry: parseAny(text), stamp };
}

/**
 * Reads the registry for the live engine. A version 1 file still loads, upgraded in memory with no fingerprint, so its
 * `--auth none` tools keep running while its credentialed connectors stay closed until migration seeds them; any
 * connector lacking `registrationId` is named in `unmigrated`, so the engine omits it from setup reports.
 */
export function readRuntimeRegistry(file: string): RuntimeRegistry {
  const { text } = stampOf(file);
  if (text === undefined) return Object.freeze({ registry: emptyRegistry, unmigrated: Object.freeze([]), legacy: false });
  const parsed = parseAny(text);
  if (parsed.version === 2) return Object.freeze({ registry: parsed, unmigrated: Object.freeze([]), legacy: false });
  const unmigrated = parsed.connectors.filter((entry) => entry.registrationId === undefined).map((entry) => entry.name);
  return Object.freeze({ registry: upgrade(parsed, new Date().toISOString(), () => undefined, () => undefined), unmigrated: Object.freeze(unmigrated), legacy: true });
}

/**
 * Upgrades a version 1 `file` to version 2 (ADR 0072 P2): a durable UUID `registrationId` for each connector lacking
 * one, each approved tool `free-read`, and each credentialed connector's fingerprint from `seed`. Before it replaces
 * the file, it keeps the exact version 1 bytes in a dated owner-only backup beside it (`backupFile`), which an earlier
 * engine can be restored onto. Idempotent: a version 2 file is not rewritten or backed up, and `migrated` is empty.
 */
export function migrateRegistrations(file: string, seed: (c: PreMigrationConnector & { registrationId: string }) => string | undefined): MigrationResult {
  const { text, stamp } = stampOf(file);
  if (text === undefined) return Object.freeze({ migrated: Object.freeze([]), total: 0, unseeded: Object.freeze([]) });
  const parsed = parseAny(text);
  if (parsed.version === 2) return Object.freeze({ migrated: Object.freeze([]), total: parsed.connectors.length, unseeded: Object.freeze([]) });
  const migrated = parsed.connectors.filter((c) => c.registrationId === undefined).map((c) => c.name);
  const now = new Date();
  const upgraded = upgrade(parsed, now.toISOString(), () => randomUUID(), (c) => seed(c as PreMigrationConnector & { registrationId: string }));
  let backupFile: string | undefined;
  writeValidatedRegistry(file, JSON.stringify(connectorRegistry.parse(upgraded), null, 2) + "\n", stamp, () => { backupFile = writeVersion1Backup(file, text, now); });
  const unseeded = upgraded.connectors.filter((c) => credentialed(c) && c.fingerprint === undefined).map((c) => c.name);
  return Object.freeze({ migrated: Object.freeze(migrated), total: upgraded.connectors.length, unseeded: Object.freeze(unseeded), backupFile });
}

/**
 * Writes `text`, the version 1 file as read, to `<file>.v1-backup-<UTC>.json` (a `-1` to `-99` suffix when that name
 * is taken), created new and owner-only, never through a link, and flushed to disk. A failed write leaves no partial
 * backup behind and refuses, so the version 1 file is not replaced.
 */
function writeVersion1Backup(file: string, text: string, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = `${file}.v1-backup-${stamp}${attempt === 0 ? "" : `-${String(attempt)}`}.json`;
    let fd: number;
    try { fd = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ELOOP") continue;
      throw error;
    }
    try {
      writeFileSync(fd, text);
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      try { unlinkSync(candidate); } catch { /* Best effort; the write error is the one to report. */ }
      throw error;
    }
    closeSync(fd);
    return candidate;
  }
  throw new ConnectorRefusal("connector-registry-backup-exists");
}

/** Writes a whole file privately beside `file`, then renames it into place: a reader sees the old or the new file. */
function replaceFile(file: string, text: string): void {
  const staged = `${file}.${randomUUID()}.tmp`;
  writeFileSync(staged, text, { mode: 0o600, flag: "wx" });
  chmodSync(staged, 0o600);
  renameSync(staged, file);
}

/** Replaces `file` with `text` under the lock, only while it still has the stamp `expected`; `beforeReplace` runs just before. */
function writeValidatedRegistry(file: string, text: string, expected: string, beforeReplace?: () => void): void {
  let lock: DatabaseSync | undefined;
  try {
    lock = new DatabaseSync(`${file}.lock`);
    lock.exec("BEGIN EXCLUSIVE");
  } catch {
    lock?.close();
    throw new ConnectorRefusal("connector-registry-busy");
  }
  try {
    if (stampOf(file).stamp !== expected) throw new ConnectorRefusal("connector-registry-changed");
    beforeReplace?.();
    replaceFile(file, text);
  } finally {
    try { lock.exec("ROLLBACK"); } finally { lock.close(); }
  }
}

/**
 * Saves the registry only the operator command writes (decision 468: one writer per file). Under an OS advisory lock
 * beside the file, it checks the file still has the stamp the command read, then replaces it atomically: two operator
 * commands can never lose an edit; the later one refuses with `connector-registry-changed` and is run again. The lock
 * is SQLite's exclusive transaction on `<file>.lock`, a kernel file lock the system releases when the process ends,
 * so a command that crashed holding it blocks nobody (decision 471). Another live save refuses `connector-registry-busy`.
 */
export function writeRegistry(file: string, registry: ConnectorRegistry, expected: string): void {
  writeValidatedRegistry(file, JSON.stringify(connectorRegistry.parse(registry), null, 2) + "\n", expected);
}

/** Saves a tightening edit (`unapprove`, `remove`, `unzone`) in the version the file already has. */
export function writeAnyRegistry(file: string, registry: AnyRegistry, expected: string): void {
  const parsed = registry.version === 2 ? connectorRegistry.parse(registry) : legacyRegistry.parse(registry);
  writeValidatedRegistry(file, JSON.stringify(parsed, null, 2) + "\n", expected);
}

/**
 * The installation's fingerprint key (ADR 0072 P2): 32 random bytes as hex in `<registry>.key`, owner-only, beside the
 * registry. The operator command creates it on first use; the engine only reads it. Replacing or removing it changes
 * every fingerprint, so each credentialed connector stays closed until the operator reseeds it.
 */
export const fingerprintKeyFor = (registryFile: string) => `${registryFile}.key`;

/** Reads the fingerprint key (its 64 hex characters are the HMAC key as written), creating it first when `create` and
 * it is absent. Refuses one that is a link, not a regular file, not the engine user's own, not owner-only, or not 64
 * lowercase hex characters. */
export function readFingerprintKey(registryFile: string, create = false): string {
  const file = fingerprintKeyFor(registryFile);
  if (create) {
    try { writeFileSync(file, randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new ConnectorRefusal("connector-fingerprint-key-unreadable"); }
  }
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { throw new ConnectorRefusal("connector-fingerprint-key-unreadable"); }
  try {
    const stat = fstatSync(fd);
    const own = typeof process.getuid !== "function" || stat.uid === process.getuid();
    const text = stat.isFile() && own && (stat.mode & 0o077) === 0 && stat.size <= 128 ? readFileSync(fd, "utf8").trim() : "";
    if (!/^[0-9a-f]{64}$/.test(text)) throw new ConnectorRefusal("connector-fingerprint-key-unreadable");
    return text;
  } finally { closeSync(fd); }
}

/**
 * The engine's own record (decision 468; ADR 0072 P2), written only by the engine: approvals it dropped because a
 * listing showed a changed definition, by connector, tool and the digest it no longer matches; and credentials it saw
 * change behind an unchanged reference, by registration, the credential generation and the seeded fingerprint the
 * operator's file held then. A tool runs only while the operator's file approves it and no drop names its digest; a
 * connector's tools only while no invalidation names its live generation and fingerprint. A credential never seeded
 * has no entry here: its missing `fingerprint` in the operator's file keeps its connector closed on its own.
 */
const drop = z.strictObject({ connector: connectionId, tool: listedToolName, digest: sha256Hex });
const invalidation = z.strictObject({ registrationId, credentialGeneration: z.int().positive(), fingerprint: sha256Hex });
const connectorDrops = z.union([
  z.strictObject({ version: z.literal(1), drops: z.array(drop).max(1000) }),
  z.strictObject({ version: z.literal(2), drops: z.array(drop).max(1000), credentialInvalidations: z.array(invalidation).max(100) }),
]);
export type Drop = z.infer<typeof drop>;
export type CredentialInvalidation = z.infer<typeof invalidation>;
export interface DropState { readonly drops: Drop[]; readonly credentialInvalidations: CredentialInvalidation[] }

/** The engine's drop file: the installation's `seats.connectors.dropsFile`, or beside the registry by default. */
export function dropsFileFor(registryFile: string, configured?: string): string {
  return configured ?? `${registryFile}.drops.json`;
}

/** Reads the drop file; a version 1 file has no invalidations. A missing file is empty; anything unreadable refuses. */
export function readDrops(file: string): DropState {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { drops: [], credentialInvalidations: [] };
    throw new ConnectorRefusal("connector-drops-unreadable");
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new ConnectorRefusal("connector-drops-invalid"); }
  const parsed = connectorDrops.safeParse(raw);
  if (!parsed.success) throw new ConnectorRefusal("connector-drops-invalid");
  return { drops: parsed.data.drops, credentialInvalidations: parsed.data.version === 2 ? parsed.data.credentialInvalidations : [] };
}

/**
 * The engine's save of its drop file, atomically replaced; it is that file's one writer. With no credential
 * invalidation it writes version 1, so an earlier engine can still read its drops; only while an invalidation is
 * recorded is it version 2, and it returns to version 1 once the last one is pruned.
 */
export function writeDrops(file: string, state: DropState): void {
  const saved = state.credentialInvalidations.length === 0
    ? connectorDrops.parse({ version: 1 as const, drops: state.drops })
    : connectorDrops.parse({ version: 2 as const, drops: state.drops, credentialInvalidations: state.credentialInvalidations });
  replaceFile(file, JSON.stringify(saved, null, 2) + "\n");
}

export const dropKey = (connector: string, tool: string, digest: string) => `${connector}/${tool}@${digest}`;
export const invalidationKey = (i: CredentialInvalidation) => `${i.registrationId}#${String(i.credentialGeneration)}@${i.fingerprint}`;
/** Whether the operator's file still holds the credential an invalidation names: same registration, generation and fingerprint. */
export const invalidationLive = (live: { readonly connectors: readonly PreMigrationConnector[] }, i: CredentialInvalidation) =>
  live.connectors.some((c) => c.registrationId === i.registrationId && c.credentialGeneration === i.credentialGeneration && c.fingerprint === i.fingerprint);
