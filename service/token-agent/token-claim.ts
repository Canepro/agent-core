import { constants, type KeyObject, privateDecrypt, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { rocketChatToken } from "../consumers/rocketchat-token.ts";
import { registerDerived } from "../secrets/registered.ts";
import { seal } from "../secrets/types.ts";
import { parseJsonObject } from "../seats/answer-parse.ts";
import type { PageReadBudget } from "../seats/read-budget.ts";
import { SEAT_SOURCE_TIMEOUT_MS, SeatTransportError, type SeatTransportExecutor } from "../seats/transport.ts";
import type { Fetch } from "../tools/http.ts";
import type { AgentIds } from "./agent-ids.ts";
import { code, listedSeats, type Seat } from "./claim-listing.ts";
import { noteClaimRefusal } from "./metrics.ts";
import { type HostEntry, parseRegistry, type Registry } from "./model.ts";
import { botAccountRefusal, CLAIMS_PER_CYCLE, type ClaimGate } from "./places.ts";
import type { PresenceStore } from "./state.ts";
import { Refused, tokenFiles } from "./token-file.ts";

// Option B-plus, the engine half (option-b-plus-wire-contract.md, v2), thrown
// away whole once the core team's Agents page hands bot tokens over itself.
// Our fork's page offers each page agent's bot token once, sealed to the
// engine's RSA key. The engine takes each pending claim once, opens it,
// registers the token with the log scanner before anything else, checks that
// the listing, the answer and the sealed payload name the same seat, claim and
// bot, confirms on the workspace (GET /api/v1/me) that the token is that bot's,
// keeps it on disk (token-file.ts), and only then acknowledges it; an
// acknowledgement answered 404 ends the token and its file. A kept token is
// confirmed again after a restart; a newer claim replaces it. A token the
// workspace confirms anew marks its seat present in the presence store
// (state.ts) before it runs, so a seat stopped for a refused token runs on its
// replacement; an unchanged token never does. A bound seat the listing names
// another bot for stops until they agree. A seat the operator's registry binds
// is never claimed; one the page says was claimed with no token here raises
// one alert. A removed agent's file goes once its token's end is confirmed
// (retire.ts), before the page hears of the release (page-source.ts). The
// listing is one page read in the runner's budget (seats/read-budget.ts): a
// 429 pauses it with every head read. Only fixed codes reach the log. Each
// bind, a claim's or a kept token's, records the seat's id and bot in the id
// ledger (agent-ids.ts) before its token file is written or it runs: an id
// used before is `seat-retired`, another bot than the recorded one
// `seat-collision`, and a failed write holds the seat (`agent-id-unrecorded`).

export const TOKEN_CLAIMS_PATH = "/api/experimental/ai-agents.engine.tokenClaims";
export const TOKEN_CLAIM_PATH = "/api/experimental/ai-agents.engine.tokenClaim";
export const TOKEN_ACK_PATH = "/api/experimental/ai-agents.engine.tokenAck";
const MAX_LIST_BYTES = 256 * 1024;

/** The response body up to `maxBytes`, or undefined once it would pass that cap. The rest is cancelled. */
async function readCappedText(response: Response, maxBytes: number): Promise<string | undefined> {
  const body = response.body;
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total).toString("utf8");
}
const MAX_ANSWER_BYTES = 16 * 1024;
const tokenPattern = /^[\x21-\x7e]{16,512}$/;

