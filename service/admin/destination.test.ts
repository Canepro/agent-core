import { afterEach, expect, it, vi } from "vitest";
import { destinationAdmitted } from "./destination.ts";

// The write-time provider fence's address look-up (ADR 0079 section 1): a resolver that stops answering refuses after
// the service fence's 2 s, and a burst of writes naming that host shares one look-up instead of filling libuv's pool.

const asked = new Map<string, number>();
vi.mock("node:dns/promises", () => ({
  lookup: (host: string) => {
    asked.set(host, (asked.get(host) ?? 0) + 1);
    return host === "slow.example" ? new Promise(() => undefined) : Promise.resolve([{ address: "1.1.1.1", family: 4 }]);
  },
}));
afterEach(() => { vi.useRealTimers(); });

it("refuses a provider address whose look-up runs past 2 s, with one look-up for a burst of writes", async () => {
  const fence = { privateRanges: [], denyRanges: [], env: {}, log: () => undefined };
  expect(await destinationAdmitted("https://fast.example/v1", fence)).toBe(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const burst = Promise.all([1, 2, 3].map(() => destinationAdmitted("https://slow.example/v1", fence)));
  await vi.advanceTimersByTimeAsync(2000);
  expect([await burst, asked.get("slow.example")]).toEqual([[false, false, false], 1]);
});
