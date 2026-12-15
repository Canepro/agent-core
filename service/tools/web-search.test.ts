import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { seal } from "../secrets/types.ts";
import { askedBy, testAccess } from "../test/ledger.ts";
import { answerLinkHosts, catalogue, toolReaches } from "./catalogue.ts";
import { sourceCaches, teamTools } from "./index.ts";
import {
  BRAVE_SEARCH_ENDPOINT,
  canonicalWebSearchCapFile,
  createWebSearchCache,
  createWebSearchCapStore,
  DEFAULT_WEB_SEARCH_CACHE_TTL_SECONDS,
  DEFAULT_WEB_SEARCH_DAILY_CAP,
  isValidWebRehearsalUrl,
  TAVILY_SEARCH_ENDPOINT,
  validateSearxngEndpoint,
  validateWebCacheTtlSeconds,
  validateWebDailyCap,
  validateZeroWebPriceUsd,
  WEB_SEARCH_OWNER_LOST,
  WebSearchCapError,
  WebSearchConfigError,
  type WebSearchSettings,
  webSearchTools,
} from "./web-search.ts";

interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function startFakeServer(handler: (req: CapturedRequest, res: ServerResponse) => void) {
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const captured: CapturedRequest = {
        method: req.method ?? "GET", url: req.url ?? "/", headers: { ...req.headers }, body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(captured);
      handler(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}

const baseDedicatedEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  AGENT_CORE_DATABASE_URL: "postgres://agent:synthetic@127.0.0.1:5432/agent",
  AGENT_CORE_ROCKETCHAT_APP_URL: "http://127.0.0.1:3000/api/apps/public/test",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-secret-value-for-tests-only",
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-openrouter-key-for-tests-only",
  ...extra,
});

const tempDirs: string[] = [];
const trackTempDir = () => { const dir = mkdtempSync(join(tmpdir(), "web-search-test-")); tempDirs.push(dir); return dir; };
afterEach(() => { while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true }); });

function makeWebExecute(
  settings: WebSearchSettings,
  agentId: string,
  options: { fetchImpl?: typeof fetch; cache?: ReturnType<typeof createWebSearchCache>; capStore?: ReturnType<typeof createWebSearchCapStore>; logs?: Record<string, unknown>[] } = {},
) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const cfg = { ...loadConfig(baseDedicatedEnv()), web: settings };
  const built = teamTools(
    ["web_search"], cfg, fetchImpl,
    { ...testAccess(), ...(options.logs ? { log: (l) => options.logs!.push(l) } : {}) },
    sourceCaches(fetchImpl, undefined, options.cache, options.capStore),
    { agentId },
  );
  const fn = (built["web_search"] as { execute: (input: unknown, ctx: unknown) => Promise<Record<string, unknown>> }).execute;
  return (input: unknown) => fn(input, { requestContext: askedBy() });
}

