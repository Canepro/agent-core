import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { relayVerifier } from "../consumers/rocketchat-token.ts";
import { seal } from "../secrets/types.ts";
import { signedHeaders } from "../signing.ts";
import { ownDatabase, ownPool } from "../test/own-database.ts";
import { bot, relaySecret } from "../test/token-agent.ts";
import { hostRow, postgresSpend, type RouteCap, routeCallsRow, routeRow, todaySpendRows } from "./accounting.ts";
import { relayIngress } from "./ingress.ts";
import { keyCeiling } from "./key-ceiling.ts";
import { type MetricsBinding, type MetricsKeyBalance } from "./metrics.ts";
import { type HostEntry, parseRegistry } from "./model.ts";
import type { Presence } from "./presence.ts";
import { askerRoles, relayRoleLookup } from "./relay-roles.ts";
import type { RouteStatus } from "./route-health.ts";
import { type AgentStatusPayload, createStatusHandler, type StatusAgentSummary, type StatusPresence } from "./status.ts";

// Budget route-class gating, OpenRouter key ceiling balance, direct Postgres todaySpendRows (with metrics OFF),
// metrics bind loopback/network/off visibility, connector-fenced commands, and per-agent memory retention (ADR 0076).

const admin = { id: "user-admin-1", username: "ws.admin" };
const regular = { id: "user-reg-1", username: "reg.user" };
const roleSources: { stop(): void }[] = [];
afterEach(() => { for (const r of roleSources.splice(0)) r.stop(); });

function entry(opts: {
  agentId?: string; model?: { provider: string; id: string }; dailyBudgetNanoUsd?: number; turnReserveNanoUsd?: number;
  computer?: "off" | "ask" | "allow"; computerRoomIds?: string[]; tools?: string[]; memoryRetentionDays?: number;
} = {}): HostEntry {
  const reg = parseRegistry({
    agents: [{
      agent: {
        agentId: opts.agentId ?? "docs-agent", userId: bot.id, username: bot.username, ownerUserId: "owner-1",
        status: "active", tokenState: "present",
        roomScope: { mode: "channels_only", roomIds: ["chan-1", "chan-2"] },
        askerScope: { mode: "all_users", userIds: [] },
        behaviour: { team: "token-test" },
        approvalPolicy: {
          mode: "asker", approverUserIds: [], roomSaves: "ask",
          computer: opts.computer ?? "off", ...(opts.computerRoomIds === undefined ? {} : { computerRoomIds: opts.computerRoomIds }),
        },
      },
      profile: {
        name: "Docs Agent",
        ...(opts.model === undefined ? {} : { model: opts.model }),
        ...(opts.tools === undefined ? {} : { tools: opts.tools }),
      },
      tokenFile: "/run/secrets/docs-agent",
      ...(opts.dailyBudgetNanoUsd === undefined ? {} : { dailyBudgetNanoUsd: opts.dailyBudgetNanoUsd }),
      ...(opts.turnReserveNanoUsd === undefined ? {} : { turnReserveNanoUsd: opts.turnReserveNanoUsd }),
      ...(opts.memoryRetentionDays === undefined ? {} : { memoryRetentionDays: opts.memoryRetentionDays }),
    }],
  });
  return reg.agents[0]!;
}

