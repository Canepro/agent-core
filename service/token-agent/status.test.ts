import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { relayVerifier, rocketChatToken } from "../consumers/rocketchat-token.ts";
import { defaultQuestionLimits } from "../limits.ts";
import { seal } from "../secrets/types.ts";
import { signedHeaders } from "../signing.ts";
import { bot, fakeRocketChat, memoryLock, relaySecret, token } from "../test/token-agent.ts";
import { agentAdmission, slots } from "./admission.ts";
import { openLive } from "./ddp.ts";
import { relayIngress } from "./ingress.ts";
import { createEngineMetrics, releaseEngineMetrics, useEngineMetrics } from "./metrics.ts";
import { type HostEntry, parseRegistry } from "./model.ts";
import { createPresence, type Presence } from "./presence.ts";
import { askerRoles, type MissingRolesPolicy, relayRoleLookup } from "./relay-roles.ts";
import { memoryPresenceStore } from "./state.ts";
import { type AgentStatusPayload, createStatusHandler, type StatusAgentSummary } from "./status.ts";
import { restTransport } from "./transport.ts";

// Signed POST /relay kind: "status" boundary tests (ADR 0076): two-tier rate limits before I/O,
// zero askerScope oracle across online/offline states, mid-check 401 fallback to HostRoles.resolve(),
// fail-closed offline federation, workspace admin vs owner vs regular views, room-hint parity, and canaries.

const admin = { id: "user-admin-9", username: "ws.admin" };
const owner = { id: "user-owner-1", username: "agent.owner" };
const regular = { id: "user-reg-2", username: "regular.user" };
const excluded = { id: "user-excl-3", username: "excluded.user" };
const secretCanary = "CANARY_SECRET_9911";
const rawHostCanary = "10.99.88.77";

const stops: Presence[] = [];
const roleSources: { stop(): void }[] = [];
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); releaseEngineMetrics();
  for (const p of stops.splice(0)) p.stop("signal");
  for (const r of roleSources.splice(0)) r.stop();
});

function makeEntry(overrides: {
  agentId?: string; userId?: string; username?: string; status?: "draft" | "active" | "disabled";
  tokenState?: "present" | "needs-token"; slashAlias?: string; name?: string; memoryRetentionDays?: number;
  askerScope?: { mode: "all_users" | "selected_users" | "all_except_selected"; userIds: string[] };
  roomScope?: { mode: "dm_only" | "channels_and_dm" | "channels_only"; roomIds: string[] };
} = {}): HostEntry {
  const agentId = overrides.agentId ?? "docs-agent";
  return parseRegistry({
    agents: [{
      agent: {
        agentId, userId: overrides.userId ?? bot.id, username: overrides.username ?? bot.username,
        ownerUserId: owner.id, status: overrides.status ?? "active", tokenState: overrides.tokenState ?? "present",
        roomScope: overrides.roomScope ?? { mode: "channels_and_dm", roomIds: ["chan-listed"] },
        askerScope: overrides.askerScope ?? { mode: "all_except_selected", userIds: [excluded.id] },
        behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 3 },
      },
      profile: { name: overrides.name ?? "Docs Agent" }, tokenFile: `/run/secrets/${agentId}`,
      ...(overrides.slashAlias === undefined ? {} : { slashAlias: overrides.slashAlias }),
      ...(overrides.memoryRetentionDays === undefined ? {} : { memoryRetentionDays: overrides.memoryRetentionDays }),
    }],
  }).agents[0]!;
}

function makeRelayRoles(rc: ReturnType<typeof fakeRocketChat>, opts: { includeFederated?: boolean; down?: number; delayMs?: number } = {}) {
  const state = { asked: [] as string[], down: opts.down, includeFederated: opts.includeFederated ?? true };
  const lookup = relayRoleLookup({
    url: "http://rc.invalid/api/apps/public/relay-app/asker-roles",
    sign: (body) => signedHeaders(relaySecret, body),
    fetch: async (_input, init) => {
      if (opts.delayMs !== undefined) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (state.down !== undefined) return Response.json({ error: "down" }, { status: state.down });
      const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { userId: string };
      state.asked.push(parsed.userId);
      const user = rc.users.get(parsed.userId);
      if (user === undefined) return Response.json({ found: false });
      return Response.json({
        found: true, roles: user.roles, type: user.type, active: user.active,
        ...(state.includeFederated ? { federated: user.federated === true || user.username.includes(":") } : {}),
      });
    },
  });
  return { lookup, state };
}

