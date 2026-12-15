import { exchangeAuthorization, OAuthError, refreshAuthorization, startAuthorization, type AuthorizationServerMetadata } from "@modelcontextprotocol/client";
import { z } from "zod";
import { authFetch, type AuthFetch } from "../connections/auth-fetch.ts";
import { githubApp } from "../connectors/github-app.ts";
import type { PersonalSignIn } from "../connectors/registry.ts";
import { openFor, type SealedBytes, sealFor, type Keyring } from "../secrets/envelope.ts";
import { reveal, type Secret, seal } from "../secrets/reveal.ts";

// The one place a personal connector token's plain value exists in the engine (decision 542, slices S1 and S2): sealed
// under the keyring's `connector-oauth/v1` subkey on the way into connector_personal_tokens and opened on the way out,
// with the plain bytes zeroed after each. Callers get only sealed `Secret` values. The sign-in's PKCE verifier is
// sealed the same way into connector_oauth_states, as the `verifier` field. It sends only to the connector's pinned
// OAuth endpoints and, for GitHub Apps, the fixed email route through authFetch. The code exchange uses
// the pinned `@modelcontextprotocol/client` functions. RFC 7009 revocation also uses the client's secret when set.
//
// The associated data binds the Rocket.Chat workspace origin and the schema (together they stand for the
// installation: main has no installation identity outside the database and keyring), the row's token id, the
// connector registration, the person, the issuer and which value it is. A ciphertext copied to another row, person,
// connector, schema, workspace or column fails to open; a copied database plus keyring still opens on an engine with
// the same Rocket.Chat URL and schema. The row's allowed_agent_ids, scopes and expires_at sit outside the associated
// data, like every other policy row in the engine's database: whoever can write that table can change them.

/** Where one sealed personal value belongs; every field is bound into the associated data. */
export interface PersonalAddress {
  readonly workspace: string;
  readonly schema: string;
  readonly tokenId: string;
  readonly registrationId: string;
  readonly userId: string;
  readonly issuer: string;
  readonly field: "access" | "refresh" | "verifier";
}

const fields = (at: PersonalAddress) => [new URL(at.workspace).origin, at.schema, at.tokenId, at.registrationId, at.userId, at.issuer, at.field];

/** Seals one personal token value under the ring's active key for its address. */
export function sealPersonalToken(ring: Keyring, at: PersonalAddress, value: Secret): SealedBytes {
  const plain = Buffer.from(reveal(value), "utf8");
  try { return sealFor(ring, "connector-oauth/v1", fields(at), plain); } finally { plain.fill(0); }
}

/** Opens one personal token value for its address; refuses with an EnvelopeError when anything differs. */
export function openPersonalToken(ring: Keyring, at: PersonalAddress, sealed: SealedBytes): Secret {
  const plain = openFor(ring, "connector-oauth/v1", fields(at), sealed);
  try { return seal(plain.toString("utf8")); } finally { plain.fill(0); }
}

/** The issuer's metadata as the registry pinned it at setup: the SDK reads only these, and never discovers again. */
const pinned = (p: PersonalSignIn): AuthorizationServerMetadata => ({
  issuer: p.issuer, authorization_endpoint: p.authorizationEndpoint, token_endpoint: p.tokenEndpoint, response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: [p.tokenAuth],
  authorization_response_iss_parameter_supported: p.issParameter,
});
const client = (p: PersonalSignIn, secret: Secret | undefined) => ({ client_id: p.clientId, ...(secret !== undefined && { client_secret: reveal(secret) }) });

/** The authorization URL for one sign-in (always S256, the pinned endpoint) and its sealed PKCE verifier. */
export async function beginSignIn(p: PersonalSignIn, input: { state: string; redirectUrl: string; resource: string }): Promise<{ url: string; verifier: Secret }> {
  const { authorizationUrl, codeVerifier } = await startAuthorization(p.issuer, { metadata: pinned(p), clientInformation: { client_id: p.clientId },
    redirectUrl: input.redirectUrl, scope: p.scopes.join(" "), state: input.state, resource: new URL(input.resource) });
  return { url: authorizationUrl.href, verifier: seal(codeVerifier) };
}

/** Only verified addresses can match the link owner. A display label alone conveys no authority. */
export interface ProviderAccount { readonly verifiedEmails: readonly string[]; readonly label?: string | undefined }
export interface PersonalGrant { readonly access: Secret; readonly refresh?: Secret | undefined; readonly expiresAt?: Date | undefined; readonly scopes: readonly string[]; readonly account: ProviderAccount }

const text = (value: unknown) => typeof value === "string" && /^[^\p{C}\p{Zl}\p{Zp}]{1,254}$/u.test(value) ? value : undefined;
const githubEmails = z.array(z.object({ email: z.string(), verified: z.boolean() }));

/** GitHub Apps have no ID token. Read only the signed-in account's emails, with no redirects or pagination. */
async function githubAccount(access: Secret): Promise<ProviderAccount> {
  const url = "https://api.github.com/user/emails";
  const request = authFetch([{ method: "GET", url }]);
  const response = await request(url, { method: "GET", headers: {
    accept: "application/vnd.github+json", "user-agent": "agent-core", authorization: `Bearer ${reveal(access)}`,
  } });
  if (response.status !== 200) throw new Error("personal-account-unavailable");
  const rows = githubEmails.safeParse(await response.json());
  if (!rows.success) throw new Error("personal-account-invalid");
  return { verifiedEmails: rows.data.filter(row => row.verified && text(row.email) !== undefined).map(row => row.email) };
}

