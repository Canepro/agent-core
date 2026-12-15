import { generateKeyPairSync, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { sealedFile, sealedPrivateKey } from "../consumers/rocketchat-token.ts";
import { createPageReadBudget } from "../seats/read-budget.ts";
import type { SeatTransportRequest } from "../seats/transport.ts";
import { reveal } from "../secrets/reveal.ts";
import { ownDatabase, ownPool } from "../test/own-database.ts";
import { fakeTokenPage } from "../test/token-agent.ts";
import { agentIds } from "./agent-ids.ts";
import { agentState } from "./agent-state.ts";
import { createEngineMetrics, releaseEngineMetrics, useEngineMetrics } from "./metrics.ts";
import { parseRegistry } from "./model.ts";
import { postgresPlaceStore } from "./place-store.ts";
import { createClaimGate, placeAdmission } from "./places.ts";
import { tokenClaims } from "./token-claim.ts";
import { tokenFiles } from "./token-file.ts";

// The engine half of the page's token handover (token-claim.ts) against wire
// contract v2's three routes, on a real directory with a real RSA key pair:
// what is on disk when the page hears the acknowledgement, what an engine
// restart reads, and what a refused claim, a foreign payload or a failed
// write leaves behind. All ids, keys and tokens are synthetic.

const engineId = "engine-synthetic-1";
const bot = { id: "bot-delta-1", username: "delta-bot", token: "synthetic-delta-token-0123456789" };
const pair = generateKeyPairSync("rsa", { modulusLength: 3072 });
const dirs: string[] = [];
afterEach(() => {
  releaseEngineMetrics();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => { const dir = mkdtempSync(join(tmpdir(), "token-claims-")); dirs.push(dir); return dir; };
// The engine's key as main.ts loads it: a 0600 PKCS#8 PEM file.
const keyDir = scratch();
writeFileSync(join(keyDir, "claim.pem"), pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
const key = sealedPrivateKey(join(keyDir, "claim.pem"), "token-agent-claim-key");
// The id ledger's cases run on the Postgres AGENT_CORE_TEST_DATABASE_URL names; the rest need none.
const claimsPool = ownPool(ownDatabase("token_claims"));

/** The workspace's GET /api/v1/me: the bot whose current token is sent, or 401; each call kept. */
function workspace(bots = [bot]) {
  const tokens = new Map(bots.map((one) => [one.id, one.token]));
  const me: string[] = [];
  const fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const url = input instanceof Request ? input.url : input.toString();
    me.push(url);
    const userId = headers.get("X-User-Id") ?? "";
    const username = bots.find((one) => one.id === userId)?.username;
    const authed = tokens.get(userId) === headers.get("X-Auth-Token");
    if (!authed) return Promise.resolve(Response.json({ status: "error" }, { status: 401 }));
    if (url.includes("/api/v1/users.info")) return Promise.resolve(Response.json({ success: true, user: { _id: userId, username, active: true, roles: ["bot"] } }));
    return Promise.resolve(Response.json({ _id: userId, username, success: true }));
  };
  return { tokens, me, fetch };
}

function claimsFor(page: ReturnType<typeof fakeTokenPage>, rc: ReturnType<typeof workspace>, dir = scratch(), fileTokens?: ReadonlySet<string>) {
  const logs: Record<string, unknown>[] = [];
  const execute = (req: SeatTransportRequest) => Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) });
  const claims = tokenClaims({ workspaceUrl: "https://page.invalid", engineId, execute, key, rcUrl: "https://rc.invalid", fetch: rc.fetch, dir, team: "token-test", rooms: ["chan-listed"], host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }), fileTokens, log: (line) => { logs.push(line); } });
  return { claims, logs, dir, file: join(dir, "delta.token") };
}

it("keeps a handed-over token as 0600, confirmed as the seat's bot, before acknowledging it, and confirms it again after a restart without a new claim", async () => {
  const page = fakeTokenPage(engineId, pair.publicKey);
  const rc = workspace();
  page.mint("delta", bot);
  const first = claimsFor(page, rc);
  // What is on disk at the moment the page hears the acknowledgement.
  const atAck: { mode: number; text: string }[] = [];
  page.hooks.beforeAck = () => { atAck.push({ mode: statSync(first.file).mode & 0o777, text: readFileSync(first.file, "utf8") }); };
  const bound = await first.claims.bindings(new Set());
  expect(page.calls).toEqual(["tokenClaims", "tokenClaim", "tokenAck"]);
  expect(rc.me).toEqual(["https://rc.invalid/api/v1/me", "https://rc.invalid/api/v1/users.info?userId=bot-delta-1"]);
  expect(atAck).toEqual([{ mode: 0o600, text: `${bot.token}\n` }]);
  expect(readdirSync(first.dir)).toEqual(["delta.token"]);
  expect(bound?.entries.map((entry) => [entry.agent.agentId, entry.agent.userId, entry.agent.username, entry.tokenFile, entry.agent.roomScope.roomIds])).toEqual([["delta", bot.id, bot.username, first.file, ["chan-listed"]]]);
  expect(first.logs).toEqual([{ event: "token-claim-bound", seatId: "delta" }]);
  // A restarted engine finds the seat acked with no pending claim: the kept token is confirmed again and binds it.
  page.calls.length = 0;
  const restarted = claimsFor(page, rc, first.dir);
  expect((await restarted.claims.bindings(new Set()))?.entries.map((entry) => entry.tokenFile)).toEqual([first.file]);
  expect([page.calls, rc.me.length]).toEqual([["tokenClaims"], 4]);
  // The page mints a new token for the seat: it replaces the file, and the seat is marked renewed for its restart.
  const renewedBot = { ...bot, token: "synthetic-delta-token-renewed-0123" };
  rc.tokens.set(bot.id, renewedBot.token);
  page.mint("delta", renewedBot);
  expect([...(await restarted.claims.bindings(new Set()))?.renewed ?? []]).toEqual(["delta"]);
  expect(readFileSync(first.file, "utf8")).toBe(`${renewedBot.token}\n`);
  // The listing now names another bot for the bound seat, while the answer and the payload would name delta's: no
  // claim is taken, and the seat stops until the two agree.
  page.mint("delta", bot);
  page.hooks.list = (seat) => ({ ...seat, botUserId: "bot-other-1", botUsername: "other-bot" });
  page.calls.length = 0;
  expect((await restarted.claims.bindings(new Set()))?.entries).toEqual([]);
  expect([page.calls, restarted.logs.at(-1)]).toEqual([["tokenClaims"], { event: "token-claim-refused", seatId: "delta", reason: "listing-mismatch" }]);
  expect(readFileSync(first.file, "utf8")).toBe(`${renewedBot.token}\n`);
  page.hooks.list = undefined;
  // A seat the operator's file binds is never claimed, even with a claim pending.
  page.mint("delta", bot);
  page.calls.length = 0;
  expect((await restarted.claims.bindings(new Set(["delta"])))?.entries).toEqual([]);
  expect(page.calls).toEqual(["tokenClaims"]);
  expect(JSON.stringify([first.logs, restarted.logs])).not.toContain("synthetic-delta-token");
});

