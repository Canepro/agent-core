import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSeatSourceConsumer, seatSourceExecutor } from "../consumers/seat-source.ts";
import { createPageReadBudget } from "../seats/read-budget.ts";
import { SEAT_HEAD_PATH, SEAT_REPORT_PATH, SEAT_VERSION_PATH } from "../seats/transport.ts";
import { seal } from "../secrets/types.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { parseRegistry, type Registry } from "./model.ts";
import { REPORT_MIN_INTERVAL_MS } from "./page-report.ts";
import { pageSchedule } from "./page-schedule.ts";
import { pageRegistrySource } from "./page-source.ts";
import { TOKEN_CLAIMS_PATH, tokenClaims } from "./token-claim.ts";

// The Agents page source's reads against a fake workspace that limits each
// engine to 240 reads a minute, as Rocket.Chat does, over the real seat-source
// consumer, record client and envelope checks, on a fake clock. What it
// shows: the runner's read budget (seats/read-budget.ts) keeps fifty agents
// and their claim listings within 60 reads a minute, a report's head versions
// bring one edited agent in at once, a newer head's body found by the sweep
// never holds a hint or a listing back, and a 429 on a head or a claim listing
// pauses head, record and claim reads together, logged once each. Ids, names
// and text are synthetic.

const engineId = "engine-synthetic-1";
const origin = "https://page.invalid";
const team = tokenTestTeam();
const commit = "c".repeat(40);
const snapshot = () => ({ listening: true, agents: [] });

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-12-02T00:00:00.000Z") }); });
afterEach(() => { vi.useRealTimers(); });

function record(id: string, version: number, instructions = `You are ${id}; answer briefly.`) {
  return {
    contractVersion: "1.1.0", id, version, updatedAt: "2026-12-01T00:00:00.000Z", name: `Agent ${id}`, instructions,
    model: { provider: "openrouter", id: "synthetic/model" }, tools: ["docs_search"], skills: { commit, ids: [] }, memory: { retentionDays: 30 },
    limits: { perPersonHour: 50, perPersonDay: 200, dailySpendUsd: 5 }, status: "published", chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-listed"] },
  };
}

/** The workspace's engine routes, each GET counted against 240 a minute and refused 429 past it, or when a test arms one. */
function workspace(ids: readonly string[]) {
  // A head without `inline` is answered without its body, which only the version route gives.
  const heads = new Map<string, { version: number; bytes?: string; inline?: boolean }>(ids.map((id) => [id, { version: 1, bytes: JSON.stringify(record(id, 1)), inline: true }]));
  const reads: { at: number; path: string; seatId: string; status: number }[] = [];
  const armed: { path?: string; seconds: number }[] = [];
  const fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = new URL(input instanceof Request ? input.url : input.toString());
    const now = Date.now();
    if (target.pathname === SEAT_REPORT_PATH) {
      // As Rocket.Chat answers: every seat it holds, with its head version and state.
      const all = [...heads].map(([seatId, head]) => ({ seatId, seatState: "claimed", headVersion: head.version }));
      return Promise.resolve(Response.json({ success: true, acceptedReportVersions: ["1.2.0", "1.10.0"], heads: all }));
    }
    const seatId = target.searchParams.get("seat") ?? "";
    const recent = reads.filter((one) => one.at > now - 60_000 && one.status === 200);
    const trip = armed.findIndex((one) => one.path === undefined || one.path === target.pathname);
    const limited = recent.length >= 240 ? Math.ceil(((recent[0]?.at ?? now) + 60_000 - now) / 1000) : trip >= 0 ? armed.splice(trip, 1)[0]?.seconds : undefined;
    reads.push({ at: now, path: target.pathname, seatId, status: limited === undefined ? 200 : 429 });
    if (limited !== undefined) return Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": String(limited) } }));
    if (target.pathname === TOKEN_CLAIMS_PATH) return Promise.resolve(Response.json({ success: true, engineId, seats: [] }));
    const kind = target.pathname === SEAT_HEAD_PATH ? "head" : target.pathname === SEAT_VERSION_PATH ? "version" : undefined;
    const head = heads.get(seatId) ?? { version: 0 };
    if (kind === undefined || (kind === "version" && target.searchParams.get("version") !== String(head.version))) return Promise.resolve(new Response(null, { status: 404 }));
    const requestId = new Headers(init?.headers).get("x-request-id") ?? "";
    const digest = head.bytes === undefined ? null : createHash("sha256").update(head.bytes).digest("hex");
    const body = head.bytes !== undefined && (kind === "version" || head.inline === true) ? { bytes: head.bytes } : {};
    return Promise.resolve(Response.json({ contractVersion: "1.1.0", requestId, engineId, seatId, seatState: "claimed", kind, headVersion: head.version, version: head.version, digest, ...body }));
  };
  const put = (id: string, version: number, instructions: string, inline = true) => { heads.set(id, { version, bytes: JSON.stringify(record(id, version, instructions)), inline }); };
  /** The most GETs answered in any 60 seconds. */
  const busiest = () => Math.max(0, ...reads.map((one) => reads.filter((other) => other.status === 200 && other.at > one.at - 60_000 && other.at <= one.at).length));
  return { fetch, put, reads, armed, busiest };
}

