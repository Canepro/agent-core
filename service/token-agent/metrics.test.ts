import { type Server } from "node:http";
import { serve } from "@hono/node-server";
import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, modelConfig } from "../config.ts";
import { createAgent } from "../agent.ts";
import { scriptedModel, type Step } from "../test/fake-model.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import type { UsageCall } from "../usage.ts";
import { postgresWorkspaceActionStore, type WorkspaceActionStore } from "../workspace/store.ts";
import { chargingUsage, postgresSpend, todayAggregateSpend } from "./accounting.ts";
import { approvalDesk } from "./approval.ts";
import { dispatchHost } from "./ingress.ts";
import { keyCeiling, openRouterKeyRead } from "./key-ceiling.ts";
import { applyPendingSnapshot, applySpendSnapshot, createEngineMetrics, liveReading, metricsBinding, metricsPendingGeneration, metricsReconcileLog, metricsServerErrorLog, metricsSpendGeneration, noteApproval, noteCapturesEvicted, noteClaimRefusal, noteConnectorCall, noteIngressRefusal, notePendingCreated, noteRefusal, noteSpendWrite, observeAnswerDuration, releaseEngineMetrics, startMetricsReconcile, useEngineMetrics, type EngineMetrics } from "./metrics.ts";
import { voteRecorder } from "./feedback.ts";
import { memoryPresenceStore } from "./state.ts";
import { parseTokenAgent } from "./model.ts";
import { engineAnswer, tokenCapabilities } from "./runner.ts";
import { type Queryable } from "./state.ts";
import type { RocketChatTransport } from "./transport.ts";

// Boundary of the opt-in scrape: configuration, the metrics socket, the main
// port's refusal, and that a scrape neither queries Postgres nor repeats a
// prompt, a secret, or an agent id. Every string here is synthetic.

const canaries = ["canary-prompt-zeta", "canaryuserzeta", "canary.user", "canary-room-zeta", "canary-agent", "canary-file-zeta", "canary-provider-text"];
const labelNames = new Set(["via", "outcome", "category", "reason", "door", "state", "route_id", "provider", "subject_kind", "decision", "scope", "vote", "source", "part", "matches_shipped"]);
const closers: (() => Promise<void>)[] = [];
const reconcileMs = 60_000;
afterEach(async () => {
  releaseEngineMetrics();
  vi.useRealTimers();
  for (const close of closers.splice(0)) await close();
});

async function boundPort(server: { address(): { port: number } | string | null; once(event: "listening", listener: () => void): void }): Promise<number> {
  const read = (): number => {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("metrics-test-port");
    return address.port;
  };
  if (server.address() !== null) return read();
  await new Promise<void>((resolve) => { server.once("listening", () => { resolve(); }); });
  return read();
}

async function scraped(port: number, path: string, method = "GET"): Promise<{ status: number; type: string | null; cache: string | null; allow: string | null; body: string }> {
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, { method });
  return { status: response.status, type: response.headers.get("content-type"), cache: response.headers.get("cache-control"), allow: response.headers.get("allow"), body: await response.text() };
}

function assertLabels(body: string): void {
  for (const line of body.split("\n")) {
    if (!line.startsWith("agent_core_")) continue;
    const labels = /\{([^}]*)\}/.exec(line)?.[1];
    if (labels === undefined || labels === "") continue;
    const isBucket = line.startsWith("agent_core_answer_duration_seconds_bucket{");
    for (const pair of labels.split(",")) {
      const name = pair.split("=")[0]?.trim() ?? "";
      expect(labelNames.has(name) || (isBucket && name === "le"), line).toBe(true);
    }
  }
  for (const canary of canaries) expect(body).not.toContain(canary);
  expect(body).not.toContain("agent_id");
}

function stubTransport(): RocketChatTransport {
  const call = (): RocketChatTransport => new Proxy({} as RocketChatTransport, { get: (_target, prop) => prop === "withSignal" ? () => call() : () => Promise.resolve(prop === "send" ? { id: "reply-canary" } : undefined) });
  return call();
}

async function scriptedAnswer(steps: Step[], question: string): Promise<void> {
  const team = tokenTestTeam();
  const scripted = scriptedModel(steps);
  const agent = createAgent({ team, model: scripted.model as unknown as MastraModelConfig, storage: new InMemoryStore(), tools: () => ({}), maxSteps: 4 });
  const record = parseTokenAgent({
    agentId: "canary-agent", userId: "bot-canary", username: "canary-bot", ownerUserId: "owner-1", status: "active", tokenState: "present",
    roomScope: { mode: "channels_and_dm", roomIds: ["canary-room-zeta"] }, askerScope: { mode: "all_users", userIds: [] },
    behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 },
  });
  const answer = engineAnswer(
    { agent, capabilities: tokenCapabilities(team), maxSteps: 4, deadlineMs: 20_000, linkHosts: new Set(), retryDelaysMs: [], log: () => undefined },
    { agent: () => record, transport: stubTransport(), relayAppId: undefined, relay: undefined, working: "Thinking…", onTokenRefused: () => undefined },
  );
  await answer({
    via: "live", signal: new AbortController().signal, retry: false, tmid: undefined, acceptedAt: Date.now(),
    question: { replyId: "reply-canary", roomId: "canary-room-zeta", threadId: "canary-thread-zeta", question, user: { id: "canaryuserzeta", username: "canary.user" } },
  });
}

function countingDb(): { db: Queryable & { connect(): Promise<Queryable & { release(): void }> }; reads: () => number } {
  let n = 0;
  const query = (text: string): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> => {
    n += 1;
    if (text.includes("group by subject_kind")) return Promise.resolve({ rows: [{ subject_kind: "file", n: "4" }, { subject_kind: "command", n: "3" }, { subject_kind: "connector-tool", n: "2" }, { subject_kind: "browser", n: "5" }], rowCount: 4 });
    if (text.includes("spent_nano::text")) return Promise.resolve({ rows: [
      { agent_id: "_host", spent_nano: "11", reserved_nano: "0" },
      { agent_id: "_route:openai/gpt-test", spent_nano: "5", reserved_nano: "1" },
      { agent_id: "_route_calls:groq/llama", spent_nano: "3", reserved_nano: "0" },
      { agent_id: "canary-agent", spent_nano: "99", reserved_nano: "8" },
    ], rowCount: 4 });
    if (text.includes("select agent_id")) return Promise.resolve({ rows: [], rowCount: 0 });
    if (text === "begin" || text === "commit" || text === "rollback") return Promise.resolve({ rows: [], rowCount: null });
    return Promise.resolve({ rows: [{ action_id: "act-1", subject_kind: "file" }], rowCount: 1 });
  };
  const client = { query, release: () => undefined };
  return { db: { query, connect: () => Promise.resolve(client) }, reads: () => n };
}

