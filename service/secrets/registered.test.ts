import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../config.ts";
import { checkJson, contentFence } from "./handoff.ts";
import { agentRegistration, currentMatcher, endServing, fence, fenceHolds, publishInstallation, publishServing, registerDerived, releasePrevious, restoreRetired, retiredWindowMs, scanGeneration, servingReady } from "./registered.ts";
import { seal } from "./types.ts";

afterEach(() => { vi.useRealTimers(); });

it("keeps two agents' keys while both serve, retires a removed one on the monotonic clock, and ignores wall-clock steps", () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"], now: Date.UTC(2026, 10, 20, 9) });
  const first = "synthetic-first-agent-key", second = "synthetic-second-agent-key";
  const shown = () => currentMatcher().text(`${first} ${second} ordinary`);
  publishInstallation([{ source: "agent:first", values: [first] }, { source: "agent:second", values: [second] }], true);
  // A reload that keeps both keeps both, however long they serve.
  vi.advanceTimersByTime(2 * retiredWindowMs);
  publishInstallation([{ source: "agent:first", values: [first] }, { source: "agent:second", values: [second] }], true);
  expect(shown()).toBe("[redacted] [redacted] ordinary");
  // The second agent leaves: its key is held for the window, measured from that moment.
  publishInstallation([{ source: "agent:first", values: [first] }], true);
  // The wall clock jumps two hours ahead; the monotonic clock has not moved, so the key is still held.
  vi.setSystemTime(Date.now() + 2 * retiredWindowMs);
  vi.advanceTimersByTime(retiredWindowMs - 1);
  expect(shown()).toBe("[redacted] [redacted] ordinary");
  // At the end of the window (exactly 60 minutes after it left) the retired key passes; the serving one is held.
  vi.advanceTimersByTime(1);
  expect(shown()).toBe(`[redacted] ${second} ordinary`);
  // A value the matcher cannot hold refuses the whole publication before anything changes.
  expect(() => { publishInstallation([{ source: "agent:first", values: ["short"] }], true); }).toThrow("token-unsupported");
  expect(shown()).toBe(`[redacted] ${second} ordinary`);
  // Restored retired values: one with its remaining protection leaves when that ends; one whose end is unknown stays.
  const timed = "synthetic-restored-timed-value", unknown = "synthetic-restored-unknown-value";
  restoreRetired([{ value: timed, remainingMs: 1000 }, { value: unknown }]);
  vi.advanceTimersByTime(1000);
  expect(currentMatcher().text(`${timed} ${unknown}`)).toBe(`${timed} [redacted]`);
  vi.advanceTimersByTime(100 * retiredWindowMs);
  expect(currentMatcher().text(unknown)).toBe("[redacted]");
});

it("rejects the managed placeholder spelling in strict registration", () => {
  const source = "agent:spelling";
  const ordinary = "synthetic-ordinary-registration";
  publishInstallation([{ source, values: [ordinary] }], true);
  expect(() => { publishInstallation([{ source, values: ["engine-managed"] }], true); }, "placeholder spelling").toThrow("token-unsupported");
  expect(currentMatcher().text(ordinary)).toBe("[redacted]");
});

