import { createHash, randomBytes } from "node:crypto";
import { authFetch } from "../connections/auth-fetch.ts";
import { readSecret, type SecretSource } from "../consumers/connector.ts";
import { beginSignIn, exchangeCode, openPersonalToken, refreshGrant, revokeAtIssuer, sealPersonalToken, type PersonalGrant } from "../consumers/personal-token.ts";
import { classifyError } from "../failures.ts";
import type { Secret } from "../secrets/types.ts";
import { inert } from "../token-agent/approval-blocks.ts";
import { strictWhole } from "../token-agent/places.ts";
import { identifier, type Queryable } from "../token-agent/state.ts";
import type { Block, RocketChatTransport } from "../token-agent/transport.ts";
import { allowPersonalAgent, bindPersonalToken, disconnectPersonalToken, inTransaction, openErased, personalToken, personalTokenHeld, type PersonalAsker, type PersonalLookup, type ErasedToken, type PersonalCustody, type Transactional } from "./personal-tokens.ts";
import { connectorToolId } from "./tool-id.ts";
import { personalAllowActionId, signInLinkActionId } from "../token-agent/wire.ts";
import { acceptedSignInPolicies, readRuntimeRegistry, signInPolicyDigest, type PersonalSignIn, type PreMigrationConnector } from "./registry.ts";

// Personal sign-in up to a sealed binding (ADR 0072; personal sign-in design, section 1; slice S2). After an agent's
// answer in a person's two-person DM, the engine posts a Connect card for each personal connector they have not
// signed in to, at most once a day: the model has answered by then and never sees the link. One person's cards for one
// connector are issued under one advisory lock, so racing answers post one card, and a card counts for the day only
// once its send succeeded: a failed or unclear send keeps nothing and the next answer offers again. Each link carries a
// random 256-bit state, stored only as its SHA-256 with the person, the agent, the connector, its pinned issuer and
// the PKCE verifier sealed to that hash (consumers/personal-token.ts); it lives TOKEN_AGENT_OAUTH_STATE_TTL_SECONDS.
// The provider sends the person to the relay app's confirm page (tools/token-app/src/oauth.ts), which asks here
// whose link it is and shows "@alice". Connect spends the state in one statement, so a second Connect, a reuse after
// Cancel and an expired link find nothing; the code goes to the pinned token endpoint, the provider account's email
// must be one of the link owner's verified Rocket.Chat addresses unless the operator turned the rule off, and the
// token is bound only while the operator's registry still holds the connector exactly as the sign-in started with it.
// "New link" burns the person's earlier links and puts a fresh one on the same card, under the same lock. Logs carry
// fixed codes and the connector, never a state, code, token, user or email.

