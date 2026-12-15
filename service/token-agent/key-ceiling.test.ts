import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, modelConfig } from "../config.ts";
import type { SpendBook, SpendReserve } from "./accounting.ts";
import { keyCeiling, keyCeilingSpend, keyReadGraceSeconds, keyReadSeconds, openRouterKeyRead } from "./key-ceiling.ts";

// The OpenRouter key's own limit on the token route (key-ceiling.ts): which keys qualify under the host's day budget,
// a total-only key's room across open holds and charges, one bounded grace for every read with no fresh figures, an
// immediate pause on a refused read, and a room rebased only when two reads agree. Every read goes to a fake transport; nothing reaches
// openrouter.ai. The clock is `performance.now()`, mocked where a test moves it. All values are synthetic.

const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });
const ceiling = 1_000_000_000n;

type Answer = Record<string, unknown> | number | Error | Response;

/** A fake provider: each read answers the next scripted body (an object is JSON `data`, a number an HTTP status, an Error a transport throw, a Response itself). */
function fakeKey(answers: Answer[]) {
  const seen: { url: string; method: string; body: unknown; redirect: unknown }[] = [];
  const transport = ((url: string | URL, init?: RequestInit) => {
    seen.push({ url: url.toString(), method: init?.method ?? "GET", body: init?.body, redirect: init?.redirect });
    const next = answers.shift() ?? 500;
    if (next instanceof Error) return Promise.reject(next);
    if (next instanceof Response) return Promise.resolve(next);
    if (typeof next === "number") return Promise.resolve(new Response("{}", { status: next }));
    return Promise.resolve(Response.json({ data: next }));
  }) as typeof fetch;
  return { transport, seen };
}

function ceilingOf(answers: Answer[], graceMs?: number) {
  const fake = fakeKey(answers);
  const logs: Record<string, unknown>[] = [];
  const key = keyCeiling({ hostCeilingNano: ceiling, read: openRouterKeyRead(modelConfig(config), fake.transport), log: (line) => { logs.push(line); }, graceMs });
  return { key, logs, seen: fake.seen };
}

/** The hold a reserve gave, failing the test on a refusal. */
function held(reserved: SpendReserve) {
  if (typeof reserved !== "object") throw new Error(`no hold: ${String(reserved)}`);
  return reserved;
}

/** Moves `performance.now()` to whatever the test sets; restored after each test. */
function clock() {
  const at = { now: 0 };
  vi.spyOn(performance, "now").mockImplementation(() => at.now);
  return at;
}
afterEach(() => { vi.restoreAllMocks(); });

const total = (remaining: number, usage: number, limit = 10) => ({ limit, limit_reset: null, limit_remaining: remaining, usage });

/** An in-memory day book that admits everything, recording what was held, given back, kept and charged. */
function book() {
  const events: string[] = [];
  const spend: SpendBook = {
    reserve: (agentId, _budget, amount) => {
      events.push(`hold ${agentId} ${String(amount)}`);
      return Promise.resolve({ release: () => { events.push("release"); return Promise.resolve(); }, keep: () => { events.push("keep"); return Promise.resolve(); } });
    },
    charge: (agentId, _at, amount) => { events.push(`charge ${agentId} ${String(amount)}`); return Promise.resolve(); },
  };
  return { spend, events };
}