/** A page source over `count` file-bound agents, watching as main.ts starts it, with every applied registry kept. */
async function pageSource(count: number, withClaims: boolean) {
  const ids = Array.from({ length: count }, (_, n) => `agent-${String(n + 1)}`);
  const page = workspace(ids);
  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>) => { logs.push(line); };
  const bindings = parseRegistry({ agents: ids.map((id) => ({
    agent: { agentId: id, userId: `bot-${id}`, username: `${id}-bot`, ownerUserId: "owner-1", status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
    tokenFile: `/run/secrets/${id}`,
  })) });
  const token = seal("synthetic-engine-bearer-0123456789");
  const reads = createPageReadBudget({ readsPerMinute: 60, log });
  const dir = withClaims ? mkdtempSync(join(tmpdir(), "token-claims-")) : undefined;
  const claims = dir === undefined ? undefined : tokenClaims({
    workspaceUrl: origin, engineId, execute: seatSourceExecutor({ boundWorkspaceOrigin: origin, token, transport: page.fetch }), key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
    rcUrl: "https://rc.invalid", fetch: () => Promise.reject(new Error("unreached")), dir, team: "token-test", rooms: ["chan-listed"], host: bindings.host, reads, log,
  });
  const source = pageRegistrySource({
    bindings, client: createSeatSourceConsumer({ workspaceUrl: origin, boundWorkspaceOrigin: origin, engineId, token, transport: page.fetch }),
    engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"], refusal: () => undefined, log, reads, claims,
  });
  const first = await source.initial();
  expect(first.agents.filter((entry) => entry.agent.status === "active")).toHaveLength(count);
  const applied: Registry[] = [];
  const watching = new AbortController();
  const watched = source.watch((next) => {
    if (next !== undefined) applied.push(next);
    return Promise.resolve({ outcome: "applied", version: next?.version ?? 0, started: 0, stopped: 0, updated: 0 });
  }, watching.signal);
  await source.report(snapshot);
  const close = async () => { watching.abort(); await watched; if (dir !== undefined) rmSync(dir, { recursive: true, force: true }); };
  const instructions = (agentId: string) => applied.at(-1)?.agents.find((entry) => entry.agent.agentId === agentId)?.profile?.instructions;
  return { page, logs, source, applied, close, instructions };
}

