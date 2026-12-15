import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IHttp, IHttpResponse, IModify, IPersistence, IRead } from "@rocket.chat/apps-engine/definition/accessors";
import { RocketChatAssociationModel, RocketChatAssociationRecord } from "@rocket.chat/apps-engine/definition/metadata/RocketChatAssociations";
import type { IBotUser } from "@rocket.chat/apps-engine/definition/users/IBotUser";

// ADR 0087 section 1: on a stock Rocket.Chat server the relay makes an agent's bot account and mints its personal access
// token itself, so creating an agent is one form. It is opt-in: it runs only once an administrator pastes a provisioning
// account's token into this app's settings, and removing this module and those two settings removes it whole.
//
// Every attempt is its own record in the app's storage, keyed by the agent ID and the attempt's id, and only that
// attempt writes or removes it. Only the request that made a bot ever deletes it, and only on the engine's own
// "agent-not-found". Recovery only reports: a later create drops a stopped attempt's record once the engine confirms
// the agent holds that exact bot or Rocket.Chat answers that the account no longer exists, and otherwise names the
// account for an administrator. It changes nothing on the server. The provisioning token and the bot's one-time password stay in this
// module: neither reaches a view, a log line or the engine. The minted bot token leaves only to the caller, which seals
// it to the engine.

export const provisioningSettingIds = { userId: "provisioning_user_id", token: "provisioning_token" } as const;