it("never claims a listed seat onto a file agent's own token file, and refuses it once as a collision", async () => {
  const page = fakeTokenPage(engineId, pair.publicKey);
  page.mint("delta", bot);
  const dir = scratch();
  // A file agent's own token sits where the page's seat of the same id would be written.
  writeFileSync(join(dir, "delta.token"), "file-agent-own-token-synthetic", { mode: 0o600 });
  const run = claimsFor(page, workspace(), dir, new Set([resolve(join(dir, "delta.token"))]));
  expect((await run.claims.bindings(new Set()))?.entries).toEqual([]);
  expect((await run.claims.bindings(new Set()))?.entries).toEqual([]);
  expect(readFileSync(run.file, "utf8")).toBe("file-agent-own-token-synthetic");
  expect(run.logs).toEqual([{ event: "token-claim-refused", seatId: "delta", reason: "seat-collision" }]);
});

it("withholds the acknowledgement from a foreign payload or a failed write, alerts once on a claim it does not hold, and keeps a consumed claim's file", async () => {
  const page = fakeTokenPage(engineId, pair.publicKey);
  const rc = workspace();
  // The directory must be this user's alone.
  const open = scratch();
  chmodSync(open, 0o750);
  expect(() => claimsFor(page, rc, open)).toThrow("token-agent-claims-dir-unsafe");
  // A payload sealed for another bot than the claim names: refused before any write, never acknowledged.
  page.mint("delta", bot);
  page.hooks.seal = (inner) => ({ ...inner, botUserId: "bot-other-1" });
  const foreign = claimsFor(page, rc);
  expect((await foreign.claims.bindings(new Set()))?.entries).toEqual([]);
  expect([page.calls, readdirSync(foreign.dir), foreign.logs]).toEqual([["tokenClaims", "tokenClaim"], [], [{ event: "token-claim-refused", seatId: "delta", reason: "identity-mismatch" }]]);
  page.hooks.seal = undefined;
  // A token the workspace does not confirm as the seat's bot: refused before any write, never acknowledged.
  page.mint("delta", bot);
  rc.tokens.set(bot.id, "synthetic-other-token-0123456789");
  const unconfirmed = claimsFor(page, rc);
  page.calls.length = 0;
  expect((await unconfirmed.claims.bindings(new Set()))?.entries).toEqual([]);
  expect([page.calls, readdirSync(unconfirmed.dir), unconfirmed.logs]).toEqual([["tokenClaims", "tokenClaim"], [], [{ event: "token-claim-refused", seatId: "delta", reason: "identity-unconfirmed" }]]);
  rc.tokens.set(bot.id, bot.token);
  // A directory where the token file belongs: the rename fails, as a full or read-only disk would fail the write.
  const claimId = page.mint("delta", bot);
  const broken = claimsFor(page, rc);
  mkdirSync(join(broken.file, "occupied"), { recursive: true });
  page.calls.length = 0;
  expect((await broken.claims.bindings(new Set()))?.entries).toEqual([]);
  expect([page.calls, readdirSync(broken.dir)]).toEqual([["tokenClaims", "tokenClaim"], ["delta.token"]]);
  // The page now says the token was taken, and this engine holds none: one alert, not one per read.
  await broken.claims.bindings(new Set());
  await broken.claims.bindings(new Set());
  expect(broken.logs).toEqual([
    { event: "token-claim-failed", seatId: "delta", step: "write", reason: "EISDIR" },
    { event: "token-claim-refused", seatId: "delta", reason: "token-file-unsafe" },
    { event: "token-agent-claim-unexpected-state", seatId: "delta", mintState: "claimed" },
  ]);
  // A listing that still offers a claim already taken: the page answers 409, and the confirmed token on disk stays in use.
  const kept = claimsFor(page, rc);
  writeFileSync(kept.file, `${bot.token}\n`, { mode: 0o600 });
  page.seats.set("delta", { botUserId: bot.id, botUsername: bot.username, claimId, mintState: "minted" });
  page.calls.length = 0;
  expect((await kept.claims.bindings(new Set()))?.entries.map((entry) => entry.tokenFile)).toEqual([kept.file]);
  expect([page.calls, kept.logs]).toEqual([["tokenClaims", "tokenClaim"], [{ event: "token-claim-refused", seatId: "delta", reason: "claim-already-consumed" }]]);
  expect(readFileSync(kept.file, "utf8")).toBe(`${bot.token}\n`);
});