/** The ID token the pinned token endpoint returned over TLS (OIDC Core 3.1.3.7). */
function claims(p: PersonalSignIn, idToken: string | undefined): ProviderAccount {
  if (idToken === undefined) return { verifiedEmails: [] };
  let body: Record<string, unknown>;
  try { body = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>; }
  catch { throw new Error("personal-id-token-invalid"); }
  const audience = Array.isArray(body["aud"]) ? body["aud"] : [body["aud"]];
  if (body["iss"] !== p.issuer || !audience.includes(p.clientId)) throw new Error("personal-id-token-invalid");
  const email = text(body["email"]);
  const verified = body["email_verified"] === true || body["email_verified"] === "true";
  return { verifiedEmails: verified && email !== undefined ? [email] : [], label: email ?? text(body["preferred_username"]) ?? text(body["name"]) };
}

/**
 * Exchanges one authorization code at the pinned token endpoint (`exchangeAuthorization`): the `iss` the callback
 * carried must be the pinned issuer when present, and is required when the issuer said it sends one (RFC 9207).
 */
export async function exchangeCode(p: PersonalSignIn, secret: Secret | undefined, input: { code: string; iss: string | undefined; verifier: Secret; redirectUrl: string; resource: string },
  fetchFn: AuthFetch): Promise<PersonalGrant> {
  if (p.provider === "github-app" && (secret === undefined || !githubApp(p, input.resource))) throw new Error("personal-connector-changed");
  const tokens = await exchangeAuthorization(p.issuer, { metadata: pinned(p), clientInformation: client(p, secret), authorizationCode: input.code, iss: input.iss,
    codeVerifier: reveal(input.verifier), redirectUri: input.redirectUrl, resource: new URL(input.resource), fetchFn });
  if (tokens.token_type.toLowerCase() !== "bearer") throw new Error("personal-token-type-unsupported");
  const access = seal(tokens.access_token);
  return {
    access, refresh: tokens.refresh_token === undefined ? undefined : seal(tokens.refresh_token),
    expiresAt: tokens.expires_in === undefined ? undefined : new Date(Date.now() + tokens.expires_in * 1000),
    scopes: tokens.scope === undefined ? [...p.scopes] : tokens.scope.split(" ").filter((scope) => scope !== ""),
    account: p.provider === "github-app" ? await githubAccount(access) : claims(p, tokens.id_token),
  };
}

/** A rejected GitHub refresh can be a JSON error with status 200. Only an explicit rejection ends the sign-in. */
function githubRefresh(request: AuthFetch): AuthFetch {
  return async (url, init) => {
    const reply = await request(url, init);
    if (reply.status !== 200 && reply.status !== 400) return reply;
    const parsed = z.object({ error: z.enum(["bad_refresh_token", "invalid_grant", "invalid_scope"]), access_token: z.undefined().optional() })
      .safeParse(await reply.clone().json());
    return parsed.success ? Response.json({ error: "invalid_grant" }, { status: 400 }) : reply;
  };
}

/** Refresh only against the token endpoint pinned at registration. No discovery or automatic retry. */
export async function refreshGrant(p: PersonalSignIn, secret: Secret | undefined, refresh: Secret, resource: string,
  scopes: readonly string[], fetchFn: AuthFetch): Promise<PersonalGrant | undefined> {
  try {
    const tokens = await refreshAuthorization(p.issuer, { metadata: pinned(p), clientInformation: client(p, secret),
      refreshToken: reveal(refresh), resource: new URL(resource), fetchFn: p.provider === "github-app" ? githubRefresh(fetchFn) : fetchFn });
    if (tokens.token_type.toLowerCase() !== "bearer") throw new Error("personal-token-type-unsupported");
    return { access: seal(tokens.access_token), refresh: tokens.refresh_token === undefined ? refresh : seal(tokens.refresh_token),
      scopes: tokens.scope === undefined ? scopes : tokens.scope.split(" ").filter(Boolean), account: { verifiedEmails: [] },
      expiresAt: tokens.expires_in === undefined ? undefined : new Date(Date.now() + tokens.expires_in * 1000) };
  } catch (error) {
    if (error instanceof OAuthError && (error.code === "invalid_grant" || error.code === "invalid_scope")) return undefined;
  }
  // Do not propagate the issuer response as an error cause.
  throw new Error("personal-refresh-unavailable");
}

/** RFC 7009: asks the pinned revocation endpoint to end one token, with the client's own authentication. True on 200. */
export async function revokeAtIssuer(p: PersonalSignIn, secret: Secret | undefined, token: Secret, hint: "access_token" | "refresh_token", fetchFn: AuthFetch): Promise<boolean> {
  if (p.revocationEndpoint === undefined) return false;
  const body = new URLSearchParams({ token: reveal(token), token_type_hint: hint });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (p.tokenAuth === "client_secret_basic" && secret !== undefined) {
    headers["authorization"] = `Basic ${Buffer.from(`${encodeURIComponent(p.clientId)}:${encodeURIComponent(reveal(secret))}`).toString("base64")}`;
  } else {
    body.set("client_id", p.clientId);
    if (p.tokenAuth === "client_secret_post" && secret !== undefined) body.set("client_secret", reveal(secret));
  }
  const response = await fetchFn(p.revocationEndpoint, { method: "POST", headers, body });
  return response.status === 200;
}