describe("web_search config, free-only zero-price gate, and SearXNG validation", () => {
  it("defaults to off (none), refuses extra settings when none, and keeps web_search public-read in catalogue", () => {
    expect(loadConfig(baseDedicatedEnv()).web).toBeUndefined();
    expect(() => loadConfig(baseDedicatedEnv({ AGENT_CORE_WEB_ENDPOINT: "http://127.0.0.1:8080" }))).toThrow(/AGENT_CORE_WEB_PROVIDER/);
    expect(catalogue.web_search.name).toBe("Web search");
    expect(toolReaches("web_search")).toEqual({ room: false, files: false, credential: false, writes: false });
  });

  it("refuses missing/non-zero price and malformed API keys", async () => {
    expect(validateZeroWebPriceUsd("0")).toBe("0");
    for (const bad of [undefined, "", "0.005", "-0.001", "free"]) {
      expect(() => validateZeroWebPriceUsd(bad)).toThrow(WebSearchConfigError);
    }

    const dir = trackTempDir(), capFile = join(dir, "web-search-cap.json");

    for (const [provider, keyVar] of [["brave", "AGENT_CORE_WEB_BRAVE_API_KEY"], ["tavily", "AGENT_CORE_WEB_TAVILY_API_KEY"]] as const) {
      for (const priceEnv of [{}, { AGENT_CORE_WEB_PRICE_USD: "0.005" }] as Record<string, string>[]) {
        expect(() => loadConfig(baseDedicatedEnv({
          AGENT_CORE_WEB_PROVIDER: provider, AGENT_CORE_WEB_DATA_POLICY: "provider-attested", AGENT_CORE_WEB_CAP_FILE: capFile,
          [keyVar]: "synthetic-free-tier-key", ...priceEnv,
        }))).toThrow(WebSearchConfigError);
      }
      const okCfg = loadConfig(baseDedicatedEnv({
        AGENT_CORE_WEB_PROVIDER: provider, AGENT_CORE_WEB_DATA_POLICY: "provider-attested", AGENT_CORE_WEB_CAP_FILE: capFile,
        AGENT_CORE_WEB_PRICE_USD: "0", [keyVar]: "synthetic-free-tier-key",
      }));
      expect(okCfg.web?.provider).toBe(provider);
      expect(okCfg.web && okCfg.web.provider !== "none" ? okCfg.web.cacheTtlSeconds : -1).toBe(DEFAULT_WEB_SEARCH_CACHE_TTL_SECONDS);

      for (const badKey of ["secret-line1\r\nsecret-line2", "secret\0nul", "secret with space"]) {
        let msg = "";
        try { loadConfig(baseDedicatedEnv({ AGENT_CORE_WEB_PROVIDER: provider, AGENT_CORE_WEB_DATA_POLICY: "provider-attested", AGENT_CORE_WEB_CAP_FILE: capFile, AGENT_CORE_WEB_PRICE_USD: "0", [keyVar]: badKey })); }
        catch (err) { msg = err instanceof Error ? err.message : String(err); }
        expect(msg).toContain(keyVar);
        expect(msg).not.toContain("secret");
      }
    }
  });

  it("validates SearXNG endpoints, rehearsal URLs, and cache/cap bounds", () => {
    expect(validateSearxngEndpoint("https://search.example.com/", "provider-attested")).toBe("https://search.example.com");
    expect(validateSearxngEndpoint("http://127.0.0.1:8080/searx/", "operator-local")).toBe("http://127.0.0.1:8080/searx");
    expect(validateSearxngEndpoint("http://10.0.0.5:8080", "operator-local")).toBe("http://10.0.0.5:8080");
    for (const [url, policy] of [
      ["http://example.com", "provider-attested"], ["http://8.8.8.8:8080", "provider-attested"],
      ["https://searx.internal", "operator-local"], ["https://user:pass@search.example.com", "provider-attested"],
      ["https://search.example.com?q=1", "provider-attested"], ["file:///etc/passwd", "operator-local"],
    ] as const) expect(() => validateSearxngEndpoint(url, policy), url).toThrow("web-search-endpoint-refused");

    expect(isValidWebRehearsalUrl("http://127.0.0.1:18080")).toBe(true);
    expect(isValidWebRehearsalUrl("http://[::1]:18080")).toBe(true);
    expect(isValidWebRehearsalUrl("http://127.0.0.1:18080/path")).toBe(false);
    expect(isValidWebRehearsalUrl("https://api.search.brave.com")).toBe(false);

    expect(validateWebDailyCap(DEFAULT_WEB_SEARCH_DAILY_CAP)).toBe(50);
    expect(() => validateWebDailyCap(0)).toThrow("web-search-daily-cap-invalid");
    expect(validateWebCacheTtlSeconds(0)).toBe(0);
    expect(() => validateWebCacheTtlSeconds(-1)).toThrow("web-search-cache-ttl-invalid");
    expect(() => validateWebCacheTtlSeconds(86_401)).toThrow("web-search-cache-ttl-invalid");
    expect(() => loadConfig(baseDedicatedEnv({
      AGENT_CORE_WEB_PROVIDER: "searxng", AGENT_CORE_WEB_ENDPOINT: "http://127.0.0.1:8080",
      AGENT_CORE_WEB_DATA_POLICY: "operator-local", AGENT_CORE_WEB_CAP_FILE: "relative/cap.json",
    }))).toThrow(/AGENT_CORE_WEB_CAP_FILE/);
  });
});