export interface TokenClaimOptions {
  /** The page's address, as TOKEN_AGENT_PAGE_URL; every call stays on its origin. */
  workspaceUrl: string;
  engineId: string;
  /** The guarded executor that attaches the engine's page bearer (consumers/seat-source.ts seatSourceExecutor). */
  execute: SeatTransportExecutor;
  /** TOKEN_AGENT_CLAIM_PRIVATE_KEY_FILE, loaded (consumers/rocketchat-token.ts sealedPrivateKey). */
  key: KeyObject;
  /** The workspace the bots live on (TOKEN_AGENT_RC_URL), where each token's owner is confirmed. */
  rcUrl: string;
  fetch: Fetch;
  /** TOKEN_AGENT_CLAIMED_TOKENS_DIR: a real directory, not a link, of this process's user, mode 0700. */
  dir: string;
  /** The resolved paths the file registry's agents name as their own token: never swept as a claim's (agent-state.ts). */
  fileTokens?: ReadonlySet<string> | undefined;
  team: string;
  /** Initial host room list for the claim binding. The published page record supplies its own rooms. */
  rooms: readonly string[];
  /** The host's settings, as the registry gives them: each claimed entry is checked against them. */
  host: Registry["host"];
  /** The runner's page read budget, shared with the page source's head and record reads. */
  reads: PageReadBudget;
  log: (line: Record<string, unknown>) => void;
  /** Refuses a claim before it is taken. Absent, every well-formed claim is attempted, as before places had a gate. */
  gate?: ClaimGate | undefined;
  /** Roles a bot account may hold besides `bot`. `admin` is never allowed. Default is `bot` only. */
  allowedRoles?: readonly string[] | undefined;
  /** Records the first successful bind. A failure here does not undo the bind. */
  remember?: ((agentId: string) => Promise<void>) | undefined;
  /** The retirement table. A retired file is not bound again; the file stays until settlement ends the token. */
  retired?: ((agentId: string) => Promise<boolean | "unavailable">) | undefined;
  /** The id ledger (agent-ids.ts). Absent, no bind is recorded, as before single use. */
  ids?: Pick<AgentIds, "admit"> | undefined;
}

/** What the page source asks of the claims each read: the entries bound by a durable token, and the seats renewed now. */
export interface TokenClaims {
  /** `retiring`: seats with an unacknowledged tombstone, whose token file the sweep keeps until `release` removes it. */
  bindings(fileBound: ReadonlySet<string>, signal?: AbortSignal, retiring?: ReadonlySet<string>): Promise<{ entries: HostEntry[]; renewed: ReadonlySet<string> } | undefined>;
  /** Seat ids from the last listing that was read whole, or undefined before one succeeds. */
  listing(): ReadonlySet<string> | undefined;
  /** Whether a handover is still to be acknowledged or a token file to be removed: the next listing goes sooner. */
  pending(): boolean;
  /** Removes a released seat's token file; true once no file of that seat is left. */
  release(seatId: string): Promise<boolean>;
  /** The presence store from now on: each seat bound by a token confirmed anew is marked present there before it runs. */
  restore(store: Pick<PresenceStore, "setTokenState">): Promise<void>;
  /** Updates the claimed room ceiling and refreshes cached bound entries in place without rotating tokens. */
  setRooms(next: readonly string[]): void;
}

/** The registry defaults shared by a token claim and a pre-save check. No token is read here. */
export function claimEntry(seat: Pick<Seat, "seatId" | "botUserId" | "botUsername">, host: Registry["host"], team: string, rooms: readonly string[], tokenFile: string): HostEntry | undefined {
  try {
    return parseRegistry({ host, agents: [{
      agent: { agentId: seat.seatId, userId: seat.botUserId, username: seat.botUsername, ownerUserId: seat.botUserId, status: "draft", tokenState: "present",
        roomScope: { mode: "channels_and_dm", roomIds: [...rooms] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team } },
      tokenFile,
    }] }).agents[0];
  } catch { return undefined; }
}

