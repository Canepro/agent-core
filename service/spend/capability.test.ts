import { describe, expect, it } from "vitest";
import { modelRouteFromConfig, readOpenRouterKeyLimit } from "../consumers/model.ts";
import { KEY_LIMIT_MAX_BYTES, KeyReadCapability, OPENROUTER_KEY_LIMIT_URL } from "./capability.ts";

// The pinned key-read capability and the OpenRouter key read that commits it:
// one fixed URL, GET with no body, one use, no caller-supplied credential
// header, and a bounded body read down to five fields. Every read goes to a
// fake transport; nothing reaches openrouter.ai. Every value is synthetic.
const later = () => performance.now() + 60_000;
const route = modelRouteFromConfig({ provider: "openrouter", id: "fixture/model", apiKey: "synthetic-router-value" });

function transport(response: () => Response) {
  const seen: { url: string; method: string | undefined; body: unknown; redirect: unknown; authorization: string | null }[] = [];
  const fetchImpl = ((url: string | URL, init?: RequestInit) => {
    seen.push({ url: url.toString(), method: init?.method, body: init?.body, redirect: init?.redirect, authorization: new Headers(init?.headers).get("authorization") });
    return Promise.resolve(response());
  }) as typeof fetch;
  return { fetchImpl, seen };
}

describe("the key-read capability", () => {
  it("binds only the fixed key URL for a key-limit read, and a /models URL for a health probe", () => {
    expect(new KeyReadCapability({ purpose: "key-limit-read", url: OPENROUTER_KEY_LIMIT_URL, expiresAt: later() }).url).toBe(OPENROUTER_KEY_LIMIT_URL);
    for (const url of ["https://openrouter.ai/api/v1/key?x=1", "https://user:pass@openrouter.ai/api/v1/key", "https://openrouter.example/api/v1/key", "http://127.0.0.1:9/key", "not a url"]) {
      expect(() => new KeyReadCapability({ purpose: "key-limit-read", url, expiresAt: later() })).toThrow("key-read-destination-refused");
    }
    expect(() => new KeyReadCapability({ purpose: "health-models", url: "https://openrouter.ai/api/v1/key", expiresAt: later() })).toThrow("key-read-destination-refused");
    expect(() => new KeyReadCapability({ purpose: "key-limit-read", url: OPENROUTER_KEY_LIMIT_URL, expiresAt: Number.NaN })).toThrow("key-read-capability-expired");
  });

  it("commits once for its own GET without a body, and voids itself on any other request", () => {
    const request = { purpose: "key-limit-read", method: "GET", url: OPENROUTER_KEY_LIMIT_URL, hasBody: false };
    const once = new KeyReadCapability({ purpose: "key-limit-read", url: OPENROUTER_KEY_LIMIT_URL, expiresAt: later() });
    once.commit(request);
    expect(once.used).toBe(true);
    expect(() => { once.commit(request); }).toThrow("key-read-capability-used");
    for (const [change, reason] of [
      [{ method: "POST" }, "key-read-method-refused"],
      [{ hasBody: true }, "key-read-body-refused"],
      [{ url: "https://openrouter.ai/api/v1/keys" }, "key-read-destination-refused"],
      [{ purpose: "health-models" }, "key-read-purpose-mismatch"],
      [{ now: Number.POSITIVE_INFINITY }, "key-read-capability-expired"],
    ] as const) {
      const capability = new KeyReadCapability({ purpose: "key-limit-read", url: OPENROUTER_KEY_LIMIT_URL, expiresAt: later() });
      expect(() => { capability.commit({ ...request, ...change }); }).toThrow(reason);
      expect(capability.voided).toBe(true);
      expect(() => { capability.commit(request); }).toThrow("key-read-capability-used");
    }
  });
});

describe("the OpenRouter key read", () => {
  const capability = () => new KeyReadCapability({ purpose: "key-limit-read", url: OPENROUTER_KEY_LIMIT_URL, expiresAt: later() });

  it("sends one GET to the fixed URL with the configured key and returns only the five limit fields", async () => {
    const fake = transport(() => Response.json({ data: { limit: 10, limit_reset: null, limit_remaining: 9.5, usage: 0.5, usage_daily: 0.25, label: "synthetic", is_free_tier: false } }, { headers: { date: "Thu, 03 Dec 2026 12:00:00 GMT" } }));
    const result = await readOpenRouterKeyLimit({ route, capability: capability(), transport: fake.fetchImpl });
    expect(fake.seen).toEqual([{ url: OPENROUTER_KEY_LIMIT_URL, method: "GET", body: undefined, redirect: "error", authorization: "Bearer synthetic-router-value" }]);
    expect(result).toEqual({ status: 200, dateHeader: "Thu, 03 Dec 2026 12:00:00 GMT", data: { limit: "10", limit_reset: null, limit_remaining: "9.5", usage: "0.5", usage_daily: "0.25" } });
  });

  it("refuses a caller-supplied credential header, a used capability and a health-probe capability before anything is sent", async () => {
    const fake = transport(() => Response.json({ data: {} }));
    for (const headers of [{ Authorization: "Bearer other" }, { "x-api-key": "other" }, { "Proxy-Authorization": "other" }] as Record<string, string>[]) {
      await expect(readOpenRouterKeyLimit({ route, capability: capability(), headers, transport: fake.fetchImpl })).rejects.toThrow("model-credential-ambiguous");
      await expect(readOpenRouterKeyLimit({ route: { ...route, headers }, capability: capability(), transport: fake.fetchImpl })).rejects.toThrow("model-credential-ambiguous");
    }
    const used = capability();
    used.commit({ purpose: "key-limit-read", method: "GET", url: OPENROUTER_KEY_LIMIT_URL, hasBody: false });
    await expect(readOpenRouterKeyLimit({ route, capability: used, transport: fake.fetchImpl })).rejects.toThrow("key-read-capability-used");
    const probe = new KeyReadCapability({ purpose: "health-models", url: "https://openrouter.ai/api/v1/models", expiresAt: later() });
    await expect(readOpenRouterKeyLimit({ route, capability: probe, transport: fake.fetchImpl })).rejects.toThrow("key-read-capability-required");
    expect(fake.seen).toEqual([]);
  });

  it("refuses a body over the bound and returns no figures for a duplicate key or a non-object body", async () => {
    const oversize = transport(() => new Response(JSON.stringify({ data: { limit: 10, pad: "x".repeat(KEY_LIMIT_MAX_BYTES) } })));
    await expect(readOpenRouterKeyLimit({ route, capability: capability(), transport: oversize.fetchImpl })).rejects.toThrow("key limit response is too large");
    for (const text of ["{\"data\":{\"limit_remaining\":9,\"limit_remaining\":900}}", "[1]", "{\"data\":\"9\"}"]) {
      const fake = transport(() => new Response(text));
      expect((await readOpenRouterKeyLimit({ route, capability: capability(), transport: fake.fetchImpl })).data).toBeUndefined();
    }
  });
});