async function started(): Promise<{ metrics: EngineMetrics; port: number }> {
  const metrics = createEngineMetrics();
  useEngineMetrics(metrics);
  const listener = await metrics.listen({ host: "127.0.0.1", port: 0 });
  closers.push(() => listener.close());
  return { metrics, port: listener.port };
}

describe("prometheus metrics", () => {
  it("rejects a bad or colliding metrics port and stays unset when the port is empty", () => {
    expect(metricsBinding({})).toBeUndefined();
    expect(metricsBinding({ TOKEN_AGENT_METRICS_PORT: "" })).toBeUndefined();
    expect(metricsBinding({ TOKEN_AGENT_METRICS_PORT: "9090" })).toEqual({ host: "127.0.0.1", port: 9090 });
    expect(metricsBinding({ TOKEN_AGENT_METRICS_PORT: "9090", TOKEN_AGENT_METRICS_HOST: "0.0.0.0" })).toEqual({ host: "0.0.0.0", port: 9090 });
    expect(metricsBinding({ TOKEN_AGENT_PORT: "8090", TOKEN_AGENT_METRICS_PORT: "1024" })?.port).toBe(1024);
    expect(metricsBinding({ TOKEN_AGENT_METRICS_PORT: "65535" })?.port).toBe(65535);
    for (const port of ["8090", "1023", "65536", "0", "9090.5", " 9090", "nope"]) {
      let thrown = "";
      try { metricsBinding({ TOKEN_AGENT_METRICS_PORT: port }); } catch (error) { thrown = error instanceof Error ? error.message : ""; }
      expect(thrown).toBe("setting-invalid: TOKEN_AGENT_METRICS_PORT");
      expect(thrown).not.toContain(port);
    }
    expect(() => metricsBinding({ TOKEN_AGENT_PORT: "9090", TOKEN_AGENT_METRICS_PORT: "9090" })).toThrow("setting-invalid: TOKEN_AGENT_METRICS_PORT");
    let host = "";
    try { metricsBinding({ TOKEN_AGENT_METRICS_PORT: "9090", TOKEN_AGENT_METRICS_HOST: "bad host" }); } catch (error) { host = error instanceof Error ? error.message : ""; }
    expect(host).toBe("setting-invalid: TOKEN_AGENT_METRICS_HOST");
    expect(host).not.toContain("bad host");
  });

  it("serves GET /metrics and leaves the main port without that path", async () => {
    const { metrics, port } = await started();
    metrics.setRelayVersion("shipped", "1.2.3");
    metrics.noteRelaySeen(true, 1);
    metrics.setLiveReader(() => liveReading({
      ownerLockHeld: true,
      entries: [
        { agent: { agentId: "canary-agent", status: "active", tokenState: "present" } },
        { agent: { agentId: "stopped-agent", status: "active", tokenState: "present" } },
        { agent: { agentId: "token-agent", status: "active", tokenState: "needs-token" } },
        { agent: { agentId: "degraded-agent", status: "active", tokenState: "present" } },
      ],
      presences: new Map([
        ["canary-agent", { state: { listening: true, tokenState: "present" } }],
        ["stopped-agent", { state: { listening: false, tokenState: "present" } }],
        ["token-agent", { state: { listening: false, tokenState: "needs-token" } }],
        ["degraded-agent", { state: { listening: true, tokenState: "present" } }],
      ]),
      withheld: (id) => id === "degraded-agent" ? 2 : 0,
      routes: [{ routeId: "openai/gpt-test", provider: "openai", state: "available" }, { routeId: "groq/llama", provider: "groq", state: "unavailable" }],
      roleLookupFailing: false,
    }));
    const ok = await scraped(port, "/metrics");
    expect(ok.status).toBe(200);
    expect(ok.type).toContain("text/plain");
    expect(ok.type).toContain("version=0.0.4");
    expect(ok.cache).toBe("no-store");
    expect(ok.body).toContain("process_resident_memory_bytes");
    expect(ok.body).toContain("nodejs_heap_size_used_bytes");
    for (const name of [
      "agent_core_owner_lock_held", "agent_core_agents", "agent_core_withheld_tools", "agent_core_model_route_available",
      "agent_core_role_lookup_ok", "agent_core_answers_total", "agent_core_answer_duration_seconds", "agent_core_votes_total", "agent_core_answer_failures_total", "agent_core_refusals_total",
      "agent_core_ingress_refusals_total", "agent_core_approvals_pending", "agent_core_approval_decisions_total",
      "agent_core_connector_calls_total", "agent_core_connector_captures_evicted_total", "agent_core_spend_today_nano_usd",
      "agent_core_spend_reserved_nano_usd", "agent_core_route_calls_today", "agent_core_spend_write_failures_total",
      "agent_core_claim_refusals_total", "agent_core_spend_limit_nano_usd", "agent_core_route_calls_limit",
      "agent_core_key_remaining_nano_usd", "agent_core_key_limit_nano_usd",
    ]) {
      expect(ok.body, name).toContain(name);
    }
    expect(ok.body).toContain('agent_core_agents{state="listening"} 1');
    expect(ok.body).toContain('agent_core_agents{state="stopped"} 1');
    expect(ok.body).toContain('agent_core_agents{state="needs_token"} 1');
    expect(ok.body).toContain('agent_core_agents{state="degraded"} 1');
    expect(ok.body).toContain('agent_core_agents{state="disabled"} 0');
    expect(ok.body).toContain('agent_core_withheld_tools 2');
    expect(ok.body).toContain('agent_core_model_route_available{route_id="openai/gpt-test",provider="openai"} 1');
    expect(ok.body).toContain('agent_core_model_route_available{route_id="groq/llama",provider="groq"} 0');
    expect(ok.body).toContain("agent_core_owner_lock_held 1");
    expect(ok.body).toContain("agent_core_role_lookup_ok 1");
    assertLabels(ok.body);
    const denied = await scraped(port, "/metrics", "POST");
    expect(denied.status).toBe(405);
    expect(denied.allow).toBe("GET");
    expect((await scraped(port, "/healthz")).status).toBe(404);
    const main = serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => dispatchHost(request, {
      ingress: () => Promise.resolve(new Response("relay")), reload: () => Promise.resolve(new Response("reload")), usage: () => Promise.resolve(new Response("usage")), health: () => new Response("ok"),
    }) });
    closers.push(() => new Promise((resolve, reject) => { main.close((error) => { if (error) reject(error); else resolve(); }); }));
    const mainPort = await boundPort(main);
    const missed = await scraped(mainPort, "/metrics");
    expect(missed.status).toBe(404);
    expect(await (await fetch(`http://127.0.0.1:${String(mainPort)}/healthz`)).text()).toBe("ok");
  });

  it("keeps prompts, secrets and agent ids out of the scrape", async () => {
    const { port } = await started();
    await scriptedAnswer([{ text: "Synthetic answer. canary-prompt-zeta" }], "please repeat canary-prompt-zeta for canaryuserzeta");
    await scriptedAnswer([{ error: "canary-provider-text" }], "again canary-prompt-zeta");
    noteRefusal("room-not-listed");
    noteConnectorCall("approved", "ok");
    noteConnectorCall(undefined, "connection-refused");
    const spend = { reserve: () => Promise.resolve(undefined), charge: () => Promise.reject(new Error("canary-provider-text")) };
    const usage = chargingUsage({ write: () => Promise.resolve(), sweep: () => Promise.resolve(0) }, spend, "canary-agent", () => 1);
    const call: UsageCall = { model: "openai/gpt-test", purpose: "answer" };
    await expect(usage.write(call)).rejects.toThrow("canary-provider-text");
    expect(usage.failures()).toBe(1);
    const body = (await scraped(port, "/metrics")).body;
    expect(body).toContain('agent_core_answers_total{via="live",outcome="ok"}');
    expect(body).toContain('agent_core_answers_total{via="live",outcome="failed"}');
    expect(body).toContain("agent_core_answer_failures_total");
    expect(body).toContain('agent_core_refusals_total{reason="room_not_listed"}');
    expect(body).toContain('agent_core_connector_calls_total{decision="approved",outcome="ok"}');
    expect(body).toContain('agent_core_connector_calls_total{decision="read_only",outcome="connection_refused"}');
    expect(body).toContain("agent_core_spend_write_failures_total");
    assertLabels(body);
  });

  it("answers a scrape from memory and reconciles spend and pending cards every 60s", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { port } = await started();
    const { db, reads } = countingDb();
    const book = await postgresSpend(db, "metrics", 1_000_000);
    const held = await book.reserve("canary-agent", undefined, 25, { id: "openai/gpt-test", class: "priced", dailyCapNanoUsd: 1_000_000 });
    expect(held).toBeDefined();
    const actions = postgresWorkspaceActionStore(db, "metrics");
    await actions.createPending({
      agentId: "canary-agent", roomId: "canary-room-zeta", threadId: "canary-thread-zeta", replyId: "reply-canary", runId: "run-1", toolCallId: "call-1",
      requesterUserId: "canaryuserzeta", toolName: "mastra_workspace_write_file", targetPath: "canary-file-zeta.md", argsSha256: "abc",
    }, "once");
    const afterWrites = reads();
    let body = (await scraped(port, "/metrics")).body;
    expect(reads()).toBe(afterWrites);
    expect(body).toContain('agent_core_spend_reserved_nano_usd{scope="_host"} 25');
    expect(body).toContain('agent_core_spend_reserved_nano_usd{scope="_route:openai/gpt-test"} 25');
    expect(body).toContain('agent_core_approvals_pending{subject_kind="file"} 1');
    assertLabels(body);
    for (let i = 0; i < 3; i += 1) expect((await scraped(port, "/metrics")).status).toBe(200);
    expect(reads()).toBe(afterWrites);
    const stop = startMetricsReconcile(async () => {
      const day = new Date().toISOString().slice(0, 10);
      const spendGen = metricsSpendGeneration();
      const pendingGen = metricsPendingGeneration();
      const [spend, pending] = await Promise.all([todayAggregateSpend(db, "metrics", day), actions.pendingCounts(24)]);
      applySpendSnapshot(spend, day, spendGen);
      applyPendingSnapshot(pending, pendingGen);
    });
    closers.push(() => { stop(); return Promise.resolve(); });
    await vi.advanceTimersByTimeAsync(reconcileMs - 1);
    expect(reads()).toBe(afterWrites);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads()).toBeGreaterThan(afterWrites);
    const afterReconcile = reads();
    body = (await scraped(port, "/metrics")).body;
    expect(reads()).toBe(afterReconcile);
    expect(body).toContain('agent_core_spend_today_nano_usd{scope="_host"} 11');
    expect(body).toContain('agent_core_spend_today_nano_usd{scope="_route:openai/gpt-test"} 5');
    expect(body).toContain('agent_core_route_calls_today{route_id="groq/llama"} 3');
    expect(body).toContain('agent_core_approvals_pending{subject_kind="file"} 4');
    expect(body).toContain('agent_core_approvals_pending{subject_kind="connector_tool"} 2');
    expect(body).toContain('agent_core_approvals_pending{subject_kind="command"} 3');
    expect(body).toContain('agent_core_approvals_pending{subject_kind="browser"} 5');
    assertLabels(body);
    await book.charge("canary-agent", new Date(), 4, { id: "openai/gpt-test", class: "priced" });
    const afterCharge = reads();
    body = (await scraped(port, "/metrics")).body;
    expect(reads()).toBe(afterCharge);
    expect(body).toContain('agent_core_spend_today_nano_usd{scope="_host"}');
    assertLabels(body);
  });

  it("counts a secret refusal, records tool-error under its post-gate decision, and maps an unknown connector code to other", async () => {
    const { port } = await started();
    noteConnectorCall(undefined, "connector-secret-missing");
    noteConnectorCall("approved", "tool-error");
    noteConnectorCall("standing", "tool-error");
    noteConnectorCall("free-read", "tool-error");
    noteConnectorCall(undefined, "tool-error");
    noteConnectorCall("approved", "not-a-real-audit-code");
    const body = (await scraped(port, "/metrics")).body;
    expect(body).toContain('agent_core_connector_calls_total{decision="read_only",outcome="connector_secret_missing"} 1');
    expect(body).toContain('agent_core_connector_calls_total{decision="approved",outcome="tool_error"} 1');
    expect(body).toContain('agent_core_connector_calls_total{decision="standing",outcome="tool_error"} 1');
    expect(body).toContain('agent_core_connector_calls_total{decision="free_read",outcome="tool_error"} 1');
    expect(body).toContain('agent_core_connector_calls_total{decision="read_only",outcome="tool_error"} 1');
    expect(body).toContain('agent_core_connector_calls_total{decision="refused",outcome="tool_error"} 0');
    expect(body).toContain('agent_core_connector_calls_total{decision="approved",outcome="other"} 1');
    assertLabels(body);
  });

  it("counts ingress refusals, approval decisions and evicted captures", async () => {
    const { port } = await started();
    noteIngressRefusal("relay", "signature");
    noteApproval("file", "approved", -1);
    noteApproval("connector-tool", "denied", -1);
    noteApproval("command", "approved", -1);
    noteCapturesEvicted(3);
    const body = (await scraped(port, "/metrics")).body;
    expect(body).toContain('agent_core_ingress_refusals_total{door="relay",reason="signature"} 1');
    expect(body).toContain('agent_core_approval_decisions_total{subject_kind="file",decision="approved"} 1');
    expect(body).toContain('agent_core_approval_decisions_total{subject_kind="connector_tool",decision="denied"} 1');
    expect(body).toContain('agent_core_approval_decisions_total{subject_kind="command",decision="approved"} 1');
    expect(body).toContain("agent_core_connector_captures_evicted_total 3");
    assertLabels(body);
  });

  it("does not count a missing approval row as a file card", async () => {
    const { port } = await started();
    const desk = approvalDesk({
      agentId: "canary-agent",
      actions: { find: () => Promise.resolve(undefined) } as unknown as WorkspaceActionStore,
      hours: 24,
      appId: "app-canary",
      relay: () => Promise.resolve(),
      agent: () => { throw new Error("unused"); },
      agentName: () => "canary-bot",
      presence: () => { throw new Error("unused"); },
      policyEpoch: () => 0,
      filesEpoch: () => 0,
      transport: stubTransport(),
      log: () => undefined,
    });
    expect(await desk.decide({
      nonce: "nonce-1", agentId: "canary-agent", actionId: "act-1", decision: "approve", roomId: "canary-room-zeta", replyId: "reply-canary", userId: "canaryuserzeta", username: "canary.user",
    }, new Set())).toEqual({ outcome: "refused", reason: "unknown-approval" });
    const body = (await scraped(port, "/metrics")).body;
    expect(body).toContain('agent_core_approval_decisions_total{subject_kind="file",decision="refused"} 0');
    expect(body).toContain('agent_core_approval_decisions_total{subject_kind="connector_tool",decision="refused"} 0');
  });

  it("keeps a catalogue route id that contains ~ and a 64 character provider", async () => {
    const { metrics, port } = await started();
    const routeId = "openrouter/~vendor/model-latest";
    const provider = "p".repeat(64);
    const longId = `${provider}/model`;
    const day = new Date().toISOString().slice(0, 10);
    metrics.setLiveReader(() => liveReading({
      ownerLockHeld: true, entries: [], presences: new Map(), withheld: () => 0, roleLookupFailing: false,
      routes: [{ routeId, provider: "openrouter", state: "available" }, { routeId: longId, provider, state: "unavailable" }],
    }));
    noteSpendWrite(`_route:${routeId}`, 0, 9, day);
    noteSpendWrite(`_route_calls:${routeId}`, 2, 0, day);
    const body = (await scraped(port, "/metrics")).body;
    expect(body).toContain(`agent_core_model_route_available{route_id="${routeId}",provider="openrouter"} 1`);
    expect(body).toContain(`agent_core_model_route_available{route_id="${longId}",provider="${provider}"} 0`);
    expect(body).toContain(`agent_core_spend_today_nano_usd{scope="_route:${routeId}"} 9`);
    expect(body).toContain(`agent_core_route_calls_today{route_id="${routeId}"} 2`);
  });

  it("exports valid admin @<providerId>/<model> routes and spend rows while silently omitting malformed ids and invalid providers", async () => {
    const { metrics, port } = await started();
    const pricedId = "@team-openai/gpt-4o";
    const maxProviderId = "p".repeat(63);
    const unmeteredId = `@${maxProviderId}/meta-llama/llama-3.3:free`;
    const keyId = "@team-or/anthropic/claude-sonnet-4";
    const malformedIds = [
      "@/model",
      "@@acme/model",
      "@-acme/model",
      "@ACME/model",
      `@${"p".repeat(64)}/model`,
      `@acme/${"m".repeat(123)}`,
      "@acme/bad//model",
      "@acme/bad/",
      "@acme/bad model",
      "https://evil.invalid/x",
      "canary-agent",
    ];
    const day = new Date().toISOString().slice(0, 10);
    metrics.setLiveReader(() => liveReading({
      ownerLockHeld: true, entries: [], presences: new Map(), withheld: () => 0, roleLookupFailing: false,
      routes: [
        { routeId: pricedId, provider: "openai", state: "available", cap: { id: pricedId, class: "priced", dailyCapNanoUsd: 1_000_000_000, dailyCallCap: 50, adminDayCalls: 250 } },
        { routeId: unmeteredId, provider: "groq", state: "unavailable", cap: { id: unmeteredId, class: "unmetered", dailyCallCap: 50, adminDayCalls: 250 } },
        // Admin route id paired with an @-prefixed provider label instead of the catalogue provider kind is rejected.
        { routeId: "@team-bad/gpt-4o", provider: "@team-bad", state: "available" },
        ...malformedIds.map((routeId) => ({ routeId, provider: "openai", state: "available" as const })),
      ],
      keyBalances: [
        { routeId: keyId, provider: "openrouter", remainingNano: 15_000_000_000n, limitNano: 100_000_000_000n },
        { routeId: "@team-bad/claude", provider: "@team-bad", remainingNano: 15_000_000_000n, limitNano: 100_000_000_000n },
        { routeId: "@@acme/claude", provider: "openrouter", remainingNano: 15_000_000_000n, limitNano: 100_000_000_000n },
      ],
    }));
    applySpendSnapshot([
      { agentId: "_host", spentNano: 10, reservedNano: 0 },
      { agentId: `_route:${pricedId}`, spentNano: 7, reservedNano: 2 },
      { agentId: `_route_calls:${unmeteredId}`, spentNano: 3, reservedNano: 1 },
      { agentId: "_admin_calls", spentNano: 4, reservedNano: 0 },
      ...malformedIds.map((id) => ({ agentId: `_route:${id}`, spentNano: 5, reservedNano: 0 })),
    ], day);
    noteSpendWrite(`_route:${pricedId}`, 0, 3, day);
    noteSpendWrite("_route:@@acme/model", 0, 9, day);
    noteSpendWrite("_route_calls:@acme/bad model", 1, 0, day);
    noteSpendWrite("_admin_calls", 1, 0, day);
    const body = (await scraped(port, "/metrics")).body;
    expect(body).toContain(`agent_core_model_route_available{route_id="${pricedId}",provider="openai"} 1`);
    expect(body).toContain(`agent_core_model_route_available{route_id="${unmeteredId}",provider="groq"} 0`);
    expect(body).toContain(`agent_core_spend_limit_nano_usd{scope="_route:${pricedId}"} 1000000000`);
    expect(body).toContain(`agent_core_route_calls_limit{route_id="${unmeteredId}"} 50`);
    expect(body).toContain(`agent_core_spend_today_nano_usd{scope="_route:${pricedId}"} 10`);
    expect(body).toContain(`agent_core_spend_reserved_nano_usd{scope="_route:${pricedId}"} 2`);
    expect(body).toContain(`agent_core_route_calls_today{route_id="${unmeteredId}"} 4`);
    expect(body).toContain(`agent_core_key_remaining_nano_usd{route_id="${keyId}",provider="openrouter"} 15000000000`);
    expect(body).toContain(`agent_core_key_limit_nano_usd{route_id="${keyId}",provider="openrouter"} 100000000000`);
    for (const omitted of ["@team-bad", "_admin_calls", ...malformedIds]) {
      expect(body, omitted).not.toContain(omitted);
    }
    assertLabels(body);
  });

  it("shows an unmetered hold at once and drops it on release", async () => {
    const { port } = await started();
    const { db } = countingDb();
    const book = await postgresSpend(db, "metrics", undefined);
    const held = await book.reserveCall("groq/llama", 5);
    expect(held).toBeDefined();
    expect((await scraped(port, "/metrics")).body).toContain('agent_core_route_calls_today{route_id="groq/llama"} 1');
    await held?.release();
    expect((await scraped(port, "/metrics")).body).toContain('agent_core_route_calls_today{route_id="groq/llama"} 0');
  });

  it("clears today's gauges at UTC midnight and ignores a write for yesterday", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T23:50:00.000Z"));
    const { port } = await started();
    const { db } = countingDb();
    const book = await postgresSpend(db, "metrics", undefined);
    noteSpendWrite("_host", 0, 40, "2026-12-07");
    const yesterday = await book.reserveCall("groq/llama", 5);
    expect(yesterday).toBeDefined();
    let body = (await scraped(port, "/metrics")).body;
    expect(body).toContain('agent_core_spend_today_nano_usd{scope="_host"} 40');
    expect(body).toContain('agent_core_route_calls_today{route_id="groq/llama"} 1');
    vi.setSystemTime(new Date("2026-12-08T00:01:00.000Z"));
    const today = await book.reserveCall("openai/gpt-test", 5);
    expect(today).toBeDefined();
    noteSpendWrite("_host", 0, 9, "2026-12-07");
    body = (await scraped(port, "/metrics")).body;
    expect(body).not.toContain('agent_core_spend_today_nano_usd{scope="_host"} 40');
    expect(body).toContain('agent_core_spend_today_nano_usd{scope="_host"} 0');
    expect(body).not.toContain('route_id="groq/llama"');
    expect(body).toContain('agent_core_route_calls_today{route_id="openai/gpt-test"} 1');
    await yesterday?.release();
    body = (await scraped(port, "/metrics")).body;
    expect(body).toContain('agent_core_spend_today_nano_usd{scope="_host"} 0');
    expect(body).toContain('agent_core_route_calls_today{route_id="openai/gpt-test"} 1');
    await today?.release();
    expect((await scraped(port, "/metrics")).body).toContain('agent_core_route_calls_today{route_id="openai/gpt-test"} 0');
    noteSpendWrite("_host", 0, 3, "2026-12-08");
    expect((await scraped(port, "/metrics")).body).toContain('agent_core_spend_today_nano_usd{scope="_host"} 3');
  });

  it("skips a reconcile tick that is still reading and keeps a live spend write over a stale snapshot", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let release: () => void = () => undefined;
    let runs = 0;
    const stop = startMetricsReconcile(() => new Promise<void>((resolve) => { runs += 1; release = resolve; }));
    closers.push(() => { stop(); return Promise.resolve(); });
    await vi.advanceTimersByTimeAsync(reconcileMs);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(reconcileMs);
    expect(runs).toBe(1);
    release();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(reconcileMs);
    expect(runs).toBe(2);
    vi.useRealTimers();
    const { port } = await started();
    const day = new Date().toISOString().slice(0, 10);
    noteSpendWrite("_host", 0, 5, day);
    const spendGen = metricsSpendGeneration();
    let resolveRows: (rows: { agentId: string; spentNano: number; reservedNano: number }[]) => void = () => undefined;
    const pendingApply = new Promise<void>((resolve) => {
      resolveRows = (rows) => { applySpendSnapshot(rows, day, spendGen); resolve(); };
    });
    noteSpendWrite("_host", 0, 2, day);
    resolveRows([{ agentId: "_host", spentNano: 1, reservedNano: 0 }]);
    await pendingApply;
    expect((await scraped(port, "/metrics")).body).toContain('agent_core_spend_today_nano_usd{scope="_host"} 7');
    const quiet = metricsSpendGeneration();
    applySpendSnapshot([{ agentId: "_host", spentNano: 4, reservedNano: 1 }], day, quiet);
    const settled = (await scraped(port, "/metrics")).body;
    expect(settled).toContain('agent_core_spend_today_nano_usd{scope="_host"} 4');
    expect(settled).toContain('agent_core_spend_reserved_nano_usd{scope="_host"} 1');
    noteApproval("file", "approved", 1);
    const pendingGen = metricsPendingGeneration();
    notePendingCreated("file");
    applyPendingSnapshot({ file: 9, command: 0, browser: 0, connectorTool: 4 }, pendingGen);
    expect((await scraped(port, "/metrics")).body).toContain('agent_core_approvals_pending{subject_kind="file"} 2');
  });

  it("serves overlapping scrapes one at a time and answers 500 with an empty body when rendering fails", async () => {
    const { metrics, port } = await started();
    const day = new Date().toISOString().slice(0, 10);
    noteSpendWrite("_host", 0, 12, day);
    const registry = metrics.register as unknown as { metrics: () => Promise<string> };
    const original = registry.metrics.bind(metrics.register);
    let active = 0;
    let max = 0;
    registry.metrics = async () => {
      active += 1;
      max = Math.max(max, active);
      await new Promise<void>((resolve) => { setTimeout(resolve, 30); });
      const body = await original();
      active -= 1;
      return body;
    };
    const bodies = await Promise.all([metrics.render(), metrics.render(), metrics.render()]);
    expect(max).toBe(1);
    for (const body of bodies) {
      expect(body.match(/# TYPE agent_core_owner_lock_held gauge/g)).toHaveLength(1);
      expect(body).toContain('agent_core_spend_today_nano_usd{scope="_host"} 12');
    }
    registry.metrics = () => Promise.reject(new Error("canary-render-text /var/secret"));
    const failed = await fetch(`http://127.0.0.1:${String(port)}/metrics`);
    expect(failed.status).toBe(500);
    expect(await failed.text()).toBe("");
  });

  it("logs a reconcile failure and a scrape-socket error with class and code only", async () => {
    const secret = new Error("canary-db-text password=/secret/path");
    const refused = Object.assign(secret, { code: "ECONNREFUSED" });
    const reconcile = metricsReconcileLog(refused);
    expect(reconcile).toEqual({ event: "token-agent-metrics-reconcile-failed", errorClass: "Error", errorCode: "ECONNREFUSED" });
    expect(JSON.stringify(reconcile)).not.toContain("canary");
    expect(JSON.stringify(reconcile)).not.toContain("secret");
    const lines: Record<string, unknown>[] = [];
    const metrics = createEngineMetrics();
    useEngineMetrics(metrics);
    const listener = await metrics.listen({ host: "127.0.0.1", port: 0 }, (line) => { lines.push(line); });
    closers.push(() => listener.close());
    const server = (metrics as unknown as { server: Server }).server;
    server.emit("error", Object.assign(new Error("canary-accept /var/lib/secret"), { code: "EMFILE" }));
    expect(lines).toEqual([{ event: "token-agent-metrics-server-error", errorClass: "Error", errorCode: "EMFILE" }]);
    expect(JSON.stringify(lines)).not.toContain("canary");
    expect(metricsServerErrorLog(Object.assign(new Error("canary-text"), { code: "42P01" })).errorCode).toBe("42P01");
    const logged: Record<string, unknown>[] = [];
    let failed = 0;
    const stop = startMetricsReconcile(async () => {
      failed += 1;
      try { throw Object.assign(new Error("canary-query-text"), { code: "42P01" }); }
      catch (error) { logged.push({ ...metricsReconcileLog(error) }); }
    }, 20);
    closers.push(() => { stop(); return Promise.resolve(); });
    const deadline = Date.now() + 1_000;
    while (failed === 0 && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(failed).toBeGreaterThan(0);
    expect(logged[0]).toEqual({ event: "token-agent-metrics-reconcile-failed", errorClass: "Error", errorCode: "42P01" });
    expect(JSON.stringify(logged[0])).not.toContain("canary");
  });

  it("classifies raw entries including draft, disabled, route-refused, paused, and claimed seats absent from presences without touching Postgres", async () => {
    const { metrics, port } = await started();
    const { reads } = countingDb();
    const before = reads();
    const entry = (agentId: string, status: "active" | "draft" | "disabled", tokenState: "present" | "needs-token" = "present") => ({
      agent: { agentId, status, tokenState },
    });
    metrics.setLiveReader(() => liveReading({
      ownerLockHeld: true,
      entries: [
        entry("canary-agent", "active"),
        entry("degraded-agent", "active"),
        entry("draft-agent", "draft"),
        entry("disabled-agent", "disabled"),
        // Disabled seat whose presence still carries sticky needs-token must stay disabled, never needs_token.
        entry("disabled-revoked", "disabled"),
        // Startup active seat stopped by routeRefusal: presence exists with listening=false even though effective() rewrote presence status to disabled.
        entry("route-refused-startup", "active"),
        // Post-startup reload / dynamically claimed active seats blocked by routeRefusal or effectivePause: absent from presences.
        entry("route-refused-claimed", "active"),
        entry("paused-claimed", "active"),
        // Live 401 revoked seat in presences + post-startup seat carrying needs-token absent from presences.
        entry("revoked-live", "active", "present"),
        entry("needs-token-claimed", "active", "needs-token"),
      ],
      presences: new Map([
        ["canary-agent", { state: { listening: true, tokenState: "present" } }],
        ["degraded-agent", { state: { listening: true, tokenState: "present" } }],
        ["draft-agent", { state: { listening: false, tokenState: "present" } }],
        ["disabled-agent", { state: { listening: false, tokenState: "present" } }],
        ["disabled-revoked", { state: { listening: false, tokenState: "needs-token" } }],
        ["route-refused-startup", { state: { listening: false, tokenState: "present" } }],
        ["revoked-live", { state: { listening: false, tokenState: "needs-token" } }],
      ]),
      withheld: (id) => id === "degraded-agent" ? 2 : 0,
      routes: [],
      roleLookupFailing: false,
    }));
    const body = (await scraped(port, "/metrics")).body;
    expect(reads()).toBe(before);
    expect(body).toContain('agent_core_agents{state="listening"} 1');
    expect(body).toContain('agent_core_agents{state="degraded"} 1');
    expect(body).toContain('agent_core_agents{state="disabled"} 3');
    expect(body).toContain('agent_core_agents{state="stopped"} 3');
    expect(body).toContain('agent_core_agents{state="needs_token"} 2');
    expect(body).toContain("agent_core_withheld_tools 2");
    assertLabels(body);
  });

  it("omits non-positive caps and resets route and cap gauges after reload or removal", async () => {
    const { metrics, port } = await started();
    let hostBudget: number | undefined = 5_000_000_000;
    let routeList: Parameters<typeof liveReading>[0]["routes"] = [
      { routeId: "openai/gpt-test", provider: "openai", state: "available", cap: { id: "openai/gpt-test", class: "priced", dailyCapNanoUsd: 2_000_000_000 } },
      { routeId: "openai/gpt-host-only", provider: "openai", state: "available", cap: { id: "openai/gpt-host-only", class: "priced" } },
      { routeId: "groq/llama", provider: "groq", state: "available", cap: { id: "groq/llama", class: "unmetered", dailyCallCap: 250 } },
      { routeId: "openai/local-model", provider: "openai", state: "available", cap: { id: "openai/local-model", class: "local" } },
    ];
    metrics.setLiveReader(() => liveReading({
      ownerLockHeld: true, entries: [], presences: new Map(), withheld: () => 0,
      routes: routeList, roleLookupFailing: false, hostDailyBudgetNanoUsd: hostBudget,
    }));
    let body = (await scraped(port, "/metrics")).body;
    expect(body).toContain('agent_core_model_route_available{route_id="openai/gpt-test",provider="openai"} 1');
    expect(body).toContain('agent_core_model_route_available{route_id="groq/llama",provider="groq"} 1');
    expect(body).toContain('agent_core_spend_limit_nano_usd{scope="_host"} 5000000000');
    expect(body).toContain('agent_core_spend_limit_nano_usd{scope="_route:openai/gpt-test"} 2000000000');
    expect(body).not.toContain('scope="_route:openai/gpt-host-only"');
    expect(body).toContain('agent_core_route_calls_limit{route_id="groq/llama"} 250');
    expect(body).not.toContain('agent_core_route_calls_limit{route_id="openai/local-model"}');
    assertLabels(body);

    // Unset / 0 caps and routes dropped by routes.metrics() on reload clear on the next scrape via .reset().
    hostBudget = 0;
    routeList = [
      { routeId: "groq/llama", provider: "groq", state: "available", cap: { id: "groq/llama", class: "unmetered", dailyCallCap: 0 } },
    ];
    body = (await scraped(port, "/metrics")).body;
    expect(body).not.toContain('agent_core_spend_limit_nano_usd{scope="_host"}');
    expect(body).not.toContain('agent_core_spend_limit_nano_usd{scope="_route:openai/gpt-test"}');
    expect(body).not.toContain('agent_core_route_calls_limit{route_id="groq/llama"}');
    expect(body).not.toContain('agent_core_model_route_available{route_id="openai/gpt-test"');
    assertLabels(body);
  });

  it("exports atomic OpenRouter total-key balances without top-up ratio tear and resets them on zero limit, daily switch, or pause", async () => {
    const { metrics, port } = await started();
    const config = loadConfig({
      AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent",
      AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value",
      AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
      AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
    });
    const answers: (Record<string, unknown> | number)[] = [
      { limit: 100, limit_reset: null, limit_remaining: 15, usage: 85 },
      { limit: 500, limit_reset: null, limit_remaining: 415, usage: 85 },
      { limit: 500, limit_reset: null, limit_remaining: 415, usage: 85 },
      { limit: 450, limit_reset: null, limit_remaining: 365, usage: 85 },
      { limit: 0, limit_reset: null, limit_remaining: 0, usage: 85 },
      { limit: 100, limit_reset: null, limit_remaining: 20, usage: 85 },
      { limit: 100, limit_reset: null, limit_remaining: 20, usage: 85 },
      401,
    ];
    const transport = (() => {
      const next = answers.shift() ?? 500;
      if (typeof next === "number") return Promise.resolve(new Response("{}", { status: next }));
      return Promise.resolve(Response.json({ data: next }));
    }) as typeof fetch;
    const ceiling = keyCeiling({
      hostCeilingNano: 5_000_000_000n,
      read: openRouterKeyRead(modelConfig(config), transport),
      log: () => undefined,
      graceMs: 0,
    });
    const routeId = "openrouter/openai/gpt-6-luna";
    metrics.setLiveReader(() => {
      const balance = ceiling.balance();
      return liveReading({
        ownerLockHeld: true, entries: [], presences: new Map(), withheld: () => 0, routes: [], roleLookupFailing: false,
        keyBalances: balance === undefined ? [] : [{ routeId, provider: "openrouter", ...balance }],
      });
    });

    // Read 1: initial total key.
    await ceiling.refresh();
    let body = (await scraped(port, "/metrics")).body;
    expect(body).toContain(`agent_core_key_remaining_nano_usd{route_id="${routeId}",provider="openrouter"} 15000000000`);
    expect(body).toContain(`agent_core_key_limit_nano_usd{route_id="${routeId}",provider="openrouter"} 100000000000`);
    assertLabels(body);

    // Read 2: first read of top-up keeps old remaining AND old limit atomically (no ratio tear).
    await ceiling.refresh();
    body = (await scraped(port, "/metrics")).body;
    expect(body).toContain(`agent_core_key_remaining_nano_usd{route_id="${routeId}",provider="openrouter"} 15000000000`);
    expect(body).toContain(`agent_core_key_limit_nano_usd{route_id="${routeId}",provider="openrouter"} 100000000000`);

    // Read 3: second agreeing read rebases both remaining and limit atomically.
    await ceiling.refresh();
    body = (await scraped(port, "/metrics")).body;
    expect(body).toContain(`agent_core_key_remaining_nano_usd{route_id="${routeId}",provider="openrouter"} 415000000000`);
    expect(body).toContain(`agent_core_key_limit_nano_usd{route_id="${routeId}",provider="openrouter"} 500000000000`);

    // Read 4: single-read downward limit edit applies immediately.
    await ceiling.refresh();
    body = (await scraped(port, "/metrics")).body;
    expect(body).toContain(`agent_core_key_remaining_nano_usd{route_id="${routeId}",provider="openrouter"} 365000000000`);
    expect(body).toContain(`agent_core_key_limit_nano_usd{route_id="${routeId}",provider="openrouter"} 450000000000`);

    // Read 5: limitNano <= 0n clears both gauges via .reset().
    await ceiling.refresh();
    body = (await scraped(port, "/metrics")).body;
    expect(body).not.toContain(`agent_core_key_remaining_nano_usd{route_id="${routeId}"`);
    expect(body).not.toContain(`agent_core_key_limit_nano_usd{route_id="${routeId}"`);

    // Reads 6-7 rebase back to total, then 401 pause clears both gauges immediately via .reset().
    await ceiling.refresh();
    await ceiling.refresh();
    body = (await scraped(port, "/metrics")).body;
    expect(body).toContain(`agent_core_key_remaining_nano_usd{route_id="${routeId}",provider="openrouter"} 20000000000`);
    expect(body).toContain(`agent_core_key_limit_nano_usd{route_id="${routeId}",provider="openrouter"} 100000000000`);
    await ceiling.refresh();
    body = (await scraped(port, "/metrics")).body;
    expect(body).not.toContain(`agent_core_key_remaining_nano_usd{route_id="${routeId}"`);
    expect(body).not.toContain(`agent_core_key_limit_nano_usd{route_id="${routeId}"`);
    assertLabels(body);
  });

  it("pre-seeds all 18 closed claim refusal reasons and maps http statuses and unknown codes to other", async () => {
    const { port } = await started();
    const expected = [
      "capacity_full", "seat_collision", "seat_retired", "seat_id_invalid", "agent_not_bot", "retired_store_unavailable",
      "token_file_unsafe", "token_file_mismatch", "identity_unconfirmed", "identity_mismatch", "listing_mismatch",
      "decrypt_failed", "claim_not_found", "claim_already_consumed", "answer_invalid", "payload_invalid", "claim_rate_limited", "other",
    ] as const;
    const initial = (await scraped(port, "/metrics")).body;
    for (const reason of expected) {
      expect(initial, reason).toContain(`agent_core_claim_refusals_total{reason="${reason}"} 0`);
    }
    const rawInputs = [
      "capacity-full", "seat-collision", "seat-retired", "seat-id-invalid", "agent-not-bot", "retired-store-unavailable",
      "token-file-unsafe", "token-file-mismatch", "identity-unconfirmed", "identity-mismatch", "listing-mismatch",
      "decrypt-failed", "claim-not-found", "claim-already-consumed", "answer-invalid", "payload-invalid", "claim-rate-limited",
    ];
    for (const raw of rawInputs) noteClaimRefusal(raw);
    noteClaimRefusal("http-503");
    noteClaimRefusal("unlisted-claim-code");
    const body = (await scraped(port, "/metrics")).body;
    for (const reason of expected) {
      const count = reason === "other" ? 2 : 1;
      expect(body, reason).toContain(`agent_core_claim_refusals_total{reason="${reason}"} ${String(count)}`);
    }
    assertLabels(body);
  });

  it("registers all 27 series including answer duration histogram and votes counter and records vote outcomes without leaking ids", async () => {
    const { metrics, port } = await started();
    const registered = await metrics.register.getMetricsAsJSON();
    const agentSeries = registered.filter((m) => m.name.startsWith("agent_core_"));
    expect(agentSeries).toHaveLength(27);
    const initial = (await scraped(port, "/metrics")).body;
    for (const via of ["live", "catch_up", "slash", "retry", "approval"]) {
      for (const outcome of ["ok", "failed", "aborted", "fallback_plain"]) {
        expect(initial).toContain(`agent_core_answer_duration_seconds_count{via="${via}",outcome="${outcome}"} 0`);
      }
    }
    for (const vote of ["up", "down"]) {
      for (const outcome of ["new", "changed", "same", "refused"]) {
        expect(initial).toContain(`agent_core_votes_total{vote="${vote}",outcome="${outcome}"} 0`);
      }
    }
    observeAnswerDuration("live", "ok", 12.5);
    const store = memoryPresenceStore();
    await store.noteReply("canary-agent", "ev-1", "reply-canary", { askedId: "ask-1", roomId: "canary-room-zeta", threadId: "canary-thread-zeta", askerId: "canaryuserzeta" });
    const outcomes: ({ outcome: "new" | "changed" | "same"; up: number; down: number; revision: number } | { reason: "vote_limit"; limit: number })[] = [
      { outcome: "new", up: 0, down: 1, revision: 1 },
      { outcome: "changed", up: 1, down: 0, revision: 2 },
      { outcome: "same", up: 1, down: 0, revision: 3 },
      { reason: "vote_limit", limit: 60 },
    ];
    let allow = true;
    const recordVote = voteRecorder({
      store,
      votes: { record: () => Promise.resolve(outcomes.shift()!), recover: () => Promise.resolve(undefined), sweep: () => Promise.resolve(0) },
      personKey: (id) => `key-${id}`,
      log: () => undefined,
      check: () => Promise.resolve(allow ? undefined : "asker-not-allowed"),
    });
    expect(await recordVote({ agentId: "canary-agent", roomId: "canary-room-zeta", replyId: "reply-canary", vote: "down", userId: "canaryuserzeta" })).toEqual({ outcome: "accepted", recorded: "new" });
    expect(await recordVote({ agentId: "canary-agent", roomId: "canary-room-zeta", replyId: "reply-canary", vote: "up", userId: "canaryuserzeta" })).toEqual({ outcome: "accepted", recorded: "changed" });
    expect(await recordVote({ agentId: "canary-agent", roomId: "canary-room-zeta", replyId: "reply-canary", vote: "up", userId: "canaryuserzeta" })).toEqual({ outcome: "accepted", recorded: "same" });
    expect(await recordVote({ agentId: "canary-agent", roomId: "canary-room-zeta", replyId: "reply-canary", vote: "down", userId: "canaryuserzeta" })).toEqual({ outcome: "refused", reason: "vote_limit" });
    expect(await recordVote({ agentId: "canary-agent", roomId: "other-room", replyId: "reply-canary", vote: "down", userId: "canaryuserzeta" })).toEqual({ outcome: "refused", reason: "unknown-answer" });
    allow = false;
    expect(await recordVote({ agentId: "canary-agent", roomId: "canary-room-zeta", replyId: "reply-canary", vote: "up", userId: "canaryuserzeta" })).toEqual({ outcome: "refused", reason: "asker-not-allowed" });
    const body = (await scraped(port, "/metrics")).body;
    expect(body).toContain('agent_core_answer_duration_seconds_count{via="live",outcome="ok"} 1');
    expect(body).toContain('agent_core_answer_duration_seconds_bucket{le="15",via="live",outcome="ok"} 1');
    expect(body).toContain('agent_core_answer_duration_seconds_bucket{le="10",via="live",outcome="ok"} 0');
    expect(body).toContain('agent_core_votes_total{vote="down",outcome="new"} 1');
    expect(body).toContain('agent_core_votes_total{vote="up",outcome="changed"} 1');
    expect(body).toContain('agent_core_votes_total{vote="up",outcome="same"} 1');
    expect(body).toContain('agent_core_votes_total{vote="down",outcome="refused"} 2');
    expect(body).toContain('agent_core_votes_total{vote="up",outcome="refused"} 1');
    expect(body).not.toContain("user_key");
    expect(body).not.toContain("room_id");
    assertLabels(body);
  });
});