it("binds no seat whose first acknowledgement the page answers 404, removing its file, and keeps the seat beside it bound", async () => {
  const other = { id: "bot-epsilon-1", username: "epsilon-bot", token: "synthetic-epsilon-token-0123456789" };
  const page = fakeTokenPage(engineId, pair.publicKey);
  page.mint("delta", bot);
  page.mint("epsilon", other);
  // Delta is removed on the page while its acknowledgement is on the way: the page has ended its claim and answers 404.
  page.hooks.beforeAck = (seatId) => { if (seatId === "delta") page.seats.delete("delta"); };
  const run = claimsFor(page, workspace([bot, other]));
  expect((await run.claims.bindings(new Set()))?.entries.map((entry) => entry.agent.agentId)).toEqual(["epsilon"]);
  expect(readdirSync(run.dir)).toEqual(["epsilon.token"]);
  expect(run.logs).toEqual([{ event: "token-claim-refused", seatId: "delta", reason: "claim-not-found" }, { event: "token-claim-bound", seatId: "epsilon" }]);
});

it("opens the largest payload a seat can carry under the 3072-bit minimum, and claims nothing for a seat id that is not an agent id", async () => {
  // A 2048-bit key carries 190 bytes under RSA-OAEP SHA-256, too few for that payload: it is refused at load.
  const small = scratch();
  writeFileSync(join(small, "claim.pem"), generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  expect(() => sealedPrivateKey(join(small, "claim.pem"), "token-agent-claim-small")).toThrow("token-agent-claim-key-invalid");
  // The longest seat id an agent can have (41), a page claim id (a UUID), the longest user id and username (64) and a 43-character token: 317 of the 318 bytes.
  const widest = { id: "u".repeat(64), username: "n".repeat(64), token: "synthetic-widest-token-01234567890123456789" };
  const seatId = `s${"0".repeat(40)}`;
  const page = fakeTokenPage(engineId, pair.publicKey);
  page.mint(seatId, widest);
  const pending = page.seats.get(seatId);
  if (pending !== undefined) page.seats.set(seatId, { ...pending, claimId: randomUUID() });
  // A 64-character seat id is listed too: it never reaches a claim, a path or a decrypt.
  page.mint("x".repeat(64), bot);
  const rc = workspace([widest, bot]);
  const run = claimsFor(page, rc);
  let size = 0;
  page.hooks.seal = (inner) => { size = JSON.stringify(inner).length; return inner; };
  expect((await run.claims.bindings(new Set()))?.entries.map((entry) => entry.agent.agentId)).toEqual([seatId]);
  expect(size).toBe(317);
  expect(page.calls).toEqual(["tokenClaims", "tokenClaim", "tokenAck"]);
  expect(readFileSync(join(run.dir, `${seatId}.token`), "utf8")).toBe(`${widest.token}\n`);
  expect(readdirSync(run.dir)).toEqual([`${seatId}.token`]);
});

it("names a relative claimed-token directory's files by absolute paths, so main's token reader loads the bound seat", async () => {
  const page = fakeTokenPage(engineId, pair.publicKey);
  page.mint("delta", bot);
  const run = claimsFor(page, workspace(), relative(process.cwd(), scratch()));
  expect(isAbsolute(run.dir)).toBe(false);
  const entry = (await run.claims.bindings(new Set()))?.entries[0];
  expect(entry?.tokenFile).toBe(join(resolve(run.dir), "delta.token"));
  expect(reveal(sealedFile(entry?.tokenFile ?? "", "token-agent:delta"))).toBe(bot.token);
});

it("removes a released seat's token file once when asked twice at the same time", async () => {
  const page = fakeTokenPage(engineId, pair.publicKey);
  page.mint("delta", bot);
  const one = claimsFor(page, workspace());
  await one.claims.bindings(new Set());
  expect(await Promise.all([one.claims.release("delta"), one.claims.release("delta")])).toEqual([true, true]);
  expect(readdirSync(one.dir)).toEqual([]);
  expect(one.logs.filter((line) => line["event"] === "token-claim-removed")).toEqual([{ event: "token-claim-removed", seatId: "delta" }]);
});

it("retries a claim only on 429, treats a 500 as consumed, and prunes handled claims the listing drops", async () => {
  const page = fakeTokenPage(engineId, pair.publicKey);
  page.mint("delta", bot);
  const logs: Record<string, unknown>[] = [];
  const posts: string[] = [];
  let claimStatus = 429;
  const claims = tokenClaims({
    workspaceUrl: "https://page.invalid", engineId,
    execute: (req) => {
      const route = new URL(req.url).pathname.split(".").at(-1) ?? "";
      if (route === "tokenClaim") {
        posts.push("tokenClaim");
        if (claimStatus !== 200) return Promise.resolve({ status: claimStatus, body: Buffer.from("{}"), retryAfterSeconds: 1 });
      }
      return Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) });
    },
    key, rcUrl: "https://rc.invalid", fetch: workspace().fetch, dir: scratch(), team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
    log: (line) => { logs.push(line); },
  });
  expect((await claims.bindings(new Set()))?.entries).toEqual([]);
  expect(posts).toEqual(["tokenClaim"]);
  expect(logs).toContainEqual({ event: "token-claim-failed", step: "claim", reason: "claim-rate-limited" });
  claimStatus = 200;
  expect((await claims.bindings(new Set()))?.entries).toHaveLength(1);
  expect(posts).toEqual(["tokenClaim", "tokenClaim"]);
  const failed = tokenClaims({
    workspaceUrl: "https://page.invalid", engineId,
    execute: (req) => {
      const route = new URL(req.url).pathname.split(".").at(-1) ?? "";
      if (route === "tokenClaim") { posts.push("five"); return Promise.resolve({ status: 500, body: Buffer.from("{}") }); }
      return Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) });
    },
    key, rcUrl: "https://rc.invalid", fetch: workspace().fetch, dir: scratch(), team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
    log: () => undefined,
  });
  page.mint("delta", bot);
  posts.length = 0;
  expect((await failed.bindings(new Set()))?.entries).toEqual([]);
  expect((await failed.bindings(new Set()))?.entries).toEqual([]);
  expect(posts).toEqual(["five"]);
  page.mint("delta", bot);
  expect((await failed.bindings(new Set()))?.entries).toEqual([]);
  expect(posts).toEqual(["five", "five"]);
});

