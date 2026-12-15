import { randomBytes } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cleanup, cli, type Fixture, fixture } from "./test/harness.ts";

// The `models` CLI group at the real CLI process boundary over the `remote` driver against a synthetic loopback
// admin listener matching service/admin/http.ts (04e11d25e) and selection.md: providers, provider-set (stdin-only
// sealed key, no ?dryRun=true), provider-remove (no ?dryRun=true), list, pick (full desired set with ifRevision,
// dryRun=true then apply, price/budget shapes, partial/held, stopped agents, revision conflicts). Synthetic tokens only.

const bearer = randomBytes(24).toString("base64url");
const providerKey = `synthetic-provider-${randomBytes(12).toString("hex")}`;
const destDigest = "a".repeat(32);

interface Seen { method: string; url: string; auth: string; ifMatch: string; body: string }
let f: Fixture, server: Server, origin = "", seen: Seen[] = [];
let replies: Record<string, [number, unknown]> = {};

const defaultProvider = { id: "openai", provider: "openai", dataPolicy: { class: "provider-attested" }, destination: destDigest, key: "set" };
const defaultListed = {
  listed: true,
  models: [
    { id: "gpt-5.5-mini", name: "GPT-5.5 Mini", routable: true, described: true, kind: { value: "chat", source: "provider" }, window: 128000, price: { value: { input: "0.25", cachedInput: "0.025", output: "2" }, source: "provider" }, routeId: "@openai/gpt-5.5-mini", owner: "admin" },
    { id: "bad id", routable: false, described: false, kind: { value: "not-stated" }, extraFees: true, retires: { value: "2026-01-01", source: "provider", passed: true } },
  ],
};

function answerFor(method: string, path: string, search: string): [number, unknown] {
  // Mirror service/admin/http.ts writeQuery on PUT/DELETE /v1/admin/providers/:id: any query string is 400 invalid-query.
  if ((method === "PUT" || method === "DELETE") && /^\/v1\/admin\/providers\/[^/]+$/.test(path) && search !== "") {
    return [400, { error: "invalid-query" }];
  }
  const key = method === "GET" ? `GET ${path}` : `${method} ${path} ${search === "?dryRun=true" ? "dry" : "real"}`;
  const hit = replies[key];
  if (hit !== undefined) return hit;
  if (method === "GET" && path === "/v1/admin/providers") return [200, { items: [defaultProvider], revision: 7 }];
  if (method === "GET" && path === "/v1/admin/providers/openai/models") return [200, defaultListed];
  if (method === "GET" && path === "/v1/admin/routes") return [200, { items: [{ id: "@openai/gpt-5.5-mini", provider: "openai", model: "gpt-5.5-mini" }] }];
  return [404, { error: "not-found" }];
}

const run = (args: string[], options: { input?: string; tty?: boolean } = {}) =>
  cli(f, args, options).then((result) => ({ ...result, out: result.stdout + result.stderr }));

