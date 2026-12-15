import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as address from "../connections/address.ts";
import { parseKeyring } from "../secrets/envelope.ts";
import { deferred } from "../test/interleavings.ts";
import { mcpReceiver } from "../test/mcp-https.ts";
import { until } from "../test/token-agent.ts";
import type { RocketChatTransport } from "../token-agent/transport.ts";
import { type CommandContext, connectorCommand } from "./command.ts";
import { connectorToolId } from "./tool-id.ts";
import { find, readStampedRegistry, recordListing, writeRegistry } from "./registry.ts";
import { issuerRevoker, personalSignIn } from "./personal-signin.ts";
import { initPersonalTokens, type PersonalCustody } from "./personal-tokens.ts";

// Personal sign-in (slice S2) end to end against a fake HTTPS sign-in provider and the Postgres that
// AGENT_CORE_TEST_DATABASE_URL names: a link binds at most once and only its own person's account, the code exchange
// is PKCE S256 with the issuer's `iss` checked, a bind that loses to a policy change or a remove keeps nothing, racing
// answers and New link clicks leave one card and one live link, and the tokens the engine lets go reach the
// provider's revocation endpoint.

const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 6 });
const keyring = parseKeyring(JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(32).toString("base64") } }));
const alice = { userId: "aliceUserId00001", username: "alice", email: "alice@example.test" };
const bob = { userId: "bobUserId0000002", username: "bob", email: "bob@example.test" };
const mallory = { userId: "malloryUserId003", username: "mallory", email: "mallory@example.test" };
const bot = "buddyBotUserId01";
const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); await pool?.end(); });

// The provider: S256 unless a case says otherwise, one-time codes bound to their challenge, and a revocation log.
let methods = ["S256"];
let issuer = "";
let held: Held | undefined;
const codes = new Map<string, { challenge: string; email: string }>();
const revoked: string[] = [];
let exchanges = 0;
const digest = (state: string) => createHash("sha256").update(state).digest("hex");
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

const githubArgs = ["add", "--personal", "--name", "catalog", "--preset", "github", "--issuer", "https://github.com/login/oauth",
  "--client-id", "client-1", "--client-secret", "env:AGENT_CORE_CONNECTOR_SECRET_APP"];
const githubMetadata = { issuer: "https://github.com/login/oauth", authorization_endpoint: "https://github.com/login/oauth/authorize",
  token_endpoint: "https://github.com/login/oauth/access_token", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
  authorization_response_iss_parameter_supported: true };
const secrets = { env: { AGENT_CORE_CONNECTOR_SECRET_APP: "synthetic-client-value" } };
let metadata = githubMetadata;