it("earns ready on each publication: every failed reload step leaves the gate not ready, and another owner changes nothing", () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"], now: Date.UTC(2026, 10, 20, 9) });
  const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://fixture", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-gate-model-key", AGENT_CORE_ROCKETCHAT_APP_URL: "https://fixture.invalid", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic" });
  const alpha = (key = "synthetic-gate-model-key") => ({ source: "agent:alpha", values: [key] });
  const beta = { source: "agent:beta", values: ["synthetic-gate-beta-key"] };
  const expected = new Map([["alpha", 1], ["beta", 1]]);
  const restore = (revision: number, retired: { value: string; remainingMs?: number }[] = []) => ({ authoritative: true as const, acquisition: "acq-1", revision, retired });
  const publication = (revision: number, change: Partial<Parameters<typeof publishServing>[0]> = {}) => ({ acquisition: "acq-1", revision, expected, grants: [alpha(), beta], restore: restore(revision), ...change });
  // Missing publication: nothing serves.
  expect(servingReady("acq-1", 1)).toBe(false);
  publishServing(publication(1));
  expect(servingReady("acq-1", 1)).toBe(true);
  // Another acquisition can neither publish over the owner nor end it; the owner stays ready.
  expect(() => { publishServing({ ...publication(2), acquisition: "acq-2", restore: { ...restore(2), acquisition: "acq-2" } }); }).toThrow("serving-owned-elsewhere");
  expect(endServing("acq-2")).toBe(false);
  expect(servingReady("acq-1", 1)).toBe(true);
  // Each step of a reload, failed in turn from a ready gate: the gate reads not ready after every one.
  const steps: [string, string, Parameters<typeof publishServing>[0]][] = [
    ["stale revision", "revision-stale", publication(0)],
    ["restore not authoritative", "restore-unavailable", publication(2, { restore: { authoritative: false } })],
    ["restore for another revision", "restore-unavailable", publication(2, { restore: restore(3) })],
    ["missing expected agent", "registration-incomplete", publication(2, { grants: [alpha()] })],
    ["wrong slot count", "registration-incomplete", publication(2, { grants: [{ source: "agent:alpha", values: ["synthetic-gate-model-key", "synthetic-gate-extra-key"] }, beta] })],
    ["unsupported value", "token-unsupported", publication(2, { grants: [alpha("short"), beta] })],
    ["placeholder spelling", "token-unsupported", publication(2, { grants: [agentRegistration("alpha", { ...config, model: { ...config.model, credential: seal("engine-managed") } }), beta] })],
    ["conflicting restore records", "restore-conflict", publication(2, { restore: restore(2, [{ value: "synthetic-gate-old-key", remainingMs: 1000 }, { value: "synthetic-gate-old-key", remainingMs: 2000 }]) })],
  ];
  for (const [step, reason, failing] of steps) {
    publishServing(publication(1));
    expect(servingReady("acq-1", 1), step).toBe(true);
    expect(() => { publishServing(failing); }, step).toThrow(reason);
    expect([servingReady("acq-1", 1), servingReady("acq-1", 2)], step).toEqual([false, false]);
  }
  // The placeholder field itself is inert: a grant whose model slot holds only the placeholder registers nothing for it.
  expect(agentRegistration("alpha", { ...config, model: { ...config.model, apiKey: "engine-managed", credential: undefined } }).values).toEqual([]);
  // A reload that succeeds serves its own revision only, and keeps the rotated key held as revision 1's previous value.
  publishServing(publication(2, { grants: [alpha("synthetic-gate-model-key-2"), beta] }));
  expect([servingReady("acq-1", 1), servingReady("acq-1", 2)]).toEqual([false, true]);
  // Overlapping reloads: revision 3 rotates again. Releasing revision 1's grant retires only its key.
  publishServing(publication(3, { grants: [alpha("synthetic-gate-model-key-3"), beta] }));
  expect(() => { releasePrevious("acq-2", "alpha", 1); }).toThrow("serving-owned-elsewhere");
  releasePrevious("acq-1", "alpha", 1);
  vi.advanceTimersByTime(2 * retiredWindowMs);
  expect(currentMatcher().text("synthetic-gate-model-key synthetic-gate-model-key-2 ok")).toBe("synthetic-gate-model-key [redacted] ok");
  // Ownership loss: the owner ends serving, and nothing serves any revision.
  expect(endServing("acq-1")).toBe(true);
  expect(servingReady("acq-1", 3)).toBe(false);
});