/** The sign-in settings: none without TOKEN_AGENT_OAUTH_REDIRECT_URL, the relay app's public `oauth-callback` address. */
export interface SignInSettings { readonly redirectUrl: string; readonly ttlSeconds: number }
export function signInSettings(env: NodeJS.ProcessEnv): SignInSettings | undefined {
  const raw = env["TOKEN_AGENT_OAUTH_REDIRECT_URL"];
  const ttlSeconds = strictWhole(env["TOKEN_AGENT_OAUTH_STATE_TTL_SECONDS"], "TOKEN_AGENT_OAUTH_STATE_TTL_SECONDS", 60, 3600, 600);
  if (raw === undefined || raw === "") return undefined;
  const url = URL.parse(raw);
  if (url?.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") throw new Error("setting-invalid: TOKEN_AGENT_OAUTH_REDIRECT_URL");
  return { redirectUrl: url.href, ttlSeconds };
}

/** The relay's answer to one person's click or callback, as the confirm page and notices read it. */
export type SignInOutcome =
  | { outcome: "signin"; userId: string; username: string; agentName: string; connector: string }
  | { outcome: "connected"; account: string }
  | { outcome: "cancelled" | "accepted" | "already-allowed" }
  | { outcome: "refused"; reason: "expired" | "connector-changed" | "exchange-failed" | "email-mismatch" | "no-verified-email" | "not-requester" | "unavailable" };

export interface SignInParts {
  readonly pool: Queryable & Transactional;
  readonly custody: PersonalCustody;
  readonly maxDays?: number;
  readonly registryFile: string;
  readonly secrets: SecretSource;
  readonly settings: SignInSettings;
  readonly log: (line: Record<string, unknown>) => void;
  /** Replaces a card's text and blocks through its agent's relay update; refused when the agent has none. */
  readonly updateCard: (agentId: string, card: { messageId: string; roomId: string; msg: string; blocks: Block[]; final: boolean }) => Promise<void>;
  readonly appId: string;
}

const openActionId = "token-agent-signin-open";
const cardBlockId = "token-agent-signin";
const digest = (state: string) => createHash("sha256").update(state).digest("hex");

/** The connectors a person signs in to now: personal and registered, from the operator's file as it is now. */
function personalConnectors(file: string): (PreMigrationConnector & { registrationId: string; personal: PersonalSignIn })[] {
  let connectors: readonly PreMigrationConnector[];
  try { connectors = readRuntimeRegistry(file).registry.connectors; } catch { return []; }
  return connectors.filter((c): c is PreMigrationConnector & { registrationId: string; personal: PersonalSignIn } => c.personal !== undefined && c.registrationId !== undefined);
}

/**
 * The card's words and blocks: the link only behind the button, never in the text a notification or search shows. The
 * provider account a person connected shows only in the blocks, which no message read hands the model.
 */
function card(appId: string, view: { connector: string; agentName: string; agentId: string; registrationId: string; minutes: number; url?: string; connected?: { account: string | undefined } }): { msg: string; blocks: Block[] } {
  if (view.connected !== undefined) {
    const msg = `Connected to ${view.connector}.`;
    const text = view.connected.account === undefined ? msg : `Connected to ${view.connector} as ${view.connected.account}.`;
    return { msg, blocks: [{ type: "section", blockId: cardBlockId, text: { type: "plain_text", text, emoji: false } }] };
  }
  const msg = `Connect your ${view.connector} account so ${view.agentName} can use it for you. The sign-in link works once, for ${String(view.minutes)} minutes.`;
  return { msg, blocks: [
    { type: "section", blockId: cardBlockId, text: { type: "plain_text", text: msg, emoji: false } },
    { type: "actions", appId, blockId: cardBlockId, elements: [
      { type: "button", appId, blockId: cardBlockId, actionId: openActionId, style: "primary", text: { type: "plain_text", text: `Open ${view.connector} sign-in` }, url: view.url },
      { type: "button", appId, blockId: cardBlockId, actionId: signInLinkActionId, text: { type: "plain_text", text: "New link" }, value: `${view.agentId}:${view.registrationId}` },
    ] },
  ] };
}

/** Why a token erased here was not revoked at its provider. */
export type ProviderSkip = "no-keyring" | "connector-gone" | "no-revocation-endpoint" | "issuer-changed" | "provider-failed";
/** What the provider revocation of a set of erased tokens did: tokens revoked there, and the rest by reason. */
export interface ProviderRevocation { readonly revoked: number; readonly skipped: Partial<Record<ProviderSkip, number>> }

/** One token's values revoked at its issuer (RFC 7009), refresh first; whether every one of them was. */
async function revokeValues(personal: PersonalSignIn, secret: Secret | undefined, values: readonly (readonly [Secret | undefined, "refresh_token" | "access_token"])[]): Promise<boolean> {
  if (personal.revocationEndpoint === undefined) return false;
  const fetchFn = authFetch([{ method: "POST", url: personal.revocationEndpoint }]);
  let all = true;
  for (const [value, hint] of values) {
    if (value === undefined) continue;
    try { all = await revokeAtIssuer(personal, secret, value, hint, fetchFn) && all; } catch { all = false; }
  }
  return all;
}

/** Erased tokens revoked at their issuers, best effort: each is counted as revoked or skipped with why, never retried. */
export function issuerRevoker(parts: { custody: PersonalCustody; secrets: SecretSource; log: (line: Record<string, unknown>) => void;
  personalOf: (registrationId: string) => PersonalSignIn | undefined }) {
  return async (tokens: readonly ErasedToken[]): Promise<ProviderRevocation> => {
    let revoked = 0;
    const skipped: Partial<Record<ProviderSkip, number>> = {};
    for (const token of tokens) {
      const personal = parts.personalOf(token.registrationId);
      const skip: ProviderSkip | undefined = personal === undefined ? "connector-gone" : personal.revocationEndpoint === undefined ? "no-revocation-endpoint"
        : personal.issuer === token.issuer ? undefined : "issuer-changed";
      let done = false;
      if (personal !== undefined && skip === undefined) {
        try {
          const secret = personal.clientSecretRef === undefined ? undefined : readSecret(personal.clientSecretRef, parts.secrets);
          done = await revokeValues(personal, secret, [[openErased(parts.custody, token, "refresh"), "refresh_token"], [openErased(parts.custody, token, "access"), "access_token"]]);
        } catch { done = false; }
      }
      if (done) revoked += 1;
      else { const why = skip ?? "provider-failed"; skipped[why] = (skipped[why] ?? 0) + 1; }
    }
    parts.log({ event: "personal-token-issuer-revoke", revoked, skipped });
    return { revoked, skipped };
  };
}

/** A fresh room read at each use, including retries and resumed approvals. */
export async function ownDirect(transport: RocketChatTransport, bot: string, user: string, roomId: string): Promise<boolean> {
  const room = await transport.roomInfo(roomId).catch(() => undefined);
  return room?.t === "d" && bot !== user && room.uids.length === 2 && room.uids.includes(bot) && room.uids.includes(user);
}

/** The sign-in flow for one engine: offering cards, the confirm page's lookup, Connect and Cancel, and New link. */
export function personalSignIn(parts: SignInParts) {
  const states = `${identifier(parts.custody.schema)}.connector_oauth_states`;
  const tokens = `${identifier(parts.custody.schema)}.connector_personal_tokens`;
  const offers = new Map<string, { tokenId: string; replyId: string; roomId: string; bot: string; transport: RocketChatTransport; expires: number }>();
  const offerKey = (who: PersonalAsker) => JSON.stringify([who.registrationId, who.userId, who.agentId]);
  const minutes = Math.round(parts.settings.ttlSeconds / 60);
  const verifierAt = (hash: string, row: { registrationId: string; userId: string; issuer: string }) =>
    ({ workspace: parts.custody.workspace, schema: parts.custody.schema, tokenId: hash, registrationId: row.registrationId, userId: row.userId, issuer: row.issuer, field: "verifier" as const });
  const revokeErased = issuerRevoker({ ...parts, personalOf: (id) => personalConnectors(parts.registryFile).find((c) => c.registrationId === id)?.personal });
  const erased = (gone: readonly ErasedToken[]): void => { void revokeErased(gone); };

  /** Holds one person's sign-in for one connector until `tx` ends: offers and New links for them run one at a time. */
  const lockPerson = (tx: Queryable, registrationId: string, userId: string) =>
    tx.query("select pg_advisory_xact_lock(hashtext($1), hashtext($2))", [`agent-core:personal-signin:${parts.custody.schema}`, `${registrationId}:${userId}`]);

  /** A new link for one person and connector, under their lock: earlier live links burnt, a new state stored, the authorization URL. */
  async function issue(tx: Queryable, connector: PreMigrationConnector & { registrationId: string; personal: PersonalSignIn }, who: { userId: string; username: string; agentId: string; agentName: string; roomId: string; messageId?: string | undefined }) {
    const state = randomBytes(32).toString("base64url");
    const hash = digest(state);
    const begun = await beginSignIn(connector.personal, { state, redirectUrl: parts.settings.redirectUrl, resource: connector.origin + connector.path });
    const sealed = sealPersonalToken(parts.custody.keyring, verifierAt(hash, { registrationId: connector.registrationId, userId: who.userId, issuer: connector.personal.issuer }), begun.verifier);
    await tx.query(`update ${states} set expires_at = now() where user_id = $1 and registration_id = $2 and expires_at > now()`, [who.userId, connector.registrationId]);
    await tx.query(`insert into ${states} (state_sha256, user_id, username, agent_id, agent_name, room_id, message_id, registration_id, issuer, key_id, verifier_nonce_hex, verifier_ct_b64, verifier_tag_hex, expires_at)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now() + make_interval(secs => $14))`,
    [hash, who.userId, who.username, who.agentId, who.agentName, who.roomId, who.messageId ?? null, connector.registrationId, connector.personal.issuer, sealed.keyId, sealed.nonceHex, sealed.ciphertextB64, sealed.tagHex, parts.settings.ttlSeconds]);
    return { hash, url: begun.url, view: card(parts.appId, { connector: connector.name, agentName: who.agentName, agentId: who.agentId, registrationId: connector.registrationId, minutes, url: begun.url }) };
  }

  const retryAt = new Map<string, number>();
  const probing = new Set<string>();
  const flights = new Map<string, Promise<PersonalLookup>>();
  async function lookup(who: PersonalAsker): Promise<PersonalLookup> {
    const find = () => personalConnectors(parts.registryFile).find(c => c.registrationId === who.registrationId);
    const connector = find();
    if (!connector) return { ok: false, reason: "personal-unavailable" };
    const p = connector.personal, policy = signInPolicyDigest(p, connector);
    let secret: Secret | undefined;
    return personalToken(parts.pool, parts.custody, { ...who, issuer: p.issuer, policies: acceptedSignInPolicies(p, connector) }, erased, {
      maxDays: parts.maxDays ?? 90,
      current() {
        const now = find();
        return now !== undefined && signInPolicyDigest(now.personal, now) === policy;
      },
      async rotate(refresh, scopes) {
        const id = who.registrationId, retry = retryAt.get(id);
        if (retry !== undefined && (retry > Date.now() || probing.has(id))) throw new Error("personal-refresh-unavailable");
        if (retry !== undefined) probing.add(id);
        try {
          secret = p.clientSecretRef === undefined ? undefined : readSecret(p.clientSecretRef, parts.secrets);
          const grant = await refreshGrant(p, secret, refresh, connector.origin + connector.path, scopes,
            authFetch([{ method: "POST", url: p.tokenEndpoint }], { timeoutMs: 10_000, onUnavailable: () => { retryAt.set(id, Date.now() + 5000); } }));
          if (retry !== undefined && retryAt.get(id) === retry) retryAt.delete(id);
          return grant;
        } finally { if (retry !== undefined) probing.delete(id); }
      },
      discard: grant => revokeGrant(p, secret, grant, parts),
    });
  }

  return {
    held: (who: PersonalAsker) => personalTokenHeld(parts.pool, parts.custody.schema, who),

    /** One metadata read for this agent's personal tools. No ciphertext or provider call. */
    async bindings(agentId: string, userId: string, registrations: string[]) {
      const active = new Map<string, string>();
      if (registrations.length) {
        const { rows } = await parts.pool.query(`select registration_id, token_id from ${tokens}
          where registration_id=any($1::uuid[]) and user_id=$2 and revoked_at is null and $3=any(allowed_agent_ids)`,
        [registrations, userId, agentId]);
        for (const row of rows) active.set(String(row["registration_id"]), String(row["token_id"]));
      }
      return active;
    },

    disconnect: (who: PersonalAsker, tokenId: string, current: () => boolean) =>
      disconnectPersonalToken(parts.pool, parts.custody.schema, who, tokenId, current, erased),

    // Wait outside the pool. Each caller still checks its own agent and current binding under the custody locks.
    async lookupToken(who: PersonalAsker): Promise<PersonalLookup> {
      const key = JSON.stringify([who.registrationId, who.userId]);
      const unavailable = { ok: false, reason: "personal-unavailable" } as const;
      const cooling = () => (retryAt.get(who.registrationId) ?? 0) > Date.now();
      if (cooling()) return unavailable;
      const run = () => {
        if (cooling()) return unavailable;
        return lookup(who).catch(() => unavailable);
      };
      const flight = Promise.resolve(flights.get(key)).then(run);
      flights.set(key, flight);
      try { return await flight; }
      finally { if (flights.get(key) === flight) flights.delete(key); }
    },

    /** Tokens a revoke erased, handed to their issuers without waiting (the leaver sweep's and the reconcile's hook). */
    erased,

    /**
     * After a delivered answer: a Connect card in a two-person DM between the agent and the asker, for each personal
     * connector the asker holds no token for and was not sent a card for in the last day. The card is sent under the
     * person's lock and recorded as delivered in the same transaction: a send that fails or whose answer is lost undoes
     * the new link, so the next answer offers again (at worst a second card, never a silent day).
     */
    async offer(agent: { agentId: string; agentName: string; botUserId: string; tools: readonly string[] }, asked: { userId: string; username: string; roomId: string }, transport: RocketChatTransport): Promise<void> {
      const connectors = personalConnectors(parts.registryFile).filter(c => c.tools.some(t => agent.tools.includes(connectorToolId(c.name, t.name))));
      if (!connectors.length || !await ownDirect(transport, agent.botUserId, asked.userId, asked.roomId)) return;
      await parts.pool.query(`delete from ${states} where expires_at < now() - interval '1 day'`);
      for (const [key, offer] of offers) if (offer.expires <= Date.now()) offers.delete(key);
      for (const connector of connectors) {
        const sent = await inTransaction(parts.pool, async (tx) => {
          await lockPerson(tx, connector.registrationId, asked.userId);
          const { registrationId } = connector, { agentId } = agent;
          const { rows } = await tx.query(`select token_id, $3 = any(allowed_agent_ids) as allowed from ${tokens}
            where registration_id = $1 and user_id = $2 and revoked_at is null`, [registrationId, asked.userId, agentId]);
          if (rows[0]) {
            const key = offerKey({ registrationId, agentId, userId: asked.userId });
            if (rows[0]["allowed"] || offers.has(key)) return false;
            const msg = `You signed in to ${inert(connector.name)} through another agent. Let ${inert(agent.agentName)} use that sign-in too? It uses your account only for your own questions.`;
            const button = { appId: parts.appId, blockId: cardBlockId };
            const posted = await transport.send({ rid: asked.roomId, msg, blocks: [
              { type: "section", blockId: cardBlockId, text: { type: "plain_text", text: msg, emoji: false } },
              { type: "actions", ...button, elements: [{ type: "button", ...button, actionId: personalAllowActionId,
                text: { type: "plain_text", text: `Allow ${inert(agent.agentName)}` }, value: `${agentId}:${registrationId}` }] },
            ] });
            offers.set(key, { tokenId: String(rows[0]["token_id"]), replyId: posted.id, roomId: asked.roomId,
              bot: agent.botUserId, transport, expires: Date.now() + 86_400_000 });
            return true;
          }
          const previous = await tx.query(`select 1 from ${states} s where registration_id = $1 and user_id = $2 and message_id is not null
            and not exists (select 1 from ${tokens} t where t.registration_id=$1 and t.user_id=$2 and t.revoked_reason in ('refresh-refused','user-disconnect')
              and t.revoked_at >= s.created_at) limit 1`, [registrationId, asked.userId]);
          if (previous.rows.length > 0) return false;
          const issued = await issue(tx, connector, { ...asked, agentId: agent.agentId, agentName: agent.agentName });
          // At the DM's top level, where the card's later changes find it (the relay app checks room and thread).
          const posted = await transport.send({ rid: asked.roomId, ...issued.view });
          await tx.query(`update ${states} set message_id = $2 where state_sha256 = $1`, [issued.hash, posted.id]);
          return true;
        });
        if (sent) parts.log({ event: "personal-signin-offered", connector: connector.name, agentId: agent.agentId });
      }
    },

    async allow(event: PersonalAsker & { roomId: string; replyId: string }): Promise<SignInOutcome> {
      const key = offerKey(event), offered = offers.get(key);
      if (offered?.roomId !== event.roomId || offered.replyId !== event.replyId ||
        offered.expires <= Date.now() || !await ownDirect(offered.transport, offered.bot, event.userId, event.roomId))
        return { outcome: "refused", reason: "not-requester" };
      if (offers.get(key) !== offered) return { outcome: "refused", reason: "expired" };
      if (await allowPersonalAgent(parts.pool, parts.custody.schema, event, offered.tokenId)) return { outcome: "accepted" };
      return await personalTokenHeld(parts.pool, parts.custody.schema, event) === offered.tokenId
        ? { outcome: "already-allowed" } : { outcome: "refused", reason: "expired" };
    },

    /** Whose live link this is, for the confirm page; spends nothing. */
    async lookup(state: string): Promise<SignInOutcome> {
      const { rows } = await parts.pool.query(`select user_id, username, agent_name, registration_id from ${states} where state_sha256 = $1 and expires_at > now()`, [digest(state)]);
      const row = rows[0];
      const connector = row === undefined ? undefined : personalConnectors(parts.registryFile).find((c) => c.registrationId === String(row["registration_id"]));
      if (row === undefined || connector === undefined) return { outcome: "refused", reason: "expired" };
      return { outcome: "signin", userId: String(row["user_id"]), username: String(row["username"]), agentName: String(row["agent_name"]), connector: connector.name };
    },

    /**
     * Cancel burns the link. Connect spends it in one statement (the row stays, spent, so the card's New link still
     * knows whose card it is, until the daily purge), then exchanges the code at the pinned token endpoint,
     * matches the provider account's email when the connector asks, and binds the token while the operator's registry
     * still holds the connector with the issuer and client the link was made for. `emails` are the person's verified
     * Rocket.Chat addresses, as the relay app read them.
     */
    async callback(event: { state: string; decision: "connect" | "cancel"; code?: string | undefined; iss?: string | undefined; emails: readonly string[] }): Promise<SignInOutcome> {
      const hash = digest(event.state);
      if (event.decision === "cancel" || event.code === undefined) {
        await parts.pool.query(`update ${states} set expires_at = now() where state_sha256 = $1 and expires_at > now()`, [hash]);
        return { outcome: "cancelled" };
      }
      const { rows } = await parts.pool.query(`update ${states} set expires_at = now() where state_sha256 = $1 and expires_at > now() returning *`, [hash]);
      const row = rows[0];
      if (row === undefined) return { outcome: "refused", reason: "expired" };
      const owner = { registrationId: String(row["registration_id"]), userId: String(row["user_id"]), issuer: String(row["issuer"]) };
      const connector = personalConnectors(parts.registryFile).find((c) => c.registrationId === owner.registrationId);
      const refused = (reason: Extract<SignInOutcome, { outcome: "refused" }>["reason"], error?: unknown): SignInOutcome => {
        parts.log({ event: "personal-signin-refused", reason, ...(connector !== undefined && { connector: connector.name }), ...(error !== undefined && classifyError(error).log) });
        return { outcome: "refused", reason };
      };
      if (connector?.personal.issuer !== owner.issuer) return refused("connector-changed");
      const { personal } = connector;
      // Nothing to match a provider account against: the code is never exchanged, so no token exists to hand back.
      if (personal.emailMatch === "required" && event.emails.length === 0) return refused("no-verified-email");
      const verifier = openPersonalToken(parts.custody.keyring, verifierAt(hash, owner),
        { keyId: String(row["key_id"]), nonceHex: String(row["verifier_nonce_hex"]), ciphertextB64: String(row["verifier_ct_b64"]), tagHex: String(row["verifier_tag_hex"]) });
      const secret: Secret | undefined = personal.clientSecretRef === undefined ? undefined : readSecret(personal.clientSecretRef, parts.secrets);
      let grant: PersonalGrant;
      try {
        grant = await exchangeCode(personal, secret, { code: event.code, iss: event.iss, verifier, redirectUrl: parts.settings.redirectUrl, resource: connector.origin + connector.path },
          authFetch([{ method: "POST", url: personal.tokenEndpoint }]));
      } catch (error) { return refused("exchange-failed", error); }
      const matched = matchingEmail(grant.account.verifiedEmails, event.emails);
      if (personal.emailMatch === "required" && matched === undefined) {
        // The provider issued a token for an account that is not this person's: it is handed back, never kept.
        void revokeGrant(personal, secret, grant, parts);
        return refused("email-mismatch");
      }
      // The connector's whole sign-in policy as this Connect used it (issuer, endpoints, client, secret, scopes, email
      // rule), as its digest: the binding keeps it, and a lookup or the sweep refuses it once the registry moves on.
      const policy = signInPolicyDigest(personal, connector);
      const admit = () => {
        const now = personalConnectors(parts.registryFile).find((c) => c.registrationId === owner.registrationId);
        return now !== undefined && signInPolicyDigest(now.personal, now) === policy;
      };
      try {
        await bindPersonalToken(parts.pool, parts.custody, { ...owner, policy, agentId: String(row["agent_id"]), scopes: grant.scopes, access: grant.access, refresh: grant.refresh, expiresAt: grant.expiresAt }, admit, erased);
      } catch (error) {
        void revokeGrant(personal, secret, grant, parts);
        return refused(error instanceof Error && error.message === "personal-connector-changed" ? "connector-changed" : "unavailable", error);
      }
      const label = matched ?? grant.account.label;
      const account = label ?? `your ${connector.name} account`;
      parts.log({ event: "personal-signin-connected", connector: connector.name, agentId: String(row["agent_id"]) });
      const messageId = row["message_id"];
      if (typeof messageId === "string") {
        const view = card(parts.appId, { connector: connector.name, agentName: String(row["agent_name"]), agentId: String(row["agent_id"]), registrationId: owner.registrationId, minutes, connected: { account: label } });
        await parts.updateCard(String(row["agent_id"]), { messageId, roomId: String(row["room_id"]), ...view, final: true }).catch((error: unknown) => { parts.log({ event: "personal-signin-card-failed", ...classifyError(error).log }); });
      }
      return { outcome: "connected", account };
    },

    /** "New link" on a card: only the person the card was posted for; earlier links burn and the card shows a fresh one. */
    async link(event: { agentId: string; userId: string; roomId: string; replyId: string; registrationId: string }): Promise<SignInOutcome> {
      const connector = personalConnectors(parts.registryFile).find((c) => c.registrationId === event.registrationId);
      if (connector === undefined) return { outcome: "refused", reason: "not-requester" };
      // Under the person's lock, the card's update inside the transaction: the card always shows the one live link.
      return inTransaction(parts.pool, async (tx): Promise<SignInOutcome> => {
        await lockPerson(tx, connector.registrationId, event.userId);
        const { rows } = await tx.query(`select username, agent_name from ${states} where message_id = $1 and user_id = $2 and registration_id = $3 and agent_id = $4 and room_id = $5
          order by created_at desc limit 1`, [event.replyId, event.userId, event.registrationId, event.agentId, event.roomId]);
        const row = rows[0];
        if (row === undefined) return { outcome: "refused", reason: "not-requester" };
        const issued = await issue(tx, connector, { userId: event.userId, username: String(row["username"]), agentId: event.agentId, agentName: String(row["agent_name"]), roomId: event.roomId, messageId: event.replyId });
        await parts.updateCard(event.agentId, { messageId: event.replyId, roomId: event.roomId, ...issued.view, final: false });
        return { outcome: "accepted" };
      });
    },
  };
}

/**
 * The connector's email rule (personal sign-in design, S2): `required` (the default) needs the provider account's
 * verified email to be one of the person's verified Rocket.Chat addresses; `off` saves any account. A provider that
 * sends no verified email matches nothing. Only ASCII letters fold case; every other character compares exactly, so no
 * Unicode folding (the Kelvin sign to `k`) makes two mailboxes one.
 */
function matchingEmail(provider: readonly string[], verified: readonly string[]): string | undefined {
  const fold = (address: string) => address.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const owner = new Set(verified.map(fold));
  return provider.find((address) => owner.has(fold(address)));
}

/** A token the engine did not keep, handed back to its provider; logged like any other issuer revocation. */
async function revokeGrant(personal: PersonalSignIn, secret: Secret | undefined, grant: PersonalGrant, parts: Pick<SignInParts, "log">): Promise<void> {
  const done = await revokeValues(personal, secret, [[grant.refresh, "refresh_token"], [grant.access, "access_token"]]);
  parts.log({ event: "personal-token-issuer-revoke", revoked: done ? 1 : 0, skipped: done ? {} : { [personal.revocationEndpoint === undefined ? "no-revocation-endpoint" : "provider-failed"]: 1 } });
}

export type PersonalSignInFlow = ReturnType<typeof personalSignIn>;