describe("the OpenRouter key's own limit on the token route", () => {
  it("qualifies a daily key at or under the host's day budget and pauses every other key until a good read", async () => {
    const { key, logs, seen } = ceilingOf([
      { limit: 0.5, limit_reset: "daily", limit_remaining: 0.5, usage: 0 },
      { limit: 2, limit_reset: "daily", limit_remaining: 2, usage: 0 },
      { limit: null, limit_reset: null, limit_remaining: null, usage: 0 },
      { limit: 1, limit_reset: "weekly", limit_remaining: 1, usage: 0 },
      503,
      { limit: 1, limit_reset: "daily", limit_remaining: 1, usage: 0 },
    ]);
    // Paused before the first read: nothing is held on an unread key.
    expect([key.paused(), key.take(1n)]).toEqual(["read-failed", undefined]);
    const states: unknown[] = [];
    for (let read = 0; read < 6; read++) {
      await key.refresh();
      states.push([key.paused(), key.take(1n) === undefined ? "refused" : "held"]);
    }
    expect(states).toEqual([
      [undefined, "held"], ["key-limit-above-ceiling", "refused"], ["key-limit-missing", "refused"], ["limit-reset-not-daily", "refused"], ["read-failed", "refused"], [undefined, "held"],
    ]);
    expect(logs.map((line) => [line["event"], line["reason"] ?? line["rule"]])).toEqual([
      ["token-agent-key-ready", "daily"], ["token-agent-key-paused", "key-limit-above-ceiling"], ["token-agent-key-paused", "key-limit-missing"],
      ["token-agent-key-paused", "limit-reset-not-daily"], ["token-agent-key-paused", "read-failed"], ["token-agent-key-ready", "daily"],
    ]);
    // Every read is the one pinned key read: GET, no body, no redirect, OpenRouter's /key alone.
    expect(new Set(seen.map((one) => JSON.stringify(one)))).toEqual(new Set([JSON.stringify({ url: "https://openrouter.ai/api/v1/key", method: "GET", redirect: "error" })]));
    expect(JSON.stringify(logs)).not.toContain("synthetic-router-value");
  });

  it("keeps a total-only key's room across open holds and charges and never grows it from a read", async () => {
    const { key } = ceilingOf([total(0.1, 9.9), total(0.09, 9.91)]);
    const { spend, events } = book();
    const keyed = keyCeilingSpend(spend, key, () => undefined);
    await key.refresh();
    expect(key.room()).toBe(100_000_000n);
    // Two holds of 40,000,000 fit the 100,000,000 room; a third does not, and never reaches the day book.
    const first = held(await keyed.reserve("alpha", undefined, 40_000_000));
    const second = held(await keyed.reserve("beta", undefined, 40_000_000));
    expect(await keyed.reserve("alpha", undefined, 40_000_000)).toBeUndefined();
    expect(key.room()).toBe(20_000_000n);
    // A charge leaves the room at once, before its hold is given back.
    await keyed.charge("alpha", new Date(), 30_000_000);
    expect(key.room()).toBe(0n);
    await first.release();
    await second.keep();
    expect(key.room()).toBe(30_000_000n);
    expect(events).toEqual(["hold alpha 40000000", "hold beta 40000000", "charge alpha 30000000", "release", "keep"]);
    // A later read's remaining of 90,000,000 is above the room left: the room stays 30,000,000.
    await key.refresh();
    expect([key.paused(), key.room()]).toEqual([undefined, 30_000_000n]);
  });

  it("counts holds taken under a daily key when the same key turns total, and ends each hold once", async () => {
    const { key } = ceilingOf([
      { limit: 1, limit_reset: "daily", limit_remaining: 1, usage: 0 },
      { limit: 10, limit_reset: null, limit_remaining: 0.06, usage: 9.94 },
    ]);
    const { spend } = book();
    const keyed = keyCeilingSpend(spend, key, () => undefined);
    await key.refresh();
    const first = held(await keyed.reserve("alpha", undefined, 50_000_000));
    const second = held(await keyed.reserve("beta", undefined, 50_000_000));
    await key.refresh();
    // 60,000,000 remaining less the two daily holds still open leaves nothing for a third.
    expect([key.paused(), key.room(), await keyed.reserve("alpha", undefined, 50_000_000)]).toEqual([undefined, 0n, undefined]);
    await first.release();
    await first.release();
    expect(key.room()).toBe(10_000_000n);
    await second.keep();
    expect(key.room()).toBe(10_000_000n);
  });

  it("gives the key's room back when the day book refuses, and reads the key-read settings strictly", async () => {
    const { key } = ceilingOf([{ limit: 10, limit_reset: null, limit_remaining: 0.1, usage: 1 }]);
    await key.refresh();
    const refusing: SpendBook = { reserve: () => Promise.resolve(undefined), charge: () => Promise.resolve() };
    const logs: Record<string, unknown>[] = [];
    expect(await keyCeilingSpend(refusing, key, (line) => { logs.push(line); }).reserve("alpha", 0, 60_000_000)).toBeUndefined();
    expect(key.room()).toBe(100_000_000n);
    expect(await keyCeilingSpend(refusing, key, (line) => { logs.push(line); }).reserve("alpha", 0, 200_000_000)).toBeUndefined();
    expect(logs).toEqual([{ event: "token-agent-key-refused", agentId: "alpha", reason: "key-room-exhausted" }]);
    expect([keyReadSeconds(undefined), keyReadSeconds(""), keyReadSeconds("5"), keyReadSeconds("300")]).toEqual([undefined, undefined, 5, 300]);
    for (const bad of ["4", "86401", "1.5", "soon"]) expect(() => keyReadSeconds(bad)).toThrow("setting-invalid: TOKEN_AGENT_KEY_READ_SECONDS");
    expect([undefined, "", "0", "300"].map((value) => keyReadGraceSeconds(value))).toEqual([30, 30, 0, 300]);
    for (const bad of ["-1", "301", "1.5", " ", "soon"]) expect(() => keyReadGraceSeconds(bad)).toThrow("setting-invalid: TOKEN_AGENT_KEY_READ_GRACE_SECONDS");
    // Grace is measured from the last good read, so non-zero grace must be at least twice TOKEN_AGENT_KEY_READ_SECONDS.
    expect([keyReadGraceSeconds("0", 60), keyReadGraceSeconds("30", 15), keyReadGraceSeconds(undefined, 15), keyReadGraceSeconds("30", 5), keyReadGraceSeconds(undefined, undefined)]).toEqual([0, 30, 30, 30, 30]);
    for (const [value, readSeconds] of [[undefined, 60], ["", 60], ["29", 15]] as const) expect(() => keyReadGraceSeconds(value, readSeconds)).toThrow("setting-invalid");
  });

  // Regression: a single 429 (or any read with no fresh figures) paused every answer at once; a 401 rode out the grace.
  it("rides out every read with no fresh figures on the last good ones for the grace, then pauses, and pauses at once on a refusal", async () => {
    const at = clock();
    const noFreshRead: [string, () => Answer][] = [
      ["transport", () => new TypeError("fetch failed")], ["status-5xx", () => 503], ["status-429", () => 429], ["status-408", () => 408], ["status-other", () => 404],
      ["bad-body", () => new Response("{}")], ["bad-body", () => ({ ...total(0.1, 9.9), limit: "ten" })], ["bad-body", () => ({ ...total(0.1, 9.9), usage: null })],
    ];
    for (const [outcome, fail] of noFreshRead) {
      at.now = 0;
      const { key } = ceilingOf([total(0.1, 9.9), fail(), fail()]);
      const keyed = keyCeilingSpend(book().spend, key, () => undefined);
      await key.refresh();
      at.now = 10_000;
      await key.refresh();
      // Open on the last good room, which still binds: a hold over it is out of budget, and a charge leaves it at once.
      expect([outcome, key.paused(), key.room(), await keyed.reserve("alpha", undefined, 200_000_000)]).toEqual([outcome, undefined, 100_000_000n, undefined]);
      await keyed.charge("alpha", new Date(), 30_000_000);
      at.now = 20_000;
      await key.refresh();
      expect([outcome, key.paused(), key.room()]).toEqual([outcome, undefined, 70_000_000n]);
      // Past the bound it pauses even before the next read, as unavailable rather than out of budget.
      at.now = 30_001;
      expect([outcome, key.paused(), await keyed.reserve("alpha", undefined, 1)]).toEqual([outcome, "read-failed", "spend-unavailable"]);
    }
    // A refusal pauses at once inside the grace; so does any failure with no grace, or before a first good read, which
    // then keeps no room to block the next good one. A good read that agrees with the last room resumes.
    const atOnce: [Answer[], number | undefined][] = [
      [[total(0.1, 9.9), 401], undefined], [[total(0.1, 9.9), 403], undefined], [[total(0.1, 9.9), new Response("x".repeat(20_000))], undefined],
      [[total(0.1, 9.9), 503], 0], [[503], undefined], [[{ ...total(0.1, 9.9), usage: null }], undefined],
    ];
    for (const [answers, graceMs] of atOnce) {
      at.now = 0;
      const reads = answers.length;
      const { key } = ceilingOf([...answers, total(0.09, 9.91)], graceMs);
      for (let read = 0; read < reads; read++) await key.refresh();
      at.now = 1_000;
      expect([key.paused(), await keyCeilingSpend(book().spend, key, () => undefined).reserve("alpha", undefined, 1)]).toEqual(["read-failed", "spend-unavailable"]);
      await key.refresh();
      expect([key.paused(), key.room()]).toEqual([undefined, 90_000_000n]);
    }
  });

  it("logs a failed read's pause with a fixed cause and outcome class only, never a status text, body or figure", async () => {
    const leaky = (status: number) => new Response("upstream sk-or-v1-leaked remaining 4.2", { status, statusText: "Leaky Gateway" });
    const answers: Answer[] = [
      new TypeError("fetch failed sk-or-v1-leaked"), leaky(503), leaky(429), leaky(408), leaky(418),
      Response.json({ data: { ...total(0.1, 9.9), limit_remaining: "sk-or-v1-leaked" } }), leaky(401), leaky(403), new Response("sk-or-v1-leaked".repeat(2_000)),
    ];
    const lines: Record<string, unknown>[] = [];
    for (const answer of answers) {
      // No grace: every failed read after a good one pauses, so each logs its class.
      const { key, logs } = ceilingOf([total(0.1, 9.9), answer], 0);
      await key.refresh();
      await key.refresh();
      lines.push(...logs.filter((line) => line["event"] === "token-agent-key-paused"));
    }
    const expired = (outcome: string) => ({ event: "token-agent-key-paused", reason: "read-failed", cause: "no-fresh-read-expired", outcome });
    const refused = (outcome: string) => ({ event: "token-agent-key-paused", reason: "read-failed", cause: "key-refused", outcome });
    expect(lines).toEqual([
      expired("transport"), expired("status-5xx"), expired("status-429"), expired("status-408"), expired("status-other"), expired("bad-body"),
      refused("status-401"), refused("status-403"), refused("consumer-refused"),
    ]);
    for (const leak of ["sk-or-v1", "Leaky", "4.2", "0.1", "9.9", "synthetic-router-value"]) expect(JSON.stringify(lines)).not.toContain(leak);
  });

  // Regression: a top-up, a usage reset or one late replica read paused every answer, and the next read stayed paused.
  it("never pauses a total key on a read that disagrees with its room: lowers at once, raises only when a second read agrees", async () => {
    const run = (answers: Answer[]) => {
      const fixture = ceilingOf(answers);
      return { ...fixture, keyed: keyCeilingSpend(book().spend, fixture.key, () => undefined), rebases: () => fixture.logs.filter((line) => line["event"] === "token-agent-key-rebased") };
    };
    // A top-up: read 1 raises nothing, read 2 agrees and rebases, less what was charged between them.
    const topUp = run([total(0.1, 9.9), total(5.1, 9.9, 15), total(5.1, 9.9, 15)]);
    await topUp.key.refresh();
    await topUp.keyed.charge("alpha", new Date(), 30_000_000);
    await topUp.key.refresh();
    expect([topUp.key.paused(), topUp.key.room(), topUp.rebases()]).toEqual([undefined, 70_000_000n, []]);
    await topUp.keyed.charge("alpha", new Date(), 30_000_000);
    await topUp.key.refresh();
    expect([topUp.key.paused(), topUp.key.room()]).toEqual([undefined, 5_070_000_000n]);
    expect(topUp.logs).toEqual([{ event: "token-agent-key-ready", rule: "total" }, { event: "token-agent-key-rebased" }]);
    // A usage reset with a lower remaining bites on read 1; a read that agrees with the old room then drops the candidate,
    // so a read agreeing only with that dropped candidate rebases nothing.
    const lower = run([total(0.1, 9.9), total(0.05, 0), total(0.04, 9.96), total(0.05, 0.01)]);
    await lower.key.refresh();
    await lower.keyed.charge("alpha", new Date(), 30_000_000);
    await lower.key.refresh();
    expect([lower.key.paused(), lower.key.room()]).toEqual([undefined, 50_000_000n]);
    await lower.key.refresh();
    expect([lower.key.paused(), lower.key.room()]).toEqual([undefined, 40_000_000n]);
    await lower.key.refresh();
    expect([lower.key.paused(), lower.key.room(), lower.rebases()]).toEqual([undefined, 40_000_000n, []]);
    // Two reads that disagree with the room and each other: the second replaces the first, and only a third agreeing
    // with the second rebases.
    const jitter = run([total(0.1, 9.9), total(5, 0), total(6, 0), total(6, 0)]);
    for (let read = 0; read < 3; read++) await jitter.key.refresh();
    expect([jitter.key.paused(), jitter.key.room(), jitter.rebases()]).toEqual([undefined, 100_000_000n, []]);
    await jitter.key.refresh();
    expect([jitter.key.paused(), jitter.key.room(), jitter.rebases()]).toEqual([undefined, 6_000_000_000n, [{ event: "token-agent-key-rebased" }]]);
  });

  it("reports atomic balance for total keys: rebases remaining and limit together on top-up, lowers limit immediately, and omits daily, paused, or zero-limit keys", async () => {
    const { key } = ceilingOf([
      total(15, 85, 100),
      total(415, 85, 500),
      total(415, 85, 500),
      total(365, 85, 450),
      { limit: 0, limit_reset: null, limit_remaining: 0, usage: 85 },
      { limit: 1, limit_reset: "daily", limit_remaining: 1, usage: 0 },
      total(20, 85, 100),
      total(20, 85, 100),
      401,
    ]);
    // Unread key is paused: no balance.
    expect(key.balance()).toBeUndefined();
    await key.refresh();
    expect(key.balance()).toEqual({ remainingNano: 15_000_000_000n, limitNano: 100_000_000_000n });
    const hold = key.take(5_000_000_000n);
    expect(key.balance()).toEqual({ remainingNano: 10_000_000_000n, limitNano: 100_000_000_000n });
    hold?.end(false);
    // Read 1 of a top-up keeps both remaining and limit on the old snapshot (no ratio tear).
    await key.refresh();
    expect(key.balance()).toEqual({ remainingNano: 15_000_000_000n, limitNano: 100_000_000_000n });
    // Read 2 agrees: remaining and limit rebase atomically together.
    await key.refresh();
    expect(key.balance()).toEqual({ remainingNano: 415_000_000_000n, limitNano: 500_000_000_000n });
    // A single-read downward limit edit applies immediately.
    await key.refresh();
    expect(key.balance()).toEqual({ remainingNano: 365_000_000_000n, limitNano: 450_000_000_000n });
    // A zero-limit total key omits balance immediately to prevent divide-by-zero in alerts.
    await key.refresh();
    expect(key.balance()).toBeUndefined();
    // A daily key omits balance.
    await key.refresh();
    expect(key.balance()).toBeUndefined();
    // Back to total (two agreeing reads rebase from zero room), then paused on 401 omits balance immediately.
    await key.refresh();
    await key.refresh();
    expect(key.balance()).toEqual({ remainingNano: 20_000_000_000n, limitNano: 100_000_000_000n });
    await key.refresh();
    expect(key.balance()).toBeUndefined();
  });
});