function setup(opts: {
  entries?: HostEntry[]; startPresence?: boolean; relay?: boolean; includeFederated?: boolean;
  policy?: MissingRolesPolicy; summary?: Partial<StatusAgentSummary>;
  metricsBind?: { host: string; port: number } | undefined; delayMs?: number;
} = {}) {
  const entries = opts.entries ?? [makeEntry()];
  const rc = fakeRocketChat([{ id: bot.id, username: bot.username, token, type: "bot" }]);
  rc.user(admin.id, admin.username, { roles: ["admin"] }); rc.user(owner.id, owner.username, { roles: ["user"] });
  rc.user(regular.id, regular.username, { roles: ["user"] }); rc.user(excluded.id, excluded.username, { roles: ["user"] });
  rc.user("user-fed-4", "fed.user", { roles: ["admin"], federated: true }); rc.user("user-guest-6", "guest.one", { roles: ["guest"] });
  rc.user("user-idle-5", "idle.admin", { roles: ["admin"] }); rc.setActive("user-idle-5", false);
  rc.room("chan-listed", "c", [bot.id, regular.id, excluded.id]); rc.room("chan-unlisted", "c", [bot.id, regular.id, admin.id, owner.id]);
  rc.room("dm-unjoined", "d", [regular.id]); rc.room("dm-group-3", "d", [bot.id, regular.id, excluded.id]);
  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>) => { logs.push(line); };
  const relayMock = makeRelayRoles(rc, { includeFederated: opts.includeFederated, delayMs: opts.delayMs });
  const roles = askerRoles({ lookup: opts.relay === false ? undefined : relayMock.lookup, policy: opts.policy ?? "allow-without-roles", log });
  roleSources.push(roles);
  const presences = new Map<string, Presence>();
  const state = { failNextUserInfo401: false };
  let llmCalls = 0;
  let dbCalls = 0;
  const credential = rocketChatToken({
    url: "http://rc.invalid", userId: bot.id, token: seal(token),
    fetch: (input, init) => {
      const u = String(input instanceof Request ? input.url : input);
      if (state.failNextUserInfo401 && u.includes("/users.info")) {
        state.failNextUserInfo401 = false;
        return Promise.resolve(Response.json({ status: "error" }, { status: 401 }));
      }
      return rc.fetch(input, init);
    },
  });
  const transport = restTransport({ baseUrl: "http://rc.invalid", fetch: credential.fetch });
  const first = entries[0]!;
  const presence = createPresence({
    agent: first.agent, transport, store: memoryPresenceStore(), log, lock: memoryLock(), roles,
    placeholder: () => ({ msg: "Thinking" }), reconnectMs: [20], firstCatchUpMs: 3_600_000,
    admission: agentAdmission({ agentId: first.agent.agentId, engine: slots(4), maxInFlight: 2, maxQueued: 4, limits: { ...defaultQuestionLimits, user: { running: 10, perHour: 20, perDay: 100 } }, personKey: (id) => `pk-${id}` }),
    spendLimitLine: "limit", spendUnavailableLine: "unavail",
    answer: () => { llmCalls += 1; return Promise.resolve(); },
    live: (h) => openLive({ url: "http://rc.invalid", login: credential.login, socket: rc.socket, pingMs: 60_000 }, h),
    agentUsers: () => new Set(entries.map((e) => e.agent.userId)),
    displayName: () => first.profile?.name ?? first.agent.username,
  });
  stops.push(presence);
  if (opts.startPresence !== false) presences.set(first.agent.agentId, presence);
  const summary: StatusAgentSummary = { toolsActive: 4, withheld: [], files: "thread", commandsPolicy: undefined, connectorActions: false, ...opts.summary };
  const handler = createStatusHandler({
    personKey: (id) => `pk-${id}-${secretCanary}`,
    agentUsers: () => new Set(entries.map((e) => e.agent.userId)),
    roles,
    routes: { routeIdOf: () => "openai/gpt-6-luna", status: () => [{ routeId: "openai/gpt-6-luna", provider: "openai", state: "available" }], capOf: () => ({ id: "openai/gpt-6-luna", class: "priced", dailyCapNanoUsd: 1_000_000_000 }), keyMetrics: () => [] },
    hostMemoryRetentionDays: 30, defaultUserLimits: { perHour: 20, perDay: 100 }, hostDailyBudgetNanoUsd: () => 2_000_000_000,
    serviceVersion: "0.11.1", metricsBind: opts.metricsBind, statusAgent: () => summary,
    todaySpendRows: () => { dbCalls += 1; return Promise.resolve(new Map([["_host", { spentNano: 400_000_000, reservedNano: 0 }]])); },
    log,
  });
  const ingress = relayIngress({
    verify: relayVerifier(seal(relaySecret)), presences, entries: () => entries,
    vote: () => Promise.resolve({ outcome: "refused", reason: "unknown-answer" }), status: handler, log,
  });
  const post = async (body: Record<string, unknown>) => {
    const raw = JSON.stringify({ kind: "status", nonce: randomUUID(), ...body });
    const res = await ingress(new Request("http://engine.invalid/relay", { method: "POST", headers: signedHeaders(relaySecret, raw), body: raw }));
    return { status: res.status, json: await res.json() as Record<string, unknown> };
  };
  return { rc, presence, presences, roles, relayMock, logs, state, post, counts: () => ({ llmCalls, dbCalls, rcCalls: rc.calls.length, roleCalls: relayMock.state.asked.length }) };
}

