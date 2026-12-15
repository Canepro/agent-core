import { describe, expect, it } from "vitest";
import { type Actor, ledgered } from "../ledger.ts";
import { askerActor, memoryLedger } from "../test/ledger.ts";
import { docsIndex } from "./docs.ts";

// The production cache getter returns its cached entry directly. After a
// fetch settles, retaining a thenable would retain its run scope.
describe("deployment source caches", () => {
  it("keeps settled docs values without a caller's promise and retries failed fetches", async () => {
    let reads = 0;
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchImpl = async (): Promise<Response> => {
      reads += 1;
      if (reads === 1) return new Response(null, { status: 503 });
      await gate;
      return new Response("- [Synthetic guide](https://docs.rocket.chat/docs/guide.md): A synthetic guide.");
    };
    const index = docsIndex(fetchImpl);
    const read = () => index("docs");
    const ledger = memoryLedger();
    const call = ledgered("cache_read", async () => read(), ledger, (actor: Actor) => actor, () => undefined);
    const first = { ...askerActor, runId: "run-one" };
    const second = { ...askerActor, userId: "user-two", username: "asker.two", runId: "run-two" };
    await expect(call(undefined, first)).rejects.toThrow();
    const retried = call(undefined, first);
    const concurrent = call(undefined, second);
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads).toBe(2);
    release();
    await Promise.all([retried, concurrent]);
    const recorded = structuredClone(ledger.rows);
    await call(undefined, second);
    expect(reads).toBe(2);
    expect(ledger.rows).toEqual(recorded);
    expect(Array.isArray(read())).toBe(true);
    expect(read()).not.toHaveProperty("then");
  });
});