it("writes the ack sidecar before the page hears it, replays it on a restart, and still acks while head reads are paused", async () => {
  const page = fakeTokenPage(engineId, pair.publicKey);
  const claimId = page.mint("delta", bot);
  const dir = scratch();
  const seen: string[] = [];
  page.hooks.beforeAck = () => { seen.push(readFileSync(join(dir, "delta.ack"), "utf8").trim()); };
  const first = claimsFor(page, workspace(), dir);
  await first.claims.bindings(new Set());
  expect(seen).toEqual([claimId]);
  expect(readdirSync(dir)).toEqual(["delta.token"]);
  const replayDir = scratch();
  const files = tokenFiles(replayDir);
  await files.write("delta", bot.token);
  await files.writeAck("delta", "claim-replay");
  page.hooks.beforeAck = undefined;
  page.hooks.ack = () => 200;
  page.seats.set("delta", { botUserId: bot.id, botUsername: bot.username, claimId: null, mintState: "acked" });
  const replayed = claimsFor(page, workspace(), replayDir);
  page.calls.length = 0;
  expect((await replayed.claims.bindings(new Set()))?.entries.map((entry) => entry.agent.agentId)).toEqual(["delta"]);
  expect(page.calls).toContain("tokenAck");
  expect(await files.readAck("delta")).toBeUndefined();
  const reads = createPageReadBudget({ readsPerMinute: 180, log: () => undefined });
  const pausedDir = scratch();
  page.hooks.ack = () => 429;
  page.mint("delta", bot);
  const pausedClaims = tokenClaims({
    workspaceUrl: "https://page.invalid", engineId, execute: (req) => Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) }),
    key, rcUrl: "https://rc.invalid", fetch: workspace().fetch, dir: pausedDir, team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads, log: () => undefined,
  });
  await pausedClaims.bindings(new Set());
  page.hooks.ack = () => 200;
  page.calls.length = 0;
  reads.paused("head", 60);
  const stop = new AbortController();
  const pending = pausedClaims.bindings(new Set(), stop.signal);
  await new Promise((resolve) => { setImmediate(resolve); });
  expect(page.calls[0]).toBe("tokenAck");
  stop.abort();
  expect(await pending).toBeUndefined();
  expect(page.calls).not.toContain("tokenClaims");
});

it("refuses agent-not-bot when users.info is too large or a role is not a string, and lists that refusal", async () => {
  const page = fakeTokenPage(engineId, pair.publicKey);
  page.mint("delta", bot);
  const gate = createClaimGate({ isRetired: () => Promise.resolve(false) });
  gate.prepare({ activeBound: 0, retiringKept: 0, unclaimedFree: 0, maxPlaces: 5, bots: new Map(), bound: new Set(), declaredFree: new Set() });
  const logs: Record<string, unknown>[] = [];
  const oversize = workspace();
  const baseFetch = oversize.fetch;
  oversize.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/api/v1/users.info")) return Promise.resolve(new Response("x".repeat(300 * 1024), { status: 200 }));
    return baseFetch(input, init);
  };
  const dir = scratch();
  const huge = tokenClaims({
    workspaceUrl: "https://page.invalid", engineId, execute: (req) => Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) }),
    key, rcUrl: "https://rc.invalid", fetch: oversize.fetch, dir, team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
    log: (line) => { logs.push(line); }, gate,
  });
  expect((await huge.bindings(new Set()))?.entries).toEqual([]);
  expect(logs.at(-1)).toEqual({ event: "token-claim-refused", seatId: "delta", reason: "agent-not-bot" });
  expect(readdirSync(dir)).toEqual([]);
  expect(gate.peekRefusals()).toEqual([{ seatId: "delta", claimId: expect.any(String) as unknown, reason: "agent-not-bot" }]);
  page.mint("delta", bot);
  const odd = workspace();
  const oddFetch = odd.fetch;
  odd.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/api/v1/users.info")) {
      const headers = new Headers(init?.headers);
      return Promise.resolve(Response.json({ success: true, user: { _id: headers.get("X-User-Id"), username: bot.username, active: true, roles: ["bot", { x: 1 }] } }));
    }
    return oddFetch(input, init);
  };
  const shaped = tokenClaims({
    workspaceUrl: "https://page.invalid", engineId, execute: (req) => Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) }),
    key, rcUrl: "https://rc.invalid", fetch: odd.fetch, dir: scratch(), team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
    log: () => undefined, gate,
  });
  expect((await shaped.bindings(new Set()))?.entries).toEqual([]);
  expect(gate.peekRefusals().map((one) => one.reason)).toEqual(["agent-not-bot", "agent-not-bot"]);
});

it("refuses identity-unconfirmed and cancels the stream when /api/v1/me exceeds the size cap", async () => {
  const page = fakeTokenPage(engineId, pair.publicKey);
  page.mint("delta", bot);
  const logs: Record<string, unknown>[] = [];
  let cancelled = false;
  const base = workspace();
  const cappedFetch: typeof base.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/api/v1/me")) {
      let sent = 0;
      const chunk = new Uint8Array(64 * 1024).fill(0x78);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 10) { controller.close(); return; }
          sent += 1;
          controller.enqueue(chunk);
        },
        cancel() { cancelled = true; },
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    }
    return base.fetch(input, init);
  };
  const dir = scratch();
  const claims = tokenClaims({
    workspaceUrl: "https://page.invalid", engineId, execute: (req) => Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) }),
    key, rcUrl: "https://rc.invalid", fetch: cappedFetch, dir, team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
    log: (line) => { logs.push(line); },
  });
  expect((await claims.bindings(new Set()))?.entries).toEqual([]);
  expect(logs).toContainEqual({ event: "token-claim-refused", seatId: "delta", reason: "identity-unconfirmed" });
  expect(readdirSync(dir)).toEqual([]);
  expect(cancelled).toBe(true);
});