describe("signed POST /relay status handler (ADR 0076)", () => {
  it("enforces two-tier rate limits (10/60s per agent, 30/60s per person) before role, authority, or DB calls and skips refusal metrics", async () => {
    const metrics = createEngineMetrics();
    useEngineMetrics(metrics);
    const entries = ["a1", "a2", "a3", "a4"].map((id, i) => makeEntry({ agentId: id, userId: `bot-${i}`, username: `bot-${i}`, name: `Agent ${i}` }));
    const s = setup({ entries, startPresence: false });
    for (let i = 0; i < 10; i += 1) {
      const r = await s.post({ agentId: "a1", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username });
      expect([r.status, r.json["outcome"]]).toEqual([200, "status"]);
    }
    const before = s.counts();
    expect(await s.post({ agentId: "a1", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username })).toEqual({ status: 200, json: { outcome: "refused", reason: "status-rate-limit" } });
    expect(s.counts()).toEqual(before);
    for (const id of ["a2", "a3"]) for (let i = 0; i < 10; i += 1) expect((await s.post({ agentId: id, roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username })).json["outcome"]).toBe("status");
    const beforeHost = s.counts();
    expect(await s.post({ agentId: "a4", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username })).toEqual({ status: 200, json: { outcome: "refused", reason: "status-rate-limit" } });
    expect(s.counts()).toEqual(beforeHost);
    const rendered = await metrics.render();
    expect(rendered).not.toContain("status_rate_limit");
    expect(s.logs.at(-1)).toMatchObject({ event: "token-agent-status", agentId: "a4", outcome: "refused", reason: "status-rate-limit", ownerView: false });
  });

  it("prevents askerScope oracle across listening, stopped, draft, disabled, and needs_token states", async () => {
    const cases: { status: "draft" | "active" | "disabled"; tokenState: "present" | "needs-token"; start: boolean }[] = [
      { status: "active", tokenState: "present", start: true },
      { status: "active", tokenState: "present", start: false },
      { status: "draft", tokenState: "present", start: false },
      { status: "disabled", tokenState: "present", start: false },
      { status: "active", tokenState: "needs-token", start: false },
    ];
    for (const c of cases) {
      const s = setup({ entries: [makeEntry({ status: c.status, tokenState: c.tokenState })], startPresence: c.start });
      if (c.start) await s.presence.start();
      const ex = await s.post({ agentId: "docs-agent", roomId: "chan-listed", roomType: "c", userId: excluded.id, username: excluded.username });
      expect(ex).toEqual({ status: 200, json: { outcome: "refused", reason: "asker-not-allowed" } });
      if (!c.start) {
        const reg = await s.post({ agentId: "docs-agent", roomId: "chan-listed", roomType: "c", userId: regular.id, username: regular.username });
        expect(reg).toEqual({ status: 503, json: { outcome: "unavailable", reason: "not-listening" } });
      }
    }
  });

  it("serves full owner/admin view to non-operator workspace admin online and offline (including mid-check 401 -> needs_token)", async () => {
    const s = setup({
      entries: [makeEntry({ memoryRetentionDays: 0 })],
      summary: { toolsActive: 3, withheld: [{ tool: "connection_a_b", connector: "crm", reason: "tool-needs-reapproval" }] },
      metricsBind: { host: rawHostCanary, port: 9090 },
    });
    await s.presence.start();
    const online = await s.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username });
    expect(online.status).toBe(200);
    const payload = online.json["status"] as AgentStatusPayload;
    expect(payload).toMatchObject({
      agentName: "Docs Agent", state: "degraded", modelRoute: "openai/gpt-6-luna", routeState: "available",
      toolsActive: 3, toolsWithheld: 1, withheldReasons: ["tool-needs-reapproval"], memoryRetentionDays: 0,
      metrics: { enabled: true, bind: "network", port: 9090 },
      budget: { percentUsed: 20, state: "ok", scope: "host", resetsAt: "00:00 UTC" },
    });
    // Mid-check 401 TokenRefused during online userInfo() transitions presence to needs-token and falls through to HostRoles.resolve().
    s.state.failNextUserInfo401 = true;
    const mid401 = await s.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: owner.id, username: owner.username });
    expect(mid401.status).toBe(200);
    expect((mid401.json["status"] as AgentStatusPayload).state).toBe("needs_token");
    expect(s.counts().llmCalls).toBe(0);
    for (const [raw, expected] of [["active", "stopped"], ["disabled", "disabled"], ["draft", "draft"]] as const) {
      const off = setup({ entries: [makeEntry({ status: raw })], startPresence: false });
      const res = await off.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username });
      expect((res.json["status"] as AgentStatusPayload).state).toBe(expected);
    }
    // Canary scan: no userId, userKey, username, ownerUserId, raw bind host, secret, or raw USD figures in payload or logs.
    const serialized = JSON.stringify({ online, mid401, logs: s.logs });
    for (const needle of [admin.id, owner.id, admin.username, owner.username, secretCanary, rawHostCanary, "400000000", "2000000000", "connection_a_b"]) {
      expect(serialized).not.toContain(needle);
    }
  });

  it("enforces strict roomType allowlist, hintsRoom parity, and standard regular-user field boundary", async () => {
    const s = setup({ metricsBind: { host: "127.0.0.1", port: 9090 } });
    await s.presence.start();
    expect(await s.post({ agentId: "docs-agent", roomId: "chan-listed", roomType: "l", userId: admin.id, username: admin.username })).toEqual({ status: 200, json: { outcome: "refused", reason: "room-type" } });
    expect(await s.post({ agentId: "docs-agent", roomId: "chan-listed", roomType: "l", userId: regular.id, username: regular.username })).toEqual({ status: 200, json: { outcome: "refused", reason: "room-type" } });
    const unlisted = await s.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: regular.id, username: regular.username });
    expect(unlisted).toEqual({ status: 200, json: { outcome: "refused", reason: "room-not-listed", hint: { agentName: "Docs Agent", roomIds: ["chan-listed"], dmAllowed: true }, botUserId: bot.id } });
    const dmUnjoined = await s.post({ agentId: "docs-agent", roomId: "dm-unjoined", roomType: "d", userId: regular.id, username: regular.username });
    expect(dmUnjoined).toEqual({ status: 200, json: { outcome: "refused", reason: "dm-not-joined" } });
    const dmGroup = await s.post({ agentId: "docs-agent", roomId: "dm-group-3", roomType: "d", userId: regular.id, username: regular.username });
    expect(dmGroup).toEqual({ status: 200, json: { outcome: "refused", reason: "room-dm-members" } });
    const ok = await s.post({ agentId: "docs-agent", roomId: "chan-listed", roomType: "c", userId: regular.id, username: regular.username });
    expect(ok.status).toBe(200);
    const view = ok.json["status"] as Record<string, unknown>;
    expect(view).toMatchObject({ agentName: "Docs Agent", state: "listening", toolsActive: 4, memoryRetentionDays: 30 });
    for (const ownerOnly of ["toolsWithheld", "withheldReasons", "routeReason", "commandsRoomRestricted", "budget", "metrics"]) {
      expect(view[ownerOnly]).toBeUndefined();
    }
    expect(s.counts().dbCalls).toBe(0);
  });

  it("fails closed offline on unset relay, 4-key relay, federated/inactive/guest/bot callers, unknown/ambiguous aliases, and coalesces lookups", async () => {
    const noRelay = setup({ startPresence: false, relay: false, policy: "allow-without-roles" });
    expect(await noRelay.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username })).toEqual({ status: 503, json: { outcome: "unavailable", reason: "asker-roles-unavailable" } });
    const oldRelay = setup({ startPresence: false, includeFederated: false });
    expect(await oldRelay.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username })).toEqual({ status: 503, json: { outcome: "unavailable", reason: "asker-roles-unavailable" } });
    const live = setup({ startPresence: false, delayMs: 25 });
    expect(await live.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: "user-fed-4", username: "fed.user" })).toEqual({ status: 200, json: { outcome: "refused", reason: "asker-federated" } });
    expect(await live.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: "alice:remote.example" })).toEqual({ status: 200, json: { outcome: "refused", reason: "asker-federated" } });
    expect(await live.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: bot.id, username: bot.username })).toEqual({ status: 200, json: { outcome: "refused", reason: "asker-not-person" } });
    expect(await live.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: "user-idle-5", username: "idle.admin" })).toEqual({ status: 200, json: { outcome: "refused", reason: "asker-inactive" } });
    expect(await live.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: "user-guest-6", username: "guest.one" })).toEqual({ status: 200, json: { outcome: "refused", reason: "asker-guest" } });
    expect(await live.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: "ghost-9", username: "ghost" })).toEqual({ status: 200, json: { outcome: "refused", reason: "asker-not-allowed" } });
    // Coalescing concurrent offline lookups for the same admin userId -> single POST /asker-roles call.
    const beforeCalls = live.relayMock.state.asked.filter((id) => id === admin.id).length;
    const [r1, r2] = await Promise.all([
      live.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username }),
      live.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username }),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(live.relayMock.state.asked.filter((id) => id === admin.id).length - beforeCalls).toBe(1);
    // Role lookup failure updates health, then recovery clears it (never cached).
    live.relayMock.state.down = 500;
    expect(await live.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: owner.id, username: owner.username })).toEqual({ status: 503, json: { outcome: "unavailable", reason: "asker-roles-unavailable" } });
    expect(live.roles.health().roleLookup?.state).toBe("failing");
    live.relayMock.state.down = undefined;
    expect((await live.post({ agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: owner.id, username: owner.username })).status).toBe(200);
    expect(live.roles.health().roleLookup?.state).toBe("ok");
    // Unknown and ambiguous aliases return 400 without logging the typed alias.
    const ambig = setup({ entries: [makeEntry({ agentId: "a-one", userId: "b1", username: "b1", name: "Twin" }), makeEntry({ agentId: "a-two", userId: "b2", username: "b2", name: "Twin" })], startPresence: false });
    expect(await ambig.post({ agentId: "no-such-secret-alias", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username })).toEqual({ status: 400, json: { outcome: "refused", reason: "unknown-agent" } });
    expect(await ambig.post({ agentId: "twin", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username })).toEqual({ status: 400, json: { outcome: "refused", reason: "ambiguous-agent" } });
    expect(JSON.stringify(ambig.logs)).not.toContain("no-such-secret-alias");
  });

  it("uses fixed non-sliding 60s rate windows and expires HostRoles.resolve() positive cache after 30s", async () => {
    const t0 = Date.parse("2026-12-08T00:00:00Z");
    vi.useFakeTimers(); vi.setSystemTime(t0);
    const s = setup({ startPresence: false });
    const req = { agentId: "docs-agent", roomId: "chan-unlisted", roomType: "c", userId: admin.id, username: admin.username };
    for (let i = 0; i < 5; i += 1) expect((await s.post(req)).json["outcome"]).toBe("status");
    vi.setSystemTime(t0 + 29_999); expect((await s.post(req)).json["outcome"]).toBe("status"); expect(s.counts().roleCalls).toBe(1);
    vi.setSystemTime(t0 + 30_001);
    for (let i = 0; i < 4; i += 1) expect((await s.post(req)).json["outcome"]).toBe("status");
    expect(s.counts().roleCalls).toBe(2);
    vi.setSystemTime(t0 + 45_000); expect(await s.post(req)).toEqual({ status: 200, json: { outcome: "refused", reason: "status-rate-limit" } });
    vi.setSystemTime(t0 + 60_001); expect((await s.post(req)).json["outcome"]).toBe("status");
  });
});
