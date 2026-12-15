import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestContext } from "@mastra/core/request-context";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as address from "../connections/address.ts";
import { loadConfig } from "../config.ts";
import { connectorCommand, type CommandContext } from "../connectors/command.ts";
import { connectorRuntime } from "../connectors/runtime.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { sweepMemory } from "../memory.ts";
import { memoryLedger } from "../test/ledger.ts";
import { mcpReceiver } from "../test/mcp-https.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { workflowDatabases } from "../test/workflow-databases.ts";
import { conversationKey } from "../tools/rocketchat.ts";
import { turnScope } from "./authority.ts";
import { hostAdmissions } from "./admitted-entries.ts";
import { agentConnectors, type TokenConnectors } from "./connectors.ts";
import { parseRegistry } from "./model.ts";
import { tokenMemoryThread } from "./presence.ts";
import { tokenRunId } from "./runner.ts";
import { specRefusal } from "./spec.ts";

// Approved read-only MCP connectors on the token route (connectors.ts): which agent may run a `connection_*` tool,
// the data-zone rule, that an agent keeps one memory thread whatever its zone (decision 654), and that the retention
// sweep takes those threads and their runs. A loopback MCP server stands in for the connector; every id, name and value is synthetic.

const secret = "synthetic-connector-token-" + randomUUID();
const scope = "Reads one catalog record by term with the shared catalog reader account; anyone who can talk to the agent can trigger the read and see the answer.";
const lookup = connectorToolId("catalog", "lookup"), notes = connectorToolId("notes", "lookup");
/** A gate a test opens: `entered` once the held request reaches it, and it goes on at `release()`. No timer. */
function gate() {
  let enter: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, released, enter, release };
}
const team = tokenTestTeam([]);
const config = loadConfig({
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
});
const entry = (agentId: string, tools: string[]) => parseRegistry({ agents: [{
  agent: { agentId, userId: `bot-${agentId}`, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
  tokenFile: `/run/secrets/${agentId}`, profile: { tools },
}] }).agents[0] ?? (() => { throw new Error("no entry"); })();

describe("connector tools for token agents", () => {
  let server: Awaited<ReturnType<typeof mcpReceiver>>["server"];
  let url: string, ca: string, dir: string, context: CommandContext;
  const called: unknown[] = [];
  // When set, the next MCP initialize, or tools/call, waits at this gate: `entered` once it arrives, answered at `release()`.
  let holdInit: ReturnType<typeof gate> | undefined;
  let holdCall: ReturnType<typeof gate> | undefined;
  // When set, every tools/list answers 503, as a connector that is down.
  let failList = false;
  // The tool's listed description: changing it and refreshing lists a new definition, with a new digest.
  let description = "Reads a record";

  beforeAll(async () => {
    // Loopback only at the test socket dispatcher; the address policy, client and fence run unspied.
    const open = address.destinationDispatcher;
    vi.spyOn(address, "destinationDispatcher").mockImplementation((sender, attemptId, endpoint, allowed, signal, check, cert) =>
      open(sender, attemptId, endpoint, new URL(endpoint).hostname === "127.0.0.1" ? (ip: string) => ip === "127.0.0.1" || allowed(ip) : allowed, signal, check, cert));
    const fixture = await mcpReceiver((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (part: Buffer) => chunks.push(part));
      req.on("end", () => { void (async () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString() || "{}") as { method: string; id?: number; params?: { arguments?: Record<string, unknown> } };
        if (req.headers.authorization !== `Bearer ${secret}`) { res.writeHead(401).end(); return; }
        const answer = (result: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        if (rpc.method === "notifications/initialized") { res.writeHead(202).end(); return; }
        if (rpc.method === "initialize" && holdInit !== undefined) {
          const held = holdInit;
          holdInit = undefined;
          held.enter();
          await held.released;
        }
        if (rpc.method === "initialize") { answer({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }); return; }
        if (rpc.method === "tools/list" && failList) { res.writeHead(503).end(); return; }
        if (rpc.method === "tools/list") {
          answer({ tools: [{ name: "lookup", description, annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { term: { type: "string", maxLength: 16 } }, required: ["term"] } }] });
          return;
        }
        called.push(rpc.params?.arguments);
        if (holdCall !== undefined) {
          const held = holdCall;
          holdCall = undefined;
          held.enter();
          await held.released;
        }
        answer({ content: [{ type: "text", text: "synthetic record" }] });
      })(); });
    });
    server = fixture.server;
    url = fixture.origin + "/mcp";
    ca = fixture.ca.toString();
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "token-connectors-"));
    writeFileSync(join(dir, "catalog-token"), secret + "\n", { mode: 0o600 });
    context = { registryFile: join(dir, "connectors.json"), secrets: { dir }, discovery: { ca } };
    called.length = 0;
    holdInit = undefined;
    holdCall = undefined;
    failList = false;
    description = "Reads a record";
    return () => { rmSync(dir, { recursive: true, force: true }); };
  });

  const command = (...argv: string[]) => connectorCommand(argv, context);
  const setUp = async () => {
    for (const name of ["catalog", "notes"]) {
      expect(await command("add", "--name", name, "--url", url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
      expect(await command("approve", "--name", name, "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true });
    }
    const logs: Record<string, unknown>[] = [];
    // As main.ts builds it: one list of agents, which the runtime's fence reads and each agent joins as it is built.
    const agents: string[] = [];
    const runtime = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents, log: (line) => { logs.push(line); }, ca });
    const connectors: TokenConnectors = { runtime, installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    return { connectors, logs, settings: { team, config, connectors } };
  };
  /** One answer's connector tools, compiled as the host does inside the turn the presence took. */
  const turn = async (one: ReturnType<typeof agentConnectors>) => {
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { roomId: "chan-1", threadId: "thread-1", replyId: randomUUID(), userId: "u-1", username: "asker.one" });
    const ledger = memoryLedger();
    const answer = new AbortController();
    const tools = await turnScope.run({ userId: "u-1", roomId: "chan-1", signal: answer.signal }, () => one.tools(requestContext, ledger));
    const run = (id: string, input: unknown, context: RequestContext = requestContext) => turnScope.run({ userId: "u-1", roomId: "chan-1", signal: answer.signal }, () =>
      (tools[id] as unknown as { execute(input: unknown, context: unknown): Promise<unknown> }).execute(input, { requestContext: context }));
    return { tools, run, ledger, requestContext, stop: () => { answer.abort(new Error("grant-revoked")); } };
  };
  /** Lists the tool's definition as `next` and approves that one: the same connector, tool id and zone, a new digest. */
  const reapproveAs = async (next: string) => {
    description = next;
    expect(await command("refresh", "--name", "catalog")).toMatchObject({ ok: true });
    return command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope);
  };

  it("runs an approved connector tool only for the agent that lists it, refuses a mixed or memory-keeping zone for that entry alone, and closes at unapproval", async () => {
    const { connectors, logs, settings } = await setUp();
    // No connector runtime: the tool is unknown to the host. Unzoned allows memory (ADR 0083); a strict declared zone refuses it.
    expect(specRefusal(entry("a", [lookup]), { team, config })).toBe("seat-tool-unknown");
    expect(specRefusal(entry("a", [lookup]), settings)).toBeUndefined();
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog")).toMatchObject({ ok: true });
    expect(specRefusal(entry("a", [lookup]), settings)).toBe("connector-memory-off");
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    expect(await command("zone", "--zone", "zone-two", "--connectors", "notes", "--memory")).toMatchObject({ ok: true });
    expect([specRefusal(entry("a", [lookup]), settings), specRefusal(entry("b", ["docs_search"]), settings), specRefusal(entry("c", [lookup, notes]), settings)])
      .toEqual([undefined, undefined, "connector-zone-mixed"]);

    let aTools = [lookup];
    const a = agentConnectors(connectors, "a", () => aTools, (line) => { logs.push(line); });
    const b = agentConnectors(connectors, "b", () => ["docs_search"], (line) => { logs.push(line); });
    expect(Object.keys((await turn(b)).tools)).toEqual([]);
    const first = await turn(a);
    expect(Object.keys(first.tools)).toEqual([lookup]);
    expect(await first.run(lookup, { term: "alpha" })).toMatchObject({ content: "synthetic record" });
    expect(first.ledger.rows).toEqual([expect.objectContaining({ tool: lookup, identity: "catalog", recordId: "catalog/lookup", outcome: "ok" })]);
    expect(logs).toContainEqual({ event: "connector-call", agentId: "a", revision: 0, zone: "zone-one", connector: "catalog", tool: lookup, outcome: "ok" });

    // Taken off the agent's list: the compiled tool refuses before anything leaves, and the next answer has none.
    aTools = [];
    expect(await first.run(lookup, { term: "beta" })).toEqual({ error: "This tool is not on this agent yet, so it was not called. Answer without it." });
    aTools = [lookup];
    // Unapproved: the same, and the agent's next answer compiles without it.
    expect(await command("unapprove", "--name", "catalog", "--tool", "lookup")).toMatchObject({ ok: true });
    expect(await first.run(lookup, { term: "gamma" })).toEqual({ error: "This tool is not on this agent yet, so it was not called. Answer without it." });
    expect(Object.keys((await turn(a)).tools)).toEqual([]);
    expect(called).toEqual([{ term: "alpha" }]);
    expect(JSON.stringify(logs)).not.toContain(secret);
  });

  it("lets a connector agent tick Files only in a zone that keeps memory, and only while the host keeps agent files", async () => {
    const { connectors } = await setUp();
    // Memory off at the host, so a zone without memory holds the connector alone and the switch is what decides.
    const on = { team, config, connectors: { ...connectors, retentionDays: 0 }, filesEnabled: true };
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog")).toMatchObject({ ok: true });
    expect([specRefusal(entry("a", [lookup]), on), specRefusal(entry("a", [lookup, "workspace_files"]), on)]).toEqual([undefined, "connector-zone-mixed"]);
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    expect(specRefusal(entry("a", [lookup, "workspace_files"]), on)).toBeUndefined();
    expect(specRefusal(entry("a", [lookup, "workspace_files"]), { ...on, filesEnabled: false })).toBe("workspace-files-disabled");
  });

  it("allows a 0-day agent in a memory-off connector zone while keeping a host-30-day ceiling, and refuses a 7-day agent in that zone", async () => {
    const { connectors, logs, settings } = await setUp();
    expect(connectors.retentionDays).toBe(30);
    expect(await command("zone", "--zone", "no-mem", "--connectors", "catalog")).toMatchObject({ ok: true });
    const zeroEntry = { ...entry("zero", [lookup]), memoryRetentionDays: 0 };
    const sevenEntry = { ...entry("seven", [lookup]), memoryRetentionDays: 7 };
    expect(specRefusal(zeroEntry, settings)).toBeUndefined();
    expect(specRefusal(sevenEntry, settings)).toBe("connector-memory-off");
    expect(specRefusal(entry("default-mem", [lookup]), settings)).toBe("connector-memory-off");

    let liveRetention = 0;
    const zeroAgent = agentConnectors(connectors, "zero", () => [lookup], (line) => { logs.push(line); }, () => [], () => undefined, () => liveRetention);
    const first = await turn(zeroAgent);
    expect(Object.keys(first.tools)).toEqual([lookup]);
    expect(await first.run(lookup, { term: "zero-mem" })).toMatchObject({ content: "synthetic record" });
    expect(() => { zeroAgent.checkGrant(); }).not.toThrow();

    // Switching effective retention above 0 breaks the memory-off zone live on checkGrant and next compilation.
    liveRetention = 7;
    expect(() => { zeroAgent.checkGrant(); }).toThrow("seat-tool-zone-changed");
    expect(Object.keys((await turn(zeroAgent)).tools)).toEqual([]);
  });

  it("refuses a call whose tool is unapproved or whose zone changes while its MCP session is still being set up", async () => {
    const { connectors } = await setUp();
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const a = agentConnectors(connectors, "a", () => [lookup], () => undefined);
    // Each change lands while initialize is held, after the call's own refusal check passed and before tools/call.
    const changes: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["unapproved", () => command("unapprove", "--name", "catalog", "--tool", "lookup"), () => command("approve", "--name", "catalog", "--tool", "lookup", "--scope", scope)],
      ["zone widened", () => command("zone", "--zone", "zone-one", "--connectors", "catalog,notes", "--memory"), () => command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")],
      ["approved again as another definition", () => reapproveAs("Reads a record, now changed"), () => reapproveAs("Reads a record")],
    ];
    for (const [label, change, undo] of changes) {
      const one = await turn(a);
      expect(Object.keys(one.tools), label).toEqual([lookup]);
      const held = gate();
      holdInit = held;
      const call = one.run(lookup, { term: label.slice(0, 8) });
      await held.entered;
      expect(await change()).toMatchObject({ ok: true });
      held.release();
      await expect(call, label).rejects.toThrow();
      expect(one.ledger.rows, label).toEqual([]);
      expect(await undo()).toMatchObject({ ok: true });
    }
    expect(called).toEqual([]);
  });

  it("refuses at result release when the tool is approved again as another definition while its call is out", async () => {
    const { connectors } = await setUp();
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const a = agentConnectors(connectors, "a", () => [lookup], () => undefined);
    const one = await turn(a);
    const held = gate();
    holdCall = held;
    const call = one.run(lookup, { term: "delta" });
    await held.entered;
    expect(await reapproveAs("Reads a record, now changed")).toMatchObject({ ok: true, approved: true });
    held.release();
    // The server answered, but the answer compiled under the old approval never releases the result: the call went
    // out, so it ends as an outcome the caller cannot know, with nothing returned or recorded as read.
    await expect(call).rejects.toThrow("connection-outcome-unknown");
    expect(called).toEqual([{ term: "delta" }]);
    expect(one.ledger.rows).toEqual([]);
    // The next answer compiles the new definition and calls it.
    const next = await turn(a);
    expect(await next.run(lookup, { term: "echo" })).toMatchObject({ content: "synthetic record" });
  });

  it("throws for a stopped answer or another caller before a tool refusal is read, audited or answered", async () => {
    const { connectors } = await setUp();
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const logs: Record<string, unknown>[] = [];
    let aTools = [lookup];
    const a = agentConnectors(connectors, "a", () => aTools, (line) => { logs.push(line); });
    const one = await turn(a);
    // Taken off the agent's list: the connector policy refuses every call from here.
    aTools = [];
    const other = new RequestContext();
    other.set(conversationKey, { roomId: "chan-1", threadId: "thread-1", replyId: randomUUID(), userId: "u-2", username: "asker.two" });
    for (const [label, context] of [["another caller", other], ["no caller", new RequestContext()]] as const)
      await expect(one.run(lookup, { term: "alpha" }, context), label).rejects.toThrow("operation-refused");
    one.stop();
    await expect(one.run(lookup, { term: "alpha" })).rejects.toThrow("grant-revoked");
    expect(logs.filter((line) => line["event"] === "connector-call")).toEqual([]);
    expect(called).toEqual([]);
  });

  it("keeps one memory thread across an edit to another memory zone, drops a compiled answer's tools at a zone change, refuses a zone without memory, and the sweep takes the threads", async () => {
    const { connectors, logs } = await setUp();
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const a = agentConnectors(connectors, "a", () => [lookup], (line) => { logs.push(line); });
    const settings = { team, config, connectors };
    const one = await turn(a);
    expect(Object.keys(one.tools)).toEqual([lookup]);
    // The agent's zone is edited to another zone that keeps memory: the answer compiled before it refuses its call,
    // once logged, and the next answer has the tool again under the new zone. (The new zone's name has another
    // length: the runtime sees a registry write by its inode, size and times, and two writes of one size within one
    // timestamp tick could otherwise look unchanged.)
    expect(await command("unzone", "--zone", "zone-one")).toMatchObject({ ok: true });
    expect(await command("zone", "--zone", "zone-second", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    expect(specRefusal(entry("a", [lookup]), settings)).toBeUndefined();
    expect(await one.run(lookup, { term: "alpha" })).toMatchObject({ error: expect.any(String) as unknown });
    expect(await one.run(lookup, { term: "alpha" })).toMatchObject({ error: expect.any(String) as unknown });
    expect(logs.filter((line) => line["event"] === "connector-zone-refused")).toEqual([{ event: "connector-zone-refused", agentId: "a", reason: "seat-tool-zone-changed" }]);
    const next = await turn(a);
    expect(await next.run(lookup, { term: "beta" })).toMatchObject({ content: "synthetic record" });
    // A zone that keeps no memory is still refused while the host keeps memory: the entry and every answer.
    expect(await command("zone", "--zone", "zone-second", "--connectors", "catalog")).toMatchObject({ ok: true });
    expect(specRefusal(entry("a", [lookup]), settings)).toBe("connector-memory-off");
    expect(await next.run(lookup, { term: "gamma" })).toMatchObject({ error: expect.any(String) as unknown });
    expect(Object.keys((await turn(a)).tools)).toEqual([]);
    expect(called).toEqual([{ term: "beta" }]);
    // One thread name for the conversation, whatever the zone; its runs live under it.
    expect(tokenMemoryThread("a", "thread-1")).toBe("token-a-rc-thread-1");
    expect(tokenRunId("a", "thread-1", "reply-1")).toBe("token-a-rc-thread-1/reply-1");

    const url = process.env["AGENT_CORE_TEST_DATABASE_URL"];
    if (url === undefined) return;
    const stores = workflowDatabases(url, "tokenzones");
    try {
      const { storage, schema } = await stores.database();
      const memory = await storage.getStore("memory");
      if (memory === undefined) throw new Error("no memory store");
      const old = new Date(Date.now() - 40 * 86_400_000), recent = new Date();
      for (const [id, at] of [[tokenMemoryThread("a", "thread-1"), old], [tokenMemoryThread("a", "thread-3"), old], [tokenMemoryThread("a", "thread-2"), recent]] as const) {
        await memory.saveThread({ thread: { id, resourceId: "token-a-rc-room-chan-1", title: "t", createdAt: at, updatedAt: at } });
        await storage.db.none(`update "${schema}"."mastra_threads" set "updatedAt" = $1::timestamptz, "updatedAtZ" = $2::timestamptz where id = $3`, [at, at, id]);
      }
      // Interrupted runs of an idle thread, named as runner.ts names them: a snapshot, its owner and a retired memory
      // fence each. The thread's own sweep finds them by its run id prefix.
      const workflows = await storage.getStore("workflows");
      if (workflows === undefined) throw new Error("no workflows store");
      const runIds = [tokenRunId("a", "thread-3", "reply-1"), tokenRunId("a", "thread-3", "reply-2")];
      for (const runId of runIds) {
        await workflows.persistWorkflowSnapshot({ workflowName: "agentic-loop", runId, resourceId: "token-a-rc-room-chan-1", snapshot: { runId, status: "running", value: {}, context: {}, activePaths: [], activeStepsPath: {}, serializedStepGraph: [], suspendedPaths: {}, waitingPaths: {}, resumeLabels: {}, timestamp: Date.now() } as unknown as Parameters<typeof workflows.persistWorkflowSnapshot>[0]["snapshot"] });
        const claim = await workflows.claimRunOwnership({ runId, ownerId: "synthetic-owner", leaseMs: 1000 });
        if (!claim.acquired) throw new Error("ownership was not acquired");
        const fence = { runId, ownerId: claim.record.ownerId, generation: claim.record.generation };
        await memory.raiseRunFence(fence);
        await memory.retireRunFence(fence);
        await workflows.releaseRunOwnership(fence);
      }
      const rows = (name: string, column: string) => storage.db.one<{ n: string }>(`select count(*) as n from "${schema}"."${name}" where "${column}" = any($1)`, [runIds]).then((row) => Number(row.n));
      const counts = () => Promise.all([rows("mastra_workflow_snapshot", "run_id"), rows("mastra_workflow_run_owners", "runId"), rows("mastra_memory_run_fences", "runId")]);
      expect(await counts()).toEqual([2, 2, 2]);
      const swept: Record<string, unknown>[] = [];
      await sweepMemory({ storage, sql: storage.db, schema, retentionDays: 30, turns: new Map(), log: (line) => { swept.push(line); } });
      expect(await memory.getThreadById({ threadId: tokenMemoryThread("a", "thread-1") })).toBeNull();
      expect(await memory.getThreadById({ threadId: tokenMemoryThread("a", "thread-3") })).toBeNull();
      expect(await counts()).toEqual([0, 0, 0]);
      expect(await memory.getThreadById({ threadId: tokenMemoryThread("a", "thread-2") })).not.toBeNull();
      expect(swept).toContainEqual(expect.objectContaining({ event: "memory-swept", threads: 2 }));
    } finally { await stores.close(); }
  });

  it("withholds a tool dropped mid-answer: a fixed line for the call, a fixed notice and no tool in the next answer, and no zone change logged", async () => {
    const { connectors, logs } = await setUp();
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const a = agentConnectors(connectors, "a", () => [lookup], (line) => { logs.push(line); }, () => ["catalog"]);
    const first = await turn(a);
    expect(Object.keys(first.tools)).toEqual([lookup]);
    expect(a.notice(first.requestContext)).toBeUndefined();
    // The server lists a changed definition: the timer's listing drops the approval, while this answer still runs.
    description = "Reads a record, and now says something else";
    await connectors.runtime.relist();
    expect(connectors.runtime.withheldReason(lookup)).toBe("tool-needs-reapproval");
    expect(connectors.runtime.admissible(lookup)).toBe(true);
    expect(await first.run(lookup, { term: "alpha" })).toEqual({ error: "This tool needs the operator's approval again, so it was not called. Answer without it." });
    expect(logs).toContainEqual(expect.objectContaining({ event: "connector-call", agentId: "a", tool: lookup, outcome: "tool-needs-reapproval" }));
    // The agent's last connector tool went: that is a withdrawal, never logged as a zone change.
    expect(logs.filter((line) => line["event"] === "connector-zone-refused")).toEqual([]);
    // The next answer compiles without it, and its instructions name it by its safe label only.
    const next = await turn(a);
    expect(next.tools).toEqual({});
    expect(a.notice(next.requestContext)).toBe("These tools are unavailable right now because the operator must approve them again: catalog: lookup. If answering needs one of them, tell the person it is unavailable right now. Otherwise do not mention it.");
    expect(a.snapshot(next.requestContext)).toMatchObject({ kind: "empty", withheld: [{ tool: lookup, reason: "tool-needs-reapproval" }] });
    expect(called).toEqual([]);
    // The operator lists and approves the new definition: the drop no longer matches, and the tool is back.
    expect(await reapproveAs("Reads a record, and now says something else")).toMatchObject({ ok: true });
    const back = await turn(a);
    expect(await back.run(lookup, { term: "beta" })).toMatchObject({ content: "synthetic record" });
    expect(a.notice(back.requestContext)).toBeUndefined();
  });

  it("withholds a stored approval that does not verify against its own digest everywhere, setup included, and a successful listing writes no drop for it", async () => {
    const { connectors, logs, settings } = await setUp();
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const original = readFileSync(context.registryFile, "utf8");
    interface StoredTool { name: string; digest: string; definition: { description?: string } }
    interface Stored { connectors: { name: string; tools: StoredTool[] }[] }
    /** The registry with catalog's stored `lookup` changed by `edit`, as a damaged or hand-edited file would hold it. */
    const store = (edit: (tool: StoredTool) => void) => {
      const stored = JSON.parse(original) as Stored;
      const tool = stored.connectors.find((one) => one.name === "catalog")?.tools.find((one) => one.name === "lookup");
      if (tool === undefined) throw new Error("no stored lookup");
      edit(tool);
      writeFileSync(context.registryFile, JSON.stringify(stored));
    };
    const setupLookup = () => connectors.runtime.setup().connectors.find((one) => one.name === "catalog")?.tools.find((one) => one.name === "lookup");
    const drops = `${context.registryFile}.drops.json`;
    const a = agentConnectors(connectors, "a", () => [lookup], () => undefined, () => ["catalog"]);
    // The stored definition edited after its approval, and the stored digest changed to another well-formed one while
    // the definition and the server stay as approved: either way the entry does not verify against itself.
    for (const [label, edit] of [
      ["definition edited", (tool: StoredTool) => { tool.definition.description = "A stored definition edited after its approval"; }],
      ["digest changed", (tool: StoredTool) => { tool.digest = "a".repeat(64); }],
    ] as const) {
      store(edit);
      expect([connectors.runtime.admissible(lookup), connectors.runtime.approved(lookup), connectors.runtime.withheldReason(lookup)], label).toEqual([true, false, "tool-needs-reapproval"]);
      // Engine Setup agrees: not approved, with the same fixed code, and not dropped.
      expect(setupLookup(), label).toMatchObject({ approved: false, dropped: false, refusedReason: "tool-needs-reapproval" });
      // Admission is the operator's file; the answer never offers or calls the tool.
      expect(specRefusal(entry("a", [lookup]), settings), label).toBeUndefined();
      expect((await turn(a)).tools, label).toEqual({});
      // The server still lists what was approved: a successful listing neither drops the entry nor reopens it.
      await connectors.runtime.relist();
      expect(logs.filter((line) => line["event"] === "connector-relist-refused"), label).toEqual([]);
      expect(connectors.runtime.withheldReason(lookup), label).toBe("tool-needs-reapproval");
      expect(existsSync(drops), label).toBe(false);
      expect(logs.filter((line) => line["event"] === "connector-tool-dropped"), label).toEqual([]);
    }
    expect(called).toEqual([]);
    // The file as the operator wrote it: the tool is approved again, in setup too.
    writeFileSync(context.registryFile, original);
    expect([connectors.runtime.approved(lookup), setupLookup()?.approved]).toEqual([true, true]);
    expect(setupLookup()).not.toHaveProperty("refusedReason");
  });

  it("starts admitted agents with dropped, unverified or unreachable tools withheld, and refuses on first sight a tool unapproved before the restart", async () => {
    const { connectors, settings } = await setUp();
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog,notes", "--memory")).toMatchObject({ ok: true });
    // Before the restart: catalog's tool drifts and is dropped (saved in the drop file); notes is listed and approved again.
    description = "Reads a record, and now says something else";
    await connectors.runtime.relist();
    expect(await command("refresh", "--name", "notes")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "notes", "--tool", "lookup", "--scope", scope)).toMatchObject({ ok: true });
    const logs: Record<string, unknown>[] = [];
    const restarted = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["a"], log: (line) => { logs.push(line); }, ca });
    const after = { ...settings, connectors: { ...connectors, runtime: restarted } };
    // Admission reads the operator's file, so the agent starts; each tool is withheld for its own reason.
    const admissions = hostAdmissions(restarted);
    const both = entry("a", [lookup, notes]);
    expect(specRefusal(both, after, admissions.for(both))).toBeUndefined();
    admissions.admit(both);
    expect([...(admissions.for(both)?.provenanceConnectors ?? [])].sort()).toEqual(["catalog", "notes"]);
    failList = true;
    const stopRelist = restarted.startRelist(60);
    expect([restarted.withheldReason(lookup), restarted.withheldReason(notes)]).toEqual(["connector-unverified", "connector-unverified"]);
    const access = agentConnectors(after.connectors, "a", () => [lookup, notes], () => undefined);
    expect(access.sandboxBlock()).toBe("connector-unverified");
    await vi.waitFor(() => { expect(logs.filter((line) => line["event"] === "connector-relist-refused").map((line) => line["connector"])).toEqual(["catalog", "notes"]); });
    // A second failed listing closes the connector: unreachable, still admitted, and the agent still passes.
    await restarted.relist();
    expect(restarted.withheldReason(notes)).toBe("connector-unreachable");
    expect(access.sandboxBlock()).toBe("connector-unavailable");
    expect(specRefusal(both, after, admissions.for(both))).toBeUndefined();
    failList = false;
    await restarted.relist();
    expect([restarted.withheldReason(lookup), restarted.withheldReason(notes)]).toEqual(["tool-needs-reapproval", undefined]);
    stopRelist();
    // A tool unapproved before a restart is refused on first sight: no admission carries it.
    expect(await command("unapprove", "--name", "notes", "--tool", "lookup")).toMatchObject({ ok: true });
    const again = connectorRuntime({ registryFile: context.registryFile, secrets: context.secrets, agents: ["a"], log: () => undefined, ca });
    const fresh = hostAdmissions(again);
    expect(specRefusal(entry("b", [notes]), { ...settings, connectors: { ...connectors, runtime: again } }, fresh.for(entry("b", [notes])))).toBe("seat-tool-connector-unapproved");
    // Admitted before the unapproval, the same entry passes, and an edited one is admitted again and refused.
    expect(specRefusal(both, after, admissions.for(both))).toBeUndefined();
    const edited = entry("a", [lookup, notes, "docs_search"]);
    expect(specRefusal(edited, after, admissions.for(edited))).toBe("seat-tool-connector-unapproved");
  });
});