it("does not count a renewal or declared free seat against new-row capacity in the same cycle", async () => {
  const freeBot = { id: "bot-free-1", username: "free-bot", token: "synthetic-free-token-0123456789" };
  const freshBot = { id: "bot-fresh-1", username: "fresh-bot", token: "synthetic-fresh-token-0123456789" };
  const extraBot = { id: "bot-extra-1", username: "extra-bot", token: "synthetic-extra-token-0123456789" };
  const renewedBot = { ...bot, token: "synthetic-delta-token-renewed-0123" };
  const rc = workspace([bot, freeBot, freshBot, extraBot]);
  const page = fakeTokenPage(engineId, pair.publicKey);
  const gate = createClaimGate({ isRetired: () => Promise.resolve(false) });
  gate.prepare({ activeBound: 0, retiringKept: 0, unclaimedFree: 0, maxPlaces: 5, bots: new Map(), bound: new Set(), declaredFree: new Set() });
  const logs: Record<string, unknown>[] = [];
  const claims = tokenClaims({
    workspaceUrl: "https://page.invalid", engineId, execute: (req) => Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) }),
    key, rcUrl: "https://rc.invalid", fetch: rc.fetch, dir: scratch(), team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
    log: (line) => { logs.push(line); }, gate,
  });
  // Bind delta first so the next cycle exercises a renewal alongside a free-seat claim and a new seat at maxPlaces - 1.
  page.mint("delta", bot);
  expect((await claims.bindings(new Set()))?.entries.map((entry) => entry.agent.agentId)).toEqual(["delta"]);
  rc.tokens.set(bot.id, renewedBot.token);
  gate.prepare({
    activeBound: 1, retiringKept: 0, unclaimedFree: 1, maxPlaces: 3,
    bots: new Map([["delta", bot.id], ["free-seat", freeBot.id]]),
    bound: new Set(["delta"]), declaredFree: new Set(["free-seat"]),
  });
  page.mint("delta", renewedBot);
  page.mint("free-seat", freeBot);
  page.mint("fresh-seat", freshBot);
  page.mint("extra-seat", extraBot);
  const result = await claims.bindings(new Set());
  expect(result?.renewed).toEqual(new Set(["delta"]));
  expect(result?.entries.map((entry) => entry.agent.agentId)).toEqual(["delta", "free-seat", "fresh-seat"]);
  expect(logs).toContainEqual({ event: "token-claim-refused", seatId: "extra-seat", reason: "capacity-full" });
  expect(gate.peekRefusals().map((one) => `${one.seatId}:${one.reason}`)).toEqual(["extra-seat:capacity-full"]);
});

// A claim that binds nothing gives its place back before the next claim is judged, or a valid claim behind it is
// refused for a place that is free.
it("admits the next claim at the last place when the claim before it fails after admission", async () => {
  const firstBot = { id: "bot-first-1", username: "first-bot", token: "synthetic-first-token-0123456789" };
  const secondBot = { id: "bot-second-1", username: "second-bot", token: "synthetic-second-token-0123456789" };
  for (const failure of ["claim-429", "confirm-refused", "ack-ended"] as const) {
    const rc = workspace([firstBot, secondBot]);
    if (failure === "confirm-refused") rc.tokens.set(firstBot.id, "synthetic-first-token-elsewhere-0123");
    const page = fakeTokenPage(engineId, pair.publicKey);
    if (failure === "ack-ended") page.hooks.ack = (seatId) => seatId === "first" ? 404 : undefined;
    // Ceiling 2 with one page agent running: one place is left.
    const admission = placeAdmission(2);
    admission.count(() => ["p1"]);
    const gate = createClaimGate({ isRetired: () => Promise.resolve(false) }, undefined, admission);
    gate.prepare({ activeBound: 1, retiringKept: 0, unclaimedFree: 0, maxPlaces: 5, bots: new Map([["p1", "bot-p"]]), bound: new Set(["p1"]), declaredFree: new Set() });
    const claims = tokenClaims({
      workspaceUrl: "https://page.invalid", engineId,
      execute: (req) => {
        const route = new URL(req.url).pathname.split(".").at(-1) ?? "";
        const seatId = (JSON.parse(req.body?.toString("utf8") ?? "{}") as { seatId?: string }).seatId;
        if (failure === "claim-429" && route === "tokenClaim" && seatId === "first") return Promise.resolve({ status: 429, body: Buffer.from("{}"), retryAfterSeconds: 1 });
        return Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) });
      },
      key, rcUrl: "https://rc.invalid", fetch: rc.fetch, dir: scratch(), team: "token-test", rooms: ["chan-listed"],
      host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
      log: () => undefined, gate,
    });
    page.mint("first", firstBot);
    page.mint("second", secondBot);
    const bound = (await claims.bindings(new Set()))?.entries.map((entry) => entry.agent.agentId);
    expect({ failure, bound, refused: gate.peekRefusals() }).toEqual({ failure, bound: ["second"], refused: [] });
  }
});