export function tokenClaims(options: TokenClaimOptions): TokenClaims {
  const files = tokenFiles(options.dir);
  const base = new URL(options.workspaceUrl);
  const { log } = options;
  const call = async (method: "GET" | "POST", path: string, body: object | undefined, max: number) => {
    const url = new URL(`${base.pathname.replace(/\/+$/, "")}${path}`, base.origin);
    const response = await options.execute({
      method, url: url.toString(), redirect: "error", timeoutMs: SEAT_SOURCE_TIMEOUT_MS, maxResponseBytes: max,
      headers: { "x-request-id": randomUUID(), accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: Buffer.from(JSON.stringify(body), "utf8") }),
    });
    if (response.redirected === true || (response.status >= 300 && response.status < 400)) throw new SeatTransportError("redirect-refused");
    if (response.body.byteLength > max) throw new SeatTransportError("answer-too-large");
    return { status: response.status, json: parseJsonObject(response.body), retryAfterSeconds: response.retryAfterSeconds };
  };
  const asRecord = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  /** Whether the workspace says this token is this seat's bot: id and username on `/me`, and an active bot on `users.info`. */
  const confirm = async (entry: HostEntry, token: string): Promise<void> => {
    const { userId, username } = entry.agent;
    const credential = rocketChatToken({ url: options.rcUrl, userId, token: seal(token), fetch: options.fetch });
    const response = await credential.fetch(`${options.rcUrl}/api/v1/me`, { signal: AbortSignal.timeout(SEAT_SOURCE_TIMEOUT_MS) });
    const text = await readCappedText(response, MAX_LIST_BYTES);
    const me = text === undefined ? undefined : parseJsonObject(text);
    if (response.status !== 200 || me?.["_id"] !== userId || me["username"] !== username) throw new Refused("identity-unconfirmed");
    const info = await credential.fetch(`${options.rcUrl}/api/v1/users.info?userId=${encodeURIComponent(userId)}`, { signal: AbortSignal.timeout(SEAT_SOURCE_TIMEOUT_MS) });
    const body = await readCappedText(info, MAX_LIST_BYTES);
    const user = body === undefined ? undefined : asRecord(parseJsonObject(body)?.["user"]);
    const rolesRaw = user?.["roles"];
    const roles = Array.isArray(rolesRaw) && rolesRaw.every((role): role is string => typeof role === "string") ? rolesRaw : undefined;
    if (info.status !== 200 || botAccountRefusal({ active: user?.["active"] === true, roles }, options.allowedRoles ?? ["bot"]) !== undefined) throw new Refused("agent-not-bot");
  };
  // The seats bound by a token on disk, each with the identity it was first bound with; claims handled; alerts raised.
  let activeRooms: readonly string[] = [...options.rooms];
  const bound = new Map<string, HostEntry>();
  const handled = new Set<string>();
  const unacked = new Map<string, string>();
  const alerted = new Map<string, string>();
  // The last line each seat logged outside a claim: the page is read again and again, and each new line is logged once.
  const noted = new Map<string, string>();
  let rateNoted = false;
  let storeNoted = false;
  // Seats bound by a token confirmed anew, still to be marked present (state.ts); files a 404 left to remove.
  const fresh = new Set<string>();
  const stale = new Set<string>();
  // Seats whose claim wrote a token and failed before it bound, and every token on disk at start: the file goes once the
  // page stops listing the seat and nothing bound it.
  const written = new Set<string>(files.kept.filter((seatId) => options.fileTokens?.has(resolve(files.file(seatId))) !== true));
  const releasing = new Map<string, Promise<boolean>>();
  let state: Pick<PresenceStore, "setTokenState"> | undefined;
  let listFailure: string | undefined;
  let listedIds: ReadonlySet<string> | undefined;
  const note = (seatId: string, line: Record<string, unknown>): void => {
    const key = JSON.stringify(line);
    if (noted.get(seatId) !== key) {
      log(line);
      if (line["event"] === "token-claim-refused" && typeof line["reason"] === "string") noteClaimRefusal(line["reason"]);
    }
    noted.set(seatId, key);
  };
  const remove = async (seatId: string): Promise<boolean> => {
    try { await files.remove(seatId); return true; } catch (error) {
      log({ event: "token-claim-failed", seatId, step: "remove", reason: code(error) });
      return false;
    }
  };
  const entry = (seat: Seat) => claimEntry(seat, options.host, options.team, activeRooms, files.file(seat.seatId));
  /** The page's word on a kept token: acknowledged, to be tried again next read, or ended (404), when its file goes. */
  const ack = async (seatId: string, claimId: string): Promise<"acked" | "retry" | "ended"> => {
    try {
      const answer = await call("POST", TOKEN_ACK_PATH, { seatId, claimId }, MAX_ANSWER_BYTES);
      if (answer.status === 200 && answer.json?.["success"] === true) {
        unacked.delete(seatId);
        await files.removeAck(seatId);
        log({ event: "token-claim-bound", seatId });
        return "acked";
      }
      // A 429 is this acknowledgement's own wait. It does not pause head reads, whose pause can outlast the claim.
      if (answer.status === 429) { log({ event: "token-claim-failed", seatId, step: "ack", reason: "http-429" }); return "retry"; }
      if (answer.status !== 404) { log({ event: "token-claim-failed", seatId, step: "ack", reason: `http-${String(answer.status)}` }); return "retry"; }
    } catch (error) { log({ event: "token-claim-failed", seatId, step: "ack", reason: code(error) }); return "retry"; }
    // The claim expired before its acknowledgement: the page has ended that token. Its file goes, tried again each read until it does.
    unacked.delete(seatId);
    bound.delete(seatId);
    log({ event: "token-claim-refused", seatId, reason: "claim-not-found" });
    noteClaimRefusal("claim-not-found");
    stale.add(seatId);
    if (await remove(seatId)) stale.delete(seatId);
    return "ended";
  };
  /** The token a claim hands over: opened, registered at once, then checked field by field against the listing. */
  const unseal = (seat: Seat & { claimId: string }, json: Record<string, unknown> | undefined): string => {
    const sealed = json?.["sealedPayload"];
    if (typeof sealed !== "string") throw new Refused("answer-invalid");
    let inner: Record<string, unknown> | undefined;
    try { inner = parseJsonObject(privateDecrypt({ key: options.key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(sealed, "base64"))); }
    catch { throw new Refused("decrypt-failed"); }
    const token = inner?.["token"];
    if (typeof token === "string") registerDerived(`token-agent:${seat.seatId}`, token);
    // The listing's own fields, which a bound seat's binding already matched (bindings): the answer and the payload must repeat each.
    const fields = { seatId: seat.seatId, claimId: seat.claimId, botUserId: seat.botUserId, botUsername: seat.botUsername };
    if (typeof token !== "string" || !tokenPattern.test(token)) throw new Refused("payload-invalid");
    if (Object.entries(fields).some(([name, value]) => inner?.[name] !== value || json?.[name] !== value)) throw new Refused("identity-mismatch");
    return token;
  };
  /** Records the bind in the id ledger before anything is written: refused for a used id or another bot, held on a failed write. */
  const record = async (seatId: string, botUserId: string): Promise<void> => {
    const verdict = await options.ids?.admit(seatId, "page", botUserId);
    if (verdict === "unavailable") throw new Error("agent-id-unrecorded");
    if (verdict === "seat-collision") throw new Refused("seat-collision");
    if (verdict === "agent-id-retired") throw new Refused("seat-retired");
  };
  /** Takes one pending claim: confirmed, durable and read back before its acknowledgement; true once it binds the seat. */
  const claim = async (seat: Seat & { claimId: string }, known: HostEntry): Promise<boolean> => {
    const { seatId, claimId } = seat;
    let step = "claim";
    try {
      const answer = await call("POST", TOKEN_CLAIM_PATH, { seatId, claimId }, MAX_ANSWER_BYTES);
      // Not processed: try the same claim again next cycle. Every other outcome consumed it.
      if (answer.status === 429) {
        if (!rateNoted) {
          log({ event: "token-claim-failed", step: "claim", reason: "claim-rate-limited" });
          noteClaimRefusal("claim-rate-limited");
        }
        rateNoted = true;
        return false;
      }
      handled.add(claimId);
      if (answer.status === 409) throw new Refused("claim-already-consumed");
      if (answer.status === 404) throw new Refused("claim-not-found");
      if (answer.status !== 200 || answer.json?.["success"] !== true) throw new Refused(answer.status === 200 ? "answer-invalid" : `http-${String(answer.status)}`);
      const token = unseal(seat, answer.json);
      step = "confirm";
      await confirm(known, token);
      // Before the file: a claim the ledger refuses never overwrites the token file of the claim that bound the seat.
      step = "ledger";
      await record(seatId, known.agent.userId);
      // Never acknowledged if this fails: the page ends the token once its claim expires.
      step = "write";
      await files.write(seatId, token);
      await files.writeAck(seatId, claimId);
    } catch (error) {
      handled.add(claimId);
      if (step === "write") written.add(seatId);
      if (error instanceof Refused && (error.message === "agent-not-bot" || error.message === "seat-collision" || error.message === "seat-retired")) options.gate?.refuse(seatId, error.message, claimId);
      if (error instanceof Refused) {
        log({ event: "token-claim-refused", seatId, reason: error.message });
        noteClaimRefusal(error.message);
      } else {
        log({ event: "token-claim-failed", seatId, step, reason: code(error) });
      }
      return false;
    }
    stale.delete(seatId);
    unacked.set(seatId, claimId);
    // An acknowledgement that failed is tried again next read; one the page says ended never binds the seat.
    if (await ack(seatId, claimId) === "ended") return false;
    bound.set(seatId, known);
    fresh.add(seatId);
    await options.remember?.(seatId).catch(() => undefined);
    return true;
  };
  /** A token kept from before a restart: confirmed as this seat's bot again, then used as it is, never claimed again. */
  const reuse = async (seat: Seat, known: HostEntry): Promise<void> => {
    let step = "read";
    try {
      const retired = await options.retired?.(seat.seatId);
      if (retired === "unavailable") {
        if (!storeNoted) {
          log({ event: "token-claim-refused", reason: "retired-store-unavailable" });
          noteClaimRefusal("retired-store-unavailable");
        }
        storeNoted = true;
        return;
      }
      if (retired === true) {
        note(seat.seatId, { event: "token-claim-refused", seatId: seat.seatId, reason: "seat-retired" });
        return;
      }
      const token = await files.read(seat.seatId);
      const pending = await files.readAck(seat.seatId);
      if (pending !== undefined) await ack(seat.seatId, pending);
      step = "confirm";
      await confirm(known, token);
      step = "ledger";
      await record(seat.seatId, known.agent.userId);
      // Every bind asks the operator's ceiling (places.ts): a kept token waits, file and all, while no place is free.
      if (options.gate?.hold(seat.seatId) === false) throw new Refused("capacity-full");
      bound.set(seat.seatId, known);
      fresh.add(seat.seatId);
      noted.delete(seat.seatId);
      await options.remember?.(seat.seatId).catch(() => undefined);
    } catch (error) {
      const line = error instanceof Refused ? { event: "token-claim-refused", seatId: seat.seatId, reason: error.message } : { event: "token-claim-failed", seatId: seat.seatId, step, reason: code(error) };
      // No file is the ordinary state of a seat not handed a token yet.
      if (line.reason !== "ENOENT") note(seat.seatId, line);
    }
  };
  /** One alert when the page says a token was taken that this engine does not hold, and again only after it clears. */
  const check = (seat: Seat): void => {
    const unexpected = (seat.mintState === "claimed" || seat.mintState === "acked") && !bound.has(seat.seatId) && !unacked.has(seat.seatId);
    if (unexpected && alerted.get(seat.seatId) !== seat.mintState) log({ event: "token-agent-claim-unexpected-state", seatId: seat.seatId, mintState: seat.mintState });
    if (unexpected) alerted.set(seat.seatId, String(seat.mintState));
    else alerted.delete(seat.seatId);
  };

  return {
    async bindings(fileBound, signal, retiring = new Set()) {
      // Acknowledgements go even while head reads are paused: that pause can outlast the claim.
      for (const [seatId, claimId] of unacked) await ack(seatId, claimId);
      let listed: Seat[] | undefined;
      try {
        if (!await options.reads.acquire("claims", signal)) return undefined;
        const answer = await call("GET", TOKEN_CLAIMS_PATH, undefined, MAX_LIST_BYTES);
        // A 429 pauses every page read (read-budget.ts logs it once); the seats bound now stay as they are.
        if (answer.status === 429) { options.reads.paused("claims", answer.retryAfterSeconds); return undefined; }
        options.reads.answered();
        listed = answer.status === 200 ? listedSeats(answer.json, options.engineId) : undefined;
        if (listed === undefined) throw new SeatTransportError(answer.status === 200 ? "answer-invalid" : `http-${String(answer.status)}`);
        listedIds = new Set(listed.map((seat) => seat.seatId));
        listFailure = undefined;
      } catch (error) {
        // Logged once per new reason: the page is read again and again.
        const reason = code(error);
        if (reason !== listFailure) log({ event: "token-claim-failed", step: "list", reason });
        listFailure = reason;
        return undefined;
      }
      for (const seatId of stale) if (await remove(seatId)) stale.delete(seatId);
      for (const seatId of written) {
        if (bound.has(seatId)) written.delete(seatId);
        else if (!listedIds.has(seatId) && !fileBound.has(seatId) && !retiring.has(seatId) && await remove(seatId)) { written.delete(seatId); log({ event: "token-claim-removed", seatId }); }
      }
      const liveClaims = new Set(listed.flatMap((seat) => seat.claimId === null ? [] : [seat.claimId]));
      for (const claimId of handled) if (!liveClaims.has(claimId)) handled.delete(claimId);
      options.gate?.pruneRefusals(liveClaims);
      rateNoted = false;
      const renewed = new Set<string>();
      const disputed = new Set<string>();
      // Seats a claim bound in this cycle: the bot each was bound with is the one the ledger now holds for it.
      const boundNow = new Set<string>();
      let taken = 0;
      let addedRows = 0;
      for (const seat of listed) {
        if (fileBound.has(seat.seatId)) continue;
        // A file agent's own token file is never a page claim's to write.
        if (options.fileTokens?.has(resolve(files.file(seat.seatId))) === true) { note(seat.seatId, { event: "token-claim-refused", seatId: seat.seatId, reason: "seat-collision" }); continue; }
        const held = bound.get(seat.seatId);
        if (held !== undefined && (held.agent.userId !== seat.botUserId || held.agent.username !== seat.botUsername)) {
          // A second claim this cycle for a seat a claim just bound names another bot: it collides, and the bind stands.
          if (boundNow.has(seat.seatId) && seat.claimId !== null) {
            options.gate?.refuse(seat.seatId, "seat-collision", seat.claimId);
            note(seat.seatId, { event: "token-claim-refused", seatId: seat.seatId, reason: "seat-collision" });
            continue;
          }
          disputed.add(seat.seatId);
          note(seat.seatId, { event: "token-claim-refused", seatId: seat.seatId, reason: "listing-mismatch" });
          continue;
        }
        if (held !== undefined) noted.delete(seat.seatId);
        const known = held ?? entry(seat);
        if (known === undefined) continue;
        // A new token for the seat replaces the one on disk; a claim that fails leaves the one on disk as it was.
        if (seat.claimId !== null && !handled.has(seat.claimId) && taken < CLAIMS_PER_CYCLE) {
          const refusal = await options.gate?.decide({ ...seat, claimId: seat.claimId }, addedRows);
          if (refusal !== undefined) {
            if (refusal === "retired-store-unavailable") {
              if (!storeNoted) {
                log({ event: "token-claim-refused", reason: "retired-store-unavailable" });
                noteClaimRefusal("retired-store-unavailable");
              }
              storeNoted = true;
            } else {
              storeNoted = false;
              note(seat.seatId, { event: "token-claim-refused", seatId: seat.seatId, reason: refusal });
            }
          } else {
            storeNoted = false;
            taken += 1;
            const addsRow = held === undefined && (options.gate?.addsRow(seat.seatId) ?? true);
            if (await claim({ ...seat, claimId: seat.claimId }, known)) {
              boundNow.add(seat.seatId);
              if (addsRow) addedRows += 1;
              if (held !== undefined) renewed.add(seat.seatId);
            } else {
              // A claim that bound nothing gives its place back at once; recovering its written token asks for its own.
              options.gate?.release(seat.seatId);
            }
          }
        }
        if (!bound.has(seat.seatId) && !stale.has(seat.seatId)) {
          await reuse(seat, known);
          // Recovery binds as a claim does, in this cycle: a later row naming another bot collides with it.
          if (bound.has(seat.seatId)) {
            boundNow.add(seat.seatId);
            if (held === undefined && (options.gate?.addsRow(seat.seatId) ?? true)) addedRows += 1;
          }
        }
        check(seat);
      }
      // A token confirmed anew lifts any needs-token left by a prior presence through the host's fenced store.
      // A write that fails holds the seat stopped for a read and is tried again.
      for (const seatId of fresh) {
        if (!bound.has(seatId)) fresh.delete(seatId);
        else if (state !== undefined) {
          try { await state.setTokenState(seatId, "present"); fresh.delete(seatId); } catch (error) {
            renewed.add(seatId);
            note(seatId, { event: "token-claim-failed", seatId, step: "state", reason: code(error) });
          }
        }
      }
      // Only seats the page lists now, naming the bot each was bound with: one it no longer lists stops, and its token is the page's to end.
      const entries = [...new Set(listed.map((seat) => seat.seatId))].flatMap((seatId) => { const one = bound.get(seatId); return one === undefined || fileBound.has(seatId) || disputed.has(seatId) ? [] : [one]; });
      return { entries, renewed };
    },
    listing: () => listedIds,
    pending: () => unacked.size > 0 || stale.size > 0,
    // One removal per seat at a time: asked again while it runs, the caller shares its answer.
    release(seatId) {
      const run = releasing.get(seatId) ?? (async () => {
        if (!bound.has(seatId) && !written.has(seatId)) return true;
        if (!await remove(seatId)) return false;
        bound.delete(seatId);
        written.delete(seatId);
        unacked.delete(seatId);
        log({ event: "token-claim-removed", seatId });
        return true;
      })().finally(() => { releasing.delete(seatId); });
      releasing.set(seatId, run);
      return run;
    },
    async restore(store) {
      state = store;
      for (const seatId of fresh) if (bound.has(seatId)) await store.setTokenState(seatId, "present");
      fresh.clear();
    },
    setRooms(next) {
      activeRooms = [...next];
      for (const [seatId, held] of bound) {
        bound.set(seatId, { ...held, agent: { ...held.agent, roomScope: { ...held.agent.roomScope, roomIds: [...activeRooms] } } });
      }
    },
  };
}