beforeAll(async () => {
  const fixture = await mcpReceiver((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (part: Buffer) => chunks.push(part));
    req.on("end", () => { void (async () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.method === "GET" && req.url === "/.well-known/oauth-authorization-server") {
        json(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, revocation_endpoint: `${issuer}/revoke`,
          response_types_supported: ["code"], code_challenge_methods_supported: methods, token_endpoint_auth_methods_supported: ["none"],
          authorization_response_iss_parameter_supported: true });
        return;
      }
      if (req.method === "POST" && req.url === "/token") {
        exchanges += 1;
        if (held !== undefined) { held.entered.resolve(undefined); await held.release.promise; }
        const code = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        if (createHash("sha256").update(verifier).digest("base64url") !== code?.challenge) { json(400, { error: "invalid_grant" }); return; }
        const n = String(exchanges);
        json(200, { access_token: `synthetic-access-${n}`, refresh_token: `synthetic-refresh-${n}`, token_type: "Bearer", expires_in: 3600, scope: "read",
          id_token: `${b64({ alg: "none" })}.${b64({ iss: issuer, aud: "client-1", email: code.email, email_verified: true })}.` });
        return;
      }
      if (req.method === "POST" && req.url === "/revoke") { revoked.push(form.get("token") ?? ""); json(200, {}); return; }
      res.writeHead(404).end();
    })(); });
  });
  issuer = fixture.origin;
  cleanups.push(() => new Promise((done) => fixture.server.close(done)));
  const github = await mcpReceiver((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.method === "GET" && req.url === "/.well-known/oauth-authorization-server/login/oauth" && !req.headers.authorization) return json(200, metadata);
      if (req.method === "POST" && req.url === "/login/oauth/access_token") {
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        if (req.headers.authorization || req.headers.accept !== "application/json" || form.get("client_id") !== "client-1" ||
          form.get("client_secret") !== secrets.env.AGENT_CORE_CONNECTOR_SECRET_APP) return json(400, { error: "invalid_request" });
        if (form.get("grant_type") === "refresh_token") {
          if (form.get("refresh_token") === "synthetic-renew") return json(200, { access_token: "synthetic-new", refresh_token: "synthetic-last", expires_in: 3600, token_type: "bearer", scope: "" });
          if (form.get("refresh_token") === "synthetic-last") return json(200, { error: "bad_refresh_token" });
          return json(400, { error: "invalid_request" });
        }
        if (!form.has("code_verifier")) return json(400, { error: "invalid_request" });
        return json(200, { access_token: `synthetic-${form.get("code") ?? ""}`, refresh_token: "synthetic-renew", expires_in: 3600, token_type: "bearer", scope: "" });
      }
      if (req.method === "GET" && req.url === "/user/emails" && chunks.length === 0) {
        if (req.headers.authorization === "Bearer synthetic-denied") return json(403, []);
        if (req.headers.authorization === "Bearer synthetic-signed-in") return json(200, [
          { email: bob.email, verified: true, primary: true }, { email: mallory.email, verified: false }, { email: alice.email, verified: true, primary: false },
        ]);
      }
      return json(404, {});
    });
  });
  cleanups.push(() => new Promise((done) => github.server.close(done)));
  // Loopback and the test CA only at the socket; the auth fetch's routes, redirect refusal and size caps run unspied.
  const fenced = address.fencedClient;
  vi.spyOn(address, "fencedClient").mockImplementation((target, allowed, signal, check) => {
    const local = target.origin === issuer ? fixture : github;
    if (local === github && !["https://github.com/.well-known/oauth-authorization-server/login/oauth", githubMetadata.token_endpoint,
      "https://api.github.com/user/emails"].includes(target.href)) throw new Error("unexpected-target");
    return fenced(new URL(local.origin), (ip) => ip === "127.0.0.1" || allowed(ip), signal, check, local.ca.toString());
  });
});