function harness(opts: {
  agent: HostEntry;
  routeId?: string | undefined;
  routeStatus?: RouteStatus[];
  cap?: RouteCap | undefined;
  keyMetrics?: MetricsKeyBalance[];
  hostBudget?: number | undefined;
  metricsBind?: MetricsBinding | undefined;
  spendRows?: ReadonlyMap<string, { spentNano: number; reservedNano: number }>;
  spendLoader?: (day: string, rowIds: readonly string[]) => Promise<ReadonlyMap<string, { spentNano: number; reservedNano: number }>>;
  summary?: Partial<StatusAgentSummary>;
  online?: boolean;
}) {
  const roles = askerRoles({
    lookup: relayRoleLookup({
      url: "http://rc.invalid/api/apps/public/relay-app/asker-roles",
      sign: (body) => signedHeaders(relaySecret, body),
      fetch: (_url, init) => {
        const { userId } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { userId: string };
        return Promise.resolve(Response.json({ found: true, roles: userId === admin.id ? ["admin"] : ["user"], type: "user", active: true, federated: false }));
      },
    }),
    policy: "refuse",
    log: () => undefined,
  });
  roleSources.push(roles);
  let dbReads = 0;
  let keyReads = 0;
  const presence: StatusPresence = {
    state: { listening: true, stopped: false, tokenState: "present", running: 0, working: 0, admittedQuestionSeen: false },
    askerFacts: (id) => Promise.resolve({ id, username: id === admin.id ? admin.username : regular.username, roles: id === admin.id ? ["admin"] : ["user"], type: "user", active: true, federated: false }),
    check: () => Promise.resolve(undefined),
    hintFor: () => Promise.resolve({ agentName: "Docs Agent", roomIds: ["chan-1"], dmAllowed: false }),
    current: () => opts.agent.agent,
  };
  const presences = new Map<string, StatusPresence>();
  if (opts.online === true) presences.set(opts.agent.agent.agentId, presence);
  const status = createStatusHandler({
    personKey: (id) => `pk-${id}`,
    agentUsers: () => new Set([bot.id]),
    roles,
    routes: {
      routeIdOf: () => opts.routeId,
      status: () => opts.routeStatus ?? (opts.routeId === undefined ? [] : [{ routeId: opts.routeId, provider: opts.routeId.split("/")[0] ?? "openai", state: "available" }]),
      capOf: () => opts.cap,
      keyMetrics: () => { keyReads += 1; return opts.keyMetrics ?? []; },
    },
    hostMemoryRetentionDays: 30,
    defaultUserLimits: { perHour: 20, perDay: 100 },
    hostDailyBudgetNanoUsd: () => opts.hostBudget,
    serviceVersion: "0.11.1",
    metricsBind: opts.metricsBind,
    statusAgent: () => ({ toolsActive: 4, withheld: [], files: "room", commandsPolicy: undefined, connectorActions: false, ...opts.summary }),
    todaySpendRows: (day, ids) => { dbReads += 1; return opts.spendLoader !== undefined ? opts.spendLoader(day, ids) : Promise.resolve(opts.spendRows ?? new Map()); },
    log: () => undefined,
  });
  const ingress = relayIngress({
    verify: relayVerifier(seal(relaySecret)),
    presences: presences as unknown as ReadonlyMap<string, Presence>,
    entries: () => [opts.agent],
    vote: () => Promise.resolve({ outcome: "refused", reason: "unknown-answer" }),
    status,
    log: () => undefined,
  });
  const ask = async (who = admin, roomId = "chan-outside") => {
    const raw = JSON.stringify({ kind: "status", nonce: randomUUID(), agentId: opts.agent.agent.agentId, roomId, roomType: "c", userId: who.id, username: who.username });
    const res = await ingress(new Request("http://engine.invalid/relay", { method: "POST", headers: signedHeaders(relaySecret, raw), body: raw }));
    return { status: res.status, payload: (await res.json() as { status?: AgentStatusPayload }).status };
  };
  return { ask, counts: () => ({ dbReads, keyReads }) };
}