/** Rocket.Chat ids are 17 characters today; accept any short id-shaped value and any printable token. */
const userIdShape = /^[A-Za-z0-9_-]{1,64}$/;
const tokenShape = /^[\x21-\x7e]{20,512}$/;
const siteShape = /^https?:\/\/[^\s?#@]+$/;
const timeoutMs = 10_000;
/** An attempt younger than this is still running somewhere; an older one stopped and is reconciled. */
export const attemptLeaseMs = 5 * 60_000;

export interface Provisioner { readonly site: string; readonly userId: string; readonly token: string }

/** The provisioning credential and the server's own address, or undefined when automatic creation is not set up. */
export async function provisioner(read: IRead): Promise<Provisioner | undefined> {
  const environment = read.getEnvironmentReader();
  const settings = environment.getSettings();
  const [userId, token] = (await Promise.all([settings.getValueById(provisioningSettingIds.userId), settings.getValueById(provisioningSettingIds.token)]))
    .map((value: unknown) => typeof value === "string" ? value.trim() : "");
  if (!userId || !token || !userIdShape.test(userId) || !tokenShape.test(token)) return undefined;
  let site: unknown;
  try { site = await environment.getServerSettings().getValueById("Site_Url"); } catch { return undefined; }
  if (typeof site !== "string" || !siteShape.test(site.trim())) return undefined;
  return { site: site.trim().replace(/\/+$/, ""), userId, token };
}

/**
 * Rocket.Chat's Apps HTTP bridge writes each outbound request's headers and body to the server log at Log level 2
 * (debug), and its redaction does not reach them. No stock route keeps the credentials out of that line, so provisioning
 * runs only while the level is below 2, read from the server on each create.
 */
async function debugLogging(read: IRead): Promise<boolean> {
  try {
    const level: unknown = await read.getEnvironmentReader().getServerSettings().getValueById("Log_Level");
    return String(level) === "2";
  } catch { return true; }
}

/** Why a bot could not be made, as a fixed code the form turns into one sentence. */
export type ProvisionRefusal = "name-taken" | "in-progress" | "debug-logging" | "provisioning-refused" | "provisioning-failed";
/** What became of a bot whose create did not land: removed, signed out, or kept for an administrator. */
export type Discarded = "deleted" | "deactivated" | "kept";
export type Provisioned =
  | { ok: true; botUserId: string; token: string; attempt: string; rotated: boolean }
  | { ok: false; refusal: ProvisionRefusal; discarded?: Discarded };

/** What the engine says about an agent ID: an authoritative absence, the agent (and its bot when known), or no clear answer. */
export type EngineState = { state: "absent" } | { state: "present"; botUserId?: string } | { state: "unknown" };

export interface Provisioning {
  read: IRead; modify: IModify; http: IHttp; persistence: IPersistence; p: Provisioner;
  engine: (agentId: string) => Promise<EngineState>;
  /** One fixed line for the app's log, never a value. */
  warn: (line: string) => void;
}

interface Attempt { agentId: string; attempt: string; startedAt: number; botUserId?: string }

const allAttempts = new RocketChatAssociationRecord(RocketChatAssociationModel.MISC, "agent-core-provisioning");
const agentAttempts = (agentId: string) => new RocketChatAssociationRecord(RocketChatAssociationModel.MISC, `agent-core-provisioning:${agentId}`);
const oneAttempt = (agentId: string, attempt: string) =>
  new RocketChatAssociationRecord(RocketChatAssociationModel.MISC, `agent-core-provisioning:${agentId}:${attempt}`);

const isAttempt = (value: unknown): value is Attempt => {
  const row = value as Partial<Attempt> | null;
  return typeof row === "object" && row !== null && typeof row.agentId === "string" && typeof row.attempt === "string" && typeof row.startedAt === "number"
    && (row.botUserId === undefined || typeof row.botUserId === "string");
};

async function attemptsFor(read: IRead, agentId?: string): Promise<Attempt[] | undefined> {
  try {
    const rows = await read.getPersistenceReader().readByAssociation(agentId === undefined ? allAttempts : agentAttempts(agentId));
    return rows.filter(isAttempt);
  } catch { return undefined; }
}

// Each attempt writes and removes only its own record, so no attempt can overwrite or remove another's, and Apps-Engine
// storage needs no compare-and-swap here.

async function record({ persistence }: Provisioning, row: Attempt): Promise<boolean> {
  try {
    const saved: unknown = await persistence.updateByAssociations([allAttempts, agentAttempts(row.agentId), oneAttempt(row.agentId, row.attempt)], row, true);
    // An existing row returns the empty string. A denied bridge write can return nothing.
    return typeof saved === "string";
  } catch { return false; }
}

async function forget({ persistence }: Provisioning, agentId: string, attempt: string): Promise<void> {
  try { await persistence.removeByAssociation(oneAttempt(agentId, attempt)); } catch { /* the record stays, and only names an account */ }
}

type Body = Record<string, unknown>;

async function call(http: IHttp, url: string, headers: Record<string, string>, body: Body): Promise<{ status: number; body: Body }> {
  let response: IHttpResponse;
  try {
    response = await http.post(url, { headers: { "content-type": "application/json", ...headers }, content: JSON.stringify(body), timeout: timeoutMs });
  } catch { return { status: 0, body: {} }; }
  let parsed: unknown;
  try { parsed = typeof response.content === "string" && response.content !== "" ? JSON.parse(response.content) : {}; } catch { parsed = {}; }
  return { status: response.statusCode, body: typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Body : {} };
}

const asAdmin = (p: Provisioner) => ({ "X-User-Id": p.userId, "X-Auth-Token": p.token });
const ok = (answer: { status: number; body: Body }) => answer.status === 200 && answer.body["success"] !== false;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * A password that meets Rocket.Chat's default policy (14 or more characters with a lowercase letter, an uppercase
 * letter, a digit and a symbol, and no character three times in a row) and that nobody ever sees.
 */
function onePassword(): string {
  for (;;) {
    const value = `${randomBytes(32).toString("base64url")}-aZ7`;
    if (!/(.)\1\1/.test(value)) return value;
  }
}

type BotRow = { id?: string; type?: unknown; appId?: unknown } | undefined;

/** A bot account this app made with that username; undefined when absent or someone else's. */
async function appBot(read: IRead, username: string): Promise<string | undefined> {
  try {
    const users = read.getUserReader();
    const appId = (await users.getAppUser())?.appId;
    const user = await users.getByUsername(username) as BotRow;
    return appId !== undefined && user?.id && user.appId === appId && String(user.type) === "bot" ? user.id : undefined;
  } catch { return undefined; }
}

/** Sets a new bot's roles back to `bot` alone once it has minted its token. */
const closeRoles = (env: Provisioning, botUserId: string) =>
  call(env.http, `${env.p.site}/api/v1/users.update`, asAdmin(env.p), { userId: botUserId, data: { roles: ["bot"] } });

/**
 * Looks at attempts older than the lease, which may have stopped or may still be running on a slow server. It changes
 * nothing on the server: it only reads the engine and Rocket.Chat's users. It drops a record when the engine confirms the
 * agent holds that attempt's exact bot, or when Rocket.Chat answers that the account does not exist (an administrator
 * removed it), since dropping a record destroys nothing. An unclear engine answer or any failed users read keeps it.
 */