// A claim whose token was written but whose sidecar was not is recovered from the file in the same cycle: it binds, so
// it keeps its place, and the claim behind it is refused at the ceiling. A later row for that seat naming another bot
// collides with the recovered binding, which stays.
it("keeps the place of a failed claim that recovery binds from its written token", async () => {
  const firstBot = { id: "bot-first-1", username: "first-bot", token: "synthetic-first-token-0123456789" };
  const secondBot = { id: "bot-second-1", username: "second-bot", token: "synthetic-second-token-0123456789" };
  for (const conflict of [false, true]) {
    const rc = workspace([firstBot, secondBot]);
    const page = fakeTokenPage(engineId, pair.publicKey);
    const admission = placeAdmission(2);
    admission.count(() => ["p1"]);
    const gate = createClaimGate({ isRetired: () => Promise.resolve(false) }, undefined, admission);
    gate.prepare({ activeBound: 1, retiringKept: 0, unclaimedFree: 0, maxPlaces: 5, bots: new Map([["p1", "bot-p"]]), bound: new Set(["p1"]), declaredFree: new Set() });
    const dir = scratch();
    // A directory where the sidecar goes: the token write succeeds, the sidecar's rename fails, and readAck finds none.
    mkdirSync(join(dir, "first.ack"));
    const claims = tokenClaims({
      workspaceUrl: "https://page.invalid", engineId,
      execute: (req) => {
        const answer = page.execute(req) ?? { status: 404, body: Buffer.alloc(0) };
        if (!conflict || new URL(req.url).pathname.split(".").at(-1) !== "tokenClaims") return Promise.resolve(answer);
        // The listing names the recovered seat a second time, under another bot and claim.
        const listing = JSON.parse(answer.body.toString("utf8")) as { seats: Record<string, unknown>[] };
        listing.seats.push({ seatId: "first", botUserId: secondBot.id, botUsername: secondBot.username, seatState: "claimed", claimId: "claim-other", mintState: "minted", mintedAt: null });
        return Promise.resolve({ status: answer.status, body: Buffer.from(JSON.stringify(listing)) });
      },
      key, rcUrl: "https://rc.invalid", fetch: rc.fetch, dir, team: "token-test", rooms: ["chan-listed"],
      host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
      log: () => undefined, gate,
    });
    page.mint("first", firstBot);
    page.mint("second", secondBot);
    const bound = (await claims.bindings(new Set()))?.entries.map((entry) => entry.agent.agentId);
    expect({ conflict, bound, refused: gate.peekRefusals().map((one) => `${one.seatId}:${one.reason}`) })
      .toEqual({ conflict, bound: ["first"], refused: conflict ? ["second:capacity-full", "first:seat-collision"] : ["second:capacity-full"] });
  }
});

// A kept token binds only through the operator's ceiling, in any cycle: once an admin agent takes the place a failed
// claim gave back, recovery is refused and the admin agent keeps it. The file goes once the page stops listing the seat.
it("refuses a later recovery at the ceiling an admin agent filled, and removes the token once the seat leaves the listing, also after a restart", async () => {
  const firstBot = { id: "bot-first-1", username: "first-bot", token: "synthetic-first-token-0123456789" };
  const rc = workspace([firstBot]);
  const page = fakeTokenPage(engineId, pair.publicKey);
  const admission = placeAdmission(2);
  const published = new Set(["p1"]);
  admission.count(() => published);
  const gate = createClaimGate({ isRetired: () => Promise.resolve(false) }, undefined, admission);
  gate.prepare({ activeBound: 1, retiringKept: 0, unclaimedFree: 0, maxPlaces: 5, bots: new Map([["p1", "bot-p"]]), bound: new Set(["p1"]), declaredFree: new Set() });
  const dir = scratch();
  mkdirSync(join(dir, "first.ack"));
  // The first recovery meets a retired store that cannot be read; later ones read it.
  let reads = 0;
  const start = () => tokenClaims({
    workspaceUrl: "https://page.invalid", engineId, execute: (req) => Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) }),
    key, rcUrl: "https://rc.invalid", fetch: rc.fetch, dir, team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
    log: () => undefined, gate, retired: () => Promise.resolve(reads++ === 0 ? "unavailable" : false),
  });
  let claims = start();
  page.mint("first", firstBot);
  const cycle = async () => { const bound = (await claims.bindings(new Set()))?.entries.map((entry) => entry.agent.agentId); gate.settle(); return bound; };
  expect(await cycle()).toEqual([]);
  // An admin create takes the place the failed claim gave back, and publishes.
  const admin = admission.admit("admin-one");
  published.add("admin-one");
  admin?.();
  expect(await cycle()).toEqual([]);
  expect([...published]).toEqual(["p1", "admin-one"]);
  expect(readdirSync(dir)).toContain("first.token");
  // The engine restarts with the token on disk; the page then stops listing the seat.
  claims = start();
  page.seats.delete("first");
  await cycle();
  expect(readdirSync(dir)).not.toContain("first.token");
});

it("updates active rooms and cached bound entries in place via setRooms without rotating tokens or dropping unacked", async () => {
  const epsilon = { id: "bot-epsilon-1", username: "epsilon-bot", token: "synthetic-epsilon-token-0123456789" };
  const page = fakeTokenPage(engineId, pair.publicKey);
  const rc = workspace([bot, epsilon]);
  page.mint("delta", bot);
  // Hold the first ack with a 500 so delta stays unacked while bound.
  let failAck = true;
  const run = claimsFor(page, rc);
  const originalExecute = page.execute.bind(page);
  const trackedPage = {
    ...page,
    execute(req: SeatTransportRequest) {
      if (failAck && req.url.includes("tokenAck")) return { status: 500, body: Buffer.from("{}") };
      return originalExecute(req);
    },
  };
  const live = tokenClaims({
    workspaceUrl: "https://page.invalid", engineId,
    execute: (req) => Promise.resolve(trackedPage.execute(req) ?? { status: 404, body: Buffer.alloc(0) }),
    key, rcUrl: "https://rc.invalid", fetch: rc.fetch, dir: run.dir, team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
    log: () => undefined,
  });
  const first = await live.bindings(new Set());
  expect(first?.entries.map((entry) => [entry.agent.agentId, entry.agent.roomScope.roomIds])).toEqual([["delta", ["chan-listed"]]]);
  expect(live.pending()).toBe(true);
  const meCallsBefore = rc.me.length;
  const tokenBefore = readFileSync(run.file, "utf8");

  // Expand rooms in place: cached bound entry updates immediately, token file and unacked stay intact.
  live.setRooms(["chan-listed", "chan-added"]);
  expect(live.pending()).toBe(true);
  expect(readFileSync(run.file, "utf8")).toBe(tokenBefore);
  failAck = false;
  page.mint("epsilon", epsilon);
  const second = await live.bindings(new Set());
  expect(live.pending()).toBe(false);
  expect(second?.entries.map((entry) => [entry.agent.agentId, entry.agent.roomScope.roomIds])).toEqual([
    ["delta", ["chan-listed", "chan-added"]],
    ["epsilon", ["chan-listed", "chan-added"]],
  ]);
  // Delta was not re-confirmed on /api/v1/me (only epsilon added 2 workspace calls).
  expect(rc.me.length).toBe(meCallsBefore + 2);
  expect(readFileSync(run.file, "utf8")).toBe(tokenBefore);

  // Shrink rooms in place: cached bound entries reflect the shrunk ceiling immediately.
  live.setRooms(["chan-added"]);
  const third = await live.bindings(new Set());
  expect(third?.entries.map((entry) => [entry.agent.agentId, entry.agent.roomScope.roomIds])).toEqual([
    ["delta", ["chan-added"]],
    ["epsilon", ["chan-added"]],
  ]);
});