it("keeps restored floors monotonic: no shorter restore, a floor kept across holds, and conflicting records refused whole", () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"], now: Date.UTC(2026, 10, 20, 9) });
  const longer = "synthetic-floor-longer-value", held = "synthetic-floor-held-value", other = "synthetic-floor-other-value";
  // A later, shorter restore never shortens a proven finite floor.
  restoreRetired([{ value: longer, remainingMs: 3 * retiredWindowMs }]);
  restoreRetired([{ value: longer, remainingMs: 1000 }]);
  vi.advanceTimersByTime(2 * retiredWindowMs);
  expect(currentMatcher().text(longer)).toBe("[redacted]");
  // A value held again and released keeps its restored floor beyond its local window.
  restoreRetired([{ value: held, remainingMs: 3 * retiredWindowMs }]);
  publishInstallation([{ source: "agent:floor", values: [held] }], true);
  publishInstallation([], true);
  vi.advanceTimersByTime(2 * retiredWindowMs);
  expect(currentMatcher().text(held)).toBe("[redacted]");
  vi.advanceTimersByTime(retiredWindowMs);
  expect(currentMatcher().text(`${longer} ${held}`)).toBe(`${longer} ${held}`);
  // Conflicting records for one value refuse the whole batch before any of it applies.
  expect(() => { restoreRetired([{ value: other, remainingMs: 1000 }, { value: held, remainingMs: 1000 }, { value: held, remainingMs: 2000 }]); }).toThrow("restore-conflict");
  expect(currentMatcher().text(other)).toBe(other);
});

it("never lets a restored end shorten local protection, turns an unknown end finite when it arrives, and validates the whole restore first", () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"], now: Date.UTC(2026, 10, 20, 9) });
  const local = "synthetic-restore-local-value", unknown = "synthetic-restore-unknown-value";
  publishInstallation([{ source: "agent:restore", values: [local] }], true);
  publishInstallation([], true);
  // A shorter restored end does not end the local window early.
  restoreRetired([{ value: local, remainingMs: 1000 }, { value: unknown }]);
  vi.advanceTimersByTime(retiredWindowMs - 1);
  expect(currentMatcher().text(`${local} ${unknown}`)).toBe("[redacted] [redacted]");
  vi.advanceTimersByTime(1);
  expect(currentMatcher().text(local)).toBe(local);
  // The unknown end becomes finite when the authoritative state supplies it, and its expiry preserves already-checked work.
  restoreRetired([{ value: unknown, remainingMs: 5000 }]);
  const generation = scanGeneration();
  vi.advanceTimersByTime(4999);
  expect(currentMatcher().text(unknown)).toBe("[redacted]");
  expect(scanGeneration()).toBe(generation);
  vi.advanceTimersByTime(1);
  expect(currentMatcher().text(unknown)).toBe(unknown);
  expect(scanGeneration()).toBe(generation);
  // One invalid entry refuses the whole restore: the valid one beside it is not applied.
  const valid = "synthetic-restore-valid-value";
  expect(() => { restoreRetired([{ value: valid, remainingMs: 1000 }, { value: "short" }]); }).toThrow("token-unsupported");
  expect(() => { restoreRetired([{ value: valid, remainingMs: -1 }]); }).toThrow("restore-invalid");
  expect(currentMatcher().text(valid)).toBe(valid);
});

it("keeps only rescanning handoffs across a derived addition and rejects stale or unearned serving fences", () => {
  const acquisition = "scan";
  function serve(revision: number) {
    publishServing({
      acquisition, revision, expected: new Map([["scan", 1]]),
      grants: [{ source: "agent:scan", values: ["synthetic-scan-" + String(revision)] }],
      restore: { authoritative: true, acquisition, revision, retired: [] },
    });
  }
  serve(1);
  const strict = fence("scan"), current = contentFence("scan");
  const value = "synthetic-new-derivation";
  registerDerived("scan", value);
  expect(() => { current.release('{"safe":true}'); }).not.toThrow();
  expect(() => { current.release(JSON.stringify({ value })); }).toThrow("content-withheld");
  expect(() => { checkJson(JSON.stringify({ value })); }).toThrow("content-withheld");
  expect(fenceHolds(strict, "scan")).toBe(false);

  const invalidates = (change: () => void) => {
    const before = contentFence("scan");
    change();
    expect(() => { before.release('{"safe":true}'); }).toThrow("content-withheld");
  };
  invalidates(() => { serve(2); });
  invalidates(() => { releasePrevious(acquisition, "scan", 1); });
  invalidates(() => { restoreRetired([{ value: "synthetic-restored-scan" }]); });
  invalidates(() => { endServing(acquisition); });
  const unready = contentFence("scan");
  serve(2); // Same grants, so becoming ready alone must not make this stamp valid.
  expect(() => { unready.release('{"safe":true}'); }).toThrow("content-withheld");
  invalidates(() => { publishInstallation([], true); });
  endServing(acquisition);
});