async function reconcile(env: Provisioning, now: number): Promise<void> {
  for (const row of await attemptsFor(env.read) ?? []) {
    if (now - row.startedAt < attemptLeaseMs) continue;
    if (row.botUserId !== undefined) {
      const engine = await env.engine(row.agentId);
      if (engine.state === "present" && engine.botUserId === row.botUserId) { await forget(env, row.agentId, row.attempt); continue; }
    }
    if (await accountGone(env, row)) await forget(env, row.agentId, row.attempt);
  }
}

/** An empty Apps-Engine lookup can also mean user.read was denied. Only an explicit server reply clears the warning. */
async function accountGone({ read, http, p }: Provisioning, row: Attempt): Promise<boolean> {
  try {
    const users = read.getUserReader();
    const user: unknown = row.botUserId === undefined ? await users.getByUsername(row.agentId) : await users.getById(row.botUserId);
    if (user !== undefined && user !== null) return false;
    const query = row.botUserId === undefined ? `username=${encodeURIComponent(row.agentId)}` : `userId=${encodeURIComponent(row.botUserId)}`;
    const reply = await http.get(`${p.site}/api/v1/users.info?${query}`, { headers: asAdmin(p), timeout: timeoutMs });
    if (reply.statusCode !== 400 || typeof reply.content !== "string") return false;
    const body = JSON.parse(reply.content) as Body;
    return body["success"] === false && body["error"] === "User not found.";
  } catch { return false; }
}

/** The accounts of attempts older than the lease, for the form to name. Reads only. */
export async function leftoverBots(read: IRead): Promise<string[]> {
  const now = Date.now();
  return [...new Set((await attemptsFor(read) ?? []).filter((row) => now - row.startedAt >= attemptLeaseMs).map((row) => row.agentId))].sort();
}

/**
 * Makes the bot `username` (the agent ID) and mints its token, under a fresh attempt record. Never takes over an
 * account that already exists: Rocket.Chat's unique usernames make two creates of one name race to a single winner.
 * A failure after the bot exists settles it the way a refused engine create does.
 */