it("increments agent_core_claim_refusals_total strictly at deduplicated refusal sites and never leaks seat ids", async () => {
  const metrics = createEngineMetrics();
  useEngineMetrics(metrics);
  const page = fakeTokenPage(engineId, pair.publicKey);
  const botTwo = { id: "bot-zeta-2", username: "zeta-bot", token: "synthetic-zeta-token-0123456789" };
  const botThree = { id: "bot-eta-3", username: "eta-bot", token: "synthetic-eta-token-0123456789" };
  const rc = workspace([bot, botTwo, botThree]);

  // 1. Deduplicated gate refusals via note() and !storeNoted across repeated polls.
  let retiredMode: boolean | "unavailable" = "unavailable";
  const gate = createClaimGate({ isRetired: () => Promise.resolve(retiredMode) });
  const view = { activeBound: 1, retiringKept: 0, unclaimedFree: 0, maxPlaces: 1, bots: new Map([["held-seat", bot.id]]), bound: new Set(["held-seat"]), declaredFree: new Set<string>() };
  gate.prepare(view);
  page.mint("seat-alpha", botTwo);
  page.mint("seat-beta", botThree);
  const gateClaims = tokenClaims({
    workspaceUrl: "https://page.invalid", engineId,
    execute: (req) => Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) }),
    key, rcUrl: "https://rc.invalid", fetch: rc.fetch, dir: scratch(), team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
    gate, retired: () => Promise.resolve(retiredMode), log: () => undefined,
  });
  // Two seats and two poll cycles while retired store is unavailable: counted once via !storeNoted.
  await gateClaims.bindings(new Set());
  await gateClaims.bindings(new Set());
  // Retired store recovers, both seats hit capacity-full across two poll cycles: counted once per seat via note().
  retiredMode = false;
  await gateClaims.bindings(new Set());
  await gateClaims.bindings(new Set());
  // Both seat-alpha and seat-beta become retired across two poll cycles: counted once per seat via note() (2 total).
  retiredMode = true;
  await gateClaims.bindings(new Set());
  await gateClaims.bindings(new Set());
  // seat-collision on seat-gamma sharing bot.id with held-seat across two polls: counted once via note().
  retiredMode = false;
  page.seats.clear();
  page.mint("seat-gamma", bot);
  await gateClaims.bindings(new Set());
  await gateClaims.bindings(new Set());

  // 2. Deduplicated !rateNoted within one poll cycle (two seats hitting 429 count once) and per-claim http-500 -> other.
  const ratePage = fakeTokenPage(engineId, pair.publicKey);
  ratePage.mint("seat-rate-1", botTwo);
  ratePage.mint("seat-rate-2", botThree);
  let claimStatus = 429;
  const rateClaims = tokenClaims({
    workspaceUrl: "https://page.invalid", engineId,
    execute: (req) => {
      const route = new URL(req.url).pathname.split(".").at(-1) ?? "";
      if (route === "tokenClaim") return Promise.resolve({ status: claimStatus, body: Buffer.from("{}"), retryAfterSeconds: 1 });
      return Promise.resolve(ratePage.execute(req) ?? { status: 404, body: Buffer.alloc(0) });
    },
    key, rcUrl: "https://rc.invalid", fetch: rc.fetch, dir: scratch(), team: "token-test", rooms: ["chan-listed"],
    host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }),
    log: () => undefined,
  });
  await rateClaims.bindings(new Set());
  claimStatus = 500;
  await rateClaims.bindings(new Set());

  // 3. Non-refusal token-claim-failed (EISDIR on write) does not increment claim refusals; token-file-unsafe on reuse does once.
  const fsPage = fakeTokenPage(engineId, pair.publicKey);
  fsPage.mint("seat-dir", bot);
  const fsDir = scratch();
  mkdirSync(join(fsDir, "seat-dir.token", "occupied"), { recursive: true });
  const fsClaims = claimsFor(fsPage, rc, fsDir);
  await fsClaims.claims.bindings(new Set());
  await fsClaims.claims.bindings(new Set());

  const body = await metrics.render();
  expect(body).toContain('agent_core_claim_refusals_total{reason="retired_store_unavailable"} 1');
  expect(body).toContain('agent_core_claim_refusals_total{reason="capacity_full"} 2');
  expect(body).toContain('agent_core_claim_refusals_total{reason="seat_retired"} 2');
  expect(body).toContain('agent_core_claim_refusals_total{reason="seat_collision"} 1');
  expect(body).toContain('agent_core_claim_refusals_total{reason="claim_rate_limited"} 1');
  expect(body).toContain('agent_core_claim_refusals_total{reason="other"} 2');
  expect(body).toContain('agent_core_claim_refusals_total{reason="token_file_unsafe"} 1');
  expect(body).not.toContain("seat-alpha");
  expect(body).not.toContain("seat-dir");
  expect(body).not.toContain("seat_id=");
  expect(body).not.toContain("seatId");
});