describe("status budget route-class gating, metrics visibility, commands fencing, and memory retention", () => {
  it("reports unassigned route with routeReason and skips DB/key reads for unassigned and local routes", async () => {
    const unassigned = harness({ agent: entry(), routeId: undefined, hostBudget: 1_000_000_000 });
    const u = await unassigned.ask();
    expect(u.payload).toMatchObject({ modelRoute: "unassigned", routeState: "unavailable", routeReason: "model-route-unavailable" });
    expect(u.payload?.budget).toBeUndefined();
    expect(unassigned.counts()).toEqual({ dbReads: 0, keyReads: 0 });

    const local = harness({ agent: entry({ dailyBudgetNanoUsd: 1_000_000_000 }), routeId: "ollama/llama3", cap: { id: "ollama/llama3", class: "local" }, hostBudget: 1_000_000_000 });
    const l = await local.ask();
    expect(l.payload?.modelRoute).toBe("ollama/llama3");
    expect(l.payload?.budget).toBeUndefined();
    expect(local.counts()).toEqual({ dbReads: 0, keyReads: 0 });
  });

  it("reports valid admin @<providerId>/<model> routes with route state and budget, and treats malformed ids as unassigned", async () => {
    const pricedId = "@team-openai/gpt-4o";
    const pricedCap: RouteCap = { id: pricedId, class: "priced", dailyCapNanoUsd: 1_000_000_000, dailyCallCap: 50, adminDayCalls: 250 };
    const priced = harness({
      agent: entry({ model: { provider: "@team-openai", id: "gpt-4o" }, turnReserveNanoUsd: 50_000_000 }),
      routeId: pricedId,
      routeStatus: [{ routeId: pricedId, provider: "openai", state: "available" }],
      cap: pricedCap,
      spendRows: new Map([[routeRow(pricedId), { spentNano: 850_000_000, reservedNano: 0 }]]),
    });
    const p = await priced.ask();
    expect(p.payload).toMatchObject({
      modelRoute: pricedId, routeState: "available",
      budget: { percentUsed: 85, state: "warning", scope: "route", resetsAt: "00:00 UTC" },
    });
    expect(p.payload?.routeReason).toBeUndefined();

    const unmeteredId = "@team-groq/meta-llama/llama-3.3";
    const unmetered = harness({
      agent: entry({ model: { provider: "@team-groq", id: "meta-llama/llama-3.3" } }),
      routeId: unmeteredId,
      routeStatus: [{ routeId: unmeteredId, provider: "groq", state: "unavailable", reason: "route-key-unreadable" }],
      cap: { id: unmeteredId, class: "unmetered", dailyCallCap: 50, adminDayCalls: 250 },
      spendRows: new Map([[routeCallsRow(unmeteredId), { spentNano: 45, reservedNano: 0 }]]),
    });
    expect((await unmetered.ask()).payload).toMatchObject({
      modelRoute: unmeteredId, routeState: "unavailable", routeReason: "route-key-unreadable",
      budget: { percentUsed: 90, state: "critical", scope: "calls", resetsAt: "00:00 UTC" },
    });

    for (const badId of ["@/model", "@@acme/model", "@-acme/model", `@${"p".repeat(64)}/model`, "@acme/bad model", "https://evil.invalid/x"]) {
      const bad = harness({
        agent: entry(),
        routeId: badId,
        routeStatus: [{ routeId: badId, provider: "openai", state: "available" }],
        cap: { id: badId, class: "priced", dailyCapNanoUsd: 1_000_000_000 },
        hostBudget: 1_000_000_000,
      });
      const res = await bad.ask();
      expect(res.payload, badId).toMatchObject({ modelRoute: "unassigned", routeState: "unavailable", routeReason: "model-route-unavailable" });
      expect(res.payload?.budget, badId).toBeUndefined();
      expect(bad.counts(), badId).toEqual({ dbReads: 0, keyReads: 0 });
    }
  });

  it("gates unmetered routes to dailyCallCap and strict usedNano > limitNano without peer USD false warnings", async () => {
    const routeId = "groq/llama-3";
    const cap: RouteCap = { id: routeId, class: "unmetered", dailyCallCap: 100 };
    // Peer priced agents spent 95% of _host, which must NOT trigger a warning/critical on an unmetered agent.
    const peerSpend = harness({
      agent: entry({ dailyBudgetNanoUsd: 1_000_000_000, turnReserveNanoUsd: 100_000_000 }),
      routeId, cap, hostBudget: 1_000_000_000,
      spendRows: new Map([[hostRow, { spentNano: 950_000_000, reservedNano: 0 }], [routeCallsRow(routeId), { spentNano: 50, reservedNano: 0 }]]),
    });
    expect((await peerSpend.ask()).payload?.budget).toEqual({ percentUsed: 50, state: "ok", scope: "calls", resetsAt: "00:00 UTC" });

    // Lowered host cap strictly exceeded (usedNano > limitNano) DOES report host exhausted.
    const strictOver = harness({
      agent: entry({ dailyBudgetNanoUsd: 1_000_000_000 }),
      routeId, cap, hostBudget: 1_000_000_000,
      spendRows: new Map([[hostRow, { spentNano: 1_000_000_001, reservedNano: 0 }], [routeCallsRow(routeId), { spentNano: 10, reservedNano: 0 }]]),
    });
    expect((await strictOver.ask()).payload?.budget).toEqual({ percentUsed: 100, state: "exhausted", scope: "host", resetsAt: "00:00 UTC" });

    // Call cap exhausted when used + 1 > dailyCallCap.
    const callsFull = harness({
      agent: entry(), routeId, cap,
      spendRows: new Map([[routeCallsRow(routeId), { spentNano: 100, reservedNano: 0 }]]),
    });
    expect((await callsFull.ask()).payload?.budget).toEqual({ percentUsed: 100, state: "exhausted", scope: "calls", resetsAt: "00:00 UTC" });
  });

  it("evaluates priced and OpenRouter total-key caps with turnReserveNanoUsd and reports metrics bind classes without raw IPs", async () => {
    const routeId = "openrouter/gpt-6-luna";
    const cap: RouteCap = { id: routeId, class: "priced", dailyCapNanoUsd: 1_000_000_000 };
    // 96% used + 50_000_000 turn reserve > 1_000_000_000 -> exhausted at 96%!
    const reserveHit = harness({
      agent: entry({ dailyBudgetNanoUsd: 1_000_000_000, turnReserveNanoUsd: 50_000_000 }),
      routeId, cap, hostBudget: 5_000_000_000, metricsBind: undefined,
      spendRows: new Map([["docs-agent", { spentNano: 960_000_000, reservedNano: 0 }], [routeRow(routeId), { spentNano: 820_000_000, reservedNano: 0 }]]),
    });
    const r = await reserveHit.ask();
    expect(r.payload?.budget).toEqual({ percentUsed: 96, state: "exhausted", scope: "agent", resetsAt: "00:00 UTC" });
    expect(r.payload?.metrics).toEqual({ enabled: false });

    // OpenRouter total-key ceiling (atomic balance()) tighter than DB caps -> reports scope: "key", resetsAt: "none".
    const ceiling = keyCeiling({
      hostCeilingNano: 5_000_000_000n,
      read: () => Promise.resolve({ kind: "ok", read: { limit: "10", limitReset: null, limitRemaining: "0.04", usage: "9.96" } }),
      log: () => undefined,
    });
    await ceiling.refresh();
    const bal = ceiling.balance()!;
    const keyTight = harness({
      agent: entry({ dailyBudgetNanoUsd: 2_000_000_000, turnReserveNanoUsd: 50_000_000 }),
      routeId, cap, hostBudget: 5_000_000_000,
      metricsBind: { host: "::1", port: 9091 },
      keyMetrics: [{ routeId, provider: "openrouter", remainingNano: bal.remainingNano, limitNano: bal.limitNano }],
      spendRows: new Map([["docs-agent", { spentNano: 100_000_000, reservedNano: 0 }]]),
    });
    const k = await keyTight.ask();
    expect(k.payload?.budget).toEqual({ percentUsed: 99, state: "exhausted", scope: "key", resetsAt: "none" });
    expect(k.payload?.metrics).toEqual({ enabled: true, bind: "loopback", port: 9091 });

    // Network bind reports "network" + port, never leaking raw bind IP.
    const net = harness({ agent: entry(), routeId, cap, metricsBind: { host: "10.42.0.9", port: 9090 } });
    const n = await net.ask();
    expect(n.payload?.metrics).toEqual({ enabled: true, bind: "network", port: 9090 });
    expect(JSON.stringify(n)).not.toContain("10.42.0.9");
  });

  it("applies connector fencing on commands, room allowlist for regular vs owner, and 0..3650 memoryRetentionDays", async () => {
    const agent = entry({ computer: "allow", computerRoomIds: ["chan-1"], tools: ["docs_search", "connection_crm_read"], memoryRetentionDays: 0 });
    const h = harness({
      agent, routeId: "openai/gpt-6", online: true,
      summary: { commandsPolicy: { mode: "allow", files: "room", named: false, someRooms: true, connectors: true } },
    });
    // Owner/admin sees connector-fenced "ask" + commandsRoomRestricted: true + memoryRetentionDays: 0.
    const adm = await h.ask(admin, "chan-outside");
    expect(adm.payload).toMatchObject({ commands: "ask", commandsRoomRestricted: true, memoryRetentionDays: 0 });
    // Regular user inside computerRoomIds gets fenced "ask" (no commandsRoomRestricted).
    const inRoom = await h.ask(regular, "chan-1");
    expect(inRoom.payload?.commands).toBe("ask");
    expect(inRoom.payload?.commandsRoomRestricted).toBeUndefined();
    // Regular user outside computerRoomIds gets commands: "off".
    const outRoom = await h.ask(regular, "chan-2");
    expect(outRoom.payload?.commands).toBe("off");
  });

  it("handles explicit $0 daily caps on priced/legacy and unmetered routes and fails closed when DB reads throw", async () => {
    // Priced/legacy explicit $0 agent or host cap reports exhausted without dividing by zero (even with a larger host cap).
    const zeroAgent = harness({ agent: entry({ dailyBudgetNanoUsd: 0 }), routeId: "openai/gpt-6", cap: { id: "openai/gpt-6", class: "priced" }, hostBudget: 10_000_000_000 });
    expect((await zeroAgent.ask()).payload?.budget).toEqual({ percentUsed: 100, state: "exhausted", scope: "agent", resetsAt: "00:00 UTC" });
    const zeroHostLegacy = harness({ agent: entry(), routeId: "openai/gpt-6", cap: undefined, hostBudget: 0 });
    expect((await zeroHostLegacy.ask()).payload?.budget).toEqual({ percentUsed: 100, state: "exhausted", scope: "host", resetsAt: "00:00 UTC" });
    expect(zeroHostLegacy.counts().dbReads).toBe(0);

    // Unmetered $0 cap lowered mid-day after prior spend reports exhausted; 0 prior spend stays unexhausted.
    const routeId = "groq/llama-3";
    const unmeteredCap: RouteCap = { id: routeId, class: "unmetered", dailyCallCap: 100 };
    const seenIds: string[][] = [];
    const zeroUnmeteredSpent = harness({
      agent: entry({ dailyBudgetNanoUsd: 0 }), routeId, cap: unmeteredCap, hostBudget: 0,
      spendLoader: (_d, ids) => { seenIds.push([...ids]); return Promise.resolve(new Map([["docs-agent", { spentNano: 1, reservedNano: 0 }], [routeCallsRow(routeId), { spentNano: 10, reservedNano: 0 }]])); },
    });
    expect((await zeroUnmeteredSpent.ask()).payload?.budget).toEqual({ percentUsed: 100, state: "exhausted", scope: "agent", resetsAt: "00:00 UTC" });
    expect(seenIds[0]).toEqual([routeCallsRow(routeId), "docs-agent", hostRow]);
    const zeroUnmeteredClean = harness({
      agent: entry({ dailyBudgetNanoUsd: 0 }), routeId, cap: unmeteredCap, hostBudget: 0,
      spendRows: new Map([["docs-agent", { spentNano: 0, reservedNano: 0 }], [hostRow, { spentNano: 0, reservedNano: 0 }], [routeCallsRow(routeId), { spentNano: 10, reservedNano: 0 }]]),
    });
    expect((await zeroUnmeteredClean.ask()).payload?.budget).toEqual({ percentUsed: 10, state: "ok", scope: "calls", resetsAt: "00:00 UTC" });

    // Priced/legacy todaySpendRows error fails closed (budget omitted) instead of falling through to a healthy keyBalance.
    const dbDown = harness({
      agent: entry({ dailyBudgetNanoUsd: 1_000_000_000 }), routeId: "openrouter/gpt-6-luna",
      cap: { id: "openrouter/gpt-6-luna", class: "priced", dailyCapNanoUsd: 2_000_000_000 },
      keyMetrics: [{ routeId: "openrouter/gpt-6-luna", provider: "openrouter", remainingNano: 9_000_000_000n, limitNano: 10_000_000_000n }],
      spendLoader: () => Promise.reject(new Error("pg unavailable")),
    });
    expect((await dbDown.ask()).payload?.budget).toBeUndefined();
  });
});

