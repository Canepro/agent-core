import { randomBytes, randomUUID } from "node:crypto";
import { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { RequestContext } from "@mastra/core/request-context";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { personalSignIn } from "../connectors/personal-signin.ts";
import { bindPersonalToken, initPersonalTokens, revokePersonalTokens } from "../connectors/personal-tokens.ts";
import { readStampedRegistry, signInPolicyDigest, writeRegistry } from "../connectors/registry.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { parseKeyring } from "../secrets/envelope.ts";
import { seal } from "../secrets/types.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { scriptedModel } from "../test/fake-model.ts";
import { deferred } from "../test/interleavings.ts";
import { mcpReceiver } from "../test/mcp-https.ts";
import { memoryLedger } from "../test/ledger.ts";
import { ownDatabase, ownPool } from "../test/own-database.ts";
import { conversationKey } from "../tools/rocketchat.ts";
import { connectorSubjectKey } from "../workspace/connector-subject.ts";
import { postgresWorkspaceActionStore } from "../workspace/store.ts";
import { runIdKey } from "../workspace/workspace.ts";
import { approvalDesk, type DeskOptions } from "./approval.ts";
import { createEngineMetrics, releaseEngineMetrics, useEngineMetrics } from "./metrics.ts";
import { engineAnswer } from "./runner.ts";
import type { TokenAgent } from "./model.ts";
import type { Turn } from "./presence.ts";
import { turnScope } from "./authority.ts";
import { connectorGate, reconcileConnectorRules } from "./connector-gate.ts";
import { agentConnectors } from "./connectors.ts";
import { pausedConnector, type PauseContext } from "./paused-cards.ts";
import type { RocketChatTransport } from "./transport.ts";

const pool = ownPool(ownDatabase("personal_calls"));
const agentId = "reader", botUserId = "readerBot", alice = "userOne", bob = "userTwo";
const id = connectorToolId("catalog", "lookup"), args = { term: "record" };
const initial = "synthetic-access-account-first";
const keyring = parseKeyring(JSON.stringify({ activeKeyId: "one", keys: { one: randomBytes(32).toString("base64") } }));

// Use the host's compiled tools directly to stop between Mastra's approval check and execute. Carded calls
// pause on the production pending row. A new gate with the same Postgres store has no in-memory captures.
async function setup(mode: "free" | "standing" | "card" = "free", actionsOn = true) {
  const db = pool;
  if (!db) throw new Error("no database");
  const fixture = await connectorFixture();
  onTestFinished(fixture.close);
  const { registrationId, personal, ...endpoint } = fixture.register("catalog");
  if (mode === "free") expect(await fixture.command("class", "--name", "catalog", "--tool", "lookup", "--as", "free-read", "--by", "operator")).toMatchObject({ ok: true });
  const schema = "calls_" + randomBytes(6).toString("hex");
  await db.query(`create schema ${schema}`);
  await initPersonalTokens(db, schema);
  const actions = postgresWorkspaceActionStore(db, schema);
  await actions.init();
  const custody = { schema, keyring, workspace: "https://chat.example.test" };
  const logs: Record<string, unknown>[] = [];
  const log = (event: Record<string, unknown>) => { logs.push(event); };
  const ledger = memoryLedger();
  const agents: string[] = [];
  const runtime = fixture.runtime(agents, log, actionsOn);
  const signIn = personalSignIn({ pool: db, custody, registryFile: fixture.registryFile, secrets: { dir: undefined }, log,
    settings: { redirectUrl: custody.workspace, ttlSeconds: 600 }, appId: "relay", updateCard: () => Promise.resolve() });
  const bind = (userId = alice, access = initial, from = agentId) => {
    fixture.accounts.set(access, userId === alice ? "Account One" : "Account Two");
    return bindPersonalToken(db, custody, { registrationId, userId, agentId: from, issuer: personal.issuer, policy: signInPolicyDigest(personal, endpoint),
      scopes: ["read"], access: seal(access), refresh: seal(access + "-refresh") }, undefined, signIn.erased);
  };
  const expire = async () => {
    fixture.accounts.set(fixture.refresh.access, "Account One");
    await db.query(`update ${schema}.connector_personal_tokens set expires_at=now() where user_id=$1`, [alice]);
  };
  const revoke = () => revokePersonalTokens(db, schema, { registrationId, userId: alice }, "operator", undefined, { erased: signIn.erased });
  const cards: unknown[] = [];
  const transport = {
    roomInfo: (roomId: string) => Promise.resolve({ t: roomId === "channel" ? "c" : "d",
      uids: roomId === "group" ? [botUserId, alice, bob] : [botUserId, roomId] }),
    send: (card: unknown) => { cards.push(card); return Promise.resolve({ id: "offer" }); },
  } as unknown as RocketChatTransport;
  const tools = [id];
  let duringCheck: (() => Promise<void>) | undefined;
  const build = () => {
    const gate = connectorGate({ agentId, runtime, actions, signIn, hours: 24, cardMaxBytes: 3072, log, listed: tool => tools.includes(tool),
      eligible: async () => { await duringCheck?.(); return true; }, rolesOf: () => Promise.resolve([]) });
    const compiled = agentConnectors({ runtime, agents, installationId: "test", retentionDays: 0, githubMode: "token" }, agentId,
      () => tools, log, undefined, () => gate.gate, undefined, { signIn, transport, botUserId, channelsOnly: () => false });
    return { gate, compiled };
  };
  let engine = build();
  const compile = async (userId = alice, roomId = userId, runId: string = randomUUID()) => {
    const requestContext = new RequestContext();
    const threadId = "thread", replyId = runId, toolCallId = "call";
    const conversation = { userId, username: userId, roomId, threadId, replyId };
    requestContext.set(conversationKey, conversation);
    requestContext.set(runIdKey, runId);
    const turn = { userId, roomId, signal: new AbortController().signal };
    const available = await turnScope.run(turn, () => engine.compiled.tools(requestContext, ledger));
    const context = { requestContext, agent: { toolCallId } };
    const tool = available[tools[0] ?? id] as unknown as {
      requireApproval(input: unknown, ctx: unknown): Promise<boolean>;
      beforeApproval(input: unknown, ctx: unknown): Promise<unknown>;
      execute(input: unknown, ctx: unknown): Promise<unknown>;
    } | undefined;
    const offer = () => signIn.offer({ agentId, botUserId, agentName: "Reader", tools }, conversation, transport);
    const prepare = async (card: boolean, changeDuringCheck = false, suspended?: string) => {
      if (!tool) throw new Error("missing-personal-tool");
      if (!suspended) {
        expect(await tool.requireApproval(args, context)).toBe(card);
        if (!card) return;
        expect(await tool.beforeApproval(args, context)).toBeUndefined();
      }
      await pausedConnector({ connectors: engine.gate, agentId, hours: 24, appId: "relay", actions, log, linkHosts: new Set(),
        question: { ...conversation, dm: true, user: { id: userId } }, agentName: () => "Reader",
        sink: () => ({ paused: (draw: (steps: never[]) => unknown) => { cards.push(draw([])); return Promise.resolve(); } }),
      } as unknown as PauseContext, { toolCallId: suspended ?? toolCallId, toolName: id, args }, { thread: threadId, resource: userId, runId });
      expect(JSON.stringify(cards)).toContain("as your own catalog account");
      const result = await db.query<{ action_id: string }>(`select action_id from ${schema}.workspace_actions where run_id=$1 and decision='pending'`, [runId]);
      const key = { agentId, roomId, replyId, actionId: result.rows[0]?.action_id ?? "" };
      const desk = approvalDesk({ agentId, actions, connectors: engine.gate, hours: 24, log, policyEpoch: () => 1, filesEpoch: () => 1,
        presence: () => ({ state: { stopped: false } }) } as unknown as DeskOptions);
      if (changeDuringCheck) {
        let checks = 0;
        duringCheck = async () => {
          if (++checks === 2) await db.query(`update ${schema}.connector_personal_tokens
            set allowed_agent_ids=array_remove(allowed_agent_ids,$1) where user_id=$2`, [agentId, userId]);
        };
      }
      const resumed = await desk.forTurn({ question: { ...conversation, user: { id: userId } },
        resume: { ...key, approved: true, approverUserId: userId, ...(changeDuringCheck && { standing: "thread" }) } } as unknown as Turn,
      () => { throw new Error("unexpected-sink"); }, new Set());
      expect(resumed?.runId).toBe(runId);
      return resumed;
    };
    const execute = () => turnScope.run(turn, () => tool?.execute(args, context));
    const ask = async () => {
      if (!tool) throw new Error("missing-personal-tool");
      const model = scriptedModel([{ toolCalls: [{ name: id, input: args }] }, prompt => ({ text: prompt })]);
      const agent = new Agent({ id: agentId, name: "Reader", instructions: "Read one record.", tools: available, model: model.model as unknown as MastraModelConfig });
      const answer = await turnScope.run(turn, async () => (await agent.stream("Read", { requestContext, maxSteps: 2 })).text);
      return { answer, prompts: model.prompts };
    };
    // A compiled tool whose eligibility disappeared still has to pass the gate.
    const refusal = async () => {
      const digest = runtime.acting(id)?.digest ?? "";
      expect(await engine.gate.gate.require(id, digest, args, requestContext, () => undefined)).toBe(true);
      return (await engine.gate.gate.before(id, digest, args, requestContext))?.output;
    };
    const answer = async (afterApproval?: () => Promise<unknown>) => {
      const model = scriptedModel([{ toolCalls: [{ name: id, input: args }] }, { text: "Answered." }]);
      const agent = new Agent({ id: agentId, name: "Reader", instructions: "Read.", tools: available, model: model.model as unknown as MastraModelConfig });
      const storage = new InMemoryStore();
      await storage.init();
      new Mastra({ agents: { reader: agent }, storage, logger: false });
      let plan: Awaited<ReturnType<typeof prepare>>;
      if (afterApproval) {
        const call = await turnScope.run(turn, async () => {
          const stream = await agent.stream("Read", { runId, requestContext, maxSteps: 3 });
          let paused;
          for await (const part of stream.fullStream) if (part.type === "tool-call-approval") paused = part.payload.toolCallId;
          return paused;
        });
        if (!call) throw new Error("missing-card");
        plan = await prepare(true, false, call);
        await afterApproval();
      }
      const before = model.prompts.length, final: string[] = [];
      const run = engineAnswer({ agent, capabilities: undefined, maxSteps: 3, partialOnTimeout: true, deadlineMs: 20_000, linkHosts: new Set(), log } as unknown as Parameters<typeof engineAnswer>[0], {
        agent: () => ({ agentId, userId: botUserId, behaviour: { flushMs: 0, maxEditsPerTurn: 3 } }) as TokenAgent,
        transport: { withSignal: () => transport } as unknown as RocketChatTransport,
        relayAppId: "relay", relay: update => { if (update.final) final.push(update.msg); return Promise.resolve(); },
        working: "Reading", onTokenRefused: () => undefined,
        desk: { forTurn: () => Promise.resolve(plan ?? { runId }) } as unknown as ReturnType<typeof approvalDesk>,
      });
      await turnScope.run(turn, () => run({ question: { ...conversation, user: { id: userId, username: userId }, question: "Read", dm: roomId === userId },
        acceptedAt: Date.now(), signal: turn.signal, via: afterApproval ? "approval" : "live", resume: afterApproval ? { approved: true } : undefined } as unknown as Turn));
      return { calls: model.prompts.length - before, final };
    };
    const rows = () => db.query(`select outcome from ${schema}.workspace_actions where run_id=$1`, [runId]);
    return { tool, offer, prepare, execute, runId, ask, refusal, rows, answer };
  };
  const stand = async (tokenId: string) => {
    const tool = runtime.acting(id);
    if (!tool) throw new Error("missing-standing-tool");
    await actions.createStanding({ agentId, roomId: alice, threadId: "thread", requesterUserId: alice, approverUserId: alice, scope: "thread",
      kind: "connector-tool", registrationId, subjectKey: connectorSubjectKey(tool, tokenId) }, 24);
    expect(await reconcileConnectorRules({ store: actions, runtime, signIn, listedOf: () => tools, log })).toBe(0);
  };
  const withdrawals = async () => (await db.query<{ withdrawn_reason: string }>(
    `select withdrawn_reason from ${schema}.workspace_standing_approvals where requester_user_id=$1`, [alice])).rows;
  const reason = async () => (await db.query<{ revoked_reason: string | null }>(`select revoked_reason from ${schema}.connector_personal_tokens where user_id=$1`, [alice])).rows;
  return { fixture, actions, reason, withdrawals, logs, runtime, ledger, signIn, registrationId, bind, revoke, expire, compile, cards, stand, tools,
    restart: () => { engine = build(); } };
}

describe.skipIf(!pool)("personal calls", () => {
  it("A0 never opens a personal tool or posts a card outside the exact DM, including on a resumed room turn", async () => {
    const t = await setup();
    await t.bind();
    t.tools.length = 0;
    const room = await t.compile(alice, "channel");
    t.tools.push(id);
    for (const turn of [await t.compile(alice, "channel"), await t.compile(alice, "group"), await t.compile(alice, "channel", room.runId)]) {
      expect(turn.tool).toBeUndefined();
      expect((await turn.answer()).final).not.toContain("This connector is not answering right now. Try again in a moment.");
      await turn.offer();
    }
    expect(t.cards).toHaveLength(0);
    expect(t.fixture.frames).toHaveLength(0);
    expect((await t.compile()).tool).toBeDefined();
  });

  it("A1 with actions off, gates only personal reads, withholds carded tools and leaves shared reads unchanged", async () => {
    const t = await setup("free", false);
    await t.bind();
    const read = await t.compile();
    await read.prepare(false);
    expect(JSON.stringify(await read.execute())).toContain("Account One");
    expect(t.fixture.frames.every(f => f.bearer === initial)).toBe(true);
    const { command, url } = t.fixture;
    expect(await command("class", "--name", "catalog", "--tool", "lookup", "--as", "ask", "--by", "operator")).toMatchObject({ ok: true });
    const closed = await t.compile();
    expect(t.runtime.withheldReason(id)).toBe("connector-actions-disabled");
    expect(closed.tool).toBeUndefined();
    expect((await closed.rows()).rowCount).toBe(0);
    expect(t.cards).toHaveLength(0);
    expect(await command("add", "--name", "shared", "--url", url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await command("class", "--name", "shared", "--tool", "lookup", "--as", "free-read", "--by", "operator")).toMatchObject({ ok: true });
    t.tools[0] = connectorToolId("shared", "lookup");
    const shared = await t.compile();
    expect(JSON.stringify(await shared.execute())).toContain("synthetic record");
    expect((await shared.rows()).rowCount).toBe(0);
  });

  it("A1 excludes an unconnected asker and an unallowed agent until its own Allow click", async () => {
    const t = await setup();
    await t.bind(alice, initial, "another");
    const unconnected = await t.compile(bob);
    expect(unconnected.tool).toBeUndefined();
    expect(await unconnected.refusal()).toEqual({ error: "This tool uses the asker's own account, and they have not signed in to it yet. Tell them to sign in from the card in their direct message with you, then ask again." });
    const turn = await t.compile();
    expect(turn.tool).toBeUndefined();
    const who = { agentId, registrationId: t.registrationId, userId: alice, roomId: alice, replyId: "offer" };
    expect(await turn.refusal()).toEqual({ error: "The asker signed in for this tool but has not let you use that sign-in. Tell them to press Allow on the card in their direct message with you, then ask again." });
    expect(await t.signIn.lookupToken(who)).toMatchObject({ reason: "personal-agent-not-allowed" });
    expect(t.fixture.frames).toHaveLength(0);
    await turn.offer();
    expect((await t.signIn.allow(who)).outcome).toBe("accepted");
    expect((await (await t.compile()).ask()).answer).toContain("Account One");
    expect(t.fixture.frames.every(f => f.bearer === initial)).toBe(true);
  });

  it("A1 isolates concurrent DM calls while another account first registers and then rotates", async () => {
    const t = await setup();
    const other = "synthetic-access-account-second", first = "synthetic-access-concurrent";
    t.fixture.refresh.access = "synthetic-access-concurrent-rotated";
    await t.bind(bob, other);
    await t.bind(alice, first);
    for (const rotate of [false, true]) {
      if (rotate) await t.expire();
      const one = await t.compile(), two = await t.compile(bob);
      expect(t.fixture.frames).toHaveLength(0);
      const entered = deferred<undefined>(), release = deferred<undefined>();
      t.fixture.control.onCall = () => { entered.resolve(undefined); return release.promise; };
      const held = two.ask();
      await Promise.race([entered.promise, held.then(() => { throw new Error("call-missing"); })]);
      t.fixture.control.onCall = undefined;
      try { expect((await one.ask()).answer).toContain("Account One"); } finally { release.resolve(undefined); }
      expect((await held).answer).toContain("Account Two");
      expect(t.ledger.rows.at(-1)).toMatchObject({ userId: bob, identity: "catalog:personal", outcome: "ok" });
      const methods = ["initialize", "notifications/initialized", "tools/list", "tools/call"];
      expect(t.fixture.frames.map(f => f.method)).toEqual([...methods, ...methods]);
      expect(t.fixture.frames.every((f, i) => f.bearer === (i < 4 ? other : rotate ? t.fixture.refresh.access : first))).toBe(true);
      t.fixture.frames.length = 0;
    }
  });

  for (const mode of ["free", "standing", "card"] as const) {
    it.each(["revoke", "rebind"])("A2 " + mode + " refuses a prepared attempt after %s", async change => {
      const t = await setup(mode);
      const first = await t.bind();
      if (mode === "standing") await t.stand(first);
      const pending = await t.compile();
      await pending.prepare(mode === "card");
      const second = "synthetic-new-binding";
      if (change === "revoke") await t.revoke();
      else await t.bind(alice, second);
      if (change === "revoke") expect(await pending.execute()).toEqual({ error: "The asker's sign-in for this tool has ended or was removed. Tell them to sign in again from the card in their direct message with you, then ask again." });
      else {
        if (mode === "card") t.restart();
        const resumed = mode === "card" ? await t.compile(alice, alice, pending.runId) : pending;
        await expect(resumed.execute()).rejects.toThrow("approval-replay-refused");
      }
      expect(t.fixture.frames).toHaveLength(0);
      expect(await t.actions.activeConnectorRules()).toHaveLength(0);
      if (mode === "standing") expect(await t.withdrawals()).toEqual([{ withdrawn_reason: "credential-changed" }]);
      if (change === "rebind") {
        const fresh = await t.compile();
        await fresh.prepare(mode !== "free");
        expect(JSON.stringify(await fresh.execute())).toContain("Account One");
        expect(t.fixture.frames.every(f => f.bearer === second)).toBe(true);
      }
    });

    it("A6 " + mode + " checks on use and refuses drift only for the affected account", async () => {
      const t = await setup(mode);
      const tokenId = await t.bind();
      if (mode === "standing") await t.stand(tokenId);
      await t.bind(bob, "synthetic-access-second");
      const stop = t.runtime.startRelist();
      onTestFinished(stop);
      await t.runtime.relist();
      expect(t.fixture.frames).toHaveLength(0);
      expect(t.runtime.setup().connectors[0]).toMatchObject({ relistHealth: "checked-on-use", tools: [{ approved: true }] });
      t.fixture.control.driftFor = initial;
      const pending = await t.compile();
      await pending.prepare(mode === "card");
      expect(await pending.execute()).toEqual({ error: "This tool needs the operator's approval again, so it was not called. Answer without it." });
      expect(t.fixture.called).toHaveLength(0);
      expect(t.runtime.approved(id)).toBe(true);
      const other = await t.compile(bob);
      await other.prepare(mode !== "free");
      expect(JSON.stringify(await other.execute())).toContain("Account Two");
      expect(t.logs.some(l => l["event"] === "connector-personal-drift")).toBe(true);
    });
  }

  it("A2 closes a refused approval before another model step or connector frame", async () => {
    const t = await setup("card");
    await t.bind();
    const turn = await t.compile();
    const metrics = createEngineMetrics();
    useEngineMetrics(metrics);
    onTestFinished(releaseEngineMetrics);
    const result = await turn.answer(t.revoke);
    expect((await turn.rows()).rows).toEqual([{ outcome: "personal-token-refused" }]);
    expect(t.logs).toContainEqual(expect.objectContaining({ event: "workspace-approval-refused", reason: "personal-token-revoked" }));
    expect(result).toEqual({ calls: 0, final: ["Not run. Your sign-in for this connector is no longer valid. Sign in again, then ask once more."] });
    expect(t.logs.some(l => l["wrapUp"] !== undefined)).toBe(false);
    const counters = await metrics.render();
    expect(counters).not.toMatch(/agent_core_answer_failures_total\{category="\w+_timeout"\} [1-9]/);
    expect(counters).toContain('agent_core_answer_failures_total{category="approval_refused"} 1');
    expect(t.fixture.frames).toHaveLength(0);
  });

  it("A2 an issuer rate limit closes another user's approved card with the busy line", async () => {
    const t = await setup("card");
    await t.bind();
    const tokenId = await t.bind(bob, "synthetic-access-second");
    const turn = await t.compile(bob);
    const result = await turn.answer(async () => {
      t.fixture.refresh.failure = { status: 429, error: "temporarily_unavailable" };
      await t.expire();
      expect(await t.signIn.lookupToken({ registrationId: t.registrationId, userId: alice, agentId })).toMatchObject({ reason: "personal-unavailable" });
    });
    expect(result).toEqual({ calls: 0, final: ["This connector is not answering right now. Try again in a moment."] });
    expect(t.logs).toContainEqual(expect.objectContaining({ event: "workspace-approval-refused", reason: "personal-unavailable" }));
    expect(await t.signIn.held({ registrationId: t.registrationId, userId: bob, agentId })).toBe(tokenId);
    expect(t.fixture.frames).toHaveLength(0);
  });

  it.each([
    { status: 400, error: "invalid_scope" }, { status: 200 },
    { status: 401, error: "invalid_client" }, { status: 403, html: "<html>Forbidden</html>" },
  ])("A3 refresh HTTP $status leaves the other account usable", async failure => {
    const t = await setup();
    await t.bind();
    await t.bind(bob, "synthetic-access-second");
    await t.expire();
    t.fixture.refresh.failure = failure;
    const result = await t.signIn.lookupToken({ registrationId: t.registrationId, userId: alice, agentId });
    expect((await (await t.compile(bob)).ask()).answer).toContain("Account Two");
    const refused = failure.error === "invalid_scope";
    expect.soft(result).toEqual({ ok: false, reason: refused ? "personal-token-revoked" : "personal-unavailable" });
    expect(await t.reason()).toEqual([{ revoked_reason: refused ? "refresh-refused" : null }]);
    expect(t.fixture.refresh.count).toBe(1);
  });

  it.each(["origin", "path"])("A6 changing the %s retires the binding before either address gets a frame", async field => {
    const t = await setup();
    await t.bind();
    let received = 0;
    const other = await mcpReceiver((_, res) => { received++; res.writeHead(503).end(); });
    onTestFinished(() => { other.server.close(); });
    const { registry, stamp } = readStampedRegistry(t.fixture.registryFile);
    writeRegistry(t.fixture.registryFile, { ...registry, connectors: registry.connectors.map(c =>
      ({ ...c, [field]: field === "origin" ? other.origin : "/other" })) }, stamp);
    await (await t.compile()).ask();
    expect(await t.reason()).toEqual([{ revoked_reason: "operator" }]);
    expect([t.fixture.frames.length, received]).toEqual([0, 0]);
  });

  it.each([
    ["tools/list", 401], ["tools/list", 403], ["tools/list", 429], ["tools/list", 503], ["initialize", 429], ["initialize", 503],
  ] as const)("A6 %s HTTP %i refuses the call without claiming drift", async (method, status) => {
    const t = await setup();
    await t.bind();
    if (method === "initialize") t.fixture.control.initializeStatus = status;
    else t.fixture.control.listStatus = status;
    const turn = await t.compile();
    if (status === 401 || status === 403) {
      await turn.prepare(false);
      expect(JSON.stringify(await turn.execute())).toContain("sign in again");
      await turn.offer();
      expect(t.cards).toContainEqual(expect.objectContaining({ msg: expect.stringContaining("Connect your catalog account") as unknown }));
    } else {
      expect((await turn.answer()).final).toEqual(["This connector is not answering right now. Try again in a moment."]);
      expect(await t.reason()).toEqual([{ revoked_reason: null }]);
    }
    expect(t.fixture.frames.map(f => f.method)).toContain(method);
    expect(t.fixture.called).toHaveLength(0);
    expect(t.logs.some(l => l["event"] === "connector-personal-drift")).toBe(false);
  });

  it("A6 a late listing 401 cannot retire the access generation that replaced it", async () => {
    const t = await setup();
    const tokenId = await t.bind();
    const who = { registrationId: t.registrationId, userId: alice, agentId };
    const pending = await t.compile();
    await pending.prepare(false);
    const release = deferred<undefined>();
    t.fixture.control.holdListings = release.promise;
    t.fixture.control.listStatus = 401;
    const first = pending.execute();
    try {
      await vi.waitFor(() => { expect(t.fixture.frames.at(-1)?.method).toBe("tools/list"); });
      await t.expire();
      expect((await t.signIn.lookupToken(who)).ok).toBe(true);
      expect(t.fixture.refresh.count).toBe(1);
    } finally { release.resolve(undefined); }
    await first;
    expect(t.fixture.called).toHaveLength(0);
    expect(await t.signIn.held(who)).toBe(tokenId);
    t.fixture.control.listStatus = undefined;
    expect((await (await t.compile()).ask()).answer).toContain("Account One");
    expect(t.fixture.frames.at(-1)?.bearer === t.fixture.refresh.access).toBe(true);
  });

  it("A2 an eligibility change during the last approver check withdraws the new standing rule", async () => {
    const t = await setup("card");
    await t.bind();
    await (await t.compile()).prepare(true, true);
    expect(await t.withdrawals()).toEqual([{ withdrawn_reason: "tool-changed" }]);
    expect(t.logs).toContainEqual(expect.objectContaining({ event: "workspace-standing-withdrawn", reason: "tool-changed" }));
    expect(await t.actions.activeConnectorRules()).toHaveLength(0);
  });

  it("A2 a suspended approval survives a restart with the same binding and is spent once", async () => {
    const t = await setup("card");
    await t.bind();
    const turn = await t.compile();
    await turn.prepare(true);
    t.restart();
    const resumed = await t.compile(alice, alice, turn.runId);
    expect(JSON.stringify(await resumed.execute())).toContain("Account One");
    await expect(resumed.execute()).rejects.toThrow("approval-replay-refused");
    expect(t.fixture.called).toHaveLength(1);
  });

  it("A8 withholds echoed access values from prompts, answers and logs before and after refresh", async () => {
    const t = await setup();
    await t.bind();
    for (const rotated of [false, true]) {
      if (rotated) await t.expire();
      for (const echo of ["result", "error"] as const) {
        t.fixture.control.echo = echo;
        const answer = await (await t.compile()).ask();
        expect(t.fixture.called.length).toBeGreaterThan(0);
        const seen = JSON.stringify([answer, t.logs]);
        expect([initial, t.fixture.refresh.access, t.fixture.refresh.next].some(value => seen.includes(value))).toBe(false);
      }
    }
    expect(t.fixture.refresh.count).toBe(1);
    expect(t.fixture.called).toHaveLength(4);
  });
});