export async function provisionBot(env: Provisioning, bot: { username: string; name: string }): Promise<Provisioned> {
  const { read, modify, http, p } = env;
  if (await debugLogging(read)) return { ok: false, refusal: "debug-logging" };
  const now = Date.now();
  await reconcile(env, now);
  const existing = await attemptsFor(read, bot.username);
  if (existing === undefined) return { ok: false, refusal: "provisioning-failed" };
  // A younger record is a create still running; an older one names a leftover account, so the name moves on.
  if (existing.length > 0) return { ok: false, refusal: existing.some((row) => now - row.startedAt < attemptLeaseMs) ? "in-progress" : "name-taken" };
  try {
    // Typed as always found, but undefined for a free username.
    const holder: unknown = await read.getUserReader().getByUsername(bot.username);
    if (holder) return { ok: false, refusal: "name-taken" };
  } catch { return { ok: false, refusal: "provisioning-failed" }; }
  const mine: Attempt = { agentId: bot.username, attempt: randomUUID(), startedAt: now };
  if (!await record(env, mine)) return { ok: false, refusal: "provisioning-failed" };
  let botUserId: string;
  try {
    const appId = (await read.getUserReader().getAppUser())?.appId;
    const creator = modify.getCreator();
    // `UserType.BOT` written out: the app bundle imports only types from Apps-Engine's user definitions.
    const data = { username: bot.username, name: bot.name, roles: ["bot"], isEnabled: true, type: "bot", ...(appId === undefined ? {} : { appId }) };
    const created: unknown = await creator.finish(creator.startBotUser(data as unknown as Partial<IBotUser>));
    // The bridge stringifies the result even when user.write was denied.
    if (typeof created !== "string" || created === "null" || created === "undefined" || !userIdShape.test(created)) {
      await forget(env, bot.username, mine.attempt);
      return { ok: false, refusal: "provisioning-failed" };
    }
    botUserId = created;
  } catch {
    // Another create of the same name won the username; only this attempt's own record goes.
    await forget(env, bot.username, mine.attempt);
    return { ok: false, refusal: await appBot(read, bot.username) ? "in-progress" : "provisioning-failed" };
  }
  const failed = async (refusal: ProvisionRefusal = "provisioning-failed"): Promise<Provisioned> => {
    // The engine was never asked to create this agent, so an answer naming this bot cannot come back; keep it if one did.
    const outcome = await settle(env, bot.username, mine.attempt, botUserId, false);
    return { ok: false, refusal, discarded: outcome === "committed" ? "kept" : outcome };
  };
  if (!await record(env, { ...mine, botUserId })) return failed();
  const password = onePassword();
  // Setting a password signs out every token the account held. `user` lets the bot mint its own token.
  const opened = await call(http, `${p.site}/api/v1/users.update`, asAdmin(p), { userId: botUserId, data: { password, roles: ["bot", "user"] } });
  if (opened.status === 401 || opened.status === 403) return failed("provisioning-refused");
  if (!ok(opened)) return failed();
  const login = await call(http, `${p.site}/api/v1/login`, {}, { user: bot.username, password });
  const session = login.body["data"] as Body | undefined;
  const sessionToken = typeof session?.["authToken"] === "string" ? session["authToken"] : undefined;
  if (!ok(login) || session?.["userId"] !== botUserId || !sessionToken) return failed();
  const asBot = { "X-User-Id": botUserId, "X-Auth-Token": sessionToken };
  // The password answers the two-factor check: Rocket.Chat compares the SHA-256 of the password it was given.
  const minted = await call(http, `${p.site}/api/v1/users.generatePersonalAccessToken`,
    { ...asBot, "x-2fa-code": sha256(password), "x-2fa-method": "password" }, { tokenName: "agent-core", bypassTwoFactor: true });
  await call(http, `${p.site}/api/v1/logout`, asBot, {});
  const token = minted.body["token"];
  if (!ok(minted) || typeof token !== "string" || !tokenShape.test(token)) return failed();
  // Signed in with its new token, the bot replaces its password with one nobody keeps, and Rocket.Chat removes every
  // sign-in but the token that asked. A refusal (password changes turned off, a policy) leaves the first password:
  // random, never stored, and void once the bot is deactivated. It is logged as a fixed line and shown to the admin.
  const rotated = ok(await call(http, `${p.site}/api/v1/users.updateOwnBasicInfo`, { "X-User-Id": botUserId, "X-Auth-Token": token },
    { data: { currentPassword: sha256(password), newPassword: onePassword() } }));
  if (!rotated) env.warn("token-relay: bot-password-not-rotated");
  // The engine refuses a bot that keeps `user`.
  const closed = await closeRoles(env, botUserId);
  if (!ok(closed)) return failed();
  return { ok: true, botUserId, token, attempt: mine.attempt, rotated };
}

/**
 * Settles an attempt in the request that made its bot. `created` is the engine's own success answer; otherwise the
 * engine is asked again. The bot is deleted (or, failing that, deactivated) only on the engine's own "agent-not-found";
 * an agent holding this bot commits the attempt; anything else, including an agent whose bot is unknown or another
 * one, keeps the bot and its record for an administrator.
 */
export async function settle(env: Provisioning, agentId: string, attempt: string, botUserId: string, created: boolean): Promise<"committed" | Discarded> {
  const engine: EngineState = created ? { state: "present", botUserId } : await env.engine(agentId);
  if (engine.state === "present" && engine.botUserId === botUserId) {
    await forget(env, agentId, attempt);
    return "committed";
  }
  if (engine.state !== "absent") return "kept";
  const discarded = await discardBot(env, botUserId);
  if (discarded !== "kept") await forget(env, agentId, attempt);
  return discarded;
}

/**
 * Removes a bot its own request made. Deleting needs the provisioning token; without it, deactivating signs out every
 * token the bot holds. Never the Apps-Engine call that removes every bot this app made.
 */
async function discardBot({ modify, http, p }: Provisioning, botUserId: string): Promise<Discarded> {
  const result = await call(http, `${p.site}/api/v1/users.delete`, asAdmin(p), { userId: botUserId, confirmRelinquish: true });
  if (result.status === 200 && result.body["success"] === true) return "deleted";
  try {
    const deactivated: unknown = await modify.getUpdater().getUserUpdater().deactivate(botUserId, true);
    return deactivated === true ? "deactivated" : "kept";
  } catch { return "kept"; }
}