describe.skipIf(claimsPool === undefined)("the id ledger at a page claim", () => {
  const other = { id: "bot-other-1", username: "other-bot", token: "synthetic-other-token-0123456789" };
  /** A schema whose ledger records `delta` as the backfill records a page seat the engine held no binding for: no bot. */
  async function ledgerFor() {
    const db: pg.Pool = claimsPool!;
    const schema = `claims_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await db.query(`create schema ${schema}`);
    const places = postgresPlaceStore(db, schema);
    await places.init();
    await db.query(`insert into ${schema}.token_agent_ids values ('delta', 'page', null, now())`);
    const ids = agentIds(db, schema, agentState(db, schema, {}));
    const gate = createClaimGate(places, ids);
    gate.prepare({ activeBound: 0, retiringKept: 0, unclaimedFree: 0, maxPlaces: 10, bots: new Map(), bound: new Set(), declaredFree: new Set() });
    const recorded = async () => (await db.query<{ bot_user_id: string | null }>(`select bot_user_id from ${schema}.token_agent_ids where agent_id = 'delta'`)).rows[0]?.bot_user_id;
    return { ids, gate, recorded };
  }
  const claimsWith = (execute: (req: SeatTransportRequest) => Promise<{ status: number; body: Buffer }>, rc: ReturnType<typeof workspace>, ledger: Awaited<ReturnType<typeof ledgerFor>>, dir = scratch()) => {
    const logs: Record<string, unknown>[] = [];
    const claims = tokenClaims({ workspaceUrl: "https://page.invalid", engineId, execute, key, rcUrl: "https://rc.invalid", fetch: rc.fetch, dir, team: "token-test", rooms: ["chan-listed"], host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }), log: (line) => { logs.push(line); }, gate: ledger.gate, ids: ledger.ids });
    return { claims, logs, dir, file: join(dir, "delta.token") };
  };
  const answer = (page: ReturnType<typeof fakeTokenPage>) => (req: SeatTransportRequest) => Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) });

  // Without the recorded bot, a seat the engine held no binding for at the upgrade could be claimed with any bot every time.
  it("fixes a pre-upgrade seat's bot at its first bind: another bot is seat-collision before the claim is taken, the same bot binds", async () => {
    const ledger = await ledgerFor();
    const rc = workspace([bot, other]);
    const page = fakeTokenPage(engineId, pair.publicKey);
    page.mint("delta", bot);
    const first = claimsWith(answer(page), rc, ledger);
    expect((await first.claims.bindings(new Set()))?.entries.map((entry) => entry.agent.userId)).toEqual([bot.id]);
    expect(await ledger.recorded()).toBe(bot.id);
    // After a restart the page names another bot for the seat: refused at the gate, its claim never taken.
    page.mint("delta", other);
    const restarted = claimsWith(answer(page), rc, ledger, first.dir);
    page.calls.length = 0;
    expect((await restarted.claims.bindings(new Set()))?.entries).toEqual([]);
    expect(page.calls).toEqual(["tokenClaims"]);
    expect(restarted.logs).toContainEqual({ event: "token-claim-refused", seatId: "delta", reason: "seat-collision" });
    expect(ledger.gate.peekRefusals().map((one) => `${one.seatId}:${one.reason}`)).toEqual(["delta:seat-collision"]);
    expect(readFileSync(first.file, "utf8")).toBe(`${bot.token}\n`);
    // The same bot again, with a renewed token: it binds.
    const renewed = { ...bot, token: "synthetic-delta-token-renewed-0123" };
    rc.tokens.set(bot.id, renewed.token);
    page.mint("delta", renewed);
    expect((await restarted.claims.bindings(new Set()))?.entries.map((entry) => entry.agent.userId)).toEqual([bot.id]);
    expect(readFileSync(first.file, "utf8")).toBe(`${renewed.token}\n`);
  });

  // The losing claim of a pair must never overwrite the winner's token file, or the winner loses its token at the next restart.
  it("binds exactly one of two claims for an unrecorded seat naming different bots in one cycle, and the winner's file keeps its token", async () => {
    const ledger = await ledgerFor();
    const rc = workspace([bot, other]);
    const page = fakeTokenPage(engineId, pair.publicKey);
    const rival = fakeTokenPage(engineId, pair.publicKey);
    page.mint("delta", bot);
    // The rival's claim id is claim-2, apart from the page's claim-1.
    rival.mint("spare", other);
    rival.seats.delete("spare");
    rival.mint("delta", other);
    const both = (req: SeatTransportRequest) => {
      if (req.url.endsWith("tokenClaims")) {
        const listing = (one: ReturnType<typeof fakeTokenPage>) => JSON.parse(one.execute(req)?.body.toString("utf8") ?? "{}") as { seats: unknown[] };
        const mine = listing(page);
        return Promise.resolve({ status: 200, body: Buffer.from(JSON.stringify({ ...mine, seats: [...mine.seats, ...listing(rival).seats] })) });
      }
      const asked = JSON.parse(req.body?.toString("utf8") ?? "{}") as { claimId?: string };
      return answer(asked.claimId === "claim-2" ? rival : page)(req);
    };
    const claims = claimsWith(both, rc, ledger);
    expect((await claims.claims.bindings(new Set()))?.entries.map((entry) => entry.agent.userId)).toEqual([bot.id]);
    expect(claims.logs).toContainEqual({ event: "token-claim-refused", seatId: "delta", reason: "seat-collision" });
    expect(rival.calls).not.toContain("tokenClaim");
    expect(await ledger.recorded()).toBe(bot.id);
    expect(readFileSync(claims.file, "utf8")).toBe(`${bot.token}\n`);
  });
});