function dataFile(name: string, value: string): string {
  const path = join(f.root, name);
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

beforeAll(async () => {
  f = fixture();
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://admin.invalid");
      seen.push({ method: request.method ?? "", url: request.url ?? "", auth: request.headers.authorization ?? "", ifMatch: request.headers["if-match"] ?? "", body });
      const [status, reply] = answerFor(request.method ?? "", url.pathname, url.search);
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const added = await run(["self", "targets", "add", "lab", "--team", "ledger", "--driver", "remote", "--admin", origin, "--token-file", dataFile("bearer", bearer), "--apply", "--yes"]);
  expect(added.code, added.out).toBe(0);
  const stdinTarget = await run(["self", "targets", "add", "stdin-target", "--team", "ledger", "--driver", "remote", "--admin", origin, "--token-file", "-", "--apply", "--yes"]);
  expect(stdinTarget.code, stdinTarget.out).toBe(0);
  const wsTarget = await run(["self", "targets", "add", "ws", "--team", "ledger", "--driver", "workspace", "--workspace", "http://127.0.0.1:9", "--apply", "--yes"]);
  expect(wsTarget.code, wsTarget.out).toBe(0);
});

afterAll(async () => {
  await new Promise<void>((done) => { server.close(() => { done(); }); });
  cleanup(f);
});

beforeEach(() => { seen = []; replies = {}; });

describe("the models group over the remote driver", () => {
  it("lists providers and flags missing or unreadable keys as ATTENTION", async () => {
    const ok = await run(["models", "providers", "--json"]);
    expect(ok.code, ok.out).toBe(0);
    const parsed = JSON.parse(ok.stdout) as { state: string; rows: unknown[]; evidence: string[] };
    expect(parsed.state).toBe("OK");
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.evidence[0]).toBe("openai (openai) · key set · policy provider-attested");

    replies["GET /v1/admin/providers"] = [200, { items: [{ ...defaultProvider, key: "unreadable" }], revision: 7 }];
    const attn = await run(["models", "providers"]);
    expect(attn.code, attn.out).toBe(1);
    expect(attn.stdout).toMatch(/^ATTENTION +1 model provider on lab, 1 key needs attention/);
    expect(attn.stdout).toContain("key unreadable");

    replies["GET /v1/admin/providers"] = [200, { items: [], revision: 0 }];
    const empty = await run(["models", "providers"]);
    expect(empty.code, empty.out).toBe(1);
    expect(empty.stdout).toMatch(/^ATTENTION +0 model providers on lab/);
  });

  it("plans provider-set without ?dryRun=true, reads key from piped stdin only, and applies with If-Match", async () => {
    replies["PUT /v1/admin/providers/openai real"] = [200, { ok: true, applied: true, revision: 8, auditId: "audit-p1", destination: destDigest, key: "set" }];

    const args = ["models", "provider-set", "openai", "--kind", "openai", "--data-policy", "provider-attested"];
    const planned = await run(args, { input: `${providerKey}\n` });
    expect(planned.code, planned.out).toBe(0);
    expect(planned.stdout).toMatch(/^OK +Plan only, nothing changed: set provider openai on lab/);
    expect(planned.stdout).toContain("update provider openai (openai)");
    expect(planned.stdout).toContain("key: from stdin (sealed in the engine's database)");
    expect(planned.stdout).toContain("base revision: 7");
    expect(planned.stdout).toContain("Run the same command with --apply.");
    expect(planned.out).not.toContain(providerKey);
    expect(planned.out).not.toContain(bearer);
    expect(seen.map((req) => `${req.method} ${req.url}`)).toEqual(["GET /v1/admin/providers"]);

    seen = [];
    const applied = await run([...args, "--apply", "--yes"], { input: `${providerKey}\n` });
    expect(applied.code, applied.out).toBe(0);
    expect(applied.stdout).toMatch(/^OK +Saved provider openai on lab/);
    expect(applied.stdout).toContain("applied: revision 8");
    expect(applied.stdout).toContain("audit audit-p1");
    expect(applied.out).not.toContain(providerKey);
    expect(applied.out).not.toContain(bearer);
    const putReq = seen.find((req) => req.method === "PUT");
    expect(putReq?.url).toBe("/v1/admin/providers/openai");
    expect(putReq?.ifMatch).toBe('"rev-7"');
    replies["GET /v1/admin/providers"] = [200, { items: [], revision: 0 }];
    replies["PUT /v1/admin/providers/openai real"] = [409, { error: "revision-conflict", revision: 1 }];
    seen = [];
    const stale = await run([...args, "--apply", "--yes"], { input: `${providerKey}\n` });
    expect(stale.code, stale.out).toBe(2);
    expect(seen.find((req) => req.method === "PUT")?.ifMatch).toBe('"rev-0"');
    expect(JSON.parse(putReq?.body ?? "{}")).toEqual({ provider: "openai", dataPolicy: { class: "provider-attested" }, key: providerKey });
  });

  it("refuses unsafe provider-set inputs before sending any request", async () => {
    const keyFlag = await run(["models", "provider-set", "openai", "--kind", "openai", "--data-policy", "provider-attested", "--key", providerKey]);
    expect(keyFlag.code).toBe(64);
    expect(keyFlag.stderr).toContain("has no --key");

    const tty = await run(["models", "provider-set", "openai", "--kind", "openai", "--data-policy", "provider-attested"], { tty: true });
    expect(tty.code).toBe(64);
    expect(tty.out).toContain("pipe the provider key on stdin");

    const conflict = await run(["models", "provider-set", "openai", "--kind", "openai", "--data-policy", "provider-attested", "--target", "stdin-target"], { input: `${providerKey}\n` });
    expect(conflict.code).toBe(64);
    expect(conflict.stderr).toContain("--token-file <file>");
    expect(seen).toHaveLength(0);

    const sameAsBearer = await run(["models", "provider-set", "openai", "--kind", "openai", "--data-policy", "provider-attested"], { input: `${bearer}\n` });
    expect(sameAsBearer.code).toBe(2);
    expect(sameAsBearer.stdout).toContain("own admin bearer");
    expect(sameAsBearer.out).not.toContain(bearer);
    expect(seen).toHaveLength(0);

    const shapedId = ["sk", "proj", "0".repeat(20)].join("-");
    const keyId = await run(["models", "provider-set", shapedId, "--kind", "openai", "--data-policy", "provider-attested"], { input: `${providerKey}\n` });
    expect(keyId.code).toBe(64);
    expect(keyId.out).not.toContain(shapedId);
    expect(seen).toHaveLength(0);
  });

  it("removes a provider without ?dryRun=true, rejects nonexistent route commands, and reports revision conflicts", async () => {
    replies["DELETE /v1/admin/providers/openai real"] = [200, { ok: true, applied: true, revision: 8, auditId: "audit-dp1" }];
    const planned = await run(["models", "provider-remove", "openai"]);
    expect(planned.code, planned.out).toBe(0);
    expect(planned.stdout).toMatch(/^OK +Plan only, nothing changed: remove provider openai on lab/);
    expect(planned.stdout).toContain("remove provider openai (openai) · key set · policy provider-attested and every route on it");
    expect(seen.map((req) => `${req.method} ${req.url}`)).toEqual(["GET /v1/admin/providers"]);

    seen = [];
    const removed = await run(["models", "provider-remove", "openai", "--apply", "--yes"]);
    expect(removed.code, removed.out).toBe(0);
    expect(removed.stdout).toMatch(/^OK +Removed provider openai on lab/);
    expect(removed.stdout).toContain("audit audit-dp1");
    const delReq = seen.find((req) => req.method === "DELETE");
    expect(delReq?.url).toBe("/v1/admin/providers/openai");
    expect(delReq?.ifMatch).toBe('"rev-7"');

    seen = [];
    const missing = await run(["models", "provider-remove", "missing"]);
    expect(missing.code).toBe(2);
    expect(missing.stdout).toContain("provider-not-found");
    expect(seen.filter((req) => req.method === "DELETE")).toHaveLength(0);

    replies["DELETE /v1/admin/providers/openai real"] = [409, { error: "revision-conflict", revision: 9 }];
    const stale = await run(["models", "provider-remove", "openai", "--apply", "--yes"]);
    expect(stale.code).toBe(2);
    expect(stale.stdout).toContain("revision-conflict");
    expect(stale.stdout).toContain("revision: 9");

    // Nonexistent PATCH/DELETE /routes/:id commands are not advertised or accepted.
    const noSet = await run(["models", "set", "@openai/gpt-5.5-mini", "--day-cap-usd", "5"]);
    expect(noSet.code).toBe(64);
    expect(noSet.stderr).toContain("unknown command");
    const noRm = await run(["models", "remove", "@openai/gpt-5.5-mini"]);
    expect(noRm.code).toBe(64);
    expect(noRm.stderr).toContain("unknown command");
  });

  it("lists labelled provider models and handles unlisted providers cleanly", async () => {
    const listed = await run(["models", "list", "openai"]);
    expect(listed.code, listed.out).toBe(0);
    expect(listed.stdout).toMatch(/^OK +2 models on provider openai \(1 routed\)/);
    expect(listed.stdout).toContain("gpt-5.5-mini · chat (provider) · window 128000 · $0.25/$2 per 1M (provider) · route @openai/gpt-5.5-mini (admin)");
    expect(listed.stdout).toContain("bad id · not-stated · id cannot be a route · not described · extra-fees · retired (2026-01-01)");

    replies["GET /v1/admin/providers/custom/models"] = [200, { listed: false }];
    const unlisted = await run(["models", "list", "custom"]);
    expect(unlisted.code, unlisted.out).toBe(1);
    expect(unlisted.stdout).toMatch(/^ATTENTION +Provider custom on lab does not publish a model list/);
  });

  it("runs selection dry-run then apply with full desired set, prices, budget, worst day, routeCount and stopped agents", async () => {
    const file = dataFile("selection.json", JSON.stringify({
      models: [
        { modelId: "gpt-5.5-mini", class: "priced", dailyCallCap: 100, dailyCapUsd: "2.50", prices: { input: "0.25", cachedInput: "0.025", output: "2" }, budget: { contextTokens: 64000, reservedTokens: 8000 }, enabled: true },
        { modelId: "gpt-5.5-nano", class: "unmetered", dailyCallCap: 100, budget: { contextTokens: 64000, reservedTokens: 8000 } },
      ],
    }));
    replies["PUT /v1/admin/providers/openai/selection dry"] = [200, {
      dryRun: true,
      added: ["@openai/gpt-5.5-nano"],
      changed: ["@openai/gpt-5.5-mini"],
      removed: ["@openai/old-model"],
      routes: [
        { routeId: "@openai/gpt-5.5-mini", modelId: "gpt-5.5-mini", class: "priced", dailyCapUsd: "2.50", dailyCallCap: 100, budget: { contextTokens: 64000, reservedTokens: 8000 }, priceInfo: { source: "operator", extraFees: false }, worstDay: { usd: "2.532", calls: 100, basis: "estimate" } },
        { routeId: "@openai/gpt-5.5-nano", modelId: "gpt-5.5-nano", class: "unmetered", dailyCallCap: 100, budget: { contextTokens: 64000, reservedTokens: 8000 }, priceInfo: { source: "unknown", extraFees: false }, worstDay: { calls: 100, basis: "estimate" } },
      ],
      total: { usd: "2.532", routesWithoutUsd: 1, basis: "estimate" },
      adminDayBound: { calls: 250, usd: "8.50", basis: "estimate" },
      routeCount: { count: 5, limit: 32 },
      stoppedAgents: [{ agentId: "helper", routeId: "@openai/old-model" }],
    }];
    replies["PUT /v1/admin/providers/openai/selection real"] = [200, {
      outcome: "applied",
      added: ["@openai/gpt-5.5-nano"],
      changed: ["@openai/gpt-5.5-mini"],
      removed: ["@openai/old-model"],
      stoppedAgents: [{ agentId: "helper", routeId: "@openai/old-model" }],
    }];

    const planned = await run(["models", "pick", "openai", "--file", file]);
    expect(planned.code, planned.out).toBe(0);
    expect(planned.stdout).toContain("change @openai/gpt-5.5-mini · priced · $2.50/day cap · 100 calls/day cap · budget 64000/8000 · $2.532 estimated worst day (100 calls/day)");
    expect(planned.stdout).toContain("add @openai/gpt-5.5-nano · unmetered · 100 calls/day cap · budget 64000/8000 · 100 calls/day");
    expect(planned.stdout).toContain("remove @openai/old-model");
    expect(planned.stdout).toContain("total: $2.532 estimated worst day, 1 route without USD estimate");
    expect(planned.stdout).toContain("admin day bound: 250 calls/day (~$8.50 estimate; shared across all admin routes)");
    expect(planned.stdout).toContain("routes: 5/32");
    expect(planned.stdout).toContain("stopped agents: helper (@openai/old-model)");
    const dryReq = seen.find((req) => req.method === "PUT");
    expect(dryReq?.url).toBe("/v1/admin/providers/openai/selection?dryRun=true");
    expect(dryReq?.ifMatch).toBe("");
    expect(JSON.parse(dryReq?.body ?? "{}")).toEqual({
      models: [
        { modelId: "gpt-5.5-mini", class: "priced", dailyCallCap: 100, dailyCapUsd: "2.50", prices: { input: "0.25", cachedInput: "0.025", output: "2" }, budget: { contextTokens: 64000, reservedTokens: 8000 }, enabled: true },
        { modelId: "gpt-5.5-nano", class: "unmetered", dailyCallCap: 100, budget: { contextTokens: 64000, reservedTokens: 8000 } },
      ],
      ifRevision: 7,
    });

    seen = [];
    const applied = await run(["models", "pick", "openai", "--file", file, "--apply", "--yes"]);
    expect(applied.code, applied.out).toBe(0);
    expect(applied.stdout).toMatch(/^OK +Updated models for provider openai on lab/);
    expect(applied.stdout).toContain("added: @openai/gpt-5.5-nano");
    expect(applied.stdout).toContain("changed: @openai/gpt-5.5-mini");
    expect(applied.stdout).toContain("removed: @openai/old-model");
    expect(applied.stdout).toContain("stopped agents: helper (@openai/old-model)");
    expect(seen.filter((req) => req.method === "PUT").map((req) => req.url)).toEqual([
      "/v1/admin/providers/openai/selection?dryRun=true",
      "/v1/admin/providers/openai/selection",
    ]);

    const badTestFlag = await run(["models", "pick", "openai", "--models", "gpt-5.5-mini", "--test"]);
    expect(badTestFlag.code).toBe(64);
    expect(badTestFlag.stderr).toContain("has no --test");
  });

  it("reports partly-applied, held, not-applied, stopped agents and revision conflicts on selection", async () => {
    const dryOk = {
      dryRun: true, added: ["@openai/gpt-5.5-nano"], changed: [], removed: ["@openai/old-model"],
      routes: [{ routeId: "@openai/gpt-5.5-nano", modelId: "gpt-5.5-nano", class: "unmetered", dailyCallCap: 100, priceInfo: { source: "unknown", extraFees: false }, worstDay: { calls: 100, basis: "estimate" } }],
      total: { usd: "0", routesWithoutUsd: 1, basis: "estimate" },
      adminDayBound: { calls: 250, basis: "estimate" },
      routeCount: { count: 2, limit: 32 },
      stoppedAgents: [{ agentId: "helper", routeId: "@openai/old-model" }],
    };
    replies["PUT /v1/admin/providers/openai/selection dry"] = [200, dryOk];
    replies["PUT /v1/admin/providers/openai/selection real"] = [200, {
      outcome: "partly-applied", code: "selection-partly-applied",
      added: [], changed: [], removed: ["@openai/old-model"],
      notApplied: [{ routeId: "@openai/gpt-5.5-nano", state: "held", reason: "publish-refused" }],
      stoppedAgents: [{ agentId: "helper", routeId: "@openai/old-model" }],
      hold: { document: "routes.admin", revision: 7, reason: "publish-refused", stopped: false },
      recovery: ["discard-held", "operator-resolve"],
    }];
    replies["GET /v1/admin/providers"] = [200, { revision: 7, items: [{ ...defaultProvider, routes: [
      { id: "@openai/gpt-5.5-mini", modelId: "gpt-5.5-mini", enabled: true },
    ] }] }];
    const partial = await run(["models", "pick", "openai", "--models", "gpt-5.5-mini,gpt-5.5-nano", "--apply", "--yes"]);
    expect(partial.code, partial.out).toBe(1);
    expect(partial.stdout).toMatch(/^ATTENTION +Selection partly-applied for provider openai on lab/);
    expect(partial.stdout).toContain("code: selection-partly-applied");
    expect(partial.stdout).toContain("live: @openai/gpt-5.5-mini");
    expect(partial.stdout).toContain("held: @openai/gpt-5.5-nano (publish-refused)");
    expect(partial.stdout).toContain("stopped agents: helper (@openai/old-model)");
    expect(partial.stdout).toContain("recovery (discard-held): agent-core models pick openai --models gpt-5.5-mini --target lab --apply");
    expect(partial.stdout).toContain("recovery (operator-resolve): POST /v1/admin/state/resolve for routes.admin revision 7 (keep-good or retry)");

    // A legacy response lacks disabled models. The enabled-only list and changes alone cannot reconstruct a full selection.
    replies["GET /v1/admin/providers"] = [200, { revision: 7, items: [defaultProvider] }];
    replies["GET /v1/admin/routes"] = [200, { items: [] }];
    const unavailable = await run(["models", "pick", "openai", "--models", "gpt-5.5-nano", "--apply", "--yes"]);
    expect(unavailable.code, unavailable.out).toBe(1);
    expect(unavailable.stdout).toContain("live: unavailable");
    expect(unavailable.stdout).not.toMatch(/discard-held|--clear|models pick/);
    expect(unavailable.stdout).toContain("models list openai");
    replies["GET /v1/admin/providers"] = [200, { revision: 7, items: [{ ...defaultProvider, routes: [] }] }];
    replies["PUT /v1/admin/providers/openai/selection real"] = [200, {
      outcome: "not-applied", added: [], changed: [], removed: [],
      notApplied: [{ routeId: "@openai/gpt-5.5-nano", state: "not-run", reason: "narrowing-failed" }],
      stoppedAgents: [{ agentId: "helper", routeId: "@openai/gpt-5.5-mini" }],
      hold: { document: "routes.admin", revision: 8, reason: "publish-refused", stopped: true },
      recovery: ["operator-resolve"],
    }];
    const failed = await run(["models", "pick", "openai", "--clear", "--apply", "--yes"]);
    expect(failed.code, failed.out).toBe(1);
    expect(failed.stdout).toMatch(/^ATTENTION +Selection not-applied for provider openai on lab/);
    expect(failed.stdout).toContain("live: none");
    expect(failed.stdout).toContain("not-run: @openai/gpt-5.5-nano (narrowing-failed)");
    expect(failed.stdout).toContain("hold: routes.admin revision 8 (publish-refused, stopped)");
    expect(failed.stdout).not.toContain("discard-held");

    replies["PUT /v1/admin/providers/openai/selection dry"] = [409, { error: "revision-conflict", revision: 9 }];
    const conflict = await run(["models", "pick", "openai", "--models", "gpt-5.5-mini"]);
    expect(conflict.code).toBe(2);
    expect(conflict.stdout).toContain("revision-conflict");
    expect(conflict.stdout).toContain("revision: 9");
  });

  it("refuses invalid price, budget, destination and test shapes in pick --file before any request", async () => {
    const cases: [string, unknown, string][] = [
      ["bad-dest.json", { models: [{ modelId: "gpt-5.5-mini", url: "https://evil.invalid" }] }, "cannot set provider, url, plainHttp, api or key"],
      ["bad-root.json", { models: [{ modelId: "gpt-5.5-mini" }], test: true }, "JSON array or { models: [...] }"],
      ["bad-price-key.json", { models: [{ modelId: "gpt-5.5-mini", prices: { input: "0.25", cachedInput: "0.025", output: "2", perCall: "0.01" } }] }, "Invalid prices"],
      ["bad-price-num.json", { models: [{ modelId: "gpt-5.5-mini", prices: { input: 0.25, cachedInput: "0.025", output: "2" } }] }, "Invalid prices"],
      ["bad-price-unmetered.json", { models: [{ modelId: "gpt-5.5-mini", class: "unmetered", prices: { input: "0.25", cachedInput: "0.025", output: "2" } }] }, "Invalid prices"],
      ["bad-budget-small.json", { models: [{ modelId: "gpt-5.5-mini", budget: { contextTokens: 3000, reservedTokens: 1000 } }] }, "Invalid budget"],
      ["bad-budget-margin.json", { models: [{ modelId: "gpt-5.5-mini", budget: { contextTokens: 4000, reservedTokens: 3000 } }] }, "Invalid budget"],
    ];
    for (const [name, payload, message] of cases) {
      const blocked = await run(["models", "pick", "openai", "--file", dataFile(name, JSON.stringify(payload))]);
      expect(blocked.code, name).toBe(2);
      expect(blocked.stdout, name).toContain(message);
    }
    expect(seen).toHaveLength(0);
  });

  it("explains engine refusals, rejects malformed replies, and blocks non-remote drivers", async () => {
    replies["PUT /v1/admin/providers/openai/selection dry"] = [409, { error: "routes-document-required" }];
    const singleRoute = await run(["models", "pick", "openai", "--models", "gpt-5.5-mini"]);
    expect(singleRoute.code).toBe(2);
    expect(singleRoute.stdout).toContain("routes-document-required");
    expect(singleRoute.stdout).toContain("routes file");

    replies["PUT /v1/admin/providers/openai/selection dry"] = [200, { ok: true, applied: false, routeCount: 2, routeLimit: 32 }];
    const malformedDry = await run(["models", "pick", "openai", "--models", "gpt-5.5-mini"]);
    expect(malformedDry.code).toBe(3);
    expect(malformedDry.stdout).toContain("reply-invalid");

    replies["GET /v1/admin/providers"] = [200, { wrong: true }];
    const malformed = await run(["models", "providers"]);
    expect(malformed.code).toBe(3);
    expect(malformed.stdout).toContain("reply-invalid");

    const ws = await run(["models", "providers", "--target", "ws"]);
    expect(ws.code).toBe(2);
    expect(ws.stdout).toContain("not available on the workspace driver");
  });

  it("protects revision 0 on models pick, enforces 63-char provider ids, and preserves disabled routes in discard-held recovery", async () => {
    replies["GET /v1/admin/providers"] = [200, { items: [defaultProvider], revision: 0 }];
    replies["PUT /v1/admin/providers/openai/selection dry"] = [200, {
      dryRun: true, added: ["@openai/gpt-5.5-mini"], changed: [], removed: [],
      routes: [{ routeId: "@openai/gpt-5.5-mini", modelId: "gpt-5.5-mini", class: "unmetered", dailyCallCap: 50, priceInfo: { source: "unknown", extraFees: false }, worstDay: { calls: 50, basis: "estimate" } }],
      total: { usd: "0", routesWithoutUsd: 1, basis: "estimate" },
      adminDayBound: { calls: 250, basis: "estimate" },
      routeCount: { count: 1, limit: 32 },
      stoppedAgents: [],
    }];
    const rev0 = await run(["models", "pick", "openai", "--models", "gpt-5.5-mini"]);
    expect(rev0.code, rev0.out).toBe(0);
    const rev0Put = seen.find((req) => req.method === "PUT");
    expect(JSON.parse(rev0Put?.body ?? "{}")).toEqual({ models: [{ modelId: "gpt-5.5-mini" }], ifRevision: 0 });

    // 64-char provider id is rejected before any request; 63-char id is accepted.
    seen = [];
    const tooLong = await run(["models", "provider-set", "a".repeat(64), "--kind", "openai", "--data-policy", "provider-attested"], { input: `${providerKey}\n` });
    expect(tooLong.code).toBe(64);
    expect(seen).toHaveLength(0);
    const maxId = "a".repeat(63);
    const maxOk = await run(["models", "provider-set", maxId, "--kind", "openai", "--data-policy", "provider-attested"], { input: `${providerKey}\n` });
    expect(maxOk.code, maxOk.out).toBe(0);

    // Partial-apply recovery keeps disabled admin routes from GET /providers even when GET /routes omits them.
    seen = [];
    replies["GET /v1/admin/providers"] = [200, {
      items: [{
        ...defaultProvider,
        routes: [
          { id: "@openai/gpt-5.5-mini", modelId: "gpt-5.5-mini", enabled: true },
          { id: "@openai/disabled-m", modelId: "disabled-m", enabled: false },
        ],
      }],
      revision: 8,
    }];
    replies["PUT /v1/admin/providers/openai/selection real"] = [200, {
      outcome: "partly-applied", code: "selection-partly-applied",
      added: [], changed: [], removed: [],
      notApplied: [{ routeId: "@openai/gpt-5.5-nano", state: "held", reason: "publish-refused" }],
      stoppedAgents: [],
      hold: { document: "routes.admin", revision: 8, reason: "publish-refused", stopped: false },
      recovery: ["discard-held", "operator-resolve"],
    }];
    const partial = await run(["models", "pick", "openai", "--models", "gpt-5.5-mini,disabled-m,gpt-5.5-nano", "--apply", "--yes"]);
    expect(partial.code, partial.out).toBe(1);
    expect(partial.stdout).toContain("Based on revision 8.");
    expect(partial.stdout).toContain("recovery (discard-held): agent-core models pick openai --models gpt-5.5-mini,disabled-m --target lab --apply");
  });
});