describe("web_search adapters (SearXNG, Brave, Tavily) against fake local HTTP", () => {
  it("runs SearXNG: redacts emails, strips extras, handles empty/error cleanly, and keeps ADR 0037 link hosts closed", async () => {
    const dir = trackTempDir(), capFile = join(dir, "web-search-cap.json");
    let mode: "ok" | "empty" | "fail" = "ok";
    const server = await startFakeServer((_req, res) => {
      if (mode === "fail") { res.writeHead(502).end("upstream blocked"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: mode === "empty" ? [] : [{ title: "Release Notes", url: "https://untrusted.example.org/release", content: "Details for bob@example.com with extra metadata.", raw_html: "<script>alert(1)</script>" }] }));
    });
    try {
      const cfg = loadConfig(baseDedicatedEnv({ AGENT_CORE_WEB_PROVIDER: "searxng", AGENT_CORE_WEB_ENDPOINT: server.origin, AGENT_CORE_WEB_DATA_POLICY: "operator-local", AGENT_CORE_WEB_CAP_FILE: capFile, AGENT_CORE_WEB_CACHE_TTL_SECONDS: "0" }));
      expect([...answerLinkHosts(["web_search"], cfg)]).toEqual([]);
      const logs: Record<string, unknown>[] = [];
      const execute = makeWebExecute(cfg.web!, "dedicated-support", { cache: createWebSearchCache(), capStore: createWebSearchCapStore(capFile, { log: (l) => logs.push(l) }), logs });

      const result = await execute({ query: `${"word ".repeat(60)}contact alice@example.com`, freshness: "pw", count: 3 });
      expect(result).toMatchObject({ source: "web_search", provider: "searxng", untrusted: true, results: [{ title: "Release Notes", url: "https://untrusted.example.org/release", description: "Details for [redacted_email] with extra metadata." }] });
      const sentUrl = new URL(server.requests[0]!.url, server.origin);
      expect(sentUrl.pathname).toBe("/search");
      expect(sentUrl.searchParams.get("q")).not.toContain("alice@example.com");
      expect(sentUrl.searchParams.get("q")).toContain("[redacted_email]");
      expect(sentUrl.searchParams.get("time_range")).toBe("week");

      mode = "empty";
      expect(await execute({ query: "nothing here", freshness: "any", count: 2 })).toMatchObject({ noResults: true, results: [] });
      mode = "fail";
      expect(await execute({ query: "blocked engine", freshness: "pd", count: 2 })).toMatchObject({ noResults: true, results: [] });
      expect(JSON.stringify(logs)).not.toMatch(/alice@example\.com|untrusted\.example\.org/);
    } finally { await server.close(); }
  });

  it("runs zero-price Brave and Tavily adapters with approved headers, length limits, raw_content stripping, and zero key leaks", async () => {
    const dir = trackTempDir(), capFile = join(dir, "web-search-cap.json");
    const braveKey = ["synthetic", "brave", "secret", "key", "012345"].join("-");
    const tavilyKey = ["synthetic", "tavily", "secret", "key", "987654"].join("-");
    const server = await startFakeServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.method === "GET") {
        res.end(JSON.stringify({ web: { results: [{ title: "Brave Match", url: "https://brave.example.org/doc", description: "Short snippet", extra_field: "hidden" }] } }));
      } else {
        res.end(JSON.stringify({ results: [{ title: "Tavily Match", url: "https://tavily.example.org/post", content: "Concise snippet", raw_content: "FULL PAGE HTML THAT MUST NEVER REACH THE MODEL" }] }));
      }
    });
    try {
      const logs: Record<string, unknown>[] = [];
      const capStore = createWebSearchCapStore(capFile);
      const brave = makeWebExecute({ provider: "brave", endpoint: BRAVE_SEARCH_ENDPOINT, credential: seal(braveKey), pricePerSearchUsd: "0", dataPolicy: "provider-attested", dailyCap: 10, cacheTtlSeconds: 900, capFile, rehearsalUrl: server.origin }, "dedicated-brave", { cache: createWebSearchCache(), capStore, logs });
      const braveRes = await brave({ query: Array.from({ length: 60 }, (_, i) => `term${String(i)}`).join(" "), freshness: "pd", count: 2 });
      expect(braveRes).toMatchObject({ provider: "brave", results: [{ title: "Brave Match", url: "https://brave.example.org/doc", description: "Short snippet" }] });
      expect(server.requests[0]!.headers["x-subscription-token"]).toBe(braveKey);
      const sentQ = new URL(server.requests[0]!.url, server.origin).searchParams.get("q") ?? "";
      expect(sentQ.split(/\s+/).length).toBeLessThanOrEqual(50);
      expect(sentQ.length).toBeLessThanOrEqual(400);

      const tavily = makeWebExecute({ provider: "tavily", endpoint: TAVILY_SEARCH_ENDPOINT, credential: seal(tavilyKey), pricePerSearchUsd: "0", dataPolicy: "provider-attested", dailyCap: 10, cacheTtlSeconds: 900, capFile, rehearsalUrl: server.origin }, "dedicated-tavily", { cache: createWebSearchCache(), capStore, logs });
      const tavilyRes = await tavily({ query: "t".repeat(450), freshness: "pm", count: 4 });
      expect(tavilyRes).toMatchObject({ provider: "tavily", results: [{ title: "Tavily Match", url: "https://tavily.example.org/post", description: "Concise snippet" }] });
      expect(JSON.stringify([braveRes, tavilyRes, logs])).not.toMatch(new RegExp(`${braveKey}|${tavilyKey}|FULL PAGE HTML|raw_content`));
      expect(server.requests[1]!.headers["authorization"]).toBe(`Bearer ${tavilyKey}`);
      const body = JSON.parse(server.requests[1]!.body) as Record<string, unknown>;
      expect(body).toMatchObject({ search_depth: "basic", include_raw_content: false, max_results: 4, time_range: "month" });
      expect((body["query"] as string).length).toBe(400);
    } finally { await server.close(); }
  });
});

