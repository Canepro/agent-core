import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresStore } from "@mastra/pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run as command } from "../../tools/cli/commands/usage.ts";
import { imageDriver } from "../../tools/cli/drivers/image.ts";
import { relayVerifier } from "../consumers/rocketchat-token.ts";
import { parseModelRoutes, routesUsageSettings } from "../model-catalogue.ts";
import { seal } from "../secrets/types.ts";
import { signedHeaders } from "../signing.ts";
import { ownDatabase, ownPool } from "../test/own-database.ts";
import { readTokenUsage, settleAll, type UsageReport, usageRecorder, usageReport } from "../usage.ts";
import { postgresTokenUsage } from "./accounting.ts";
import { usageIngress } from "./ingress.ts";

// `agent-core usage` on the token engine (named Coordinator item 1): the CLI asks the engine's signed POST /v1/usage
// first, which waits up to two seconds for every agent's queued count writes and reads them with every route's prices
// and class; it reads the database itself only when the engine cannot be reached, and says so only then. The door
// takes a small signed body once, and refuses any other. The engine's transport is the only fake: the door, the CLI
// command, the signatures, the settle barrier and the SQL are real. Every figure and secret is synthetic.

const url = ownDatabase("usage_door");
const pool = ownPool(url);
const dirs: string[] = [];
afterEach(() => { vi.unstubAllGlobals(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const relaySecret = "synthetic-relay-secret-for-usage-0001";
const routes = JSON.stringify({ version: 1, routes: [
  { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: "/run/secrets/model-keys/groq_api_key", class: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } },
  { id: "openai/gpt-6-luna", provider: "openai", modelId: "gpt-6-luna", apiKeyFile: "/run/secrets/model-keys/openai_api_key", class: "priced", prices: { input: "1", cachedInput: "0.5", output: "2" }, dailyCapUsd: "5", dataPolicy: { class: "provider-attested" } },
] });
/** A loopback HTTP server answering every request with `answer`; closed after the test. */
async function loopback(answer: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer((request, response) => { request.resume(); answer(request, response); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no loopback port");
  return `http://127.0.0.1:${String(address.port)}`;
}
/** A loopback port nothing listens on: a server bound, then closed. */
async function closedPort(): Promise<string> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  if (address === null || typeof address === "string") throw new Error("no loopback port");
  return `http://127.0.0.1:${String(address.port)}`;
}
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

const deferred = () => { let resolve: () => void = () => undefined; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; };

describe.skipIf(url === undefined)("the token engine's usage door and agent-core usage", () => {
  it("answers settled usage across every agent and route, so the CLI reports OK from the engine, and falls back only when it is unreachable", async () => {
    if (pool === undefined || url === undefined) throw new Error("no test database");
    const schema = `usage_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await pool.query(`create schema ${schema}`);
    const dir = mkdtempSync(join(tmpdir(), "usage-door-"));
    dirs.push(dir);
    writeFileSync(join(dir, "relay-secret"), relaySecret, { mode: 0o600 });
    const env = { TOKEN_AGENT_REGISTRY: "/run/token-agent/registry.json", TOKEN_AGENT_SCHEMA: schema, AGENT_CORE_DATABASE_URL: url, AGENT_CORE_SERVICE_URL: "http://engine.invalid:8090", TOKEN_AGENT_RELAY_SECRET_FILE: join(dir, "relay-secret"), TOKEN_AGENT_MODEL_ROUTES: routes };
    const settings = routesUsageSettings(env, parseModelRoutes(JSON.parse(routes), "TOKEN_AGENT_MODEL_ROUTES"));
    // Two agents on two routes; beta's write is held until the door has started waiting for it.
    const held = deferred();
    const alpha = usageRecorder(await postgresTokenUsage(pool, schema, 400, "alpha"), () => undefined);
    const betaStore = await postgresTokenUsage(pool, schema, 400, "beta");
    const beta = usageRecorder({ ...betaStore, write: async (call) => { await held.promise; await betaStore.write(call); } }, () => undefined);
    alpha.record({ model: "groq/openai/gpt-oss-20b", purpose: "answer", inputTokens: 1000, outputTokens: 500 });
    beta.record({ model: "openai/gpt-6-luna", purpose: "answer", inputTokens: 1_000_000, outputTokens: 500_000 });
    const storage = new PostgresStore({ id: "usage-door", connectionString: url, schemaName: schema, disableInit: true });
    const logs: Record<string, unknown>[] = [];
    let waiting = 0;
    const door = usageIngress({ verify: relayVerifier(seal(relaySecret)), log: (line) => { logs.push(line); }, usage: async () => {
      const settling = settleAll([alpha, beta]);
      waiting += 1;
      held.resolve();
      const consistency = await settling;
      return { ...await readTokenUsage(storage.db, schema, settings), consistency };
    } });
    try {
      vi.stubGlobal("fetch", (input: string, init: RequestInit) => door(new Request(input, init)));
      const answer = await command({ driver: imageDriver(env), args: [], flags: {}, root: process.cwd(), where: "this engine" });
      expect(waiting).toBe(1);
      expect(answer.state).toBe("OK");
      expect(answer.evidence?.join("\n")).not.toContain("unreachable");
      expect(answer.usage).toMatchObject({ consistency: { source: "service", settled: true, failedWrites: 0 }, currency: "USD", month: { total: { calls: "2" }, estimatedCost: "2" } });
      expect((answer.usage as UsageReport).month.rows.map((row) => [row.model, row.estimatedCost])).toEqual([["groq/openai/gpt-oss-20b", "0"], ["openai/gpt-6-luna", "2"]]);

      // The door: POST only, a small body, the relay's signature, each nonce once.
      const body = JSON.stringify({ kind: "usage", nonce: randomUUID() });
      const post = (text: string, key = relaySecret, method = "POST") => door(new Request("http://engine.invalid/v1/usage", { method, headers: signedHeaders(key, text), ...(method === "POST" ? { body: text } : {}) }));
      expect((await post(body, relaySecret, "GET")).status).toBe(405);
      expect((await post(JSON.stringify({ kind: "usage", nonce: randomUUID(), pad: "x".repeat(1000) }))).status).toBe(413);
      expect((await post(body, "a-forged-secret-value-0123456789")).status).toBe(401);
      expect((await post(JSON.stringify({ kind: "usage", nonce: randomUUID(), window: "all" }))).status).toBe(400);
      expect((await post(body)).status).toBe(200);
      expect((await post(body)).status).toBe(401);
      expect(logs.map((line) => [line["door"], line["reason"]])).toEqual([["usage", "method"], ["usage", "size"], ["usage", "signature"], ["usage", "shape"], ["usage", "replay"]]);

      // An engine that refuses the read is reported as such; only one that cannot be reached is read around.
      vi.stubGlobal("fetch", (input: string, init: RequestInit) => door(new Request(input, { ...init, headers: signedHeaders("a-forged-secret-value-0123456789", typeof init.body === "string" ? init.body : "") })));
      await expect(command({ driver: imageDriver(env), args: [], flags: {}, root: process.cwd(), where: "this engine" })).rejects.toThrow("The running service refused the usage read");
      // Nothing listens where the CLI looks: the real fetch's refused connection is the one case read around.
      vi.unstubAllGlobals();
      const fallback = await command({ driver: imageDriver({ ...env, AGENT_CORE_SERVICE_URL: await closedPort() }), args: [], flags: {}, root: process.cwd(), where: "this engine" });
      const read = fallback.usage as UsageReport;
      expect(read.consistency).toEqual({ source: "database", settled: false });
      expect(fallback.evidence?.[0]).toContain("Read directly from the database because the service is unreachable");
      expect(read.month.rows.map((row) => [row.model, row.estimatedCost])).toEqual([["groq/openai/gpt-oss-20b", "0"], ["openai/gpt-6-luna", "2"]]);
    } finally { await storage.close(); }
  });
});

describe("agent-core usage on the token engine refuses whatever is not a reachable engine's whole report", () => {
  // No database is reachable here: a read around the engine would fail with its own message, never these.
  const env = (service: string) => ({ TOKEN_AGENT_REGISTRY: "/run/token-agent/registry.json", AGENT_CORE_SERVICE_URL: service, AGENT_CORE_ROCKETCHAT_APP_SECRET: relaySecret, AGENT_CORE_DATABASE_URL: "postgres://agent:synthetic@db.invalid:5432/agent" });
  const read = (service: string) => command({ driver: imageDriver(env(service)), args: [], flags: {}, root: process.cwd(), where: "this engine" });
  const report = (): Record<string, unknown> => ({ ...usageReport({ prices: {}, warningPercent: "80", retentionDays: 400 }, new Date(), { daily: [], totals: [] }), consistency: { source: "service", settled: true, failedWrites: 0 } });
  const answering = (body: unknown, status = 200) => loopback((_request, response) => { response.writeHead(status, { "content-type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body)); });

  it("blocks a redirect, an HTTP refusal, a timeout and a failure that is not a refused connection, with no database read", async () => {
    const redirect = await loopback((_request, response) => { response.writeHead(302, { location: "http://127.0.0.1:9/v1/usage" }).end(); });
    await expect(read(redirect)).rejects.toThrow("The running service refused the usage read");
    await expect(read(await answering({ error: "refused" }, 401))).rejects.toThrow("The running service refused the usage read");
    vi.stubGlobal("fetch", () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")));
    await expect(read("http://engine.invalid:8090")).rejects.toThrow("The running service's usage read did not finish");
    // A certificate the client refused: the service may be there, so it is never read around.
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("synthetic"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }) })));
    await expect(read("https://engine.invalid:8090")).rejects.toThrow("The running service's usage read failed before it answered");
    vi.unstubAllGlobals();
  });

  it("blocks a success status other than 200, even with a whole valid report, with no database read", async () => {
    // 202 accepted and 206 partial content are not a settled whole report (B-SOL-10); the body alone would pass.
    for (const status of [202, 206]) await expect(read(await answering(report(), status))).rejects.toThrow("The running service refused the usage read");
  });

  it("blocks a body that is not JSON, holds only the completion, or carries malformed periods, totals or amounts or a budget state that is not a word", async () => {
    // The whole report as the engine builds it passes, so each refusal below is its own defect.
    expect((await read(await answering(report()))).usage).toMatchObject({ consistency: { source: "service", settled: true } });
    // A budget whose state is one of its words passes; the same word inside an array is no state (B-SOL-07).
    expect((await read(await answering({ ...report(), budget: { amount: 1, state: "below" } }))).usage).toMatchObject({ budget: { amount: 1, state: "below" } });
    const month = report()["month"] as Record<string, unknown>;
    const malformed: unknown[] = [
      "not json",
      { consistency: { source: "service", settled: true, failedWrites: 0 } },
      { ...report(), month: { ...month, total: { ...(month["total"] as object), inputTokens: "12a" } } },
      { ...report(), month: { ...month, rows: [{ model: "openai/gpt-6-luna", purpose: "answer", inputTokens: "1", cachedInputTokens: "0", outputTokens: "0", calls: "1", unreportedCalls: "0", estimatedCost: 2 }] } },
      { ...report(), today: undefined },
      { ...report(), budget: { amount: 1, state: ["below"] } },
    ];
    for (const body of malformed) await expect(read(await answering(body))).rejects.toThrow("The running service's usage read was invalid");
  });

  it("logs a failed usage read with only its error's class and code, never its cause's or a status", async () => {
    const logs: Record<string, unknown>[] = [];
    const failure = Object.assign(new Error("synthetic read failure"), { code: "XX000", status: 500, cause: Object.assign(new Error("synthetic cause"), { code: "57P01" }) });
    const door = usageIngress({ verify: relayVerifier(seal(relaySecret)), log: (line) => { logs.push(line); }, usage: () => Promise.reject(failure) });
    const body = JSON.stringify({ kind: "usage", nonce: randomUUID() });
    const response = await door(new Request("http://engine.invalid/v1/usage", { method: "POST", headers: signedHeaders(relaySecret, body), body }));
    expect([response.status, await response.json()]).toEqual([503, { error: "usage unavailable" }]);
    expect(logs).toEqual([{ event: "token-agent-usage-failed", errorClass: "Error", errorCode: "XX000" }]);
  });
});