/** The person at the provider: the link must be the pinned authorize endpoint with S256; the code is bound to its challenge. */
function signInAtProvider(link: string, email: string): string {
  const at = new URL(link);
  expect([at.origin + at.pathname, at.searchParams.get("code_challenge_method"), at.searchParams.get("client_id")]).toEqual([`${issuer}/authorize`, "S256", "client-1"]);
  const code = randomUUID();
  codes.set(code, { challenge: at.searchParams.get("code_challenge") ?? "", email });
  return code;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
interface Held { entered: ReturnType<typeof deferred<undefined>>; release: ReturnType<typeof deferred<undefined>> }
const hold = (): Held => ({ entered: deferred<undefined>(), release: deferred<undefined>() });

function registryFile() {
  const dir = mkdtempSync(join(tmpdir(), "signin-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return Promise.resolve(); });
  return join(dir, "connectors.json");
}

it("pins GitHub App registration even when metadata omits auth methods, without opening scopes or tools", async () => {
  const context = { registryFile: registryFile(), secrets };
  const refused = { ok: false, reason: "connector-personal-invalid" };
  for (const args of [githubArgs.slice(0, -2), [...githubArgs, "--scopes", "repo"], [...githubArgs, "--email-match", "off"]])
    expect(await connectorCommand(args, context)).toMatchObject(refused);
  try {
    for (const change of [{ token_endpoint: "https://github.com/other" }, { authorization_endpoint: "https://example.test/login" },
      { authorization_response_iss_parameter_supported: false }]) {
      metadata = { ...githubMetadata, ...change };
      expect(await connectorCommand(githubArgs, context)).toMatchObject(refused);
    }
  } finally { metadata = githubMetadata; }
  for (const args of [[...githubArgs, "--github-tools", "other"], ["add", "--preset", "github", "--github-tools", "pull-requests-read"],
    ["add", "--preset", "jira", "--personal", "--github-tools", "pull-requests-read"]])
    expect(await connectorCommand(args, context)).toMatchObject({ ok: false, reason: "connector-input-invalid" });
  expect(await connectorCommand(githubArgs, context)).toMatchObject({ ok: true, personal: { tokenAuth: "client_secret_post", scopes: [], emailMatch: "required" } });
  const { registry } = readStampedRegistry(context.registryFile);
  const saved = find(registry, "catalog");
  expect(saved.origin + saved.path).toBe("https://api.githubcopilot.com/mcp/");
  expect(saved.tools).toEqual([]);
  expect(await connectorCommand(["personal", "--name", "catalog", "--email-match", "off"], context)).toMatchObject(refused);
  writeFileSync(context.registryFile, JSON.stringify({ ...registry, connectors: [{ ...saved, path: "/other" }] }));
  expect(() => readStampedRegistry(context.registryFile)).toThrow("connector-registry-invalid");
});

/** One engine's sign-in flow on its own schema and registry, with one personal connector registered through the CLI. */
async function engine(db: pg.Pool, mode: "required" | "off" | "github" = "required") {
  const schema = `signin_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await db.query(`create schema "${schema}"`);
  cleanups.push(() => db.query(`drop schema if exists "${schema}" cascade`));
  await initPersonalTokens(db, schema);
  const custody: PersonalCustody = { schema, keyring, workspace: "https://chat.example.test" };
  const logs: unknown[] = [];
  const log = (line: unknown) => { logs.push(line); };
  const context: CommandContext = { registryFile: registryFile(), secrets, log,
    personal: () => Promise.resolve({ db, schema, close: () => Promise.resolve() }),
    issuerRevoke: (personalOf) => issuerRevoker({ custody, secrets, log, personalOf }) };
  const added = await connectorCommand(mode === "github" ? [...githubArgs, "--github-tools", "pull-requests-read"]
    : ["add", "--personal", "--name", "catalog", "--url", "https://mcp.example.test/mcp", "--issuer", issuer, "--client-id", "client-1", "--scopes", "read", "--email-match", mode], context);
  expect(added).toMatchObject({ ok: true, connector: "catalog" });
  const { registry, stamp } = readStampedRegistry(context.registryFile);
  writeRegistry(context.registryFile, recordListing(registry, "catalog", [{ name: "lookup", inputSchema: { type: "object", properties: {} } }]).registry, stamp);
  const cards: { messageId: string; msg: string; blocks: unknown[]; final: boolean }[] = [];
  const holds: { card?: Held | undefined } = {};
  const flow = personalSignIn({ pool: db, custody, registryFile: context.registryFile, secrets, log, appId: "relay-app",
    settings: { redirectUrl: "https://chat.example.test/api/apps/public/relay-app/oauth-callback", ttlSeconds: 600 },
    updateCard: async (_agentId, card) => {
      const held = holds.card;
      holds.card = undefined;
      if (held !== undefined) { held.entered.resolve(undefined); await held.release.promise; }
      cards.push(card);
    } });
  let posted = 0;
  const linkOf = (blocks: unknown[]) => {
    const link = /"url":"([^"]+)"/.exec(JSON.stringify(blocks))?.[1] ?? "";
    return { link, state: new URL(link).searchParams.get("state") ?? "" };
  };
  /** An answer in the person's DM with the agent; `send` posts a card. */
  const answer = (person: typeof alice, send: (message: { msg: string; blocks?: unknown[] }) => Promise<{ id: string }>) =>
    flow.offer({ agentId: "buddy", agentName: "Buddy", botUserId: bot, tools: [connectorToolId("catalog", "lookup")] }, { userId: person.userId, username: person.username, roomId: `dm-${person.userId}` },
      { roomInfo: () => Promise.resolve({ t: "d", uids: [bot, person.userId] }), send } as unknown as RocketChatTransport);
  /** The card an answer in the person's DM with the agent brings: its message and its link. */
  const offer = async (person: typeof alice) => {
    const sent: { msg: string; blocks?: unknown[] }[] = [];
    await answer(person, (message) => { sent.push(message); posted += 1; return Promise.resolve({ id: `card-${String(posted)}` }); });
    const card = sent[0];
    if (card === undefined) throw new Error("no card");
    // The link sits only behind the button, never in the words a notification or the agent's history shows.
    expect(card.msg).not.toContain(issuer);
    return { messageId: `card-${String(posted)}`, ...linkOf(card.blocks ?? []) };
  };
  /** "New link" on the person's card: earlier links burn and the card shows the new one. */
  const newLink = async (person: typeof alice, messageId: string) => {
    const registrationId = (await db.query<{ registration_id: string }>(`select registration_id from "${schema}".connector_oauth_states limit 1`)).rows[0]?.registration_id ?? "";
    expect(await flow.link({ agentId: "buddy", userId: person.userId, roomId: `dm-${person.userId}`, replyId: messageId, registrationId })).toEqual({ outcome: "accepted" });
    return linkOf(cards.at(-1)?.blocks ?? []);
  };
  const tokens = async () => (await db.query<{ access: boolean }>(`select revoked_at is null as access from "${schema}".connector_personal_tokens`)).rows.map((row) => row.access);
  const connect = (state: string, code: string, emails: string[], iss = issuer) => flow.callback({ state, decision: "connect", code, iss, emails });
  const live = async () => (await db.query<{ state_sha256: string }>(`select state_sha256 from "${schema}".connector_oauth_states where expires_at > now()`)).rows.map((row) => row.state_sha256);
  return { flow, context, cards, holds, answer, offer, newLink, linkOf, tokens, connect, live, schema, logs };
}

describe.skipIf(pool === undefined)("personal sign-in against a fake provider", () => {
  it("binds only a verified GitHub address shared with the link owner, with no ID token or OAuth scopes", async () => {
    if (!pool) throw new Error("no database");
    const e = await engine(pool, "github");
    const first = await e.offer(mallory);
    const connect = (state: string, code: string, email: string) => e.flow.callback({ state, decision: "connect", code, iss: githubMetadata.issuer, emails: [email] });
    expect(await connect(first.state, "signed-in", mallory.email)).toEqual({ outcome: "refused", reason: "email-mismatch" });
    const aliceCard = await e.offer(alice);
    const link = new URL(aliceCard.link);
    expect(link.origin + link.pathname).toBe(githubMetadata.authorization_endpoint);
    expect(link.searchParams.get("resource")).toBe("https://api.githubcopilot.com/mcp/x/pull_requests/readonly");
    expect(link.searchParams.has("scope")).toBe(false);
    expect(await e.flow.callback({ state: aliceCard.state, decision: "connect", code: "signed-in", emails: [alice.email] }))
      .toMatchObject({ outcome: "refused", reason: "exchange-failed" });
    const denied = await e.newLink(alice, aliceCard.messageId);
    expect(await connect(denied.state, "denied", alice.email)).toEqual({ outcome: "refused", reason: "exchange-failed" });
    expect(await e.tokens()).toEqual([]);
    const retry = await e.newLink(alice, aliceCard.messageId);
    expect(await connect(retry.state, "signed-in", alice.email.toUpperCase())).toEqual({ outcome: "connected", account: alice.email });
    const saved = await pool.query(`select user_id, scopes from "${e.schema}".connector_personal_tokens`);
    expect(saved.rows).toEqual([{ user_id: alice.userId, scopes: [] }]);
    expect(JSON.stringify(e.logs)).not.toMatch(/@example\.test|synthetic-/);
    expect(await connectorCommand(["revoke", "--name", "catalog"], e.context)).toMatchObject({ erased: 1, revokedAtProvider: 0, skippedBecause: { "no-revocation-endpoint": 1 } });
  });

  it("rotates a GitHub App sign-in and asks again when GitHub rejects the next refresh in a 200 reply", async () => {
    if (!pool) throw new Error("no database");
    const e = await engine(pool, "github");
    const { state } = await e.offer(alice);
    expect(await e.connect(state, "signed-in", [alice.email], githubMetadata.issuer)).toMatchObject({ outcome: "connected" });
    const { registrationId } = find(readStampedRegistry(e.context.registryFile).registry, "catalog");
    const who = { registrationId, agentId: "buddy", userId: alice.userId };
    const due = `update "${e.schema}".connector_personal_tokens set expires_at = now()`;
    await pool.query(due);
    expect(await e.flow.lookupToken(who)).toMatchObject({ ok: true, scopes: [] });
    await pool.query(due);
    expect(await e.flow.lookupToken(who)).toMatchObject({ ok: false, reason: "personal-token-revoked" });
    expect(await e.tokens()).toEqual([false]);
    expect((await e.offer(alice)).link).toContain(githubMetadata.authorization_endpoint);
  });

  it("A5 allows a second agent only on its own card in the owner's DM, once", async () => {
    if (!pool) throw new Error("no database");
    const e = await engine(pool);
    const card = await e.offer(alice);
    await e.connect(card.state, signInAtProvider(card.link, alice.email), [alice.email]);
    const { registrationId } = find(readStampedRegistry(e.context.registryFile).registry, "catalog");
    const agent = { agentId: "reader", agentName: "Reader", botUserId: "other-bot", tools: [connectorToolId("catalog", "lookup")] };
    const asked = { ...alice, roomId: "dm" };
    const sent: unknown[] = [];
    const members = [agent.botUserId, alice.userId];
    const transport = { roomInfo: () => Promise.resolve({ t: "d", uids: members }),
      send: (message: unknown) => { sent.push(message); return Promise.resolve({ id: "offer" }); } } as unknown as RocketChatTransport;
    await e.flow.offer(agent, asked, transport);
    await e.flow.offer(agent, asked, transport);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ msg: "You signed in to catalog through another agent. Let Reader use that sign-in too? It uses your account only for your own questions." });
    expect(JSON.stringify(sent)).toContain("Allow Reader");
    const click = { userId: alice.userId, registrationId, agentId: agent.agentId, roomId: "dm", replyId: "offer" };
    for (const change of [{ userId: bob.userId }, { roomId: "other" }, { replyId: "different" }])
      expect((await e.flow.allow({ ...click, ...change })).outcome).toBe("refused");
    members.push(bob.userId);
    expect((await e.flow.allow(click)).outcome).toBe("refused");
    members.pop();
    expect(await e.flow.lookupToken(click)).toMatchObject({ reason: "personal-agent-not-allowed" });
    expect((await e.flow.allow(click)).outcome).toBe("accepted");
    expect((await e.flow.allow(click)).outcome).toBe("already-allowed");
    const binding = await e.flow.lookupToken(click);
    if (!binding.ok) throw new Error("missing-binding");
    await binding.reconnect();
    const next = await e.offer(alice);
    expect(next.messageId).not.toBe(card.messageId);
    await e.connect(next.state, signInAtProvider(next.link, alice.email), [alice.email]);
    await binding.reconnect();
    expect((await e.tokens()).filter(Boolean)).toHaveLength(1);
    expect((await e.flow.allow(click)).outcome).toBe("refused");
  });

  it("shows a forwarded link's owner by name, and saves no account but one of the owner's verified emails, so a link from someone with none binds nothing", async () => {
    if (pool === undefined) throw new Error("no test database");
    const e = await engine(pool);
    const card = await e.offer(alice);
    // Bob opens Alice's forwarded link: the confirm page names @alice.
    expect(await e.flow.lookup(card.state)).toEqual({ outcome: "signin", userId: alice.userId, username: "alice", agentName: "Buddy", connector: "catalog" });
    // He signs in as himself and chooses Connect; the relay sends the verified emails of the link's owner.
    const code = signInAtProvider(card.link, bob.email);
    expect(await e.connect(card.state, code, [alice.email])).toEqual({ outcome: "refused", reason: "email-mismatch" });
    expect(await e.tokens()).toEqual([]);
    // The token the provider issued for Bob is handed back, not kept.
    await until(() => revoked.includes(`synthetic-access-${String(exchanges)}`), "the handed-back token's revoke");
    // Mallory has no verified email in Rocket.Chat. She forwards her own link; Alice signs in with her account and
    // chooses Connect on a page naming @mallory. The relay read Mallory's account and found no verified address.
    const lure = await e.offer(mallory);
    const before = exchanges;
    expect(await e.connect(lure.state, signInAtProvider(lure.link, alice.email), [])).toEqual({ outcome: "refused", reason: "no-verified-email" });
    expect([exchanges - before, await e.tokens()]).toEqual([0, []]);
    // Only ASCII letters fold case: a provider account at the Kelvin sign's address is not the owner's kate@.
    const kelvin = await e.newLink(alice, card.messageId);
    expect(await e.connect(kelvin.state, signInAtProvider(kelvin.link, "\u212Aate@example.test"), ["kate@example.test"])).toEqual({ outcome: "refused", reason: "email-mismatch" });
  });

  it("binds a link at most once: cancel then reuse, a second Connect and an expired link bind nothing; an operator's revoke reaches the provider", async () => {
    if (pool === undefined) throw new Error("no test database");
    const e = await engine(pool);
    const first = await e.offer(alice);
    expect(await e.flow.callback({ state: first.state, decision: "cancel", emails: [] })).toEqual({ outcome: "cancelled" });
    expect(await e.connect(first.state, signInAtProvider(first.link, alice.email), [alice.email])).toEqual({ outcome: "refused", reason: "expired" });
    const second = await e.newLink(alice, first.messageId);
    expect(await e.connect(second.state, signInAtProvider(second.link, alice.email), [alice.email.toUpperCase()])).toEqual({ outcome: "connected", account: alice.email });
    const bound = `synthetic-access-${String(exchanges)}`;
    expect(await e.connect(second.state, signInAtProvider(second.link, alice.email), [alice.email])).toEqual({ outcome: "refused", reason: "expired" });
    // The account shows only in the card's blocks: the words a message read hands the model do not name it.
    expect(e.cards.at(-1)).toMatchObject({ messageId: first.messageId, msg: "Connected to catalog.", blocks: [{ text: { text: `Connected to catalog as ${alice.email}.` } }], final: true });
    const third = await e.newLink(alice, first.messageId);
    await pool.query(`update "${e.schema}".connector_oauth_states set expires_at = now() - interval '1 second'`);
    expect(await e.flow.lookup(third.state)).toEqual({ outcome: "refused", reason: "expired" });
    expect(await e.connect(third.state, signInAtProvider(third.link, alice.email), [alice.email])).toEqual({ outcome: "refused", reason: "expired" });
    expect(await e.tokens()).toEqual([true]);
    // Erased here for certain; revoked at the provider as far as it answered, and the answer says which.
    expect(await connectorCommand(["revoke", "--name", "catalog", "--user", alice.userId], e.context)).toEqual({ ok: true, connector: "catalog", user: alice.userId, erased: 1, revokedAtProvider: 1, skipped: 0, skippedBecause: {} });
    expect(revoked).toEqual(expect.arrayContaining([bound, bound.replace("access", "refresh")]));
  });

  it("binds nothing on a wrong or missing iss, and refuses a provider that offers only plain PKCE", async () => {
    if (pool === undefined) throw new Error("no test database");
    const e = await engine(pool);
    const card = await e.offer(alice);
    const before = exchanges;
    expect(await e.connect(card.state, signInAtProvider(card.link, alice.email), [alice.email], "https://accounts.attacker.test")).toEqual({ outcome: "refused", reason: "exchange-failed" });
    const again = await e.newLink(alice, card.messageId);
    expect(await e.flow.callback({ state: again.state, decision: "connect", code: signInAtProvider(again.link, alice.email), emails: [alice.email] })).toEqual({ outcome: "refused", reason: "exchange-failed" });
    // Neither code reached the token endpoint.
    expect([exchanges - before, await e.tokens()]).toEqual([0, []]);
    methods = ["plain"];
    try {
      expect(await connectorCommand(["add", "--personal", "--name", "plain", "--url", "https://mcp.example.test/other", "--issuer", issuer, "--client-id", "client-1", "--scopes", "read"], e.context))
        .toMatchObject({ ok: false, reason: "connector-personal-invalid" });
    } finally { methods = ["S256"]; }
  });

  it("revokes every sign-in when the email rule tightens, and keeps no token from a Connect that loses to that change or to the connector's removal", async () => {
    if (pool === undefined) throw new Error("no test database");
    const e = await engine(pool, "off");
    const first = await e.offer(alice);
    expect(await e.connect(first.state, signInAtProvider(first.link, alice.email), [])).toEqual({ outcome: "connected", account: alice.email });
    const alices = `synthetic-access-${String(exchanges)}`;
    // Bob's Connect is held at the provider while the operator makes the email rule stricter.
    const card = await e.offer(bob);
    held = hold();
    const connecting = e.connect(card.state, signInAtProvider(card.link, bob.email), [bob.email]);
    await held.entered.promise;
    expect(await connectorCommand(["personal", "--name", "catalog", "--email-match", "required"], e.context)).toMatchObject({ ok: true, erased: 1, revokedAtProvider: 1, skipped: 0 });
    held.release.resolve(undefined);
    held = undefined;
    expect(await connecting).toEqual({ outcome: "refused", reason: "connector-changed" });
    expect(revoked).toContain(alices);
    // The same with the connector removed while Bob's next Connect is held.
    const again = await e.newLink(bob, card.messageId);
    held = hold();
    const losing = e.connect(again.state, signInAtProvider(again.link, bob.email), [bob.email]);
    await held.entered.promise;
    expect(await connectorCommand(["remove", "--name", "catalog"], e.context)).toMatchObject({ ok: true, removed: true });
    held.release.resolve(undefined);
    held = undefined;
    expect(await losing).toEqual({ outcome: "refused", reason: "connector-changed" });
    expect(await e.tokens()).toEqual([false]);
    await until(() => revoked.includes(`synthetic-access-${String(exchanges)}`), "the lost bind's revoke");
  });

  it("posts one card for racing answers, offers again after a failed send, and leaves only the card's newest link live after racing New link clicks", async () => {
    if (pool === undefined) throw new Error("no test database");
    const e = await engine(pool);
    // A card whose send failed was never delivered: nothing is kept, so the next answer offers it again.
    await expect(e.answer(alice, () => Promise.reject(new Error("rocketchat-unavailable")))).rejects.toThrow("rocketchat-unavailable");
    expect(await e.live()).toEqual([]);
    // Two answers race: the first is held inside its send while the second runs.
    const sending = hold();
    const sent: { msg: string; blocks?: unknown[] }[] = [];
    const send = async (message: { msg: string; blocks?: unknown[] }) => {
      sent.push(message);
      if (sent.length === 1) { sending.entered.resolve(undefined); await sending.release.promise; }
      return { id: `card-race-${String(sent.length)}` };
    };
    const one = e.answer(alice, send);
    await sending.entered.promise;
    const two = e.answer(alice, send);
    await settle();
    sending.release.resolve(undefined);
    await Promise.all([one, two]);
    expect(sent.length).toBe(1);
    expect(await e.live()).toEqual([digest(e.linkOf(sent[0]?.blocks ?? []).state)]);
    // Two New link clicks race on that card: the first is held while it puts its link on the card.
    const registrationId = (await pool.query<{ registration_id: string }>(`select registration_id from "${e.schema}".connector_oauth_states limit 1`)).rows[0]?.registration_id ?? "";
    const click = () => e.flow.link({ agentId: "buddy", userId: alice.userId, roomId: `dm-${alice.userId}`, replyId: "card-race-1", registrationId });
    e.holds.card = hold();
    const { entered, release } = e.holds.card;
    const first = click();
    await entered.promise;
    const second = click();
    await settle();
    release.resolve(undefined);
    expect(await Promise.all([first, second])).toEqual([{ outcome: "accepted" }, { outcome: "accepted" }]);
    expect(await e.live()).toEqual([digest(e.linkOf(e.cards.at(-1)?.blocks ?? []).state)]);
  });
});