it("keeps fifty agents and their claim listings within 60 reads a minute, and reads one a report shows edited at once, not all fifty", async () => {
  const h = await pageSource(50, true);
  // Five minutes of steady state, with a report every 30 seconds naming all fifty seats at the heads already read.
  for (let n = 0; n < 10; n += 1) { await vi.advanceTimersByTimeAsync(30_000); await h.source.report(snapshot); }
  expect(h.page.reads.filter((one) => one.status === 429)).toEqual([]);
  // Claim listings count in the same 60: startup's 51 reads leave only nine more listings in the first minute.
  expect(h.page.reads.filter((one) => one.path === TOKEN_CLAIMS_PATH).length).toBeGreaterThanOrEqual(40);
  expect(h.page.busiest()).toBeLessThanOrEqual(60);
  expect(h.applied).toEqual([]);
  // The sweep came round every agent, so a missed hint still heals.
  const heads = h.page.reads.filter((one) => one.path === SEAT_HEAD_PATH);
  expect(new Set(heads.slice(50).map((one) => one.seatId)).size).toBe(50);
  // Past the 6-second floor after the last report (page-report.ts), agent 37 is edited; the next report's heads show
  // its version 2 among the fifty.
  await vi.advanceTimersByTimeAsync(REPORT_MIN_INTERVAL_MS);
  h.page.put("agent-37", 2, "You are agent 37, edited.");
  const before = h.page.reads.length;
  await h.source.report(snapshot);
  await vi.waitFor(() => { expect(h.instructions("agent-37")).toBe("You are agent 37, edited."); }, { timeout: 1_000, interval: 10 });
  const after = h.page.reads.slice(before).filter((one) => one.path === SEAT_HEAD_PATH).map((one) => one.seatId);
  expect(after).toContain("agent-37");
  // At most one sweep read rode along: the other 49 seats the report named were not read again.
  expect(after.length).toBeLessThanOrEqual(2);
  expect(h.logs.filter((line) => line["event"] === "page-source-reads-paused")).toEqual([]);
  await h.close();
});

it("pauses head, record and claim reads together on a head's or a listing's 429 until its Retry-After, logs each once, keeps every agent live, then reads again", async () => {
  const h = await pageSource(3, true);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.page.reads.filter((one) => one.path === TOKEN_CLAIMS_PATH).length).toBeGreaterThanOrEqual(4);
  // Agents 2 and 3 are edited, agent 3's head without its body. The hint's read of agent 2 is answered 429 with
  // Retry-After: 20; agent 3's head read beside it, and its body waits out the pause.
  h.page.armed.push({ path: SEAT_HEAD_PATH, seconds: 20 });
  h.page.put("agent-2", 2, "You are agent 2, edited.");
  h.page.put("agent-3", 2, "You are agent 3, edited.", false);
  await h.source.report(snapshot);
  await vi.waitFor(() => { expect(h.page.reads.some((one) => one.status === 429)).toBe(true); }, { timeout: 1_000, interval: 10 });
  const refusedAt = h.page.reads.find((one) => one.status === 429)?.at ?? 0;
  const since = (at: number) => h.page.reads.filter((one) => one.at > at);
  // Agent 3's head went in the same instant; its record is the read the pause holds.
  expect(h.page.reads.filter((one) => one.at === refusedAt && one.status === 200).map((one) => [one.path, one.seatId])).toContainEqual([SEAT_HEAD_PATH, "agent-3"]);
  // Nineteen seconds on: no head, record or claim read went, nothing changed, and the pause logged once.
  await vi.advanceTimersByTimeAsync(19_000);
  expect(since(refusedAt)).toEqual([]);
  // Nothing was applied since the start, where all three agents were live: they run on as they were.
  expect(h.applied).toEqual([]);
  // Past the 20 seconds both kinds of read go again, and agent 2's edit applies.
  await vi.advanceTimersByTimeAsync(6_000);
  const resumed = since(refusedAt);
  expect(resumed.some((one) => one.path === TOKEN_CLAIMS_PATH && one.status === 200)).toBe(true);
  expect(resumed.some((one) => one.seatId === "agent-2" && one.status === 200)).toBe(true);
  expect(Math.min(...resumed.map((one) => one.at)) - refusedAt).toBeGreaterThanOrEqual(20_000);
  expect(resumed.some((one) => one.path === SEAT_VERSION_PATH && one.seatId === "agent-3" && one.status === 200)).toBe(true);
  expect(h.instructions("agent-2")).toBe("You are agent 2, edited.");
  expect(h.instructions("agent-3")).toBe("You are agent 3, edited.");
  expect(h.applied.at(-1)?.agents.every((entry) => entry.agent.status === "active")).toBe(true);
  // The next claim listing is answered 429 with Retry-After: 15. Nine seconds on, no listing (one fell due) and no sweep went.
  h.page.armed.push({ path: TOKEN_CLAIMS_PATH, seconds: 15 });
  await vi.advanceTimersByTimeAsync(5_000);
  const listingRefusedAt = h.page.reads.find((one) => one.path === TOKEN_CLAIMS_PATH && one.status === 429)?.at ?? 0;
  expect(listingRefusedAt).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(listingRefusedAt + 9_000 - Date.now());
  expect(since(listingRefusedAt)).toEqual([]);
  // Then agent 1 is edited, its head without its body: neither its head nor its record goes before the 15 seconds.
  h.page.put("agent-1", 2, "You are agent 1, edited.", false);
  await h.source.report(snapshot);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(since(listingRefusedAt)).toEqual([]);
  await vi.advanceTimersByTimeAsync(6_000);
  const again = since(listingRefusedAt);
  expect(Math.min(...again.map((one) => one.at)) - listingRefusedAt).toBeGreaterThanOrEqual(15_000);
  expect(again.some((one) => one.path === TOKEN_CLAIMS_PATH && one.status === 200)).toBe(true);
  expect(again.some((one) => one.path === SEAT_VERSION_PATH && one.seatId === "agent-1" && one.status === 200)).toBe(true);
  expect(h.instructions("agent-1")).toBe("You are agent 1, edited.");
  expect(h.logs.filter((line) => line["event"] === "page-source-reads-paused")).toEqual([
    { event: "page-source-reads-paused", read: "head", seconds: 20 },
    { event: "page-source-reads-paused", read: "claims", seconds: 15 },
  ]);
  expect(h.logs.filter((line) => line["event"] === "page-source-sync-failed" || line["event"] === "token-claim-failed")).toEqual([]);
  await h.close();
});