describe("durable per-agent UTC daily attempt cap and shared result cache", () => {
  it("persists cap across restart, counts timeouts, ignores invalid input, resets at UTC midnight, isolates agents, and fails closed on corrupt/unreadable/lost-owner", async () => {
    const dir = trackTempDir(), capFile = join(dir, "web-search-cap.json");
    let nowMs = Date.parse("2026-12-01T23:59:50Z"), abortMode = false;
    const server = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ web: { results: [{ title: "T", url: "https://ok.example.org/1", description: "D" }] } }));
    });
    try {
      const settings: Extract<WebSearchSettings, { provider: "brave" }> = {
        provider: "brave", endpoint: BRAVE_SEARCH_ENDPOINT, credential: seal("synthetic-key"), pricePerSearchUsd: "0",
        dataPolicy: "provider-attested", dailyCap: 2, cacheTtlSeconds: 0, capFile, rehearsalUrl: server.origin,
      };
      const fakeFetch: typeof fetch = (input, init) => abortMode ? Promise.reject(new DOMException("timeout", "TimeoutError")) : fetch(input, init);
      const store1 = createWebSearchCapStore(capFile, { now: () => nowMs });
      const execA1 = makeWebExecute(settings, "agent-a", { fetchImpl: fakeFetch, cache: createWebSearchCache(), capStore: store1 });

      expect((await execA1({ query: "   " }))["error"]).toBeTruthy();
      expect(store1.count("agent-a").used).toBe(0);
      expect((await execA1({ query: "first" }))["provider"]).toBe("brave");
      abortMode = true;
      expect((await execA1({ query: "timeout" }))["error"]).toBeTypeOf("string");
      expect(JSON.parse(readFileSync(capFile, "utf8"))).toEqual({ version: 1, agents: { "agent-a": { day: "2026-12-01", used: 2 } } });

      abortMode = false;
      const store2 = createWebSearchCapStore(capFile, { now: () => nowMs });
      const execA2 = makeWebExecute(settings, "agent-a", { fetchImpl: fakeFetch, cache: createWebSearchCache(), capStore: store2 });
      const before = server.requests.length;
      expect((await execA2({ query: "third" }))["error"]).toContain("Daily web search limit reached");
      expect(server.requests.length).toBe(before);
      expect((await makeWebExecute(settings, "agent-b", { fetchImpl: fakeFetch, cache: createWebSearchCache(), capStore: store2 })({ query: "b" }))["provider"]).toBe("brave");
      nowMs = Date.parse("2026-12-02T00:00:05Z");
      expect((await execA2({ query: "next day" }))["provider"]).toBe("brave");
      expect(store2.count("agent-a").used).toBe(1);

      // Fail-closed checks: corrupt file, unreadable directory, lost owner lock.
      let calls = 0;
      const countingFetch: typeof fetch = () => { calls += 1; return Promise.resolve(new Response(JSON.stringify({ results: [] }), { status: 200 })); };
      const sx = (f: string): Extract<WebSearchSettings, { provider: "searxng" }> => ({ provider: "searxng", endpoint: "http://127.0.0.1:8080", dataPolicy: "operator-local", dailyCap: 5, cacheTtlSeconds: 0, capFile: f });
      const corrupt = join(dir, "corrupt.json");
      writeFileSync(corrupt, "{not valid json", "utf8");
      const r1 = await (webSearchTools(countingFetch, { settings: sx(corrupt), capStore: createWebSearchCapStore(corrupt), agentId: "a1" }).web_search.execute as (i: unknown) => Promise<Record<string, unknown>>)({ query: "test" });
      expect(r1["error"]).toContain("web-search-cap-corrupt");
      expect(readFileSync(corrupt, "utf8")).toBe("{not valid json");
      const r2 = await (webSearchTools(countingFetch, { settings: sx(dir), capStore: createWebSearchCapStore(dir), agentId: "a1" }).web_search.execute as (i: unknown) => Promise<Record<string, unknown>>)({ query: "test" });
      expect(r2["error"]).toContain("web-search-cap-unreadable");
      let owned = false;
      const ownerStore = createWebSearchCapStore(join(dir, "owner.json"), { checkOwner: () => { if (!owned) throw new WebSearchCapError(WEB_SEARCH_OWNER_LOST); } });
      const r3 = await (webSearchTools(countingFetch, { settings: sx(join(dir, "owner.json")), capStore: ownerStore, agentId: "a1" }).web_search.execute as (i: unknown) => Promise<Record<string, unknown>>)({ query: "test" });
      expect(r3["error"]).toContain(WEB_SEARCH_OWNER_LOST);
      expect(calls).toBe(0);
      owned = true;
      expect(ownerStore.reserve("a1", 5)).toMatchObject({ ok: true, used: 1, limit: 5 });
    } finally { await server.close(); }
  });

  it("shares cache hits across agents without cap increment, splits freshness/count/endpoint, caps pd at 300s, skips errors/empty, and enforces concurrent cap & symlink safety", async () => {
    const dir = trackTempDir(), capFile = join(dir, "web-search-cap.json");
    let nowMs = Date.parse("2026-12-01T12:00:00Z"), serverMode: "ok" | "error" | "empty" = "ok", seq = 0;
    const server = await startFakeServer((_req, res) => {
      if (serverMode === "error") { res.writeHead(500).end("fail"); return; }
      seq += 1;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        results: serverMode === "empty" ? [] : [{ title: `Hit ${String(seq)}`, url: `https://cache.example.org/${String(seq)}`, content: "Snippet" }],
      }));
    });
    const serverB = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ results: [{ title: "From B", url: "https://b.example.org/1", content: "B" }] }));
    });
    try {
      const capStore = createWebSearchCapStore(capFile, { now: () => nowMs });
      const cache = createWebSearchCache(() => nowMs);
      const logs: Record<string, unknown>[] = [];
      const base: Extract<WebSearchSettings, { provider: "searxng" }> = {
        provider: "searxng", endpoint: server.origin, dataPolicy: "operator-local", dailyCap: 10, cacheTtlSeconds: 900, capFile,
      };
      const execA = makeWebExecute(base, "agent-a", { cache, capStore, logs });
      const execB = makeWebExecute(base, "agent-b", { cache, capStore, logs });

      expect(((await execA({ query: "Rocket.Chat   Release", freshness: "pd", count: 3 }))["results"] as { title: string }[])[0]!.title).toBe("Hit 1");
      expect(((await execA({ query: "  rocket.chat release ", freshness: "pd", count: 3 }))["results"] as { title: string }[])[0]!.title).toBe("Hit 1");
      expect(((await execB({ query: "rocket.chat release", freshness: "pd", count: 3 }))["results"] as { title: string }[])[0]!.title).toBe("Hit 1");
      expect([server.requests.length, capStore.count("agent-a").used, capStore.count("agent-b").used]).toEqual([1, 1, 0]);
      expect(logs.some((l) => l["outcome"] === "cache-hit")).toBe(true);

      // Different freshness, count, or endpoint misses cache.
      await execA({ query: "rocket.chat release", freshness: "pw", count: 3 });
      await execA({ query: "rocket.chat release", freshness: "pd", count: 5 });
      const execOtherEndpoint = makeWebExecute({ ...base, endpoint: serverB.origin }, "agent-b", { cache, capStore });
      expect(((await execOtherEndpoint({ query: "rocket.chat release", freshness: "pw", count: 3 }))["results"] as { title: string }[])[0]!.title).toBe("From B");
      expect([server.requests.length, serverB.requests.length]).toEqual([3, 1]);

      // After 301s, pd expires (300s cap) while pw (900s) stays cached.
      nowMs += 301_000;
      expect(((await execA({ query: "rocket.chat release", freshness: "pw", count: 3 }))["results"] as { title: string }[])[0]!.title).toBe("Hit 2");
      expect(server.requests.length).toBe(3);
      expect(((await execA({ query: "rocket.chat release", freshness: "pd", count: 3 }))["results"] as { title: string }[])[0]!.title).toBe("Hit 4");
      expect(server.requests.length).toBe(4);

      // Errors and empty responses are not cached; cacheTtlSeconds=0 disables cache.
      serverMode = "error";
      expect((await execA({ query: "flaky", freshness: "pw", count: 2 }))["noResults"]).toBe(true);
      serverMode = "empty";
      expect((await execA({ query: "empty", freshness: "pw", count: 2 }))["noResults"]).toBe(true);
      serverMode = "ok";
      expect(((await execA({ query: "flaky", freshness: "pw", count: 2 }))["results"] as { title: string }[])[0]!.title).toBe("Hit 6");
      expect(((await execA({ query: "empty", freshness: "pw", count: 2 }))["results"] as { title: string }[])[0]!.title).toBe("Hit 7");
      const execOff = makeWebExecute({ ...base, cacheTtlSeconds: 0 }, "agent-off", { cache, capStore });
      await execOff({ query: "no-cache", freshness: "pw", count: 2 });
      await execOff({ query: "no-cache", freshness: "pw", count: 2 });
      expect(capStore.count("agent-off").used).toBe(2);

      // Real dir + symlinked dir share one cap store; symlinked cap file itself is refused by O_NOFOLLOW; concurrent cap=1 allows only 1 send.
      const realSub = mkdtempSync(join(dir, "real-")), linkDir = join(dir, "link");
      symlinkSync(realSub, linkDir, "dir");
      expect(canonicalWebSearchCapFile(join(linkDir, "new", "cap.json"))).toBe(canonicalWebSearchCapFile(join(realSub, "new", "cap.json")));
      mkdirSync(join(realSub, "new"));
      const realCap = join(realSub, "new", "cap.json"), linkCap = join(linkDir, "new", "cap.json");
      const rReal = makeWebExecute({ ...base, dailyCap: 1, cacheTtlSeconds: 0, capFile: realCap }, "agent-sym");
      const rLink = makeWebExecute({ ...base, dailyCap: 1, cacheTtlSeconds: 0, capFile: linkCap }, "agent-sym");
      const [o1, o2] = await Promise.all([rReal({ query: "one", freshness: "pw", count: 2 }), rLink({ query: "two", freshness: "pw", count: 2 })]);
      expect([o1, o2].filter((r) => r["provider"] === "searxng")).toHaveLength(1);
      expect([o1, o2].filter((r) => r["error"] === "Daily web search limit reached for this agent; try again tomorrow.")).toHaveLength(1);
      const symCap = join(realSub, "new", "sym-cap.json");
      symlinkSync(realCap, symCap);
      expect((await makeWebExecute({ ...base, dailyCap: 1, cacheTtlSeconds: 0, capFile: symCap }, "agent-sym")({ query: "sym" }))["error"]).toContain("web-search-cap-unreadable");
    } finally {
      await server.close();
      await serverB.close();
    }
  });

  it("bounds the in-process cache to 256 entries and prunes expired entries before live ones", () => {
    let now = 10_000;
    const bounded = createWebSearchCache(() => now);
    for (let i = 0; i < 256; i += 1) {
      bounded.set(`k-${String(i)}`, [{ title: "T", url: "https://e.invalid/1", description: "D" }], i === 0 ? 1_000 : 60_000);
    }
    expect(bounded.size()).toBe(256);
    now += 2_000;
    bounded.set("k-extra", [{ title: "T", url: "https://e.invalid/2", description: "D" }], 60_000);
    expect(bounded.size()).toBe(256);
    expect(bounded.get("k-0")).toBeUndefined();
    expect(bounded.get("k-1")).toBeDefined();
    expect(bounded.get("k-extra")).toBeDefined();
  });
});