const dbUrl = ownDatabase("status_spend");
const pool = ownPool(dbUrl);

describe.skipIf(dbUrl === undefined)("todaySpendRows Postgres PK read", () => {
  it("reads only the requested 1..3 PK rows for today and feeds owner budget with metrics OFF", async () => {
    if (pool === undefined) throw new Error("no test database");
    const schema = `status_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await pool.query(`create schema ${schema}`);
    const spend = await postgresSpend(pool, schema, 5_000_000_000);
    const priced: RouteCap = { id: "openai/gpt-6", class: "priced", dailyCapNanoUsd: 5_000_000_000 };
    await spend.charge("docs-agent", new Date(), 850_000_000, priced);
    await spend.charge("other-agent", new Date(), 999_000_000, priced);
    const day = new Date().toISOString().slice(0, 10);
    const direct = await todaySpendRows(pool, schema, day, ["docs-agent", hostRow, routeRow("openai/gpt-6")]);
    expect([...direct.keys()].sort()).toEqual(["_host", "_route:openai/gpt-6", "docs-agent"]);
    expect(direct.has("other-agent")).toBe(false);
    const h = harness({
      agent: entry({ dailyBudgetNanoUsd: 1_000_000_000, turnReserveNanoUsd: 10_000_000 }),
      routeId: "openai/gpt-6", cap: priced, hostBudget: 5_000_000_000, metricsBind: undefined,
      spendLoader: (d, ids) => todaySpendRows(pool, schema, d, ids),
    });
    const res = await h.ask(admin, "chan-outside");
    expect(res.payload?.budget).toEqual({ percentUsed: 85, state: "warning", scope: "agent", resetsAt: "00:00 UTC" });
    expect(res.payload?.metrics).toEqual({ enabled: false });
  });
});