it.each([
  { agents: 43, turn: 2_000, why: "a newer head's body the sweep finds reads on the priority room" },
  { agents: 37, turn: 10_000, why: "a sweep the claim listing just left no room for waits for its next turn" },
])("never holds a hint or a claim listing behind the sweep's room: $why", async ({ agents, turn }) => {
  const h = await pageSource(agents, true);
  const start = Date.now();
  // Agent 1, first in the sweep, is edited with no report to say so, and its head comes without its body.
  h.page.put("agent-1", 2, "You are agent 1, edited.", false);
  // At `turn` the reads so far are 44 of the 60, one under the sweep's 45: with 43 agents the startup's alone, and
  // its head read at 2 s is the 45th; with 37, the startup's 38, five sweep reads and the 5 s listing, and the listing
  // due with the sweep at 10 s takes the 45th.
  await vi.advanceTimersByTimeAsync(turn);
  expect(h.page.reads.filter((one) => one.path === SEAT_VERSION_PATH).map((one) => one.at - start)).toEqual([2_000]);
  expect(h.instructions("agent-1")).toBe("You are agent 1, edited.");
  // A report a second later shows agent 2 edited, and the next listing falls due: both go long before 60 s.
  await vi.advanceTimersByTimeAsync(1_000);
  h.page.put("agent-2", 2, "You are agent 2, edited.");
  await h.source.report(snapshot);
  // That report goes once the startup pair's 2 * REPORT_MIN_INTERVAL_MS has passed (page-report.ts).
  await vi.advanceTimersByTimeAsync(Math.max(4_000, start + 2 * REPORT_MIN_INTERVAL_MS - Date.now()));
  expect(h.instructions("agent-2")).toBe("You are agent 2, edited.");
  expect(h.page.reads.some((one) => one.path === TOKEN_CLAIMS_PATH && one.at - start > turn && one.status === 200)).toBe(true);
  expect(h.page.busiest()).toBeLessThanOrEqual(60);
  expect(h.page.reads.filter((one) => one.status === 429)).toEqual([]);
  await h.close();
});

it("lists a pending handover again in 2 seconds on any budget, not at the sweep's pace", () => {
  // At 6 reads a minute the sweep goes every 20 seconds and the steady listing every 60.
  const schedule = pageSchedule(createPageReadBudget({ readsPerMinute: 6, log: () => undefined }).pace, true);
  schedule.claimed(true);
  expect(schedule.next([], 0)).toBe(2_000);
  vi.advanceTimersByTime(2_000);
  expect(schedule.next([], 0)).toMatchObject({ claims: true });
});
